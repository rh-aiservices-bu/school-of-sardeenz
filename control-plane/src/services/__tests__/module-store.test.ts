// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterEventType, CatalogItemState, type ControlPlaneComponents } from '@sardeenz/types';
import { ModuleStoreService, type ModuleNotifier } from '../module-store.js';
import { StubImporter, type SifImporter } from '../sif-importer.js';
import { buildCatalogView } from '../catalog-view.js';
import type { CatalogEntry } from '../catalog-service.js';
import { createFakeRedis, type FakeRedis } from './fake-redis.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

// Injects filesystem faults so lifecycle windows are reachable without a real ENOSPC or a slow
// disk. `failRenameTo` breaks the "SIF published, sidecar not" window; `holdUnlinkSuffix` parks one
// unlink so a test can interleave a request with an uninstall's deletion; `holdAccess` parks the
// existence probe an uninstall awaits before it may delete, so a demotion can be observed exactly
// between admission and the first unlink. Every other fs call proxies to the real module; each flag
// is armed per test and reset after it.
const fsFault = vi.hoisted(() => ({
  failRenameTo: undefined as string | undefined,
  holdUnlinkSuffix: undefined as string | undefined,
  releaseUnlink: undefined as (() => void) | undefined,
  onUnlinkHeld: undefined as (() => void) | undefined,
  holdAccess: false,
  onAccessHeld: undefined as (() => void) | undefined,
  releaseAccess: undefined as (() => void) | undefined,
  holdMkdir: false,
  onMkdirHeld: undefined as (() => void) | undefined,
  releaseMkdir: undefined as (() => void) | undefined,
}));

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
    unlink: async (path: string) => {
      const suffix = fsFault.holdUnlinkSuffix;
      if (suffix !== undefined && path.endsWith(suffix)) {
        fsFault.holdUnlinkSuffix = undefined;
        fsFault.onUnlinkHeld?.();
        await new Promise<void>((resolve) => {
          fsFault.releaseUnlink = resolve;
        });
      }
      return actual.unlink(path);
    },
    access: async (path: string, mode?: number) => {
      if (fsFault.holdAccess) {
        fsFault.holdAccess = false;
        fsFault.onAccessHeld?.();
        await new Promise<void>((resolve) => {
          fsFault.releaseAccess = resolve;
        });
      }
      return actual.access(path, mode);
    },
    mkdir: async (path: string, options?: { recursive?: boolean }) => {
      if (fsFault.holdMkdir) {
        fsFault.holdMkdir = false;
        fsFault.onMkdirHeld?.();
        await new Promise<void>((resolve) => {
          fsFault.releaseMkdir = resolve;
        });
      }
      return actual.mkdir(path, options);
    },
  };
});

afterEach(() => {
  fsFault.failRenameTo = undefined;
  fsFault.holdUnlinkSuffix = undefined;
  fsFault.releaseUnlink = undefined;
  fsFault.onUnlinkHeld = undefined;
  fsFault.holdAccess = false;
  fsFault.onAccessHeld = undefined;
  fsFault.releaseAccess = undefined;
  fsFault.holdMkdir = false;
  fsFault.onMkdirHeld = undefined;
  fsFault.releaseMkdir = undefined;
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

// A resolver pair for parking an operation mid-flight and releasing it from the test body.
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// A phase boundary, not a delay: after a parked write settles, every remaining step of the store's
// continuation is synchronous or microtask-only, so one `setImmediate` runs it to completion.
function drainContinuations(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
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
      () => true,
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('imports a SIF, emits progress/completed events, and reflects it in listImportedStems', async () => {
    const status = store.startImport(entry());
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
    // No transient status once completed (state is fs-derived) and the mirror is gone too.
    expect((await store.getAllTransient()).size).toBe(0);
    expect(fake.raw.has('test:catalog:import:vllm-0.21')).toBe(false);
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
      () => true,
    );
    // Two concurrent requests in one process: the in-flight map lets exactly one launch.
    const first = slow.startImport(entry());
    const second = slow.startImport(entry());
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
      () => true,
    );
    s.startImport(entry());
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
      () => true,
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
      store.startImport(entry({ shimSource: SHIM }));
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
      store.startImport(entry());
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
    store.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    const content = await readFile(join(dir, 'vllm-0.21.sif'), 'utf8');
    expect(content).toContain('SARDEENZ-DEV-STUB-SIF');
  });
});

