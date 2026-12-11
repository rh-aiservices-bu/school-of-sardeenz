import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ClusterEventType,
  WeightsPlacementState,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import { redisKey, type Redis } from '../clients/redis.js';
import { ControlPlaneError } from '../errors.js';
import { isContainedIn } from '../utils/path-containment.js';
import type { ClusterEvent } from './cluster-events.js';
import { parseOrasReference } from './oci-registry.js';
import type { WeightsArtifactPlacer } from './weights-artifact.js';

// Lifecycle of one weights placement (ADR-042): pull and extract into
// `<weights>/.staging/<name>.<uuid>`, write the provenance sidecar inside it, then promote the
// directory into `<weights>/<name>` with exactly one rename(2). A failed, timed-out or cancelled
// job removes only its staging directory, so a partially extracted tree is never visible; the
// status store is a shared Redis value (in-flight rows plus the last 20 terminal ones), so every
// replica serves the same list and a leader change resolves an interrupted row to FAILED instead
// of losing it.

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
/**
 * Shared placements value: 24 h, refreshed by every write (progress is the in-flight heartbeat).
 * Long enough that the retained history survives idle periods and a 24 h-job's worst case; progress
 * events keep an in-flight value alive well inside the default 3600 s placement timeout.
 */
export const PLACEMENTS_TTL_SECS = 86_400;
/** Wording used for a job an adopted ledger resolves, and for its run-loop abort. */
export const LEADER_CHANGE_ERROR = 'interrupted by leader change';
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

/** Abort reason of a demotion: the job is resolved locally, never written or published. */
export class WeightsPlacementLeaderChanged extends Error {
  constructor() {
    super(LEADER_CHANGE_ERROR);
    this.name = 'WeightsPlacementLeaderChanged';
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
  /** `{prefix}:weights:placements`: the shared status value every replica reads. */
  private readonly key: string;
  /** Last verdict processed by syncLeadership. Transition detection only; the write gate is canWrite(). */
  private leader: boolean;
  /** The shared ledger has been adopted for this leadership epoch. */
  private adopted = false;
  /** Serializes shared writes so rapid PROGRESS snapshots cannot land out of order. */
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: WeightsPlacementConfig,
    private readonly placer: WeightsArtifactPlacer,
    private readonly emit: (event: ClusterEvent) => void,
    private readonly logger: WeightsPlacementLogger,
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly isLeader: () => boolean,
    private readonly hooks?: WeightsPlacementHooks,
  ) {
    this.weightsDir = resolve(config.weightsDir);
    this.stagingRoot = join(this.weightsDir, STAGING_DIR);
    this.key = redisKey(keyPrefix, 'weights', 'placements');
    // Optimistic only where the live verdict already says so: in production the election has not
    // started when the service is built, so this is false and the boot sync adopts the ledger.
    this.leader = this.isLeader();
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

    // Promotion window: a POST that lands before this process adopted its epoch answers the
    // retryable 503 (ADR-037) instead of starting a job it could not share.
    if (!this.canWrite()) throw ControlPlaneError.notLeader();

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
    // Shared before published: the re-fetch the STARTED event triggers must already see the row.
    // A failed write rolls the local registration back, so no job runs with an unshared status.
    try {
      await this.writeShared(true);
    } catch (error) {
      this.rollbackStart(id, name);
      // A gate that closed between the route's check and this SET is the retryable NOT_LEADER
      // every other leader-gated route answers with: the placement never ran, and the dashboard
      // retries it against the new leader instead of showing a permanent-looking failure.
      if (!this.canWrite()) throw ControlPlaneError.notLeader();
      throw ControlPlaneError.weightsPlacementFailed(errorMessage(error));
    }
    this.publish(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, status, `Placing weights ${name}`);
    void this.run(job, status);
    return status;
  }

  async get(id: string): Promise<WeightsPlacementStatus | undefined> {
    return (await this.readShared()).find((status) => status.id === id);
  }

  /** In-flight placements plus the last 20 terminal ones, newest first (contract wording). */
  async list(): Promise<WeightsPlacementStatus[]> {
    return this.readShared();
  }

