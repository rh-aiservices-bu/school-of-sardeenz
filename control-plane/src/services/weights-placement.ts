import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ClusterEventType, WeightsPlacementState, type ControlPlaneComponents } from '@sardeenz/types';

import { ControlPlaneError } from '../errors.js';
import { isContainedIn } from '../utils/path-containment.js';
import type { ClusterEvent } from './cluster-events.js';
import { parseOrasReference } from './oci-registry.js';
import type { WeightsArtifactPlacer } from './weights-artifact.js';

// Lifecycle of one weights placement (ADR-042): pull and extract into
// `<weights>/.staging/<name>.<uuid>`, write the provenance sidecar inside it, then promote the
// directory into `<weights>/<name>` with exactly one rename(2). A failed, timed-out or cancelled
// job removes only its staging directory, so a partially extracted tree is never visible; the
// status store is process-local (a leader change makes every id a 404).

export type WeightsPlacementStatus = ControlPlaneComponents['schemas']['WeightsPlacementStatus'];
export type WeightsProvenance = ControlPlaneComponents['schemas']['WeightsProvenance'];

export interface WeightsPlacementLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface WeightsPlacementConfig {
  weightsDir: string;
  /** `SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS`: per-job pull+extract deadline. */
  timeoutSecs: number;
  /** `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES`: hard ceiling on the extracted byte count. */
  maxUncompressedBytes?: number;
}

export interface StartWeightsPlacement {
  reference: string;
  name: string;
  actor: string;
}

export interface WeightsPlacementHooks {
  /** Test seam: runs after the sidecar write, immediately before rename(2). */
  beforeRename?: (stagingDir: string, destDir: string) => Promise<void>;
}

/** Name of the sidecar written inside the staging directory before the rename (D7). */
export const SIDECAR = '.sardeenz-weights.json';
/** Dot-directory on the weights claim where extractions happen (filtered from discovery). */
export const STAGING_DIR = '.staging';
/** Terminal statuses retained (newest entries win; older ones are evicted). */
export const MAX_TERMINAL = 20;
/** A placement can only ever create a direct child of the weights root. */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Contract `maxLength` of `WeightsPlacementRequest.reference`. */
export const MAX_REFERENCE_LENGTH = 2048;
/** Cap on a stored failure message: the text is partly attacker-chosen (registry responses). */
export const MAX_ERROR_LENGTH = 512;

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  WeightsPlacementState.PLACED,
  WeightsPlacementState.FAILED,
  WeightsPlacementState.CANCELLED,
]);

/** Abort reason of a user cancel, distinguishable from the timeout reason. */
export class WeightsPlacementCancelled extends Error {
  constructor() {
    super('weights placement cancelled');
    this.name = 'WeightsPlacementCancelled';
  }
}

/** Internal marker: the destination appeared between the submit check and the rename. */
class DestinationExistsError extends Error {}

