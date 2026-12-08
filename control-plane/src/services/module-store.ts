import { randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readdir,
  rename,
  unlink,
  chmod,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { ClusterEventType, CatalogItemState, type ControlPlaneComponents } from '@sardeenz/types';
import type { CatalogEntry } from './catalog-service.js';
import type { SifImporter } from './sif-importer.js';
import { redisKey, type Redis } from '../clients/redis.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];
type CatalogItemStatus = ControlPlaneComponents['schemas']['CatalogItemStatus'];

/** Provenance recorded for an imported module; every field is optional because unknown is real. */
export interface ImportedModuleProvenance {
  imageDigest?: string;
  shimSource?: string;
}

interface ImportedModuleMetadata {
  schemaVersion: 1 | 2;
  image: string;
  imageDigest: string;
  /** Git commit of the shim tree the image was built from (schema 2 only). */
  shimSource?: string;
  importedAt: string;
}

/** stem → recorded provenance; `undefined` = no usable sidecar (legacy/unknown). */
export type ImportedModules = Map<string, ImportedModuleProvenance | undefined>;

const DIGEST_RE = /^[a-f0-9]{64}$/;
const SHIM_SOURCE_RE = /^[a-f0-9]{40}$/;

// An IMPORTING marker and its import claim each live for 5 minutes and are renewed once a minute by
// a heartbeat for as long as the importer process is alive; the marker is also refreshed on every
// progress write. Progress events alone are not enough: a slow layer pull, or the 80 % → 100 % SIF
// signature-verification step, can run for many minutes without emitting one. When the importer dies
// the heartbeat stops, both keys expire, and the view returns to fs-derived state instead of showing
// a phantom import forever. FAILED has no TTL and persists until a re-import or an uninstall.
const IMPORT_TRANSIENT_TTL_SECS = 300;
const IMPORT_CLAIM_TTL_MS = IMPORT_TRANSIENT_TTL_SECS * 1000;
const IMPORT_HEARTBEAT_INTERVAL_MS = 60_000;

// Every mutation that validates ownership is one server-side script: a compare and a write issued as
// separate commands can interleave with an operator uninstall or a lease takeover, letting a stale
// importer delete or overwrite a successor's claim or marker. Each script runs on one connection
// against one keyspace snapshot, so the state it checks is the state it acts on. A marker comment on
// the first line lets the unit fake dispatch to a handler with the same semantics.
//
// Exported so the real-Redis integration suite can prove the Lua itself, not only the behaviour an
// import happens to exercise.
export const CATALOG_IMPORT_SCRIPTS = {
  // Renew the claim while it is ours, and the marker only while it still says IMPORTING. Stopping the
  // heartbeat before a terminal write is not enough on its own: a renewal could otherwise put a TTL
  // on FAILED. If a renewal extends the marker first, the later no-TTL FAILED SET clears it.
  renew: `
-- sardeenz:catalog-import/renew
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
local raw = redis.call('GET', KEYS[2])
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and decoded['state'] == 'IMPORTING' then
    redis.call('PEXPIRE', KEYS[2], ARGV[2])
  end
end
return 1
`,
  // Progress is display data written only by the claim holder, with a fresh lease on the marker.
  progress: `
-- sardeenz:catalog-import/progress
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`,
  // Record FAILED (deliberately without a TTL) and release the claim, but only while we still own it:
  // a revoked or expired importer must never write over a successor's state.
  fail: `
-- sardeenz:catalog-import/fail
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
redis.call('DEL', KEYS[1])
return 1
`,
  // Completion (or plain release): drop the marker and the claim only while we still own the claim.
  release: `
-- sardeenz:catalog-import/release
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('DEL', KEYS[2])
return 1
`,
  // Operator revocation: revoke the owner the caller just read, atomically. A successor that claimed
  // in between keeps its claim and status. ARGV[1] is '' when no owner was read.
  revoke: `
-- sardeenz:catalog-import/revoke
local owner = redis.call('GET', KEYS[1])
if ARGV[1] == '' then
  if owner then return 0 end
elseif owner ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
redis.call('DEL', KEYS[2])
return 1
`,
} as const;

// Ownership of one in-flight import. `token` identifies this importer's claim; `claimLost` latches
// when a heartbeat or the pre-publish check finds the claim gone or owned by someone else, and
// `heartbeat` is the renewal timer (unref'd, cleared in `finally`).
interface ImportLease {
  readonly id: string;
  readonly token: string;
  claimLost: boolean;
  heartbeat: ReturnType<typeof setInterval> | null;
}

// The reply for a caller that does not own the import claim: the live status when one is readable,
// else a synthetic 0 % IMPORTING (the winner has claimed but not written its marker yet). Never a
// stale FAILED marker, which a rival attempt is about to overwrite.
function importingReply(id: string, current?: CatalogItemStatus): CatalogItemStatus {
  return current?.state === CatalogItemState.IMPORTING
    ? current
    : { id, state: CatalogItemState.IMPORTING, percentComplete: 0 };
}

function imageDigest(image: string): string | undefined {
  return image.match(/@sha256:([a-fA-F0-9]{64})$/)?.[1]?.toLowerCase();
}

export interface ModuleStoreLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ModuleNotifier {
  createNotification(params: {
    title: string;
    description?: string;
    variant: 'success' | 'warning' | 'danger' | 'info';
    source?: { type: 'model' | 'worker' | 'system'; name?: string };
  }): Promise<unknown>;
}

// Manages the shared module store (SARDEENZ_MODULES_DIR): lists imported SIFs for imported-state,
// runs imports via a pluggable SifImporter (async, event-emitting), and uninstalls SIFs.
export class ModuleStoreService {
  // Per-id transient states (IMPORTING / FAILED) shared through Redis so every replica answers the
  // same view. IMPORTED / NOT_IMPORTED are derived from the (shared) filesystem.
  // The status key is display data: IMPORTING carries a short TTL renewed by the importer's
  // heartbeat and on every progress write, FAILED has no TTL and persists until a re-import or an
  // uninstall. Single-flight across replicas is owned by a separate claim key, so a caller can never
  // launch an importer it does not hold the claim for.
  private readonly importKeyPrefix: string;
  private readonly importKeyPattern: string;
  private readonly claimKeyPrefix: string;
  // Same-process single-flight: a request that finds the id here answers from Redis only. Racing
  // calls in this process still settle on the claim key below (SET NX), so neither guard is load
  // bearing on its own.
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly modulesDir: string,
    private readonly importer: SifImporter,
    private readonly emit: (event: ClusterEvent) => void,
    private readonly logger: ModuleStoreLogger,
    private readonly notifier?: ModuleNotifier,
  ) {
    this.importKeyPrefix = redisKey(keyPrefix, 'catalog', 'import');
    this.importKeyPattern = `${this.importKeyPrefix}:*`;
    this.claimKeyPrefix = redisKey(keyPrefix, 'catalog', 'import-claim');
  }

  get importerKind(): string {
    return this.importer.kind;
  }

  // SIF filename stems present on the store (e.g. "vllm-0.21"). Missing dir → empty set.
  async listImportedStems(): Promise<Set<string>> {
    try {
      const files = await readdir(this.modulesDir);
      return new Set(
        files.filter((f) => f.endsWith('.sif') && !f.startsWith('.')).map((f) => f.slice(0, -4)),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
      this.logger.error(
        { dir: this.modulesDir, err: err instanceof Error ? err.message : String(err) },
        'Failed to list module store',
      );
      return new Set();
    }
  }

  // Return every imported SIF with its recorded provenance (image digest + schema-v2 shim source).
  // Existing SIFs from before provenance tracking have no usable sidecar, which is deliberately
  // treated as needing a re-import: without provenance metadata we cannot prove that the installed
  // bytes are current. A schemaVersion-1 sidecar is read as digest-only (shim source unknown); the
  // sidecar's schemaVersion is unrelated to the OCI image-manifest schemaVersion.
  async listImportedModules(): Promise<ImportedModules> {
    const stems = await this.listImportedStems();
    const modules: ImportedModules = new Map();
    await Promise.all(
      [...stems].map(async (stem) => {
        try {
          const raw = await readFile(join(this.modulesDir, `${stem}.sif.metadata.json`), 'utf8');
          const metadata = JSON.parse(raw) as Partial<ImportedModuleMetadata>;
          const digest =
            typeof metadata.imageDigest === 'string' &&
            DIGEST_RE.test(metadata.imageDigest.toLowerCase())
              ? metadata.imageDigest.toLowerCase()
              : undefined;
          const shimSource =
            metadata.schemaVersion === 2 &&
            typeof metadata.shimSource === 'string' &&
            SHIM_SOURCE_RE.test(metadata.shimSource)
              ? metadata.shimSource
              : undefined;
          if (digest === undefined && shimSource === undefined) {
            modules.set(stem, undefined);
            return;
          }
          const provenance: ImportedModuleProvenance = {};
          if (digest !== undefined) provenance.imageDigest = digest;
          if (shimSource !== undefined) provenance.shimSource = shimSource;
          modules.set(stem, provenance);
        } catch {
          modules.set(stem, undefined);
        }
      }),
    );
    return modules;
  }

  // Remove leftover import temp files (e.g. from a crash mid-import). Best-effort; call at startup.
  async sweepTempFiles(): Promise<void> {
    try {
      const files = await readdir(this.modulesDir);
      await Promise.all(
        files
          .filter(
            (f) =>
              f.startsWith('.') &&
              (f.includes('.sif.tmp.') || f.includes('.sif.metadata.json.tmp.')),
          )
          .map((f) => unlink(join(this.modulesDir, f)).catch(() => {})),
      );
    } catch {
      // Missing dir or unreadable — nothing to sweep.
    }
  }

  // Emit a catalog-refreshed event so other dashboard sessions re-fetch the merged view.
  notifyCatalogRefreshed(): void {
    this.emit({
      type: ClusterEventType.CATALOG_REFRESHED,
      timestamp: new Date().toISOString(),
      message: 'Runner catalog refreshed',
    });
  }

  // Every replica's copy of the transient states: SCAN the per-id keys, then GET each.
  // A Redis error propagates — GET /catalog must fail loudly, never read as "nothing importing".
  // The pattern's trailing ':' keeps the claim keys (`{prefix}:catalog:import-claim:<id>`) out of
  // the scan: only status keys are display data.
  // An IMPORTING marker with no live claim is crash residue — every write that keeps one alive is
  // guarded by the claim — so it is ignored and the view falls back to the fs. FAILED is shown
  // regardless, because a finished failure has already released its claim.
  async getAllTransient(): Promise<Map<string, CatalogItemStatus>> {
    const out = new Map<string, CatalogItemStatus>();
    for (const key of await this.scanKeys(this.importKeyPattern)) {
      const status = await this.readTransient(key);
      if (!status) continue;
      if (
        status.state === CatalogItemState.IMPORTING &&
        (await this.redis.get(this.claimKey(status.id))) === null
      ) {
        continue;
      }
      out.set(status.id, status);
    }
    return out;
  }

  private importKey(id: string): string {
    return `${this.importKeyPrefix}:${id}`;
  }

  private claimKey(id: string): string {
    return `${this.claimKeyPrefix}:${id}`;
  }

  private async readTransient(key: string): Promise<CatalogItemStatus | undefined> {
    const raw = await this.redis.get(key);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const status = parsed as Partial<CatalogItemStatus> | null;
      if (status && typeof status === 'object' && typeof status.id === 'string' && status.state) {
        return status as CatalogItemStatus;
      }
    } catch {
      /* fall through */
    }
    this.logger.warn({ key }, 'Ignoring malformed catalog import state');
    return undefined;
  }

  // Fire-and-forget progress persistence: ImportOptions.onProgress is synchronous. The script checks
  // the claim and writes the marker in one step, so only the current holder can write display state.
  // Writes are queued in call order on the one ioredis connection, so a later awaited write cannot
  // overtake them.
  private writeProgress(lease: ImportLease, status: CatalogItemStatus): void {
    const write = this.redis.eval(
      CATALOG_IMPORT_SCRIPTS.progress,
      2,
      this.claimKey(lease.id),
      this.importKey(lease.id),
      lease.token,
      JSON.stringify(status),
      IMPORT_CLAIM_TTL_MS,
    );
    write.catch((err: unknown) => {
      this.logger.warn(
        { id: status.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to persist catalog import state',
      );
    });
  }

  private async scanKeys(pattern: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      keys.push(...batch);
    } while (cursor !== '0');
    return keys;
  }

  // Start an async import; returns the immediate status. Single-flight: a request that does not own
  // the per-entry claim reports the in-flight status and never launches a second importer.
  async startImport(entry: CatalogEntry): Promise<CatalogItemStatus> {
    const key = this.importKey(entry.id);
    // Same-process guard first: concurrent POSTs on one replica never race on Redis at all.
    if (this.inFlight.has(entry.id)) {
      return importingReply(entry.id, await this.readTransient(key));
    }

    // The claim owns single-flight; the status key is display data. A stale IMPORTING marker is not
    // proof of a live import (readers ignore one without a claim) and a stale FAILED marker is
    // overwritten by the winner — never deleted first, because a DEL racing another caller's claim
    // is exactly what used to let two importers launch.
    const token = randomUUID();
    const claimKey = this.claimKey(entry.id);
    const claimed = await this.redis.set(claimKey, token, 'PX', IMPORT_CLAIM_TTL_MS, 'NX');
    if (claimed === null) {
      // Another holder owns this import: report its status, never launch. No code path deletes
      // another holder's claim.
      return importingReply(entry.id, await this.readTransient(key));
    }
    this.inFlight.add(entry.id);
    const lease: ImportLease = { id: entry.id, token, claimLost: false, heartbeat: null };

    const status: CatalogItemStatus = {
      id: entry.id,
      state: CatalogItemState.IMPORTING,
      percentComplete: 0,
    };
    this.writeProgress(lease, status);
    this.publish(
      ClusterEventType.CATALOG_IMPORT_STARTED,
      entry,
      status,
      `Importing ${entry.title}`,
    );
    void this.runImport(entry, lease);
    return status;
  }

  // Progress is display data written with a fresh TTL, atomically with the ownership check: a zombie
  // that has not yet noticed it lost the claim cannot overwrite a successor's marker.
  private recordProgress(entry: CatalogEntry, lease: ImportLease, percentComplete: number): void {
    if (lease.claimLost) return;
    const status: CatalogItemStatus = {
      id: entry.id,
      state: CatalogItemState.IMPORTING,
      percentComplete,
    };
    this.writeProgress(lease, status);
    this.publish(ClusterEventType.CATALOG_IMPORT_PROGRESS, entry, status);
  }

  // Renews the marker and the claim for as long as the importer is alive, independent of progress
  // events (see the TTL constants). Unref'd so a pending import never keeps the process alive.
  private startHeartbeat(lease: ImportLease): ReturnType<typeof setInterval> {
    const timer = setInterval(() => {
      void this.renewLease(lease);
    }, IMPORT_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    return timer;
  }

  private stopHeartbeat(lease: ImportLease): void {
    if (lease.heartbeat) {
      clearInterval(lease.heartbeat);
      lease.heartbeat = null;
    }
  }

  private async renewLease(lease: ImportLease): Promise<void> {
    try {
      // One script compares the owner token and extends the claim, and extends the marker only while
      // it still reads IMPORTING: a renewal can never put a TTL on a FAILED marker, and one that runs
      // after a takeover only ever gets a zero back.
      const renewed = Number(
        await this.redis.eval(
          CATALOG_IMPORT_SCRIPTS.renew,
          2,
          this.claimKey(lease.id),
          this.importKey(lease.id),
          lease.token,
          IMPORT_CLAIM_TTL_MS,
        ),
      );
      if (renewed === 0) {
        lease.claimLost = true;
        this.stopHeartbeat(lease);
        this.logger.warn({ id: lease.id }, 'Catalog import claim lost; stopping lease renewals');
      }
    } catch (err) {
      // A Redis fault is not proof the claim is gone: keep importing and retry on the next tick.
      this.logger.warn(
        { id: lease.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to renew catalog import lease',
      );
    }
  }

  // Release is a no-op when the claim was revoked or taken over: a stale releaser never deletes a
  // successor's claim or marker.
  private async releaseClaim(lease: ImportLease): Promise<void> {
    try {
      await this.redis.eval(
        CATALOG_IMPORT_SCRIPTS.release,
        2,
        this.claimKey(lease.id),
        this.importKey(lease.id),
        lease.token,
      );
    } catch (err) {
      this.logger.warn(
        { id: lease.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to release catalog import claim',
      );
    }
  }

  private async ownsClaim(lease: ImportLease): Promise<boolean> {
    try {
      return (await this.redis.get(this.claimKey(lease.id))) === lease.token;
    } catch (err) {
      // Fail closed: without proof of ownership this importer must not publish over another owner.
      this.logger.warn(
        { id: lease.id, err: err instanceof Error ? err.message : String(err) },
        'Failed to verify catalog import ownership',
      );
      return false;
    }
  }

  // Runs one import under `lease`, whose claim the caller acquired. Whatever the outcome, this
  // method stops the heartbeat, drops the in-flight slot and releases the claim in `finally`.
  private async runImport(entry: CatalogEntry, lease: ImportLease): Promise<void> {
    lease.heartbeat = this.startHeartbeat(lease);
    await mkdir(this.modulesDir, { recursive: true }).catch(() => {});
    const destPath = join(this.modulesDir, `${entry.sifName}.sif`);
    const tmpPath = join(this.modulesDir, `.${entry.sifName}.sif.tmp.${process.pid}.${Date.now()}`);
    const metadataPath = join(this.modulesDir, `${entry.sifName}.sif.metadata.json`);
    const metadataTmpPath = join(
      this.modulesDir,
      `.${entry.sifName}.sif.metadata.json.tmp.${process.pid}.${Date.now()}`,
    );
    try {
      const digest = imageDigest(entry.image);
      if (!digest) throw new Error(`Catalog image has no digest: ${entry.image}`);
      await this.importer.import(entry, {
        tmpPath,
        onProgress: (percentComplete) => this.recordProgress(entry, lease, percentComplete),
      });
      const metadata: ImportedModuleMetadata = {
        schemaVersion: 2,
        image: entry.image,
        imageDigest: digest,
        importedAt: new Date().toISOString(),
        ...(entry.shimSource !== undefined ? { shimSource: entry.shimSource } : {}),
      };
      await writeFile(metadataTmpPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o644 });
      // World-readable (workers read under an arbitrary UID), then atomic publish.
      await chmod(tmpPath, 0o644).catch(() => {});
      // Re-verify ownership before publishing: a claim that lapsed and was taken over must never let
      // this importer rename its file over the new owner's.
      if (!(await this.ownsClaim(lease))) {
        lease.claimLost = true;
        await unlink(tmpPath).catch(() => {});
        await unlink(metadataTmpPath).catch(() => {});
        this.logger.warn(
          { id: entry.id },
          'Discarded a finished catalog import: its claim was taken over',
        );
        return;
      }
      await rename(tmpPath, destPath);
      await rename(metadataTmpPath, metadataPath);
      // Re-check ownership after publishing too: an operator uninstall can revoke the claim while the
      // renames run, and this importer must not restore a module that was just removed. Rolling the
      // just-published files back is safe because a new owner cannot have published in this window;
      // a new import started after the revocation legitimately installs the module again.
      if (!(await this.ownsClaim(lease))) {
        lease.claimLost = true;
        await unlink(destPath).catch(() => {});
        await unlink(metadataPath).catch(() => {});
        this.logger.warn(
          { id: entry.id },
          'Discarded a finished catalog import: its claim was revoked after publishing',
        );
        return;
      }
      // Stop the heartbeat before the terminal release: nothing is being renewed after this point.
      this.stopHeartbeat(lease);
      // The SIF is renamed into place, so every replica now derives IMPORTED from the fs. The marker
      // and the claim go together, and only while this importer still owns the claim: a stale holder
      // must never clear a successor's state.
      // A failed release must not report a successful import as failed: the marker's TTL bounds it.
      let stillOwner = true;
      try {
        stillOwner =
          Number(
            await this.redis.eval(
              CATALOG_IMPORT_SCRIPTS.release,
              2,
              this.claimKey(entry.id),
              this.importKey(entry.id),
              lease.token,
            ),
          ) === 1;
      } catch (err) {
        this.logger.error(
          { id: entry.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to clear catalog import state',
        );
      }
      if (!stillOwner) {
        // The claim was revoked in the last instant before the release: uninstall owns the outcome and
        // already unlinked the files, so announce nothing.
        this.logger.warn(
          { id: entry.id },
          'Catalog import claim lost before completion; not announcing the import',
        );
        return;
      }
      this.publish(
        ClusterEventType.CATALOG_IMPORT_COMPLETED,
        entry,
        { id: entry.id, state: CatalogItemState.IMPORTED },
        `${entry.title} imported`,
      );
      this.notifier
        ?.createNotification({
          title: 'Runner imported',
          description: `${entry.title} is ready to use`,
          variant: 'success',
          source: { type: 'system' },
        })
        .catch(() => {});
    } catch (err) {
      // Stop the heartbeat before the terminal FAILED write: the marker is deliberately non-expiring.
      this.stopHeartbeat(lease);
      await unlink(tmpPath).catch(() => {});
      await unlink(metadataTmpPath).catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      const s: CatalogItemStatus = { id: entry.id, state: CatalogItemState.FAILED, error: message };
      // One script writes FAILED (no TTL) and releases the claim, only while this importer still owns
      // it: a revoked or expired importer cannot overwrite a successor's marker, and its rejection is
      // not announced as a failure of the successor's import either.
      let recorded: number | undefined;
      try {
        recorded = Number(
          await this.redis.eval(
            CATALOG_IMPORT_SCRIPTS.fail,
            2,
            this.claimKey(entry.id),
            this.importKey(entry.id),
            lease.token,
            JSON.stringify(s),
          ),
        );
      } catch (writeErr) {
        this.logger.error(
          { id: entry.id, err: writeErr instanceof Error ? writeErr.message : String(writeErr) },
          'Failed to persist catalog import failure',
        );
      }
      if (recorded !== 1) {
        if (recorded === 0) {
          this.logger.warn(
            { id: entry.id, err: message },
            'Discarded a failed catalog import after losing its claim',
          );
        }
        return;
      }
      this.publish(
        ClusterEventType.CATALOG_IMPORT_FAILED,
        entry,
        s,
        `Import of ${entry.title} failed`,
      );
      this.notifier
        ?.createNotification({
          title: 'Runner import failed',
          description: `${entry.title}: ${message}`,
          variant: 'danger',
          source: { type: 'system' },
        })
        .catch(() => {});
      this.logger.error({ id: entry.id, err: message }, 'SIF import failed');
    } finally {
      this.stopHeartbeat(lease);
      this.inFlight.delete(entry.id);
      await this.releaseClaim(lease);
    }
  }

  // Delete an imported SIF. Returns false if it wasn't present. In-use guarding is the caller's job.
  async uninstall(entry: CatalogEntry): Promise<boolean> {
    const destPath = join(this.modulesDir, `${entry.sifName}.sif`);
    const metadataPath = join(this.modulesDir, `${entry.sifName}.sif.metadata.json`);
    try {
      await access(destPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    // Uninstall deliberately revokes an in-flight import (an operator cancellation), before the files
    // go away: a still-running importer then fails its next ownership check and discards its result,
    // so it can never rename a SIF back into place after the module was removed.
    await this.revokeImport(entry.id);
    await unlink(destPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    await unlink(metadataPath).catch(() => {});
    this.publish(
      ClusterEventType.CATALOG_MODULE_REMOVED,
      entry,
      { id: entry.id, state: CatalogItemState.NOT_IMPORTED },
      `${entry.title} uninstalled`,
    );
    return true;
  }

  // Revoke whatever import is running for the id: the owner is read first and the revoke compares
  // against it in one script, so a successor that claimed in between keeps its claim and status.
  private async revokeImport(id: string): Promise<void> {
    const claimKey = this.claimKey(id);
    const owner = await this.redis.get(claimKey);
    await this.redis.eval(
      CATALOG_IMPORT_SCRIPTS.revoke,
      2,
      claimKey,
      this.importKey(id),
      owner ?? '',
    );
  }

  private publish(
    type: ClusterEventType,
    entry: CatalogEntry,
    status: CatalogItemStatus,
    message?: string,
  ): void {
    this.emit({
      type,
      timestamp: new Date().toISOString(),
      message,
      data: {
        id: entry.id,
        sifName: entry.sifName,
        state: status.state,
        percentComplete: status.percentComplete,
        error: status.error,
      },
    });
  }
}
