import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CatalogItemState } from '@sardeenz/types';

import {
  canConnect,
  createHarness,
  createReplicaHarness,
  type TestHarness,
} from './helpers/harness.js';
import { CatalogService, type CatalogEntry } from '../../services/catalog-service.js';
import { ModuleStoreService } from '../../services/module-store.js';
import { StubImporter, type SifImporter } from '../../services/sif-importer.js';
import { buildCatalogView } from '../../services/catalog-view.js';
import { redisKey } from '../../clients/redis.js';

const AVAILABLE = await canConnect();

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const DIGEST = 'a'.repeat(64);

const CATALOG = `
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: d
    runnerType: vllm
    version: "0.21"
    image: oras://quay.io/x/vllm:0.21@sha256:${DIGEST}
    sifName: vllm-0.21
    protocol: openai
`;

function entry(): CatalogEntry {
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
  };
}

async function waitFor(pred: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

// #404: two replicas (independent connections, one key prefix) over one real Redis must answer the
// same catalog view — the snapshot and any in-flight import state live in Redis, not per process.
describe.skipIf(!AVAILABLE)('shared catalog read model (#404)', () => {
  let harness: TestHarness;
  let replica: TestHarness;
  let dirA: string;
  let dirB: string;

  const catalogService = (h: TestHarness, readFile: () => Promise<string>) =>
    new CatalogService(h.redis, h.keyPrefix, '/catalog.yaml', logger, { readFile });

  const moduleStore = (h: TestHarness, dir: string, importer: SifImporter = new StubImporter(1)) =>
    new ModuleStoreService(h.redis, h.keyPrefix, dir, importer, () => {}, logger);

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    replica = await createReplicaHarness(harness);
    dirA = await mkdtemp(join(tmpdir(), 'sardeenz-catalog-a-'));
    dirB = await mkdtemp(join(tmpdir(), 'sardeenz-catalog-b-'));
  });

  afterEach(async () => {
    if (replica) await replica.teardown();
    if (harness) await harness.teardown();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });

  it('refresh() on replica A is load() on replica B', async () => {
    const a = catalogService(harness, () => Promise.resolve(CATALOG));
    const refreshed = await a.refresh();

    const b = catalogService(replica, () => Promise.resolve('runners: []\n'));
    const loaded = await b.load();

    expect(loaded.fetchedAt).toBe(refreshed.fetchedAt);
    expect(loaded.entries.map((e) => e.id)).toEqual(['vllm-0.21']);
  });

  it('B never fetches the source when A published the snapshot', async () => {
    const a = catalogService(harness, () => Promise.resolve(CATALOG));
    await a.load();

    const b = catalogService(replica, () => Promise.reject(new Error('must not fetch')));
    await expect(b.load()).resolves.toMatchObject({ source: '/catalog.yaml' });
  });

  it('an IMPORTING marker on A is read by B and expires after its TTL', async () => {
    const key = redisKey(harness.keyPrefix, 'catalog', 'import', 'vllm-0.21');
    await replica.redis.set(
      key,
      JSON.stringify({ id: 'vllm-0.21', state: CatalogItemState.IMPORTING, percentComplete: 40 }),
      'EX',
      1,
    );
    const a = moduleStore(harness, dirA);
    const b = moduleStore(replica, dirB);
    expect((await a.getAllTransient()).size).toBe(1);
    expect((await b.getAllTransient()).size).toBe(1);

    // A real 1 s TTL: the only way to prove Redis, not a fake clock, expires the marker.
    await new Promise((r) => setTimeout(r, 1100));

    expect((await a.getAllTransient()).size).toBe(0);
    expect((await b.getAllTransient()).size).toBe(0);
  });

  it('a claim key is not display data: getAllTransient ignores it', async () => {
    // Real Redis glob semantics: `{prefix}:catalog:import:*` must not match the claim key segment.
    await harness.redis.set(
      redisKey(harness.keyPrefix, 'catalog', 'import-claim', 'vllm-0.21'),
      'owner-token',
      'PX',
      30_000,
    );
    const a = moduleStore(harness, dirA);
    expect((await a.getAllTransient()).size).toBe(0);
  });

  it('a real import on A is visible from B mid-flight and gone after completion', async () => {
    const a = moduleStore(harness, dirA, new StubImporter(1500));
    const b = moduleStore(replica, dirB);
    const claimKey = redisKey(harness.keyPrefix, 'catalog', 'import-claim', 'vllm-0.21');

    await a.startImport(entry());
    await waitFor(async () => (await b.getAllTransient()).has('vllm-0.21'));
    expect(await replica.redis.exists(claimKey)).toBe(1);
    // Wait for the marker to be gone from B (the success DEL), not for the file to appear on A:
    // the rename and the DEL are two steps, and observing the SIF says nothing about the DEL.
    await waitFor(async () => (await b.getAllTransient()).size === 0);
    await waitFor(async () => (await replica.redis.exists(claimKey)) === 0);

    const transient = await b.getAllTransient();
    expect(transient.size).toBe(0);
    expect((await a.listImportedStems()).has('vllm-0.21')).toBe(true);
    const view = buildCatalogView(
      {
        source: 'test',
        fetchedAt: new Date().toISOString(),
        entries: [entry()],
        invalidEntries: [],
      },
      await b.listImportedModules(),
      transient,
    );
    expect(view.runners[0].status.state).toBe(CatalogItemState.NOT_IMPORTED);
  });

  it('a FAILED import persists across replicas and connections', async () => {
    const failing: SifImporter = {
      kind: 'stub',
      import: () => Promise.reject(new Error('pull failed')),
    };
    const a = moduleStore(harness, dirA, failing);
    await a.startImport(entry());

    const b = moduleStore(replica, dirB);
    await waitFor(
      async () => (await b.getAllTransient()).get('vllm-0.21')?.state === CatalogItemState.FAILED,
    );
    const failed = (await b.getAllTransient()).get('vllm-0.21');
    expect(failed?.state).toBe(CatalogItemState.FAILED);
    expect(failed?.error).toContain('pull failed');
    // FAILED persists, but the single-flight claim is released so a retry can claim it.
    const claimKey = redisKey(harness.keyPrefix, 'catalog', 'import-claim', 'vllm-0.21');
    await waitFor(async () => (await replica.redis.exists(claimKey)) === 0);

    // A fresh connection over the same Redis still sees it: the state is durable, not memoized.
    await replica.teardown();
    replica = await createReplicaHarness(harness);
    const again = (await moduleStore(replica, dirB).getAllTransient()).get('vllm-0.21');
    expect(again?.state).toBe(CatalogItemState.FAILED);
  });
});