// #404: imports are owned by the leader process; the shared per-id status key is a display mirror,
// so a second replica over the same Redis answers with the leader's import state. B's module dir
// stays empty: anything B reports came from Redis, not the fs.
describe('ModuleStoreService shared import state (#404)', () => {
  const KEY = 'test:catalog:import:vllm-0.21';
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

  // A is the leader (imports on it), B is a follower: same Redis, its own empty module dir.
  const leader = (dir: string, importer: SifImporter = new StubImporter(1)) =>
    new ModuleStoreService(
      fake.client,
      'test',
      dir,
      importer,
      (e) => events.push(e),
      logger,
      () => true,
    );
  const follower = (dir: string) =>
    new ModuleStoreService(
      fake.client,
      'test',
      dir,
      new StubImporter(1),
      (e) => events.push(e),
      logger,
      () => false,
    );

  it('an import on A is visible from B while it runs', async () => {
    const a = leader(dirA, new StubImporter(200));
    const b = follower(dirB);
    a.startImport(entry());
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
    const a = leader(dirA, gated);
    const b = follower(dirB);

    a.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_PROGRESS));
    const initial = fake.raw.get(KEY)!.expiresAt;
    expect(initial).toBe(300_000);
    expect((await b.getAllTransient()).size).toBe(1);

    fake.advance(200_000);
    release();
    await waitFor(() => refreshed !== undefined);
    expect(refreshed).toBeGreaterThan(initial!);
  });

  it('a silent phase longer than the mirror TTL keeps the marker IMPORTING for every replica', async () => {
    // Only the interval is faked: the heartbeat is the sole thing refreshing the mirror here, because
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
      const a = leader(dirA, silent);
      const b = follower(dirB);
      a.startImport(entry());
      expect((await b.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);

      // 6 × 60 s = 360 s of silence: more than the 300 s mirror TTL, so progress-only refreshing
      // would have let the marker lapse and exposed the pre-import view on B.
      for (let i = 0; i < 6; i++) {
        fake.advance(60_000);
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect((await b.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);

      release();
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
      expect((await b.getAllTransient()).size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a demoted leader aborts before the publish rename and stops refreshing the mirror', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let leaderFlag = true;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let progressed = false;
    const gated: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        opts.onProgress(40);
        progressed = true;
        await gate;
        // After the demotion: this progress must reach neither the mirror nor the event stream.
        opts.onProgress(80);
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      gated,
      (e) => events.push(e),
      log,
      () => leaderFlag,
    );
    const b = follower(dirB);
    a.startImport(entry());
    await waitFor(() => progressed);
    expect((await b.getAllTransient()).get('vllm-0.21')?.percentComplete).toBe(40);

    leaderFlag = false;
    release();
    await waitFor(() =>
      log.warn.mock.calls.some(([, msg]) => /no longer the leader/.test(String(msg))),
    );

    // Nothing was published and the mirror still shows the last leader-written percentage. A
    // demoted replica mutates nothing further, so the importer's own temp files stay behind for the
    // startup sweep instead of being deleted by a process that no longer leads.
    const published = (await readdir(dirA)).filter((f) => f.includes('.sif') && !f.startsWith('.'));
    expect(published).toEqual([]);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_PROGRESS)).toHaveLength(
      1,
    );
    const mirrored = JSON.parse(fake.raw.get(KEY)!.value) as { percentComplete: number };
    expect(mirrored.percentComplete).toBe(40);
    // The import record is gone with it, so the id can be uninstalled/imported again immediately.
    // (The aborted import leaves nothing behind; the store checks leadership at `uninstall` entry,
    // so re-promote this stand-in process to prove the record, not the leader, was the blocker.)
    leaderFlag = true;
    await expect(a.uninstall(entry())).resolves.toBe(false);
  });

  it('a duplicate startImport in one process reports the running import and launches once', async () => {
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
    const a = leader(dirA, counting);
    const first = a.startImport(entry());
    const second = a.startImport(entry());

    expect(first).toBe(second);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );

    release();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(launches).toBe(1);
  });

  it('an IMPORTING marker self-expires after the TTL and the view falls back to the fs', async () => {
    const b = follower(dirB);
    // A marker left by an import whose process died (or lost leadership): nothing else renews it.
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
    const a = leader(dirA, failingImporter('pull failed'));
    const b = follower(dirB);
    a.startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

    expect(fake.raw.get(KEY)?.expiresAt).toBeUndefined();
    fake.advance(24 * 3600 * 1000);
    const status = (await b.getAllTransient()).get('vllm-0.21');
    expect(status?.state).toBe(CatalogItemState.FAILED);
    expect(status?.error).toContain('pull failed');
  });

  it('a successful import deletes the marker', async () => {
    const a = leader(dirA);
    const b = follower(dirB);
    a.startImport(entry());
    expect((await b.getAllTransient()).size).toBe(1);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await b.getAllTransient()).size).toBe(0);
    expect(fake.raw.has(KEY)).toBe(false);
  });

  it('uninstall clears the marker', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'x');
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'x' }),
    );
    const a = leader(dirA);
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(KEY)).toBe(false);
    expect(events.at(-1)?.type).toBe(ClusterEventType.CATALOG_MODULE_REMOVED);
  });

  it('uninstall during an import answers MODULE_IN_USE and touches nothing', async () => {
    // The in-flight map is the guard: while this process is importing the id, an uninstall neither
    // cancels nor interleaves with the publish. The SIF, its sidecar and the mirror stay untouched.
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
    const a = leader(dirA, gated);
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'old-SIF\n');
    await writeFile(join(dirA, 'vllm-0.21.sif.metadata.json'), '{}\n');
    a.startImport(entry());
    const mirrored = fake.raw.get(KEY)?.value;
    expect(mirrored).toBeDefined();

    await expect(a.uninstall(entry())).rejects.toMatchObject({
      statusCode: 409,
      code: 'MODULE_IN_USE',
    });
    await expect(a.uninstall(entry())).rejects.toThrow(/import is in progress/);

    expect(fake.raw.get(KEY)?.value).toBe(mirrored);
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('old-SIF\n');
    expect(await readFile(join(dirA, 'vllm-0.21.sif.metadata.json'), 'utf8')).toBe('{}\n');
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_MODULE_REMOVED)).toBe(false);

    // Once the import has finished, the same uninstall succeeds.
    release();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(await a.uninstall(entry())).toBe(true);
    await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uninstall is refused for the same SIF path under a different catalog id', async () => {
    // The catalog can be refreshed mid-import; a successor entry may carry a new id for the same
    // SIF stem. The guard follows the physical paths, not just this import's catalog id.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gated: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        await gate;
        await writeFile(opts.tmpPath, 'NEW-SIF\n');
      },
    };
    const a = leader(dirA, gated);
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'old-SIF\n');
    a.startImport(entry());

    await expect(a.uninstall(entry({ id: 'vllm-0.21-next' }))).rejects.toMatchObject({
      code: 'MODULE_IN_USE',
    });
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('old-SIF\n');

    release();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('a metadata rename failure removes the half-published SIF and records FAILED', async () => {
    // The SIF is renamed into place and the sidecar's rename then fails: the half-published SIF is
    // removed so the module never reads as fully replaced, and the import reports FAILED.
    try {
      fsFault.failRenameTo = '.sif.metadata.json';
      const a = leader(dirA);
      a.startImport(entry());
      await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

      await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(dirA, 'vllm-0.21.sif.metadata.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect((await a.listImportedStems()).size).toBe(0);
      expect((await a.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.FAILED);
    } finally {
      fsFault.failRenameTo = undefined;
    }
  });

  it('a re-import clears a FAILED marker and starts again', async () => {
    leader(dirA, failingImporter('boom')).startImport(entry());
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED));

    const honest = leader(dirA);
    const status = honest.startImport(entry());
    expect(status.state).toBe(CatalogItemState.IMPORTING);
    expect(status.percentComplete).toBe(0);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await honest.getAllTransient()).size).toBe(0);
    expect((await honest.listImportedStems()).has('vllm-0.21')).toBe(true);
  });

  it("a foreign replica's IMPORTING marker does not block a local import, which replaces it", async () => {
    // Ownership is process-local: another process's marker is display data, so a leader that takes
    // over starts its own import and overwrites the stale percentage.
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.IMPORTING, percentComplete: 88 }),
      'EX',
      300,
    );
    const a = leader(dirA);
    const status = a.startImport(entry());
    expect(status.percentComplete).toBe(0);
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(fake.raw.has(KEY)).toBe(false);
  });

  it('a Redis read error rejects getAllTransient()', async () => {
    const b = follower(dirB);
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
      () => false,
    );
    await fake.client.set(KEY, 'not-json');
    expect((await b.getAllTransient()).size).toBe(0);
    expect(log.warn).toHaveBeenCalledWith({ key: KEY }, expect.stringMatching(/malformed/i));
  });

  // #404 acceptance round 5: single-flight is keyed by the destination SIF path and the entry lives
  // until the terminal mirror write has settled, so a retry can never launch a second importer onto
  // one path or have its reservation erased by a predecessor's late cleanup.
  it('a retry during the terminal mirror write sees the import, and a new import starts only after', async () => {
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = leader(dirA, counting);

    // Park the success DEL: the SIF is published but the marker clear has not settled yet.
    const delIssued = deferred();
    const delGate = deferred();
    const realDel = fake.client.del.bind(fake.client);
    Object.assign(fake.client, {
      del: (...keys: string[]) => {
        if (keys.includes(KEY)) {
          delIssued.resolve();
          return delGate.promise.then(() => realDel(...keys));
        }
        return realDel(...keys);
      },
    });

    a.startImport(entry());
    await delIssued.promise;
    expect(launches).toBe(1);

    // A same-id retry while the write is parked must see the live import, not launch a second one.
    const retry = a.startImport(entry());
    expect(retry.state).toBe(CatalogItemState.IMPORTING);
    expect(launches).toBe(1);
    // The reservation is still there: the marker was not erased and no second STARTED was emitted.
    expect(fake.raw.has(KEY)).toBe(true);
    expect((await a.getAllTransient()).get('vllm-0.21')?.state).toBe(CatalogItemState.IMPORTING);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );

    delGate.resolve();
    // Still inside the settlement: the entry outlives the await, so this retry reports the import.
    expect(a.startImport(entry()).state).toBe(CatalogItemState.IMPORTING);
    expect(launches).toBe(1);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(fake.raw.has(KEY)).toBe(false);
    expect(launches).toBe(1);

    // Only now is the path free: a fresh import launches a second importer.
    a.startImport(entry());
    await waitFor(
      () => events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED).length === 2,
    );
    expect(launches).toBe(2);
  });

  it('a different catalog id for a SIF path already importing launches nothing', async () => {
    const progressed = deferred();
    const gate = deferred();
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        opts.onProgress(40);
        progressed.resolve();
        await gate.promise;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = leader(dirA, counting);
    const first = a.startImport(entry());
    expect(first.state).toBe(CatalogItemState.IMPORTING);
    await progressed.promise;

    // Same destination, new id (a refreshed catalog can reassign the id for one SIF stem).
    const second = a.startImport(entry({ id: 'vllm-0.21-next' }));
    expect(second.id).toBe('vllm-0.21-next');
    expect(second.state).toBe(CatalogItemState.IMPORTING);
    expect(second.percentComplete).toBe(40);
    expect(launches).toBe(1);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );
    // Exactly one mirror key, still carrying the originating id.
    expect([...fake.raw.keys()].filter((k) => k.startsWith('test:catalog:import:'))).toEqual([KEY]);
    expect((await follower(dirB).getAllTransient()).get('vllm-0.21')?.state).toBe(
      CatalogItemState.IMPORTING,
    );

    gate.resolve();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(launches).toBe(1);
    expect(fake.raw.has(KEY)).toBe(false);
  });

  it('an import of a path being uninstalled answers 409 and touches nothing', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'OLD-SIF\n');
    await writeFile(join(dirA, 'vllm-0.21.sif.metadata.json'), '{}\n');
    const a = leader(dirA);

    // Park the SIF unlink so the removal is provably mid-flight.
    const unlinkHeld = deferred();
    fsFault.holdUnlinkSuffix = '.sif';
    fsFault.onUnlinkHeld = unlinkHeld.resolve;
    const removal = a.uninstall(entry());
    await unlinkHeld.promise;

    expect(() => a.startImport(entry())).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'MODULE_IN_USE' }),
    );
    expect(() => a.startImport(entry({ id: 'vllm-0.21-next' }))).toThrow(
      /uninstall is in progress/,
    );
    // No importer launched, no mirror written, and the files are still the removal's to delete.
    expect(fake.raw.has(KEY)).toBe(false);
    expect(events).toHaveLength(0);
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('OLD-SIF\n');

    fsFault.releaseUnlink?.();
    expect(await removal).toBe(true);
    await expect(readFile(join(dirA, 'vllm-0.21.sif'))).rejects.toMatchObject({ code: 'ENOENT' });
    // The path is free again: an import after the removal runs normally.
    const status = a.startImport(entry());
    expect(status.state).toBe(CatalogItemState.IMPORTING);
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('a demoted replica answers NOT_LEADER and issues no Redis command', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'OLD-SIF\n');
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const demoted = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      counting,
      (e) => events.push(e),
      logger,
      () => false,
    );

    fake.commands.length = 0;
    expect(() => demoted.startImport(entry())).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'NOT_LEADER' }),
    );
    await expect(demoted.uninstall(entry())).rejects.toMatchObject({
      statusCode: 503,
      code: 'NOT_LEADER',
    });

    // Nothing was dispatched, deleted or mirrored, and nothing was announced.
    expect(fake.commands).toEqual([]);
    expect(launches).toBe(0);
    expect(events).toHaveLength(0);
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('OLD-SIF\n');
  });

  it('a failure after demotion writes no FAILED over the successor marker', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const progressed = deferred();
    const gate = deferred();
    let leaderFlag = true;
    const failingLate: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        opts.onProgress(30);
        progressed.resolve();
        await gate.promise;
        throw new Error('pull failed');
      },
    };
    const a = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      failingLate,
      (e) => events.push(e),
      log,
      () => leaderFlag,
    );
    a.startImport(entry());
    // Let the leader's 30 % write land before the demotion, so the assertion below compares the
    // demoted process's behaviour against a real successor marker.
    await progressed.promise;
    leaderFlag = false;
    gate.resolve();
    await waitFor(() => log.error.mock.calls.length > 0);

    // The demoted process must not overwrite the last leader-written marker with its own FAILED.
    const mirrored = JSON.parse(fake.raw.get(KEY)!.value) as {
      state: string;
      percentComplete?: number;
    };
    expect(mirrored.state).toBe(CatalogItemState.IMPORTING);
    expect(mirrored.percentComplete).toBe(30);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED)).toBe(false);
  });
});