interface Job {
  id: string;
  name: string;
  reference: string;
  actor: string;
  controller: AbortController;
  /** Set once cancel() published its event, so the run loop does not publish it twice. */
  cancelPublished: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fsErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export class WeightsPlacementService {
  private readonly statuses = new Map<string, WeightsPlacementStatus>();
  private readonly jobs = new Map<string, Job>();
  /** `name` → id of the in-flight job; one placement per name at a time. */
  private readonly inflight = new Map<string, string>();
  private readonly settlements = new Map<string, Promise<void>>();
  /** Status ids in insertion order. */
  private readonly order: string[] = [];
  private readonly settlementResolvers = new Map<string, () => void>();
  private readonly weightsDir: string;
  private readonly stagingRoot: string;

  constructor(
    private readonly config: WeightsPlacementConfig,
    private readonly placer: WeightsArtifactPlacer,
    private readonly emit: (event: ClusterEvent) => void,
    private readonly logger: WeightsPlacementLogger,
    private readonly hooks?: WeightsPlacementHooks,
  ) {
    this.weightsDir = resolve(config.weightsDir);
    this.stagingRoot = join(this.weightsDir, STAGING_DIR);
  }

  async start(input: StartWeightsPlacement): Promise<WeightsPlacementStatus> {
    const { reference, name, actor } = input;
    if (typeof reference !== 'string' || reference.length === 0) {
      throw ControlPlaneError.invalidRequest('reference must be a digest-pinned oras:// reference');
    }
    if (reference.length > MAX_REFERENCE_LENGTH) {
      throw ControlPlaneError.invalidRequest(
        `reference must be at most ${MAX_REFERENCE_LENGTH} characters`,
      );
    }
    try {
      parseOrasReference(reference, 'Weights reference');
    } catch (error) {
      throw ControlPlaneError.invalidRequest(errorMessage(error));
    }
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
      throw ControlPlaneError.invalidRequest(
        `name must match ${NAME_RE.source} (a single directory name under the weights root)`,
      );
    }

    try {
      await mkdir(this.stagingRoot, { recursive: true, mode: 0o755 });
    } catch (error) {
      throw ControlPlaneError.weightsPlacementFailed(errorMessage(error));
    }

    const destDir = join(this.weightsDir, name);
    let exists: boolean;
    try {
      exists = await this.pathExists(destDir);
    } catch (error) {
      throw ControlPlaneError.weightsPlacementFailed(errorMessage(error));
    }
    if (exists) {
      throw ControlPlaneError.weightsPlacementRejected(name, 'directory-exists');
    }
    if (this.inflight.has(name)) {
      throw ControlPlaneError.weightsPlacementRejected(name, 'placement-in-progress');
    }

    const id = randomUUID();
    const status: WeightsPlacementStatus = {
      id,
      name,
      reference,
      state: WeightsPlacementState.PULLING,
      percentComplete: 1,
      startedAt: new Date().toISOString(),
    };
    const job: Job = {
      id,
      name,
      reference,
      actor,
      controller: new AbortController(),
      cancelPublished: false,
    };
    this.statuses.set(id, status);
    this.jobs.set(id, job);
    this.inflight.set(name, id);
    this.order.push(id);
    this.settlements.set(
      id,
      new Promise<void>((resolveSettled) => {
        this.settlementResolvers.set(id, resolveSettled);
      }),
    );
    this.publish(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, status, `Placing weights ${name}`);
    void this.run(job, status);
    return status;
  }

  get(id: string): WeightsPlacementStatus | undefined {
    return this.statuses.get(id);
  }

  /** In-flight placements plus the last 20 terminal ones, newest first (contract wording). */
  list(): WeightsPlacementStatus[] {
    const statuses: WeightsPlacementStatus[] = [];
    for (const id of this.order) {
      const status = this.statuses.get(id);
      if (status) statuses.push(status);
    }
    return statuses.reverse();
  }

  cancel(id: string): WeightsPlacementStatus {
    const status = this.statuses.get(id);
    if (!status) throw ControlPlaneError.weightsPlacementNotFound(id);
    if (TERMINAL_STATES.has(status.state)) {
      throw ControlPlaneError.weightsPlacementRejected(status.name, 'placement-terminal');
    }
    const job = this.jobs.get(id);
    status.state = WeightsPlacementState.CANCELLED;
    status.finishedAt = new Date().toISOString();
    if (job) job.cancelPublished = true;
    this.publish(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, status, `Placement of ${status.name} cancelled`);
    job?.controller.abort(new WeightsPlacementCancelled());
    return status;
  }

  /** Resolves when the job leaves the in-flight map (or immediately for an unknown id). */
  async settled(id: string): Promise<void> {
    await this.settlements.get(id);
  }

