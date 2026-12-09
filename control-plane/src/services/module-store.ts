import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { ClusterEventType, CatalogItemState, type ControlPlaneComponents } from '@sardeenz/types';
import type { CatalogEntry } from './catalog-service.js';
import type { SifImporter } from './sif-importer.js';
import { redisKey, type Redis } from '../clients/redis.js';
import { ControlPlaneError } from '../errors.js';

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

// Imports are owned by the leader process: its in-flight map is the single-flight authority and the
// uninstall-during-import guard. The shared status key `{prefix}:catalog:import:<sifName>` (the
// destination SIF path, not the catalog id — the path is the import resource, and a refresh can
// remap an id to another path) is a display mirror every replica reads, so the Runner Catalog page
// cannot flip between replicas. An IMPORTING marker lives 5 minutes, refreshed on every progress
// write and once a minute by a best-effort heartbeat while this process still owns the import and
// still leads. Progress events alone are not enough: a slow layer pull, or the 80 % → 100 % SIF
// signature-verification step, can run for many minutes without emitting one. When the importer dies
// or is demoted the heartbeat stops, the marker expires, and the view falls back to the (shared)
// filesystem instead of showing a phantom import forever. FAILED has no TTL and persists until a
// re-import or an uninstall.
const IMPORT_MIRROR_TTL_MS = 300_000;
const IMPORT_HEARTBEAT_INTERVAL_MS = 60_000;

// One in-flight import, owned by this process. `status` is what a duplicate request reports;
// `heartbeat` refreshes the display mirror while the import exists here and this process leads.
// `sifName` is the physical path pair the import will publish — the map is keyed by it, because a
// refreshed catalog can map a new catalog id to the same SIF stem, and two importers must never
// rename over one destination. `id` is the originating catalog entry, carried in the status and the
// events only; the shared mirror is keyed by `sifName` too, so a remapped id can never clear or
// steal another path's status.
interface InFlightImport {
  readonly id: string;
  readonly sifName: string;
  status: CatalogItemStatus;
  heartbeat: NodeJS.Timeout | null;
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
  // Per-path transient states (IMPORTING / FAILED) shared through Redis so every replica answers
  // the same view. IMPORTED / NOT_IMPORTED are derived from the (shared) filesystem.
  // The status key is display data: IMPORTING carries a short TTL refreshed by the importer's
  // heartbeat and on every progress write, FAILED has no TTL and persists until a re-import or an
  // uninstall. Imports themselves are owned by this process: only the leader launches them, so this
  // map is the single-flight authority and the uninstall-during-import guard.
  private readonly importKeyPrefix: string;
  private readonly importKeyPattern: string;
  /** sifName → the import currently publishing that destination (single-flight per path). */
  private readonly inFlight = new Map<string, InFlightImport>();
  /** sifNames whose uninstall is running in this process; import and removal mutually exclude. */
  private readonly deleting = new Set<string>();

