import { mkdir, readdir, rename, unlink, chmod, readFile, writeFile } from 'node:fs/promises';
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

// An IMPORTING marker lives for 5 minutes, refreshed on every progress write. The ORAS importer
// emits progress at 1 %, 5 %, then one event per integer percent to 79 %, then 80 and 100, so the
// gap between writes is seconds: the TTL only elapses when the leader died mid-import, and the
// marker then self-expires so the view returns to fs-derived state instead of showing a phantom
// import forever. FAILED has no TTL and persists until a re-import or an uninstall.
const IMPORT_TRANSIENT_TTL_SECS = 300;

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
  // IMPORTING carries a short TTL, refreshed on every progress write: if the leader dies mid-import
  // its marker self-expires instead of showing a phantom import forever. FAILED has no TTL and
  // persists until a re-import or an uninstall.
  private readonly importKeyPrefix: string;
  private readonly importKeyPattern: string;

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
  async getAllTransient(): Promise<Map<string, CatalogItemStatus>> {
    const out = new Map<string, CatalogItemStatus>();
    for (const key of await this.scanKeys(this.importKeyPattern)) {
      const status = await this.readTransient(key);
      if (status) out.set(status.id, status);
    }
    return out;
  }

  private importKey(id: string): string {
    return `${this.importKeyPrefix}:${id}`;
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

  // Fire-and-forget progress persistence: ImportOptions.onProgress is synchronous. Writes are
  // queued in call order on the one ioredis connection, so a later awaited DEL cannot overtake them.
  private persistTransient(status: CatalogItemStatus, ttlSecs?: number): void {
    const key = this.importKey(status.id);
    const payload = JSON.stringify(status);
    const write =
      ttlSecs === undefined
        ? this.redis.set(key, payload)
        : this.redis.set(key, payload, 'EX', ttlSecs);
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

  // Start an async import; returns the immediate status. Idempotent while importing.
  async startImport(entry: CatalogEntry): Promise<CatalogItemStatus> {
    const key = this.importKey(entry.id);
    const existing = await this.readTransient(key);
    if (existing?.state === CatalogItemState.IMPORTING) return existing;
    // A FAILED (or unreadable) marker must be cleared or the NX claim below can never succeed.
    if (existing) await this.redis.del(key);

    const status: CatalogItemStatus = {
      id: entry.id,
      state: CatalogItemState.IMPORTING,
      percentComplete: 0,
    };
    // NX makes the claim atomic: two concurrent POSTs to the same leader launch one importer.
    const claimed = await this.redis.set(
      key,
      JSON.stringify(status),
      'EX',
      IMPORT_TRANSIENT_TTL_SECS,
      'NX',
    );
    if (claimed === null) {
      const current = await this.readTransient(key);
      if (current) return current;
    }
    this.publish(
      ClusterEventType.CATALOG_IMPORT_STARTED,
      entry,
      status,
      `Importing ${entry.title}`,
    );
    void this.runImport(entry);
    return status;
  }

  private async runImport(entry: CatalogEntry): Promise<void> {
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
        onProgress: (percentComplete) => {
          const s: CatalogItemStatus = {
            id: entry.id,
            state: CatalogItemState.IMPORTING,
            percentComplete,
          };
          this.persistTransient(s, IMPORT_TRANSIENT_TTL_SECS);
          this.publish(ClusterEventType.CATALOG_IMPORT_PROGRESS, entry, s);
        },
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
      await rename(tmpPath, destPath);
      await rename(metadataTmpPath, metadataPath);
      // The SIF is renamed into place, so every replica now derives IMPORTED from the fs.
      // A failed DEL must not report a successful import as failed: the marker's TTL bounds it.
      try {
        await this.redis.del(this.importKey(entry.id));
      } catch (err) {
        this.logger.error(
          { id: entry.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to clear catalog import state',
        );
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
      await unlink(tmpPath).catch(() => {});
      await unlink(metadataTmpPath).catch(() => {});
      const message = err instanceof Error ? err.message : String(err);
      const s: CatalogItemStatus = { id: entry.id, state: CatalogItemState.FAILED, error: message };
      try {
        await this.redis.set(this.importKey(entry.id), JSON.stringify(s));
      } catch (err) {
        this.logger.error(
          { id: entry.id, err: err instanceof Error ? err.message : String(err) },
          'Failed to persist catalog import failure',
        );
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
    }
  }

  // Delete an imported SIF. Returns false if it wasn't present. In-use guarding is the caller's job.
  async uninstall(entry: CatalogEntry): Promise<boolean> {
    const destPath = join(this.modulesDir, `${entry.sifName}.sif`);
    const metadataPath = join(this.modulesDir, `${entry.sifName}.sif.metadata.json`);
    try {
      await unlink(destPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    await unlink(metadataPath).catch(() => {});
    await this.redis.del(this.importKey(entry.id));
    this.publish(
      ClusterEventType.CATALOG_MODULE_REMOVED,
      entry,
      { id: entry.id, state: CatalogItemState.NOT_IMPORTED },
      `${entry.title} uninstalled`,
    );
    return true;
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