  async readProvenance(relPath: string): Promise<WeightsProvenance> {
    if (typeof relPath !== 'string' || relPath.length === 0) {
      throw ControlPlaneError.invalidRequest('path must be a non-empty string');
    }
    const target = resolve(this.weightsDir, relPath);
    if (target !== this.weightsDir && !isContainedIn(target, this.weightsDir)) {
      throw ControlPlaneError.invalidRequest(`Path escapes the weights root: ${relPath}`);
    }

    // The syntactic check cannot see a symlink planted inside the root (same rule as the browser).
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = await realpath(this.weightsDir);
      realTarget = await realpath(target);
    } catch (error) {
      const code = fsErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // A permission or I/O problem on the weights root is not the caller's mistake: the 400 is
        // reserved for an escaping path, so this reads as "no provenance".
        this.logger.warn(
          { path: relPath, err: errorMessage(error) },
          'Failed to resolve a weights provenance path',
        );
      }
      throw ControlPlaneError.weightsProvenanceNotFound(relPath);
    }
    if (realTarget !== realRoot && !isContainedIn(realTarget, realRoot)) {
      throw ControlPlaneError.invalidRequest(`Path resolves outside the weights root: ${relPath}`);
    }

    let raw: string;
    try {
      raw = await readFile(join(realTarget, SIDECAR), 'utf8');
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw ControlPlaneError.weightsProvenanceNotFound(relPath);
      }
      this.logger.warn(
        { path: relPath, err: errorMessage(error) },
        'Failed to read weights provenance sidecar',
      );
      throw ControlPlaneError.weightsProvenanceNotFound(relPath);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const provenance = asProvenance(parsed);
    if (!provenance) {
      // A hand-edited or truncated sidecar is "no provenance", never a 500.
      this.logger.warn({ path: relPath }, 'Ignoring an unparsable weights provenance sidecar');
      throw ControlPlaneError.weightsProvenanceNotFound(relPath);
    }
    return provenance;
  }

  /**
   * Leader-only startup sweep: remove staging directories a dead leader left behind. Anything
   * younger than twice the placement timeout may still belong to a live job, so it stays.
   */
  async sweepStaging(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.stagingRoot);
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      // Among the mount errors, only this sweep is non-essential: refuse the sweep, not the boot
      // (the write path still surfaces a real permission problem as 503 at submit).
      this.logger.warn(
        { path: this.stagingRoot, err: errorMessage(error) },
        'Failed to read the weights staging directory; skipping the startup sweep',
      );
      return;
    }
    const cutoff = Date.now() - 2 * this.config.timeoutSecs * 1000;
    for (const name of names) {
      const full = join(this.stagingRoot, name);
      let mtimeMs: number;
      try {
        mtimeMs = (await lstat(full)).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs >= cutoff) continue;
      await rm(full, { recursive: true, force: true }).catch(() => {});
      this.logger.warn({ path: full }, 'Removed a stale weights staging directory');
    }
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  }

  private async run(job: Job, status: WeightsPlacementStatus): Promise<void> {
    const stagingDir = join(this.stagingRoot, `${job.name}.${randomUUID()}`);
    const destDir = join(this.weightsDir, job.name);
    let promoted = false;
    try {
      await mkdir(stagingDir, { mode: 0o755 });
      const placed = await this.placer.place({
        reference: job.reference,
        stagingDir,
        timeoutMs: this.config.timeoutSecs * 1000,
        ...(this.config.maxUncompressedBytes !== undefined
          ? { maxUncompressedBytes: this.config.maxUncompressedBytes }
          : {}),
        signal: job.controller.signal,
        onProgress: (percentComplete) => this.applyProgress(status, percentComplete),
      });

      // D7: the provenance sidecar is written INSIDE the staging directory, fsynced, and only
      // then is the directory renamed — a visible directory always carries its record.
      const sidecarPath = join(stagingDir, SIDECAR);
      await writeFile(
        sidecarPath,
        `${JSON.stringify({
          reference: job.reference,
          digest: placed.digest,
          actor: job.actor,
          placedAt: new Date().toISOString(),
        })}\n`,
        { flag: 'wx', mode: 0o644 },
      );
      const handle = await open(sidecarPath, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }

      await this.hooks?.beforeRename?.(stagingDir, destDir);

      // A cancel that landed while the sidecar was being written still removes the staging tree.
      if (job.controller.signal.aborted) {
        throw job.controller.signal.reason instanceof Error
          ? job.controller.signal.reason
          : new WeightsPlacementCancelled();
      }

      // The rename is the authority: a destination that appeared while we pulled wins, untouched.
      if (await this.pathExists(destDir)) {
        throw new DestinationExistsError(`Destination directory already exists: ${job.name}`);
      }
      try {
        await rename(stagingDir, destDir);
      } catch (error) {
        const code = fsErrorCode(error);
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') {
          throw new DestinationExistsError(`Destination directory already exists: ${job.name}`);
        }
        throw error;
      }
      promoted = true;

      status.state = WeightsPlacementState.PLACED;
      status.percentComplete = 100;
      status.digest = placed.digest;
      status.path = destDir;
      status.finishedAt = new Date().toISOString();
      this.publish(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, status, `Weights ${job.name} placed`);
      this.logger.info(
        { id: job.id, name: job.name, digest: placed.digest, entries: placed.entries, bytes: placed.bytes },
        'Weights placement completed',
      );
    } catch (error) {
      const reason: unknown = job.controller.signal.aborted
        ? job.controller.signal.reason
        : undefined;
      if (reason instanceof WeightsPlacementCancelled || error instanceof WeightsPlacementCancelled) {
        status.state = WeightsPlacementState.CANCELLED;
        status.finishedAt = new Date().toISOString();
        if (!job.cancelPublished) {
          this.publish(
            ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED,
            status,
            `Placement of ${job.name} cancelled`,
          );
        }
      } else {
        const raw = errorMessage(error);
        const message =
          raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH - 1)}…` : raw;
        status.state = WeightsPlacementState.FAILED;
        status.error = message;
        status.finishedAt = new Date().toISOString();
        this.publish(
          ClusterEventType.WEIGHTS_PLACEMENT_FAILED,
          status,
          `Placement of ${job.name} failed: ${message}`,
        );
        this.logger.error({ id: job.id, name: job.name, err: message }, 'Weights placement failed');
      }
    } finally {
      // Only the staging directory is ever removed; a visible destination is never touched.
      if (!promoted) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      this.inflight.delete(job.name);
      this.jobs.delete(job.id);
      this.settlementResolvers.get(job.id)?.();
      this.settlementResolvers.delete(job.id);
      this.trimTerminal();
    }
  }

  private applyProgress(status: WeightsPlacementStatus, percentComplete: number): void {
    const percent = Math.max(0, Math.min(100, Math.floor(percentComplete)));
    if (percent <= status.percentComplete) return;
    status.percentComplete = percent;
    status.state =
      percent < 80 ? WeightsPlacementState.PULLING : WeightsPlacementState.EXTRACTING;
    this.publish(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, status);
  }

  private publish(
    type: ClusterEventType,
    status: WeightsPlacementStatus,
    message?: string,
  ): void {
    this.emit({
      type,
      timestamp: new Date().toISOString(),
      ...(message !== undefined ? { message } : {}),
      data: {
        id: status.id,
        name: status.name,
        reference: status.reference,
        state: status.state,
        percentComplete: status.percentComplete,
        ...(status.error !== undefined ? { error: status.error } : {}),
      },
    });
  }

  /** Keep at most MAX_TERMINAL finished statuses; evict the oldest. */
  private trimTerminal(): void {
    const terminal = this.order.filter((id) => {
      const status = this.statuses.get(id);
      return status !== undefined && TERMINAL_STATES.has(status.state);
    });
    for (const id of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL))) {
      this.statuses.delete(id);
      this.settlements.delete(id);
      const index = this.order.indexOf(id);
      if (index >= 0) this.order.splice(index, 1);
    }
  }
}

/** Shape-check a sidecar payload: four fields, nothing trusted beyond their types. */
function asProvenance(value: unknown): WeightsProvenance | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { reference, digest, actor, placedAt } = record;
  if (typeof reference !== 'string' || reference.length === 0) return undefined;
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) return undefined;
  if (typeof actor !== 'string' || actor.length === 0) return undefined;
  if (typeof placedAt !== 'string' || Number.isNaN(Date.parse(placedAt))) return undefined;
  return { reference, digest, actor, placedAt };
}