  constructor(
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly modulesDir: string,
    private readonly importer: SifImporter,
    private readonly emit: (event: ClusterEvent) => void,
    private readonly logger: ModuleStoreLogger,
    private readonly isLeader: () => boolean,
    private readonly notifier?: ModuleNotifier,
  ) {
    this.importKeyPrefix = redisKey(keyPrefix, 'catalog', 'import');
    this.importKeyPattern = `${this.importKeyPrefix}:*`;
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

  // Every replica's copy of the transient states, keyed by the destination SIF stem (`sifName`):
  // the import resource is the path, so an id a refresh remapped cannot orphan or steal a status.
  // SCAN the per-path mirror keys, then GET each. A Redis error propagates — GET /catalog must fail
  // loudly, never read as "nothing importing". The mirror is display data: an IMPORTING marker
  // belongs to whichever process is importing (only the leader does), so every replica shows it
  // as-is; when that process dies or is demoted the marker's TTL expires and the view returns to the
  // fs. FAILED has no TTL and is shown until a re-import or an uninstall deletes it. The view
  // rebinds each status to the id of the entry that currently owns that path.
  async getAllTransient(): Promise<Map<string, CatalogItemStatus>> {
    const out = new Map<string, CatalogItemStatus>();
    const prefix = `${this.importKeyPrefix}:`;
    for (const key of await this.scanKeys(this.importKeyPattern)) {
      const status = await this.readTransient(key);
      // The SCAN pattern guarantees the prefix, so the remainder is the destination SIF stem.
      if (status) out.set(key.slice(prefix.length), status);
    }
    return out;
  }

  private importKey(sifName: string): string {
    return `${this.importKeyPrefix}:${sifName}`;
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

  // The status key is a display mirror, never an ownership token: a fault here is logged and the
  // import continues (the TTL bounds a stale marker), unlike a failed read in getAllTransient.
  private persistImporting(sifName: string, status: CatalogItemStatus): Promise<void> {
    return this.writeMirror(this.importKey(sifName), JSON.stringify(status), IMPORT_MIRROR_TTL_MS);
  }

  // FAILED is terminal and deliberately written without a TTL: it persists until a re-import or an
  // uninstall clears it.
  private persistFailed(sifName: string, status: CatalogItemStatus): Promise<void> {
    return this.writeMirror(this.importKey(sifName), JSON.stringify(status));
  }

  private async clearMirror(sifName: string): Promise<void> {
    try {
      await this.redis.del(this.importKey(sifName));
    } catch (err) {
      this.logger.warn(
        { sifName, err: err instanceof Error ? err.message : String(err) },
        'Failed to clear catalog import state',
      );
    }
  }

  private writeMirror(key: string, value: string, ttlMs?: number): Promise<void> {
    const write =
      ttlMs === undefined ? this.redis.set(key, value) : this.redis.set(key, value, 'PX', ttlMs);
    return write
      .then(() => undefined)
      .catch((err: unknown) => {
        this.logger.warn(
          { key, err: err instanceof Error ? err.message : String(err) },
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

  // Start an async import; returns the immediate status. Single-flight is this process's in-flight
  // map, **keyed by the destination SIF path** (`sifName`) rather than by catalog id: a refresh can
  // map a new id to the same SIF stem while the old one still imports, and two importers renaming
  // over one destination would publish one entry's bytes under the other's provenance.
  //
  // Only the leader may launch an import. The route gates it, and this entry check closes the gap
  // between the route's admission and this call. Admission — leader check, single-flight answer,
  // uninstall guard, reservation and the initial mirror write — is ONE SYNCHRONOUS BLOCK, so no
  // other request can interleave with it; `runImport` then awaits the module-directory `mkdir` and
  // re-checks leadership across that await and again immediately before the pull, so a request
  // admitted while leading never starts a pull after a demotion (the importer itself is guarded
  // from then on). A demoted replica throws `NOT_LEADER` before any dispatch, mutation or mirror
  // write.
  //
  // A request for a path already importing under the same id returns that import's status (a
  // duplicate Import reports the running import); a different id resolving to the same path
  // returns a synthetic IMPORTING with the live percentage and launches nothing. While an uninstall
  // of that path runs, the answer is `409 MODULE_IN_USE` — the two never interleave inside this
  // process.
  startImport(entry: CatalogEntry): CatalogItemStatus {
    if (!this.isLeader()) throw ControlPlaneError.notLeader();

    // Single-flight is looked up by destination path only: the id is payload, never a key, so a
    // refreshed catalog that maps one id to two paths imports both, and a remapped id neither
    // answers for nor blocks another path's import.
    const running = this.inFlight.get(entry.sifName);
    if (running) {
      if (running.id === entry.id) return running.status;
      return {
        id: entry.id,
        state: CatalogItemState.IMPORTING,
        percentComplete: running.status.percentComplete,
      };
    }
    if (this.deleting.has(entry.sifName)) {
      throw ControlPlaneError.moduleUninstallInProgress(entry.id, 'import');
    }

    // Recorded synchronously before anything is awaited or written: a concurrent call in this
    // process sees it and answers from it instead of starting a second importer. The entry stays
    // until the terminal mirror write settles (see runImport), so a retry during that write still
    // sees the import instead of racing a second importer onto the same path.
    const record: InFlightImport = {
      id: entry.id,
      sifName: entry.sifName,
      status: { id: entry.id, state: CatalogItemState.IMPORTING, percentComplete: 0 },
      heartbeat: null,
    };
    this.inFlight.set(entry.sifName, record);
    this.publish(
      ClusterEventType.CATALOG_IMPORT_STARTED,
      entry,
      record.status,
      `Importing ${entry.title}`,
    );
    // Fire-and-forget display data: a failed write is logged inside writeMirror and the TTL bounds
    // a lost marker, so the launch never waits on Redis. Issued before the dispatch so this
    // process's shared connection orders the 0 % marker ahead of the importer's first progress.
    void this.persistImporting(entry.sifName, record.status);
    void this.runImport(entry, record);
    return record.status;
  }

  // Progress is display data: it updates the local status (what a duplicate request reports) and the
  // shared mirror, and nothing gates on it. A demoted leader writes neither the mirror nor the event
  // — the import aborts at the publish check and its successor owns the view.
  private recordProgress(
    entry: CatalogEntry,
    record: InFlightImport,
    percentComplete: number,
  ): void {
    const status: CatalogItemStatus = {
      id: entry.id,
      state: CatalogItemState.IMPORTING,
      percentComplete,
    };
    record.status = status;
    if (!this.isLeader()) return;
    void this.persistImporting(record.sifName, status);
    this.publish(ClusterEventType.CATALOG_IMPORT_PROGRESS, entry, status);
  }

  // Refreshes the display mirror once a minute for as long as this process owns the import and still
  // leads, independent of progress events (see the TTL constants). Unref'd so a pending import never
  // keeps the process alive.
  private startHeartbeat(record: InFlightImport): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (record.status.state !== CatalogItemState.IMPORTING) return;
      if (this.inFlight.get(record.sifName) !== record || !this.isLeader()) return;
      void this.persistImporting(record.sifName, record.status);
    }, IMPORT_HEARTBEAT_INTERVAL_MS);
    timer.unref();
    return timer;
  }

  private stopHeartbeat(record: InFlightImport): void {
    if (record.heartbeat) {
      clearInterval(record.heartbeat);
      record.heartbeat = null;
    }
  }

  // Drop this import's local entry, but only if it is still the path's own record: a successor can
  // only be inserted once this entry is gone, and the identity check keeps a late `finally` from
  // erasing one. Called synchronously after the terminal mirror write has settled, never before it
  // (a retry during that write must still see the import).
  private releaseImport(record: InFlightImport): void {
    if (this.inFlight.get(record.sifName) === record) this.inFlight.delete(record.sifName);
  }

  // A demoted process stops mutating at the nearest check: it publishes nothing, writes nothing and
  // announces nothing, and its own temp files stay for the startup sweep (deleting them is a
  // mutation too).
  private discardDemoted(entry: CatalogEntry): void {
    this.logger.warn({ id: entry.id }, 'Discarded a catalog import: no longer the leader');
  }

  // Aborts the import before dispatch when a demotion is observed: the identity-checked reservation
  // is removed, the heartbeat stops, and no filesystem or mirror work follows (the admission's 0 %
  // marker is left to its TTL, like every other demoted-process marker).
  private abandonIfDemoted(entry: CatalogEntry, record: InFlightImport): boolean {
    if (this.isLeader()) return false;
    this.stopHeartbeat(record);
    this.releaseImport(record);
    this.discardDemoted(entry);
    return true;
  }

  // Runs one import for `record`. Whatever the outcome, this method stops the heartbeat and drops
  // the local entry in `finally`.
  private async runImport(entry: CatalogEntry, record: InFlightImport): Promise<void> {
    record.heartbeat = this.startHeartbeat(record);
    await mkdir(this.modulesDir, { recursive: true }).catch(() => {});
    // The mkdir awaited, so a demotion can be observed before the importer is dispatched. Nothing
    // has been written yet; a demoted process must not start a pull whose bytes only the sweep
    // could ever remove. The second check below re-tests leadership in the same synchronous block
    // as the dispatch, keeping this invariant if anything awaits between them later.
    if (this.abandonIfDemoted(entry, record)) return;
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
      // Same synchronous block as the launch: a demotion seen here aborts before any temp bytes.
      if (this.abandonIfDemoted(entry, record)) return;
      await this.importer.import(entry, {
        tmpPath,
        onProgress: (percentComplete) => this.recordProgress(entry, record, percentComplete),
      });
      // Everything from here mutates the shared store or the mirror, so every call is preceded by a
      // live leadership check in the same synchronous block. A demoted replica stops at the check —
      // no metadata write, no rename, no mirror write, no event — and leaves its own temp files to
      // the startup sweep, because deleting them would itself be a mutation.
      if (!this.isLeader()) {
        this.discardDemoted(entry);
        return;
      }
      const metadata: ImportedModuleMetadata = {
        schemaVersion: 2,
        image: entry.image,
        imageDigest: digest,
        importedAt: new Date().toISOString(),
        ...(entry.shimSource !== undefined ? { shimSource: entry.shimSource } : {}),
      };
      await writeFile(metadataTmpPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o644 });
      if (!this.isLeader()) {
        this.discardDemoted(entry);
        return;
      }
      // World-readable (workers read under an arbitrary UID), then atomic publish.
      await chmod(tmpPath, 0o644).catch(() => {});
      // Only the leader publishes: leadership may have moved to another replica while the importer
      // ran, and a demoted process must not rename its files over the new leader's. Residual: a
      // demotion inside this check→rename window can still publish the same digest-pinned artifact
      // (the process is being stopped anyway).
      if (!this.isLeader()) {
        this.discardDemoted(entry);
        return;
      }
      await rename(tmpPath, destPath);
      // The destination now holds this import's bytes. A demotion during the rename's await must
      // not rename the sidecar over the new leader's either; there is no safe cleanup (the path may
      // be a successor's now), so fail loudly in this process's log and leave it to the sweep.
      if (!this.isLeader()) throw new Error('Lost leadership while publishing the catalog import');
      try {
        await rename(metadataTmpPath, metadataPath);
      } catch (err) {
        // The SIF is already in place: remove it so a half-published module never reads as fully
        // replaced. Only while this process still leads — a demoted process may be looking at a
        // successor's publish on the same paths.
        if (this.isLeader()) await unlink(destPath).catch(() => {});
        throw err;
      }
      // The SIF is in place, so every replica derives IMPORTED from the shared fs. Terminal: stop
      // the heartbeat, then clear the mirror only while this record still owns the path and this
      // process still leads. The identity check and the DEL are one synchronous block, so on the
      // shared connection the DEL is ordered before any successor import's SET; the entry stays in
      // the map until the DEL settles, so a retry during the write still sees this import.
      this.stopHeartbeat(record);
      const ownsPath = this.inFlight.get(record.sifName) === record;
      const clearsMirror = ownsPath && this.isLeader();
      if (clearsMirror) await this.clearMirror(entry.sifName);
      this.releaseImport(record);
      // A demotion during the DEL's await suppresses the announcement: the completion is published
      // only while the live verdict still passes, not on a stale pre-await boolean.
      if (clearsMirror && this.isLeader()) {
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
      }
    } catch (err) {
      // Same rule as the publish path: a demoted process cleans nothing up (its temp files go with
      // the startup sweep) and announces nothing.
      if (this.isLeader()) await unlink(tmpPath).catch(() => {});
      if (this.isLeader()) await unlink(metadataTmpPath).catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      const status: CatalogItemStatus = {
        id: entry.id,
        state: CatalogItemState.FAILED,
        error: message,
      };
      record.status = status;
      // Terminal: a demoted process writes no catalog state — its FAILED must not overwrite the new
      // leader's IMPORTING marker (or mask a module it already installed). Stop the heartbeat before
      // the deliberately non-expiring write, and issue the write in the same synchronous block as
      // the identity check; the entry stays until it settles so a retry still sees this import.
      this.stopHeartbeat(record);
      const ownsPath = this.inFlight.get(record.sifName) === record;
      const writesFailure = ownsPath && this.isLeader();
      if (writesFailure) await this.persistFailed(entry.sifName, status);
      this.releaseImport(record);
      // A demotion during the FAILED write's await withholds the event and the notification: those
      // are emitted only if the live verdict still passes, not on the pre-await boolean.
      if (writesFailure && this.isLeader()) {
        this.publish(
          ClusterEventType.CATALOG_IMPORT_FAILED,
          entry,
          status,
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
      }
      this.logger.error({ id: entry.id, err: message }, 'SIF import failed');
    } finally {
      this.stopHeartbeat(record);
      this.releaseImport(record);
    }
  }

  // Delete an imported SIF. Returns false if it wasn't present. In-use guarding is the caller's job.
  //
  // A demotion since the route's admission check means this process must neither dispatch nor
  // delete, so the live verdict is re-checked here at entry (the route's awaits can span a
  // handoff) and again immediately before every mutation — each unlink, the mirror DEL and the
  // terminal event — because the preceding awaits can span a handoff too. A demoted removal throws
  // `NOT_LEADER` at that check instead of deleting, writing or announcing anything.
  //
  // Within this process, removal and import mutually exclude on the physical SIF path: the
  // `deleting` set is inserted synchronously before the first await and removed in `finally`, and
  // `startImport` answers `409 MODULE_IN_USE` while the path is deleting — while an import is in
  // flight, this method answers the same, so an uninstall never cancels or interleaves with the
  // publish (and no two removals interleave either). Removing the module also clears the display
  // mirror **of its own path** (`sifName`, never a catalog id), so a stale `FAILED` cannot outlive
  // the files and an id a refresh remapped to a new SIF cannot have a newer import's status
  // cleared.
  async uninstall(entry: CatalogEntry): Promise<boolean> {
    if (!this.isLeader()) throw ControlPlaneError.notLeader();

    const { sifName } = entry;
    if (this.inFlight.has(sifName)) throw ControlPlaneError.moduleImportInProgress(entry.id);
    if (this.deleting.has(sifName)) {
      throw ControlPlaneError.moduleUninstallInProgress(entry.id, 'uninstall');
    }
    // Reserved before the first await: a concurrent import or removal of this path sees it and
    // answers 409 instead of mutating the same files.
    this.deleting.add(sifName);
    try {
      const destPath = join(this.modulesDir, `${sifName}.sif`);
      const metadataPath = join(this.modulesDir, `${sifName}.sif.metadata.json`);
      const present = await access(destPath).then(
        () => true,
        (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return false;
          throw err;
        },
      );
      // The probe awaited: a demotion during it must not delete the files a successor installed.
      if (!this.isLeader()) throw ControlPlaneError.notLeader();
      if (present) {
        await unlink(destPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err;
        });
        if (!this.isLeader()) throw ControlPlaneError.notLeader();
        await unlink(metadataPath).catch(() => {});
      }
      if (!this.isLeader()) throw ControlPlaneError.notLeader();
      await this.clearMirror(sifName);
      if (!present) return false;
      // The mirror DEL awaited too: announce the removal only while the live verdict still passes.
      if (!this.isLeader()) throw ControlPlaneError.notLeader();
      this.publish(
        ClusterEventType.CATALOG_MODULE_REMOVED,
        entry,
        { id: entry.id, state: CatalogItemState.NOT_IMPORTED },
        `${entry.title} uninstalled`,
      );
      return true;
    } finally {
      this.deleting.delete(sifName);
    }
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
