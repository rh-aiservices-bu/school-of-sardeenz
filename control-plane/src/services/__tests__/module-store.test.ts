// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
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
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.IMPORTING, percentComplete: 40 }),
      'EX',
      300,
    );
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
      const realSet = fake.client.set.bind(fake.client) as (
        key: string,
        value: string,
        ...args: unknown[]
      ) => Promise<unknown>;
      const heldClient = {
        ...fake.client,
        set: (key: string, value: string, ...args: unknown[]) => {
          const written = realSet(key, value, ...args);
          if (key === KEY && args.length === 0 && value.includes(CatalogItemState.FAILED)) {
            failedWriteLanded();
            return written.then(() => failedWriteHeld).then(() => 'OK');
          }
          return written;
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

  it('a heartbeat tick still in flight when the failure lands leaves the marker non-expiring', async () => {
    // The other half of the review finding: the tick starts before the failure but its pexpire runs
    // after the FAILED write. Stopping the interval is not enough there — the renewal itself must
    // notice the stopped heartbeat. Only the interval is faked, as in the neighbouring test.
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
      let releaseClaimRead: () => void = () => {};
      const claimReadHeld = new Promise<void>((resolve) => {
        releaseClaimRead = resolve;
      });
      let claimReadBegun: () => void = () => {};
      const claimReadStarted = new Promise<void>((resolve) => {
        claimReadBegun = resolve;
      });
      const heldClient = {
        ...fake.client,
        // Holds the heartbeat's ownership GET open, so its pexpire lands after the FAILED write.
        get: (key: string) => {
          if (key === CLAIM_KEY) {
            claimReadBegun();
            return fake.client.get(key).then((value) => claimReadHeld.then(() => value));
          }
          return fake.client.get(key);
        },
      } as unknown as Redis;
      const a = new ModuleStoreService(
        heldClient,
        'test',
        dirA,
        stalled,
        (e) => events.push(e),
        logger,
      );
      const b = service(dirB);
      await a.startImport(entry());
      await vi.advanceTimersByTimeAsync(60_000);
      await claimReadStarted;

      releaseImporter();
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));
      releaseClaimRead();
      // Let the resumed renewal settle before reading the marker.
      await vi.advanceTimersByTimeAsync(0);

      expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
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

  it('uninstall deletes the marker and revokes the claim', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'x');
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'x' }),
    );
    await fake.client.set(CLAIM_KEY, 'another-holder', 'PX', 300_000);
    const a = service(dirA);
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(KEY)).toBe(false);
    expect(fake.raw.has(CLAIM_KEY)).toBe(false);
    expect(events.at(-1)?.type).toBe(ClusterEventType.CATALOG_MODULE_REMOVED);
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
});