  async cancel(id: string): Promise<WeightsPlacementStatus> {
    const status = this.statuses.get(id);
    if (!status) throw ControlPlaneError.weightsPlacementNotFound(id);
    if (TERMINAL_STATES.has(status.state)) {
      throw ControlPlaneError.weightsPlacementRejected(status.name, 'placement-terminal');
    }
    const job = this.jobs.get(id);
    status.state = WeightsPlacementState.CANCELLED;
    status.finishedAt = new Date().toISOString();
    if (job) job.cancelPublished = true;
    // Abort before the write, i.e. before this method awaits anything: a cooperative placer must
    // be stopped while the local ledger still says CANCELLED, or it could finish during the write
    // and let run() promote the directory (PLACED + WEIGHTS_PLACEMENT_COMPLETED) under a cancel
    // that then publishes a CANCELLED event describing a PLACED row.
    job?.controller.abort(new WeightsPlacementCancelled());
    // Write before publish, like every other transition. The local ledger is authoritative for a
    // cancel (a new leader adopted the shared rows, so a terminal id answers 409 above).
    await this.persistOrWarn('cancelled');
    // The rename is the authority: if run() promoted the directory before the abort landed, the
    // COMPLETED event is the truth and a CANCELLED row for a visible directory would lie, so the
    // event is skipped. Otherwise it is published unconditionally: the shared value is
    // authoritative, and if this process already lost the Lease the write above is suppressed and
    // the new leader's adoption resolves the row FAILED — a later resolution wins over this event
    // (cosmetic race, accepted).
    if (status.state === WeightsPlacementState.CANCELLED) {
      this.publish(
        ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED,
        status,
        `Placement of ${status.name} cancelled`,
      );
    }
    return status;
  }