// #404 acceptance round 6: the import mirror is keyed by the destination SIF path (`sifName`), not
// by the catalog id, and every mutation or terminal announcement reached after an await carries a
// live leadership check in the same synchronous block.
describe('ModuleStoreService mirrored by SIF path and demotion boundaries (#404)', () => {
  const KEY = 'test:catalog:import:vllm-0.21';
  const NEXT_KEY = 'test:catalog:import:vllm-0.21-next';
  let dirA: string;
  let dirB: string;
  let events: ClusterEvent[];
  let fake: FakeRedis;

  beforeEach(async () => {
    dirA = await mkdtemp(join(tmpdir(), 'sardeenz-modules-p-'));
    dirB = await mkdtemp(join(tmpdir(), 'sardeenz-modules-q-'));
    events = [];
    fake = createFakeRedis();
  });

  afterEach(async () => {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });

  function store(
    dir: string,
    opts: {
      importer?: SifImporter;
      leader?: () => boolean;
      notifier?: ModuleNotifier;
    } = {},
  ): ModuleStoreService {
    return new ModuleStoreService(
      fake.client,
      'test',
      dir,
      opts.importer ?? new StubImporter(1),
      (e) => events.push(e),
      logger,
      opts.leader ?? (() => true),
      opts.notifier,
    );
  }

  const immediateImporter = (): SifImporter => ({
    kind: 'stub',
    import: (_entry, opts) => writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n'),
  });

  it('admits, reserves, mirrors and dispatches in one synchronous block', async () => {
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = store(dirA, { importer: counting });

    fake.commands.length = 0;
    const status = a.startImport(entry());
    // A Promise here would mean an await between the leader check and the launch, i.e. a window a
    // demotion could land in.
    expect(status).not.toBeInstanceOf(Promise);
    expect((status as { state?: string }).state).toBe(CatalogItemState.IMPORTING);
    // The display write was issued in the same block, before the importer had a chance to run.
    expect(fake.commands).toEqual([`set:${KEY}`]);
    expect(events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_STARTED)).toHaveLength(
      1,
    );

    await waitFor(() => launches === 1);
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect(launches).toBe(1);
  });

  it('a demotion parked before an uninstall unlink skips the unlink and throws NOT_LEADER', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'OLD-SIF\n');
    await writeFile(join(dirA, 'vllm-0.21.sif.metadata.json'), '{}\n');
    let leaderFlag = true;
    const a = store(dirA, { leader: () => leaderFlag });

    // Park the existence probe: the removal has been admitted and reserved the path, and the
    // demotion lands before it may submit any unlink.
    const held = deferred();
    fsFault.holdAccess = true;
    fsFault.onAccessHeld = held.resolve;
    let thrown: unknown;
    const removal = a.uninstall(entry()).catch((err: unknown) => {
      thrown = err;
      return false;
    });
    await held.promise;
    leaderFlag = false;
    fsFault.releaseAccess?.();
    await removal;

    expect(thrown).toMatchObject({ statusCode: 503, code: 'NOT_LEADER' });
    expect(await readFile(join(dirA, 'vllm-0.21.sif'), 'utf8')).toBe('OLD-SIF\n');
    expect(await readFile(join(dirA, 'vllm-0.21.sif.metadata.json'), 'utf8')).toBe('{}\n');
    expect(fake.commands.filter((c) => c.startsWith('del:'))).toEqual([]);
    expect(events).toHaveLength(0);

    // The throw released the path reservation: a re-promoted process can remove it normally.
    leaderFlag = true;
    expect(await a.uninstall(entry())).toBe(true);
  });

  it('a demotion during the terminal mirror DEL withholds COMPLETED and the notification', async () => {
    let leaderFlag = true;
    const createNotification = vi.fn(() => Promise.resolve());
    const a = store(dirA, {
      importer: immediateImporter(),
      leader: () => leaderFlag,
      notifier: { createNotification },
    });

    // Park the terminal DELETE so the demotion is observed while it is in flight.
    const delIssued = deferred();
    const delGate = deferred();
    const realDel = fake.client.del.bind(fake.client);
    Object.assign(fake.client, {
      del: (...keys: string[]) => {
        if (keys.includes(KEY)) {
          delIssued.resolve();
          return delGate.promise.then(() => realDel(...keys));
        }
        return realDel(...keys);
      },
    });

    a.startImport(entry());
    await delIssued.promise;
    leaderFlag = false;
    delGate.resolve();
    await waitFor(() => !fake.raw.has(KEY));
    await drainContinuations();

    // The delete had already been issued as leader; nothing after it may announce the completion.
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED)).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
    // Exactly the two display writes of this import — the 0 % marker and the terminal DEL — and
    // nothing after the demotion.
    expect(fake.commands.filter((c) => c.startsWith('set:'))).toEqual([`set:${KEY}`]);
    expect(fake.commands.filter((c) => c.startsWith('del:'))).toEqual([`del:${KEY}`]);
  });

  it('a demotion during the terminal FAILED write withholds the FAILED event and notification', async () => {
    let leaderFlag = true;
    const createNotification = vi.fn(() => Promise.resolve());
    const failing: SifImporter = {
      kind: 'stub',
      import: () => Promise.reject(new Error('pull failed')),
    };
    const a = store(dirA, {
      importer: failing,
      leader: () => leaderFlag,
      notifier: { createNotification },
    });

    const setIssued = deferred();
    const setGate = deferred();
    const realSet = fake.client.set.bind(fake.client) as (
      key: string,
      value: string,
      ...args: unknown[]
    ) => Promise<unknown>;
    Object.assign(fake.client, {
      set: (key: string, value: string, ...args: unknown[]) => {
        if (key === KEY && value.includes(`"${CatalogItemState.FAILED}"`)) {
          setIssued.resolve();
          return setGate.promise.then(() => realSet(key, value, ...args));
        }
        return realSet(key, value, ...args);
      },
    });

    a.startImport(entry());
    await setIssued.promise;
    leaderFlag = false;
    setGate.resolve();
    await waitFor(() => fake.raw.has(KEY));
    await drainContinuations();

    const mirrored = JSON.parse(fake.raw.get(KEY)!.value) as { state: string };
    expect(mirrored.state).toBe(CatalogItemState.FAILED);
    expect(events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_FAILED)).toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('an uninstall clears only its own path, so an id remapped to a new SIF keeps its import', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'OLD-SIF\n');
    const a = store(dirA);

    // Park the removal at its SIF unlink: it has admitted and reserved `vllm-0.21`.
    const unlinkHeld = deferred();
    fsFault.holdUnlinkSuffix = '.sif';
    fsFault.onUnlinkHeld = unlinkHeld.resolve;
    const removal = a.uninstall(entry());
    await unlinkHeld.promise;

    // A catalog refresh maps this id to a new SIF stem; an import for that new path starts.
    const remapped = entry({ sifName: 'vllm-0.21-next' });
    const started = a.startImport(remapped);
    expect(started.id).toBe('vllm-0.21');
    expect(started.state).toBe(CatalogItemState.IMPORTING);
    expect(fake.raw.has(NEXT_KEY)).toBe(true);

    // Resume the removal: it clears the mirror of its own path only.
    fsFault.releaseUnlink?.();
    expect(await removal).toBe(true);
    expect(fake.raw.has(KEY)).toBe(false);
    expect(fake.raw.has(NEXT_KEY)).toBe(true);
    const seen = await store(dirB, { leader: () => false }).getAllTransient();
    expect(seen.get('vllm-0.21-next')?.state).toBe(CatalogItemState.IMPORTING);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('a demotion observed across the mkdir await launches nothing and writes nothing', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let launches = 0;
    const counting: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        launches++;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    let leaderFlag = true;
    const a = new ModuleStoreService(
      fake.client,
      'test',
      dirA,
      counting,
      (e) => events.push(e),
      log,
      () => leaderFlag,
    );

    // Park runImport's first await (the entry mkdir): A has admitted, reserved the path and issued
    // the 0 % marker, but has not reached the importer.
    const held = deferred();
    fsFault.holdMkdir = true;
    fsFault.onMkdirHeld = held.resolve;
    fake.commands.length = 0;
    expect(a.startImport(entry()).state).toBe(CatalogItemState.IMPORTING);
    await held.promise;
    leaderFlag = false;
    fsFault.releaseMkdir?.();
    await waitFor(() => log.warn.mock.calls.length > 0);

    // The dispatch was abandoned: no pull, no temp bytes, no progress or terminal write.
    expect(launches).toBe(0);
    expect(await readdir(dirA)).toEqual([]);
    expect(fake.commands).toEqual([`set:${KEY}`]);
    expect(JSON.parse(fake.raw.get(KEY)!.value)).toMatchObject({
      state: CatalogItemState.IMPORTING,
      percentComplete: 0,
    });
    expect(events.map((e) => e.type)).toEqual([ClusterEventType.CATALOG_IMPORT_STARTED]);

    // The reservation was released (identity-checked): a re-promoted process imports normally.
    leaderFlag = true;
    expect(a.startImport(entry()).state).toBe(CatalogItemState.IMPORTING);
    await waitFor(() => launches === 1);
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('a remapped id imports each destination path instead of answering for another', async () => {
    const progressedX = deferred();
    const progressedY = deferred();
    const gateX = deferred();
    const gateY = deferred();
    const launched: string[] = [];
    const gated: SifImporter = {
      kind: 'stub',
      import: async (e, opts) => {
        launched.push(e.sifName);
        opts.onProgress(e.sifName === 'vllm-0.21' ? 40 : 70);
        if (e.sifName === 'vllm-0.21') {
          progressedX.resolve();
          await gateX.promise;
        } else {
          progressedY.resolve();
          await gateY.promise;
        }
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = store(dirA, { importer: gated });

    // X (id I) is importing; a catalog refresh then maps the same id I to Y.
    a.startImport(entry());
    await progressedX.promise;
    const y = entry({ sifName: 'vllm-0.21-next' });

    // A different path must launch its own importer, not echo X's percentage.
    const started = a.startImport(y);
    expect(started.state).toBe(CatalogItemState.IMPORTING);
    expect(started.percentComplete).toBe(0);
    await waitFor(() => launched.length === 2);
    expect(launched).toEqual(['vllm-0.21', 'vllm-0.21-next']);
    await progressedY.promise;

    // Each path answers with its own progress (same id in both statuses).
    expect(a.startImport(entry()).percentComplete).toBe(40);
    expect(a.startImport(y).percentComplete).toBe(70);
    expect(launched).toHaveLength(2);
    const mirroredX = JSON.parse(fake.raw.get(KEY)!.value) as { id: string };
    const mirroredY = JSON.parse(fake.raw.get(NEXT_KEY)!.value) as { id: string };
    expect(mirroredX.id).toBe('vllm-0.21');
    expect(mirroredY.id).toBe('vllm-0.21');

    // Removing the finished X is not blocked by Y's live import and leaves Y's mirror alone.
    gateX.resolve();
    await waitFor(
      () => events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED).length === 1,
    );
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(NEXT_KEY)).toBe(true);
    const stillImportingY = JSON.parse(fake.raw.get(NEXT_KEY)!.value) as { state: string };
    expect(stillImportingY.state).toBe(CatalogItemState.IMPORTING);

    gateY.resolve();
    await waitFor(
      () => events.filter((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED).length === 2,
    );
  });

  it('an uninstall of a remapped path is not blocked by another path importing the same id', async () => {
    const progressed = deferred();
    const gate = deferred();
    const gated: SifImporter = {
      kind: 'stub',
      import: async (_entry, opts) => {
        opts.onProgress(40);
        progressed.resolve();
        await gate.promise;
        await writeFile(opts.tmpPath, 'SARDEENZ-DEV-STUB-SIF\n');
      },
    };
    const a = store(dirA, { importer: gated });
    await writeFile(join(dirA, 'vllm-0.21-next.sif'), 'OLD-NEXT-SIF\n');
    await writeFile(join(dirA, 'vllm-0.21-next.sif.metadata.json'), '{}\n');

    a.startImport(entry());
    await progressed.promise;
    // The same id now owns Y, which carries a stale marker of its own.
    await fake.client.set(
      NEXT_KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'old' }),
    );

    // X's import on another path neither answers for nor blocks Y's removal.
    expect(await a.uninstall(entry({ sifName: 'vllm-0.21-next' }))).toBe(true);
    expect(fake.raw.has(NEXT_KEY)).toBe(false);
    expect(fake.raw.has(KEY)).toBe(true);
    const mirroredX = JSON.parse(fake.raw.get(KEY)!.value) as { state: string };
    expect(mirroredX.state).toBe(CatalogItemState.IMPORTING);
    await expect(readFile(join(dirA, 'vllm-0.21-next.sif'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    gate.resolve();
    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
  });

  it('getAllTransient() is keyed by the destination SIF path, not the catalog id', async () => {
    await fake.client.set(
      KEY,
      JSON.stringify({
        id: 'vllm-0.21-old',
        state: CatalogItemState.IMPORTING,
        percentComplete: 20,
      }),
      'PX',
      300_000,
    );
    const seen = await store(dirB, { leader: () => false }).getAllTransient();
    expect([...seen.keys()]).toEqual(['vllm-0.21']);
    expect(seen.get('vllm-0.21')?.id).toBe('vllm-0.21-old');
  });
});
