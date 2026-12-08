// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterEventType, CatalogItemState, type ControlPlaneComponents } from '@sardeenz/types';
import { ModuleStoreService } from '../module-store.js';
import { StubImporter, type SifImporter } from '../sif-importer.js';
import { buildCatalogView } from '../catalog-view.js';
import type { CatalogEntry } from '../catalog-service.js';
import { createFakeRedis, type FakeRedis } from './fake-redis.js';
import type { Redis } from '../../clients/redis.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

// Injects a metadata-rename failure: the only way to reach the "SIF published, sidecar not" window
// without a real ENOSPC. Every other fs call proxies to the real module; the flag is armed per test.
const fsFault = vi.hoisted(() => ({ failRenameTo: undefined as string | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: (from: string, to: string) => {
      if (fsFault.failRenameTo !== undefined && to.endsWith(fsFault.failRenameTo)) {
        fsFault.failRenameTo = undefined;
        return Promise.reject(
          Object.assign(new Error('ENOSPC: metadata rename failed'), { code: 'ENOSPC' }),
        );
      }
      return actual.rename(from, to);
    },
  };
});

const DIGEST = 'a'.repeat(64);

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function entry(over: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id: 'vllm-0.21',
    title: 'vLLM 0.21',
    description: 'd',
    runnerType: 'vllm',
    version: '0.21',
    image: `oras://quay.io/x/vllm:0.21@sha256:${DIGEST}`,
    sifName: 'vllm-0.21',
    protocol: 'openai' as CatalogEntry['protocol'],
    maxTensorParallelism: 1,
    kvCacheElasticSharing: false,
    ...over,
  };
}

const failingImporter = (message: string): SifImporter => ({
  kind: 'stub',
  import: () => Promise.reject(new Error(message)),
});

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

