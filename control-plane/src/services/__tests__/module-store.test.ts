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
    // No transient status once completed (state is fs-derived).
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
    );
    // Two concurrent claims on one leader: SET NX lets exactly one launch the importer.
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

  it('a successful import deletes the marker', async () => {
    const a = service(dirA);
    const b = service(dirB);
    await a.startImport(entry());
    expect((await b.getAllTransient()).size).toBe(1);

    await waitFor(() => events.some((e) => e.type === ClusterEventType.CATALOG_IMPORT_COMPLETED));
    expect((await b.getAllTransient()).size).toBe(0);
    expect(fake.raw.has(KEY)).toBe(false);
  });

  it('uninstall deletes the marker', async () => {
    await writeFile(join(dirA, 'vllm-0.21.sif'), 'x');
    await fake.client.set(
      KEY,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.FAILED, error: 'x' }),
    );
    const a = service(dirA);
    expect(await a.uninstall(entry())).toBe(true);
    expect(fake.raw.has(KEY)).toBe(false);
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