  /**
   * Reconcile this replica's leadership verdict (#406). Promotion adopts the shared ledger as
   * truth and resolves the previous leader's non-terminal rows to FAILED; demotion aborts the
   * local jobs so a stale process cannot overwrite the new leader's view. Once adopted, every
   * leader tick repairs a shared value a stale leader clobbered after adoption. Idempotent, never
   * throws.
   */
  async syncLeadership(isLeader: boolean): Promise<void> {
    if (isLeader) {
      // Idempotent: a leader must never re-adopt on a later tick — that would replace the live
      // ledger of its own in-flight jobs with the serialized copy. `leader` flips only after a
      // successful adoption, so a failed adoption keeps the write gate closed and retries next
      // tick instead of letting an unadopted process clobber the shared history. Instead it
      // repairs a shared value a stale leader clobbered after adoption.
      if (this.leader && this.adopted) {
        await this.reconcileSharedLedger();
        return;
      }
      if (await this.adoptSharedLedger()) {
        this.leader = true;
        this.adopted = true;
      }
      return;
    }
    if (!this.leader) return; // already a follower: idempotent
    this.leader = false;
    this.adopted = false;
    // Let every queued write observe the flipped flag before jobs are aborted (edge case 7): a
    // snapshot enqueued before the demotion must not land after the new leader's FAILED row.
    await this.writeChain.catch(() => {});
    for (const job of this.jobs.values()) job.controller.abort(new WeightsPlacementLeaderChanged());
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
      // Shared before published, and never throwing here: an error would fall into the catch
      // below and mislabel a placed result as FAILED.
      await this.persistOrWarn('completed');
      this.publish(
        ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED,
        status,
        `Weights ${job.name} placed`,
      );
      this.logger.info(
        {
          id: job.id,
          name: job.name,
          digest: placed.digest,
          entries: placed.entries,
          bytes: placed.bytes,
        },
        'Weights placement completed',
      );
    } catch (error) {
      const reason: unknown = job.controller.signal.aborted
        ? job.controller.signal.reason
        : undefined;
      if (
        reason instanceof WeightsPlacementLeaderChanged ||
        error instanceof WeightsPlacementLeaderChanged
      ) {
        // Demotion: resolve locally only. The new leader adopted the shared ledger and is the sole
        // writer, so this process neither writes (that could clobber the new leader's FAILED row
        // with its own epoch's view) nor publishes a second failure.
        status.state = WeightsPlacementState.FAILED;
        status.error = LEADER_CHANGE_ERROR;
        status.finishedAt = new Date().toISOString();
        this.logger.warn(
          { id: job.id, name: job.name },
          'Weights placement stopped by a leader change',
        );
      } else if (
        reason instanceof WeightsPlacementCancelled ||
        error instanceof WeightsPlacementCancelled
      ) {
        status.state = WeightsPlacementState.CANCELLED;
        status.finishedAt = new Date().toISOString();
        // Unconditional: if cancel()'s own write failed, this repairs the shared row instead of
        // leaving it PULLING until the TTL; the extra SET per cancellation is harmless.
        await this.persistOrWarn('cancelled');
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
        await this.persistOrWarn('failed');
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
    status.state = percent < 80 ? WeightsPlacementState.PULLING : WeightsPlacementState.EXTRACTING;
    // The payload is this callback's own snapshot: by the time the write chain resolves, run() may
    // already have promoted or cancelled the job, and an event describing a terminal row as
    // progress would be a lie about the percent it announces.
    const eventStatus: WeightsPlacementStatus = { ...status };
    // Fire-and-forget: the placer's callback must never block on Redis (edge case 2). The write
    // chain keeps successive snapshots in order, and the event follows its own SET — or a failed
    // SET, since a Redis outage must not silence progress — so the re-fetch it triggers already
    // sees at least this percent. Accepted asymmetry: the SET serializes the live status, so the
    // shared row may name a newer percent than this event; AC1 allows a replica's percent to lag
    // by at most the latest event.
    void this.writeShared().then(
      () => this.publish(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, eventStatus),
      (error: unknown) => {
        this.logger.warn(
          { what: 'progress', err: errorMessage(error) },
          'Failed to write the shared weights placement status',
        );
        this.publish(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, eventStatus);
      },
    );
  }

  /** The write gate: this epoch is lead, and the live verdict still says so. */
  private canWrite(): boolean {
    // The live verdict is the gate: a demoted process's closure flips with the Lease, so a queued
    // write enqueued before demotion cannot land after it. `leader` closes the promotion window.
    return this.leader && this.isLeader();
  }

  /**
   * The local ledger as the shared payload: retention applied, newest first. Order is the local
   * insertion order (oldest first), reversed here to the contract's newest-first list.
   */
  private snapshot(): WeightsPlacementStatus[] {
    this.trimTerminal();
    const out: WeightsPlacementStatus[] = [];
    for (const id of this.order) {
      const status = this.statuses.get(id);
      if (status) out.push(status);
    }
    return out.reverse();
  }

  private async persist(): Promise<void> {
    await this.redis.set(this.key, JSON.stringify(this.snapshot()), 'EX', PLACEMENTS_TTL_SECS);
  }

  /**
   * Enqueue one shared write on the chain. Rejects when the SET fails (so `start()` can roll
   * back). `required` makes a closed gate reject instead of resolving silently.
   */
  private writeShared(required = false): Promise<void> {
    const run = this.writeChain.then(async () => {
      if (!this.canWrite()) {
        if (required) throw new Error('not the leader');
        return;
      }
      await this.persist();
    });
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** Awaited write whose failure is logged, never thrown (terminal transitions, cancel). */
  private async persistOrWarn(what: string): Promise<void> {
    try {
      await this.writeShared();
    } catch (error) {
      this.logger.warn(
        { what, err: errorMessage(error) },
        'Failed to write the shared weights placement status',
      );
    }
  }

  /** A malformed or absent value is "no placements", never a 500; a Redis error propagates. */
  private async readShared(): Promise<WeightsPlacementStatus[]> {
    const raw = await this.redis.get(this.key);
    return raw === null ? [] : parseShared(raw);
  }

  /** Undo the local registration of a start whose shared write failed: no leak, no running job. */
  private rollbackStart(id: string, name: string): void {
    this.statuses.delete(id);
    this.jobs.delete(id);
    this.inflight.delete(name);
    const index = this.order.indexOf(id);
    if (index >= 0) this.order.splice(index, 1);
    this.settlements.delete(id);
    this.settlementResolvers.delete(id);
  }

  /**
   * Promotion: adopt the shared ledger as truth. Order is read → merge → resolve → install →
   * persist → publish; publishing only after a successful write means a retry cannot duplicate
   * events. Returns false (leaving the write gate closed) when Redis could not be read or written,
   * so the next tick retries instead of leaving PULLING rows forever.
   */
  private async adoptSharedLedger(): Promise<boolean> {
    let shared: WeightsPlacementStatus[];
    try {
      shared = await this.readShared();
    } catch (error) {
      this.logger.error(
        { err: errorMessage(error) },
        'Failed to read the shared weights placement status; will retry',
      );
      return false;
    }

    // Local jobs of this epoch are newer than anything the shared value holds and win.
    const localInflight = this.order.filter((id) => this.jobs.has(id));
    const nextStatuses = new Map<string, WeightsPlacementStatus>();
    for (const id of localInflight) nextStatuses.set(id, this.statuses.get(id)!);

    const sharedOldestFirst: string[] = [];
    const resolved: WeightsPlacementStatus[] = [];
    // `order` stays oldest-first (trimTerminal evicts from its front, snapshot() reverses it), so
    // the newest-first shared rows are appended in reverse.
    for (const entry of [...shared].reverse()) {
      if (this.jobs.has(entry.id)) continue; // a live local job wins
      if (!TERMINAL_STATES.has(entry.state)) {
        entry.state = WeightsPlacementState.FAILED;
        entry.error = LEADER_CHANGE_ERROR;
        entry.finishedAt = new Date().toISOString();
        resolved.push(entry);
      }
      sharedOldestFirst.push(entry.id);
      nextStatuses.set(entry.id, entry);
    }

    // Replace the local ledger with truth: the shared rows, then this epoch's in-flight jobs.
    this.statuses.clear();
    for (const [id, status] of nextStatuses) this.statuses.set(id, status);
    this.order.splice(0, this.order.length, ...sharedOldestFirst, ...localInflight);
    for (const id of [...this.settlements.keys()]) {
      if (!nextStatuses.has(id)) {
        this.settlements.delete(id);
        this.settlementResolvers.delete(id);
      }
    }

    try {
      await this.persist(); // trims to MAX_TERMINAL and refreshes the TTL
    } catch (error) {
      this.logger.error(
        { err: errorMessage(error) },
        'Failed to rewrite the shared weights placement status after a leader change; will retry',
      );
      return false;
    }

    for (const status of resolved) {
      this.publish(
        ClusterEventType.WEIGHTS_PLACEMENT_FAILED,
        status,
        `Placement of ${status.name} failed: ${LEADER_CHANGE_ERROR}`,
      );
    }
    return true;
  }

  /**
   * Repair a shared value a stale leader clobbered after adoption (review MEDIUM). A process that
   * lost the Lease keeps its own `isLeader()` verdict for up to one renewal interval, so a SET
   * enqueued in that blindness window lands after this leader's adoption; `adopted` then makes
   * every later tick skip adoption, leaving the resurrection to the 24 h TTL. Once adoption
   * succeeded the local ledger is the sole truth, so one cheap GET per tick bounds the repair to a
   * tick (<= 30 s). Nothing is published here: the row was resolved and published at adoption, and
   * republishing would duplicate that event. Never throws — the next tick retries.
   */
  private async reconcileSharedLedger(): Promise<void> {
    let raw: string | null;
    try {
      raw = await this.redis.get(this.key);
    } catch (error) {
      this.logger.warn(
        { err: errorMessage(error) },
        'Failed to read the shared weights placement status; will retry',
      );
      return;
    }
    // An absent key is an expired (or never written) value, never a stale-leader clobber: a
    // clobber always SETs. Repairing it would resurrect this leader's retained history with a
    // fresh 24 h TTL after the value legitimately expired.
    if (raw === null) return;
    // Byte comparison: every shared value this epoch wrote came from snapshot(), and an adopted
    // ledger was parsed from one, so property order round-trips. A false positive only costs one
    // redundant SET; a missed divergence costs the whole TTL.
    if (JSON.stringify(parseShared(raw)) === JSON.stringify(this.snapshot())) return;
    this.logger.warn(
      { what: 'reconcile' },
      'The shared weights placement status diverged from the leader ledger; repairing',
    );
    await this.persistOrWarn('reconcile');
  }

  private publish(type: ClusterEventType, status: WeightsPlacementStatus, message?: string): void {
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

/** Parse one shared value: anything malformed reads as "no placements" (edge case 5). */
function parseShared(raw: string): WeightsPlacementStatus[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(asStatus).filter((s): s is WeightsPlacementStatus => s !== undefined);
}

/** Shape-check one shared row: the six required contract fields, nothing invented. */
function asStatus(value: unknown): WeightsPlacementStatus | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { id, name, reference, state, percentComplete, startedAt } = record;
  if (typeof id !== 'string' || typeof name !== 'string') return undefined;
  if (typeof reference !== 'string' || typeof state !== 'string') return undefined;
  if (typeof percentComplete !== 'number' || typeof startedAt !== 'string') return undefined;
  // Optional digest/path/error/finishedAt pass through untouched.
  return value as WeightsPlacementStatus;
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