describe('ModuleStoreService with StubImporter', () => {
  let dir: string;
  let events: ClusterEvent[];
  let fake: FakeRedis;
  let store: ModuleStoreService;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sardeenz-modules-'));
    events = [];
    fake = createFakeRedis();
    store = new ModuleStoreService(
      fake.client,
      'test',
      dir,
      new StubImporter(1),
      (e) => events.push(e),
      logger,
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('imports a SIF, emits progress/completed events, and reflects it in listImportedStems', async () => {
    const status = await store.startImport(entry());
    expect(status.state).toBe(CatalogItemState.IMPORTING);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));

    const types = events.map((e) => e.type);
    expect(types).toContain(ClusterEventType.CATALOG_IMPORT_STARTED);
    expect(types).toContain(ClusterEventType.CATALOG_IMPORT_PROGRESS);
    expect(types).toContain(ClusterEventType.CATALOG_IMPORT_COMPLETED);

    const stems = await store.listImportedStems();
    expect(stems.has('vllm-0.21')).toBe(true);
    expect((await store.listImportedModules()).get('vllm-0.21')).toEqual({ imageDigest: DIGEST });
    const metadata = JSON.parse(
      await readFile(join(dir, 'vllm-0.21.sif.metadata.json'), 'utf8'),
    ) as { schemaVersion: number; imageDigest: string; image: string };
    expect(metadata.schemaVersion).toBe(2);
    expect(metadata.imageDigest).toBe(DIGEST);
    expect(metadata.image).toBe(`oras://quay.io/x/vllm:0.21@sha256:${DIGEST}`);
    // No transient status once completed (state is fs-derived), and no lingering claim.
    expect((await store.getAllTransient()).size).toBe(0);
    expect(fake.raw.has('test:catalog:import:vllm-0.21')).toBe(false);
    expect(fake.raw.has('test:catalog:import-claim:vllm-0.21')).toBe(false);
    // The temp file was renamed away, not left behind.
    expect((await readdir(dir)).filter((f) => f.startsWith('.'))).toHaveLength(0);
  });

  it('is idempotent while an import is in flight', async () => {
    const slow = new ModuleStoreService(
      fake.client,
      'test',
      dir,
      new StubImporter(200),
      (e) => events.push(e),
      logger,
    );
    // Two concurrent requests on one leader: the per-entry claim (SET NX) lets exactly one launch.
    const [first, second] = await Promise.all([
      slow.startImport(entry()),
      slow.startImport(entry()),
    ]);
    expect(first.state).toBe(CatalogItemState.IMPORTING);
    expect(second.state).toBe(CatalogItemState.IMPORTING);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );
    // Drain the in-flight import: its emit callback closes over the mutable
    // `events` binding, so a leaked late event would land in the next test's array.
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('uninstall deletes the SIF and emits a removed event', async () => {
    await writeFile(join(dir, 'vllm-0.21.sif'), 'x');
    await writeFile(join(dir, 'vllm-0.21.sif.metadata.json'), '{}');
    const removed = await store.uninstall(entry());
    expect(removed).toBe(true);
    expect((await store.listImportedStems()).has('vllm-0.21')).toBe(false);
    await expect(readFile(join(dir, 'vllm-0.21.sif.metadata.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(events.at(-1)?.type).toBe(ClusterEventType.CATALOG_MODULE_REMOVED);
  });

  it('uninstall returns false when the SIF is absent', async () => {
    expect(await store.uninstall(entry())).toBe(false);
  });

  it('records a FAILED transient status when the importer throws', async () => {
    const s = new ModuleStoreService(
      fake.client,
      'test',
      dir,
      failingImporter('boom'),
      (e) => events.push(e),
      logger,
    );
    await s.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));
    const transient = (await s.getAllTransient()).get('vllm-0.21');
    expect(transient?.state).toBe(CatalogItemState.FAILED);
    expect(transient?.error).toContain('boom');
  });

  it('listImportedStems ignores temp/dotfiles and returns empty for a missing dir', async () => {
    await writeFile(join(dir, '.vllm-0.21.sif.tmp.123'), 'x');
    await writeFile(join(dir, 'notes.txt'), 'x');
    expect([...(await store.listImportedStems())]).toEqual([]);
    const missing = new ModuleStoreService(
      fake.client,
      'test',
      join(dir, 'nope'),
      new StubImporter(1),
      () => {},
      logger,
    );
    expect((await missing.listImportedStems()).size).toBe(0);
  });

  it('sweeps interrupted SIF and metadata temporary files', async () => {
    const sifTmp = join(dir, '.vllm-0.21.sif.tmp.123');
    const metadataTmp = join(dir, '.vllm-0.21.sif.metadata.json.tmp.123');
    await writeFile(sifTmp, 'x');
    await writeFile(metadataTmp, 'x');
    await store.sweepTempFiles();
    await expect(readFile(sifTmp)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(metadataTmp)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports an unknown digest for a legacy SIF without metadata', async () => {
    await writeFile(join(dir, 'vllm-0.21.sif'), 'x');
    expect((await store.listImportedModules()).get('vllm-0.21')).toBeUndefined();
  });

  describe('shim provenance (#287)', () => {
    const SHIM = '337e0aeba53554c42b5e920011ed592fd4f30e8b';

    it('writes schemaVersion 2 with the shim source and reads it back', async () => {
      await store.startImport(entry({ shimSource: SHIM }));
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));

      const metadata = JSON.parse(
        await readFile(join(dir, 'vllm-0.21.sif.metadata.json'), 'utf8'),
      ) as { schemaVersion: number; shimSource?: string };
      expect(metadata.schemaVersion).toBe(2);
      expect(metadata.shimSource).toBe(SHIM);

      expect((await store.listImportedModules()).get('vllm-0.21')).toEqual({
        imageDigest: DIGEST,
        shimSource: SHIM,
      });
    });

    it('writes schemaVersion 2 without a shimSource key when the entry has none', async () => {
      await store.startImport(entry());
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));

      const metadata = JSON.parse(
        await readFile(join(dir, 'vllm-0.21.sif.metadata.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(metadata.schemaVersion).toBe(2);
      expect('shimSource' in metadata).toBe(false);
    });

    it('reads a hand-written schemaVersion 1 sidecar as digest-only', async () => {
      await writeFile(join(dir, 'vllm-0.21.sif'), 'x');
      await writeFile(
        join(dir, 'vllm-0.21.sif.metadata.json'),
        JSON.stringify({
          schemaVersion: 1,
          image: `oras://quay.io/x/vllm:0.21@sha256:${DIGEST}`,
          imageDigest: DIGEST,
          importedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      const warnCalls = logger.warn.mock.calls.length;
      const errorCalls = logger.error.mock.calls.length;
      expect((await store.listImportedModules()).get('vllm-0.21')).toEqual({ imageDigest: DIGEST });
      expect(logger.warn).toHaveBeenCalledTimes(warnCalls);
      expect(logger.error).toHaveBeenCalledTimes(errorCalls);
    });

    it('ignores an invalid shimSource in a v2 sidecar', async () => {
      await writeFile(join(dir, 'vllm-0.21.sif'), 'x');
      await writeFile(
        join(dir, 'vllm-0.21.sif.metadata.json'),
        JSON.stringify({
          schemaVersion: 2,
          image: `oras://quay.io/x/vllm:0.21@sha256:${DIGEST}`,
          imageDigest: DIGEST,
          shimSource: 'nope',
          importedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      expect((await store.listImportedModules()).get('vllm-0.21')).toEqual({ imageDigest: DIGEST });
    });
  });

  it('imported stub SIF has the expected placeholder content', async () => {
    await store.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    const content = await readFile(join(dir, 'vllm-0.21.sif'), 'utf8');
    expect(content).toContain('SARDEENZ-DEV-STUB-SIF');
  });
});

// #404: the transient import state lives in Redis, keyed per id, so a second replica over the same
// Redis reads it. B's module dir stays empty: anything B reports came from Redis, not the fs.
describe('ModuleStoreService shared import state (#404)', () => {
  const KEY = 'test:catalog:import:vllm-0.21';
  const CLAIM_KEY = 'test:catalog:import-claim:vllm-0.21';
  let dirA: string;
  let dirB: string;
  let events: ClusterEvent[];
  let fake: FakeRedis;

  beforeEach(async () => {
    dirA = await mkdtemp(join(tmpdir(), 'sardeenz-modules-a-'));
    dirB = await mkdtemp(join(tmpdir(), 'sardeenz-modules-b-'));
    events = [];
    fake = createFakeRedis();
  });

  afterEach(async () => {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });

  const service = (dir: string, importer: SifImporter = new StubImporter(1)) =>
    new ModuleStoreService(fake.client, 'test', dir, importer, (e) => events.push(e), logger);

  it('an import on A is visible from B while it runs', async () => {
    const a = service(dirA, new StubImporter(200));
    const b = service(dirB);
    await a.startImport(entry());
    const seen = await b.getAllTransient();
    expect(seen.size).toBe(1);
    expect(seen.get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await b.getAllTransient()).size).toBe(0);
  });

  it('progress writes refresh the IMPORTING TTL', async () => {
    // A gated importer: the first progress lands immediately, the second only when released, so the
    // refresh-after-time-advanced assertion never races a fast import's completion write.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshed: number | undefined;
    const gated: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        opts.onProgress(10);
        await gate;
        opts.onProgress(70);
        refreshed = fake.raw.get(KEY)?.expiresAt;
      },
    };
    const a = service(dirA, gated);
    const b = service(dirB);

    await a.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_PROGRESS));
    const initial = fake.raw.get(KEY)!.expiresAt;
    expect(initial).toBe(300_000);
    expect((await b.getAllTransient()).size).toBe(1);

    fake.advance(200_000);
    release();
    await waitFor(() => refreshed !== undefined);
    expect(refreshed).toBeGreaterThan(initial!);
  });

  it('a silent phase longer than the lease keeps the marker IMPORTING for every replica', async () => {
    // Only the interval is faked: the heartbeat is the sole thing renewing the lease here, because
    // the importer emits no progress callbacks at all.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const silent: SifImporter = {
        kind: 'stub',
        import: async (_entry, opts) => {
          await gate;
          await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
        },
      };
      const a = service(dirA, silent);
      const b = service(dirB);
      await a.startImport(entry());
      expect((await b.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);

      // 6 × 60 s = 360 s of silence: more than the 300 s lease, so progress-only renewal would have
      // let both keys lapse and exposed the pre-import view on B.
      for (let i = 0; i < 6; i++) {
        fake.advance(60_000);
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(fake.raw.get(KEY)).toBeDefined();
      expect(fake.raw.get(CLAIM_KEY)).toBeDefined();
      expect((await b.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);

      release();
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
      expect((await b.getAllTransient()).size).toBe(0);
      expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an importer that lost its claim never publishes over the new owner', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const late: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await gate;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = new ModuleStoreService(fake.client, 'test', dirA, late, (e) => events.push(e), log);
    await a.startImport(entry());
    // A takeover: the lease lapsed for a whole length and another replica claimed the import.
    await fake.client.set(CLAIM_KEY, 'new-owner', 'PX', 300_000);

    release();
    await waitFor(() =>
      log.warn.mock.calls.some(([, msg]) =>
        /Discarded a finished catalog import/.test(String(msg)),
      ),
    );

    // The finished temp file was discarded, nothing was renamed into place, and the previous holder
    // neither deleted the new owner's claim nor announced a completion.
    expect((await a.listImportedStems()).size).toBe(0);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
    expect(fake.raw.get(CLAIM_KEY)?.value).toBe('new-owner');
  });

  it('an IMPORTING marker self-expires after the TTL and the view falls back to the fs', async () => {
    const b = service(dirB);
    // Marker and claim share the lease; without the claim the marker is crash residue and is ignored
    // by the reader rule below, so both are seeded here.
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.IMPORTING, percentComplete: 40 }),
      'EX',
      300,
    );
    await fake.client.set(CLAIM_KEY, 'owner-token', 'EX', 300);
    expect((await b.getAllTransient()).size).toBe(1);

    fake.advance(301_000);
    const transient = await b.getAllTransient();
    expect(transient.size).toBe(0);
    const view = buildCatalogView(
      {
        source: 'test',
        fetchedAt: '2026-01-01T00:00:00Z',
        entries: [entry()],
        invalidEntries: [],
      },
      await b.listImportedModules(),
      transient,
    );
    expect(view.runners[0].status.state).toBe(CatalogItemState.NOT_IMPORTED);
  });

  it('ignores an IMPORTING marker with no live claim but shows FAILED regardless', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const b = new ModuleStoreService(
      fake.client,
      'test',
      dirB,
      new StubImporter(1),
      (e) => events.push(e),
      log,
    );
    // Crash residue: a marker whose importer is gone (every write that keeps one alive is guarded by
    // the claim) must not be shown as an import in progress.
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.IMPORTING }),
    );
    expect((await b.getAllTransient()).size).toBe(0);

    // A finished failure has already released its claim, so it is shown without one.
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'boom' }),
    );
    expect((await b.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.FAILED);
  });

  it('a FAILED marker persists with no TTL', async () => {
    const a = service(dirA, failingImporter('pull failed'));
    const b = service(dirB);
    await a.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

    expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
    fake.advance(24 * 3600 * 1000);
    const status = (await b.getAllTransient()).get('vllm-0.21');
    expect(status?.state).toBe(CatalogItemState.FAILED);
    expect(status?.error).toContain('pull failed');
  });

  it('a heartbeat tick due during the FAILED write leaves the marker non-expiring', async () => {
    // The window the round-3 review found: the terminal FAILED write is held open after it lands in
    // Redis, a heartbeat tick comes due inside that round trip, and the write returns afterwards.
    // Only the interval is faked (as in the silent-phase test), so the tick is driven explicitly.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      // Deferred gates: this suite's lib does not type Promise.withResolvers, and the neighbouring
      // heartbeat test uses the same shape.
      let releaseFailedWrite: () => void = () => {};
      const failedWriteHeld = new Promise<void>((resolve) => {
        releaseFailedWrite = resolve;
      });
      let failedWriteLanded: () => void = () => {};
      const failedWriteStarted = new Promise<void>((resolve) => {
        failedWriteLanded = resolve;
      });
      const heldClient = {
        ...fake.client,
        // The failure script executes (FAILED lands with no TTL and the claim goes) and only its reply
        // is held: a heartbeat due inside that round trip must not be able to add an expiry.
        eval: (script: string, numKeys: number, ...args: (string | number)[]) => {
          const executed = fake.client.eval(script, numKeys, ...args);
          if (script.includes('catalog-import/fail')) {
            failedWriteLanded();
            return executed.then(() => failedWriteHeld).then(() => 1);
          }
          return executed;
        },
      } as unknown as Redis;
      const a = new ModuleStoreService(
        heldClient,
        'test',
        dirA,
        failingImporter('pull failed'),
        (e) => events.push(e),
        logger,
      );
      const b = service(dirB);
      await a.startImport(entry());
      await failedWriteStarted;

      // One full heartbeat interval while the FAILED write is still in flight. Pre-fix the interval
      // is armed until `finally`, so the tick pexpires the FAILED marker it just found in Redis.
      await vi.advanceTimersByTimeAsync(60_000);
      releaseFailedWrite();
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

      expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
      fake.advance(301_000);
      const status = (await b.getAllTransient()).get('vllm-0.21');
      expect(status?.state).toBe(CatalogItemState.FAILED);
      expect(status?.error).toContain('pull failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a renewal parked before the failure leaves the marker non-expiring and is a no-op afterwards', async () => {
    // Acceptance round 2, schedule 1: a heartbeat renewal is dispatched but parked; the importer then
    // writes FAILED. The renewal must neither put an expiry on FAILED nor extend (or recreate) a claim
    // it no longer owns. One script makes the check and the writes inseparable, so the parked renewal
    // can only run before or after the failure, never inside it.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let releaseImporter: () => void = () => {};
      const importerGate = new Promise<void>((resolve) => {
        releaseImporter = resolve;
      });
      const stalled: SifImporter = {
        kind: 'stub',
        import: async () => {
          await importerGate;
          throw new Error('pull failed');
        },
      };
      let releaseRenewal: () => void = () => {};
      const renewalHeld = new Promise<void>((resolve) => {
        releaseRenewal = resolve;
      });
      let renewalBegun: () => void = () => {};
      const renewalStarted = new Promise<void>((resolve) => {
        renewalBegun = resolve;
      });
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const heldClient = {
        ...fake.client,
        // Parks the whole renewal: nothing of the script has run when the failure lands.
        eval: (script: string, numKeys: number, ...args: (string | number)[]) => {
          if (!script.includes('catalog-import/renew')) {
            return fake.client.eval(script, numKeys, ...args);
          }
          renewalBegun();
          return renewalHeld.then(() => fake.client.eval(script, numKeys, ...args));
        },
      } as unknown as Redis;
      const a = new ModuleStoreService(
        heldClient,
        'test',
        dirA,
        stalled,
        (e) => events.push(e),
        log,
      );
      const b = service(dirB);
      await a.startImport(entry());
      await vi.advanceTimersByTimeAsync(60_000);
      await renewalStarted;

      // The failure lands while the renewal is parked: FAILED without a TTL, claim gone.
      releaseImporter();
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));
      expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
      expect(fake.raw.has(CLAIM_KEY)).toBe(false);

      // The parked renewal resumes with the old owner: a no-op, not an extension.
      releaseRenewal();
      await waitFor(() => log.warn.mock.calls.some(([, msg]) => /claim lost/i.test(String(msg))));

      expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
      expect(fake.raw.has(CLAIM_KEY)).toBe(false);
      fake.advance(301_000);
      const status = (await b.getAllTransient()).get('vllm-0.21');
      expect(status?.state).toBe(CatalogItemState.FAILED);
      expect(status?.error).toContain('pull failed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a successful import deletes the marker and the claim', async () => {
    const a = service(dirA);
    const b = service(dirB);
    await a.startImport(entry());
    expect((await b.getAllTransient()).size).toBe(1);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await b.getAllTransient()).size).toBe(0);
    expect(fake.raw.has(KEY)).toBe(false);
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
  });

  it('uninstall takes the claim, deletes the marker and releases the claim', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'x');
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'x' }),
    );
    const a = service(dirA);
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(KEY)).toBe(false);
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    expect(events.at(-1)?.type).toBe(ClusterEventType.CATALOG_MODULE_REMOVED);
  });

  it('uninstall during an import answers MODULE_IN_USE and touches nothing', async () => {
    // Acceptance round 3: the claim is the filesystem-path mutex, so an uninstall may not cancel an
    // import. While the importer holds the claim the answer is 409 MODULE_IN_USE, the SIF and its
    // sidecar stay, and the import's status is untouched.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await writeFile(opts.tmpPath, 'NEW-SIF\n');
        await gate;
      },
    };
    const a = service(dirA, gated);
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'old-SIF\n');
    await writeFile(join(dirA, 'vllm-0.21.sif.metadata.json'), '{}\n');
    await a.startImport(entry());
    const heldToken = fake.raw.get(CLAIM_KEY)?.value;
    expect(heldToken).toBeDefined();

    await expect(a.uninstall(entry())).rejects.toMatchObject({
      statusCode: 409,
      code: 'MODULE_IN_USE',
    });
    await expect(a.uninstall(entry())).rejects.toThrow(/import is in progress/);

    expect(fake.raw.get(CLAIM_KEY)?.value).toBe(heldToken);
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('old-SIF\n');
    expect(await readFile(join(dirA, 'vllm-0.21.sif.metadata.json'), 'utf8')).toBe('{}\n');
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_MODULE_REMOVED)).toBe(false);

    // Once the import has finished, the same uninstall succeeds: the claim was released with it.
    release();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a metadata rename failure rolls the published SIF back under the claim', async () => {
    // The SIF is renamed into place and the sidecar's rename then fails. The fenced rollback runs
    // while this importer still holds the claim, removes its own SIF and leaves no metadata behind.
    try {
      fsFault.failRenameTo = '.sif.metadata.json';
      const a = service(dirA);
      await a.startImport(entry());
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

      await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(dirA, 'vllm-0.21.sif.metadata.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await a.listImportedStems()).size).toBe(0);
      expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    } finally {
      fsFault.failRenameTo = undefined;
    }
  });

  it('a re-import clears a FAILED marker and starts again', async () => {
    await service(dirA, failingImporter('boom')).startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

    const honest = service(dirA);
    const status = await honest.startImport(entry());
    expect(status.state).toBe(CatalogItemState.IMPORTING);
    expect(status.percentComplete).toBe(0);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await honest.getAllTransient()).size).toBe(0);
    expect((await honest.listImportedStems()).has('vllm-0.21')).toBe(true);
  });

  it('two concurrent retries after FAILED launch exactly one importer', async () => {
    // A persistent FAILED marker from a previous attempt: both callers read it before either claims.
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'boom' }),
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        await gate;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    // Two service instances = two replicas over one Redis, so the process-local guard is not what
    // makes this single-flight.
    const a = service(dirA, counting);
    const b = service(dirB, counting);

    const [first, second] = await Promise.all([a.startImport(entry()), b.startImport(entry())]);

    // One STARTED event per launch, published synchronously by startImport: a second launcher would
    // announce itself here before either importer body even starts.
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );
    expect(first.state).toBe(CatalogItemState.IMPORTING);
    expect(second.state).toBe(CatalogItemState.IMPORTING);
    // Exactly one claim and one status marker survive the race.
    expect([...fake.raw.keys()].filter((k) => k.startsWith('test:catalog:import-claim:'))).toEqual([
      CLAIM_KEY,
    ]);
    expect([...fake.raw.keys()].filter((k) => k.startsWith('test:catalog:import:'))).toEqual([KEY]);

    release();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    // Both imports (had there been two) run their importer body before this point, so the count is
    // final: exactly one importer was ever launched.
    expect(launches).toBe(1);
  });

  it('a corrupt status value never yields a launch without the claim', async () => {
    await fake.client.set(KEY, 'not-json');
    await fake.client.set(CLAIM_KEY, 'another-holder', 'PX', 300_000);
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: () => {
        launches++;
        return Promise.resolve();
      },
    };
    const a = service(dirA, counting);

    const status = await a.startImport(entry());

    // A launch announces itself synchronously with a STARTED event before the importer body runs,
    // so an empty event list proves nothing was launched — the corrupt value must not be a free pass.
    expect(events).toHaveLength(0);
    expect(launches).toBe(0);
    expect(status.state).toBe(CatalogItemState.IMPORTING);
    expect(status.percentComplete).toBe(0);
    // The holder's claim is untouched: no path deletes another holder's claim.
    expect(fake.raw.get(CLAIM_KEY)?.value).toBe('another-holder');
    expect(fake.raw.get(CLAIM_KEY)?.expiresAt).toBe(300_000);
  });

  it('a Redis read error rejects getAllTransient()', async () => {
    const b = service(dirB);
    (vi.spyOn(fake.client, 'scan') as unknown as MockInstance).mockRejectedValue(
      new Error('redis down'),
    );
    await expect(b.getAllTransient()).rejects.toThrow(/redis down/);
  });

  it('a malformed import value is skipped with a warning', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const b = new ModuleStoreService(
      fake.client,
      'test',
      dirB,
      new StubImporter(1),
      (e) => events.push(e),
      log,
    );
    await fake.client.set(KEY, 'not-json');
    expect((await b.getAllTransient()).size).toBe(0);
    expect(log.warn).toHaveBeenCalledWith({ key: KEY }, expect.stringMatching(/malformed/i));
  });

  it("a paused importer that lost its claim never deletes a successor's published files", async () => {
    // Acceptance round 3, gap 1: A parks before its post-publish ownership read while its lease
    // lapses; B re-imports the same entry over the same (shared) directory and finishes — publishing
    // B's SIF and sidecar, then releasing its claim. A's fenced rollback runs with the claim free
    // again, so the claim alone cannot protect B: only the staged-file identity can, and A must
    // delete neither of B's files.
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let releaseRead: () => void = () => {};
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let readBegun: () => void = () => {};
    const readStarted = new Promise<void>((resolve) => {
      readBegun = resolve;
    });
    let claimReads = 0;
    const holding = {
      ...fake.client,
      get: (key: string) => {
        if (key !== CLAIM_KEY) return fake.client.get(key);
        claimReads++;
        // 1 = the pre-publish check, 2 = the post-publish check: park before the latter's read is
        // issued, so its reply is the Redis state at resume time.
        if (claimReads !== 2) return fake.client.get(key);
        readBegun();
        return readHeld.then(() => fake.client.get(key));
      },
    } as unknown as Redis;
    const aImporter: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await writeFile(opts.tmpPath, 'A-SIF\n');
      },
    };
    const a = new ModuleStoreService(holding, 'test', dirA, aImporter, (e) => events.push(e), log);
    await a.startImport(entry());
    await readStarted; // A's files are renamed into place; its post-publish read has not run yet.

    // A's lease lapses while it is parked; B legitimately re-imports and finishes on the same dir.
    await fake.client.del(CLAIM_KEY);
    const bEvents: ClusterEvent[] = [];
    const b = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      {
        kind: 'stub',
        import: async (_entry, opts) => {
          await writeFile(opts.tmpPath, 'B-SIF\n');
        },
      },
      (e) => bEvents.push(e),
      logger,
    );
    const bDigest = 'b'.repeat(64);
    await b.startImport(entry({ image: `oras://quay.io/x/vllm:0.21@sha256:${bDigest}` }));
    await waitFor(() => bEvents.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('B-SIF\n');
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);

    // A resumes: its post-publish check finds no claim, re-acquires the free one and must still leave
    // B's files alone. The wait only asks that A's publish path settled (every version logs there);
    // the file and provenance assertions below carry the regression.
    releaseRead();
    await waitFor(() => log.warn.mock.calls.length > 0);

    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('B-SIF\n');
    expect((await a.listImportedModules()).get('vllm-0.21')).toEqual({ imageDigest: bDigest });
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    expect(
      log.warn.mock.calls.some(([, msg]) => /claim lost after publishing/.test(String(msg))),
    ).toBe(true);
  });

  // Acceptance round 2. Every ownership-validated mutation is one server-side script; the fake runs
  // each handler in one step, so the check and its write cannot be interleaved in these schedules.
  it('a stale release leaves a successor claim, status and files untouched', async () => {
    // Schedule 2: the pre-publish check reads our token, a successor takes the claim and writes its
    // marker, and this importer finishes. Nothing of the successor's may be touched — and while the
    // successor holds the claim, the fenced rollback re-acquires nothing and unlinks nothing.
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const successor = JSON.stringify({
      id: 'vllm-0.21',
      state: CatalogItemState.IMPORTING,
      percentComplete: 88,
    });
    let swapped = false;
    const swapping = {
      ...fake.client,
      get: (key: string) => {
        const read = fake.client.get(key);
        if (key !== CLAIM_KEY || swapped) return read;
        return read.then((value) => {
          swapped = true;
          void fake.client.set(CLAIM_KEY, 'successor-token', 'PX', 120_000);
          void fake.client.set(KEY, successor, 'PX', 120_000);
          return value;
        });
      },
    } as unknown as Redis;
    const late: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = new ModuleStoreService(swapping, 'test', dirA, late, (e) => events.push(e), log);
    await a.startImport(entry());
    // Wait for the publish path to finish (in either version of the code it logs here); the
    // assertions below are the substantive ones.
    await waitFor(() => log.warn.mock.calls.length > 0);

    expect(fake.raw.get(CLAIM_KEY)?.value).toBe('successor-token');
    expect(fake.raw.get(CLAIM_KEY)?.expiresAt).toBe(120_000);
    expect(fake.raw.get(KEY)?.value).toBe(successor);
    expect(fake.raw.get(KEY)?.expiresAt).toBe(120_000);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
    // The published files stay where they are: the current claim holder owns the paths now, so the
    // rollback refuses to touch them rather than deleting a successor's artifacts.
    expect((await a.listImportedStems()).has('vllm-0.21')).toBe(true);
    expect(
      log.warn.mock.calls.some(([, msg]) =>
        /Could not re-acquire the catalog import claim/.test(String(msg)),
      ),
    ).toBe(true);
  });

  it('an importer that lost its claim and rejects writes nothing over the successor', async () => {
    // Schedule 3: the lease lapses and a successor claims the id while the importer is still pulling;
    // then the old importer rejects. Its failure script is a no-op and no failure is announced.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rejecting: SifImporter = {
      kind: 'stub',
      import: async () => {
        await gate;
        throw new Error('pull failed');
      },
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const a = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      rejecting,
      (e) => events.push(e),
      log,
    );
    await a.startImport(entry());

    const successor = JSON.stringify({
      id: 'vllm-0.21',
      state: CatalogItemState.IMPORTING,
      percentComplete: 12,
    });
    await fake.client.set(CLAIM_KEY, 'successor-token', 'PX', 120_000);
    await fake.client.set(KEY, successor, 'PX', 120_000);

    release();
    await waitFor(() =>
      log.warn.mock.calls.some(([, msg]) => /Discarded a failed catalog import/.test(String(msg))),
    );

    expect(fake.raw.get(KEY)?.value).toBe(successor);
    expect(fake.raw.get(KEY)?.expiresAt).toBe(120_000);
    expect(fake.raw.get(CLAIM_KEY)?.value).toBe('successor-token');
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED)).toBe(false);
  });

  it('a claim that lapsed during the publish is re-acquired before the files are rolled back', async () => {
    // Schedule 4: the pre-publish check has already read our token and the importer is parked before
    // the rename while the lease lapses (no successor). The importer resumes, renames, fails the
    // post-publish check, re-acquires the now-free claim and only then unlinks its own two files.
    let releasePreCheck: () => void = () => {};
    const preCheckHeld = new Promise<void>((resolve) => {
      releasePreCheck = resolve;
    });
    let preCheckBegun: () => void = () => {};
    const preCheckStarted = new Promise<void>((resolve) => {
      preCheckBegun = resolve;
    });
    let heldOnce = false;
    let claimSets = 0;
    const holding = {
      ...fake.client,
      get: (key: string) => {
        const read = fake.client.get(key);
        if (key !== CLAIM_KEY || heldOnce) return read;
        heldOnce = true;
        preCheckBegun();
        return read.then((value) => preCheckHeld.then(() => value));
      },
      set: (key: string, value: string, ...args: unknown[]) => {
        if (key === CLAIM_KEY) claimSets++;
        return (fake.client.set as (...setArgs: unknown[]) => Promise<'OK' | null>)(
          key,
          value,
          ...args,
        );
      },
    } as unknown as Redis;
    const publishing: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const a = new ModuleStoreService(holding, 'test', dirA, publishing, (e) => events.push(e), log);
    await a.startImport(entry());
    await preCheckStarted;

    // The lease lapses while the importer is parked: nothing revokes it — no successor claimed.
    await fake.client.del(CLAIM_KEY);
    const setsBeforeRollback = claimSets;

    releasePreCheck();
    await waitFor(() => log.warn.mock.calls.length > 0);

    // The rollback first re-acquired the claim (the unlink is not allowed without it) and then
    // released it, so the id is free again.
    expect(claimSets - setsBeforeRollback).toBe(1);
    expect((await a.listImportedStems()).size).toBe(0);
    await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(dirA, 'vllm-0.21.sif.metadata.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
  });

  it('progress from a zombie with a foreign claim never overwrites the successor status', async () => {
    // Schedule 5: the importer is still pulling (it has not noticed the loss) and reports progress
    // after a successor claimed and wrote its marker.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const successor = JSON.stringify({
      id: 'vllm-0.21',
      state: CatalogItemState.IMPORTING,
      percentComplete: 88,
    });
    const zombie: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await gate;
        opts.onProgress(50);
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const a = new ModuleStoreService(fake.client, 'test', dirA, zombie, (e) => events.push(e), log);
    await a.startImport(entry());
    await fake.client.set(CLAIM_KEY, 'successor-token', 'PX', 120_000);
    await fake.client.set(KEY, successor, 'PX', 120_000);

    release();
    await waitFor(() =>
      log.warn.mock.calls.some(([, msg]) =>
        /Discarded a finished catalog import/.test(String(msg)),
      ),
    );

    expect(fake.raw.get(KEY)?.value).toBe(successor);
    expect(fake.raw.get(KEY)?.expiresAt).toBe(120_000);
    expect(fake.raw.get(CLAIM_KEY)?.value).toBe('successor-token');
    // The refused progress write is not announced either: a zombie's percentage must never reach the
    // dashboards (the progress script answered 0, so no event was published).
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_PROGRESS)).toHaveLength(
      0,
    );
  });
});
