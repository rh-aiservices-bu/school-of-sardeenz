// @vitest-environment node
import { describe, it, expect, vi, type MockInstance } from 'vitest';
import { Protocol } from '@sardeenz/types';
import { CatalogService, type CatalogLogger } from '../catalog-service.js';
import { ControlPlaneError } from '../../errors.js';
import { createFakeRedis } from './fake-redis.js';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

interface ServiceDeps {
  fetch?: typeof fetch;
  readFile?: (path: string) => Promise<string>;
  allowInsecureCatalog?: boolean;
}

// A service on its own fresh fake Redis: every test starts with an empty shared snapshot, so
// load() is a miss that fetches from the (stubbed) source exactly as the old lazy cache did.
function makeService(source: string, log: CatalogLogger, deps: ServiceDeps = {}): CatalogService {
  return new CatalogService(createFakeRedis().client, 'test', source, log, deps);
}

const VALID = `
apiVersion: sardeenz.io/v1
kind: RunnerCatalog
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: desc
    engine: vLLM
    runnerType: vllm
    version: "0.21"
    image: oras://quay.io/x/vllm:0.21@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    sifName: vllm-0.21
    protocol: openai
    tags: [llm, cuda]
    minVRAMGiB: 16
`;

describe('CatalogService.parse (via file source)', () => {
  it('parses a valid catalog and keeps optional fields', async () => {
    const svc = makeService('/catalog.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]).toMatchObject({
      id: 'vllm-0.21',
      runnerType: 'vllm',
      sifName: 'vllm-0.21',
      protocol: 'openai',
      minVRAMGiB: 16,
      tags: ['llm', 'cuda'],
    });
  });

  it('skips entries missing required fields but keeps valid ones', async () => {
    const yaml = `
runners:
  - id: good
    title: Good
    description: d
    runnerType: vllm
    version: "1"
    image: oras://x/y:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    sifName: good
    protocol: openai
  - id: bad
    title: Missing fields
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries.map((e) => e.id)).toEqual(['good']);
  });

  it('rejects entries with a path-traversal sifName', async () => {
    const yaml = `
runners:
  - id: evil
    title: Evil
    description: d
    runnerType: vllm
    version: "1"
    image: oras://x/y:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    sifName: ../../etc/x
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
  });

  it('deduplicates entries by id', async () => {
    const yaml = `
runners:
  - { id: dup, title: A, description: d, runnerType: vllm, version: "1", image: "oras://x:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sifName: dup, protocol: openai }
  - { id: dup, title: B, description: d, runnerType: vllm, version: "2", image: "oras://x:2@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sifName: dup, protocol: openai }
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(1);
  });

  it('deduplicates entries by sifName (aliasing the same module file)', async () => {
    const yaml = `
runners:
  - { id: a, title: A, description: d, runnerType: vllm, version: "1", image: "oras://x:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sifName: shared, protocol: openai }
  - { id: b, title: B, description: d, runnerType: vllm, version: "2", image: "oras://x:2@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sifName: shared, protocol: openai }
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries.map((e) => e.id)).toEqual(['a']);
  });

  it('throws when the runners array is missing', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve('apiVersion: x'),
    });
    await expect(svc.load()).rejects.toThrow(/runners/);
  });

  it('defaults maxTensorParallelism and kvCacheElasticSharing when absent', async () => {
    const svc = makeService('/catalog.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });
    const snap = await svc.load();
    expect(snap.entries[0].maxTensorParallelism).toBe(1);
    expect(snap.entries[0].kvCacheElasticSharing).toBe(false);
    expect(snap.entries[0].supportedModelTypes).toBeUndefined();
    expect(snap.entries[0].features).toBeUndefined();
  });

  it('parses capability fields when present', async () => {
    const yaml = `
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: desc
    runnerType: vllm
    version: "0.21"
    image: oras://quay.io/x/vllm:0.21@sha256:${'a'.repeat(64)}
    sifName: vllm-0.21
    protocol: openai
    supportedModelTypes: [LLM]
    supportedDeviceTypes: [CUDA]
    supportedSleepLevels: [L1_HOST_RAM]
    maxTensorParallelism: 8
    kvCacheElasticSharing: true
    features:
      streamingInference: true
      prefixCaching: false
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries[0]).toMatchObject({
      supportedModelTypes: ['LLM'],
      supportedDeviceTypes: ['CUDA'],
      supportedSleepLevels: ['L1_HOST_RAM'],
      maxTensorParallelism: 8,
      kvCacheElasticSharing: true,
      features: { streamingInference: true, prefixCaching: false },
    });
  });

  it('ignores capability fields with the wrong type', async () => {
    const yaml = `
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: desc
    runnerType: vllm
    version: "0.21"
    image: oras://quay.io/x/vllm:0.21@sha256:${'a'.repeat(64)}
    sifName: vllm-0.21
    protocol: openai
    maxTensorParallelism: "eight"
    kvCacheElasticSharing: "yes"
    features: [not, an, object]
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries[0].maxTensorParallelism).toBe(1);
    expect(snap.entries[0].kvCacheElasticSharing).toBe(false);
    expect(snap.entries[0].features).toBeUndefined();
  });
});

describe('CatalogService ORAS image digest pinning', () => {
  it('rejects an ORAS image without an @sha256: digest', async () => {
    const yaml = `
runners:
  - id: nodigest
    title: No Digest
    description: d
    runnerType: vllm
    version: "1"
    image: oras://quay.io/x/vllm:0.21
    sifName: nodigest
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
  });

  it('accepts an ORAS image with an @sha256: digest', async () => {
    const yaml = `
runners:
  - id: digest
    title: Digest
    description: d
    runnerType: vllm
    version: "1"
    image: oras://quay.io/x/vllm:0.21@sha256:${'a'.repeat(64)}
    sifName: digest
    protocol: openai
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries.map((e) => e.id)).toEqual(['digest']);
  });

  it('accepts a non-ORAS image without a digest (local dev)', async () => {
    const yaml = `
runners:
  - id: local
    title: Local
    description: d
    runnerType: vllm
    version: "1"
    image: /modules/vllm-0.21.sif
    sifName: local
    protocol: openai
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries.map((e) => e.id)).toEqual(['local']);
  });
});

describe('CatalogService http source', () => {
  it('fetches over http and caches until refresh', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(VALID, { status: 200 })));
    const fetchImpl = fetchMock as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });

    await svc.load();
    await svc.load(); // cached — no second fetch
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await svc.refresh(); // forces a re-fetch
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [URL, RequestInit];
    expect(url.origin + url.pathname).toBe('https://example.com/runners.yaml');
    expect(url.searchParams.get('_sardeenz_refresh')).toMatch(/^\d+$/);
    expect(init.cache).toBe('no-store');
    expect(init.headers).toMatchObject({
      'Cache-Control': 'no-cache, no-store',
      Pragma: 'no-cache',
    });
  });

  it('throws on a non-ok http response', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response('nope', { status: 404, statusText: 'Not Found' })),
    ) as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });
    await expect(svc.load()).rejects.toThrow(/404/);
  });

  it('throws on an http:// catalog source without allowInsecureCatalog', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const svc = makeService('http://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });
    await expect(svc.load()).rejects.toThrow(/http:\/\//);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows an http:// catalog source with allowInsecureCatalog opted in', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(VALID, { status: 200 })),
    ) as unknown as typeof fetch;
    const svc = makeService('http://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
      allowInsecureCatalog: true,
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a response whose declared content-length is over the 1 MiB cap', async () => {
    const bytes = 1024 * 1024 + 1;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(Buffer.alloc(bytes, 'x'), {
          status: 200,
          headers: { 'content-length': String(bytes) },
        }),
      ),
    ) as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });

    await expect(svc.load()).rejects.toThrow(/1048576-byte limit/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a chunked response streamed past the 1 MiB cap', async () => {
    // No content-length is declared, so the streamed byte counter is the bound.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(4096));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(stream, { status: 200 })),
    ) as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });

    await expect(svc.load()).rejects.toThrow(/1048576-byte limit/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports an over-cap failure as the typed CATALOG_FETCH_FAILED 502', async () => {
    const bytes = 1024 * 1024 + 1;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response('x', { status: 200, headers: { 'content-length': String(bytes) } }),
      ),
    ) as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });

    const error: unknown = await svc.load().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({ statusCode: 502, code: 'CATALOG_FETCH_FAILED' });
    expect((error as Error).message).toMatch(/1048576-byte limit/);
  });

  it('bounds the body of a non-ok response through the same cap', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(4096));
        controller.close();
      },
    });
    const fetchImpl = vi.fn(() =>
      Promise.resolve(new Response(stream, { status: 500, statusText: 'Internal Server Error' })),
    ) as unknown as typeof fetch;
    const svc = makeService('https://example.com/runners.yaml', logger, {
      fetch: fetchImpl,
    });

    // The status failure is what surfaces; the drain must not turn a 500 into the size error.
    await expect(svc.load()).rejects.toThrow(/500 Internal Server Error/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('CatalogService protocol validation (#125)', () => {
  it('loudly rejects an entry missing protocol', async () => {
    const yaml = `
runners:
  - id: noproto
    title: No Protocol
    description: d
    runnerType: vllm
    version: "1"
    image: oras://x/y:1@sha256:${'a'.repeat(64)}
    sifName: noproto
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
    expect(snap.invalidEntries).toEqual([
      { id: 'noproto', reason: expect.stringMatching(/protocol/i) as string },
    ]);
    expect(logger.error).toHaveBeenCalled();
  });

  it('rejects an invalid protocol value', async () => {
    const yaml = `
runners:
  - id: badproto
    title: Bad Protocol
    description: d
    runnerType: vllm
    version: "1"
    image: oras://x/y:1@sha256:${'a'.repeat(64)}
    sifName: badproto
    protocol: grpc
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
    expect(snap.invalidEntries).toEqual([
      { id: 'badproto', reason: expect.stringMatching(/protocol/i) as string },
    ]);
  });

  it('parses entrypoint when present', async () => {
    const yaml = `
runners:
  - id: mlserver-1.6
    title: MLServer
    description: d
    runnerType: mlserver
    version: "1.6"
    image: oras://x/y:1@sha256:${'a'.repeat(64)}
    sifName: mlserver-1.6
    protocol: oip
    entrypoint: [python3, -m, sardeenz_mlserver_runner]
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries[0].entrypoint).toEqual(['python3', '-m', 'sardeenz_mlserver_runner']);
  });

  it('ignores non-array entrypoint', async () => {
    const yaml = `
runners:
  - id: mlserver-1.6
    title: MLServer
    description: d
    runnerType: mlserver
    version: "1.6"
    image: oras://x/y:1@sha256:${'a'.repeat(64)}
    sifName: mlserver-1.6
    protocol: oip
    entrypoint: "not-an-array"
`;
    const svc = makeService('/c.yaml', logger, { readFile: () => Promise.resolve(yaml) });
    const snap = await svc.load();
    expect(snap.entries[0].entrypoint).toBeUndefined();
  });
});

describe('CatalogService.resolveRunnerMetadata', () => {
  const CATALOG = `
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: d
    runnerType: vllm
    version: "0.21"
    image: oras://x/y:1@sha256:${'a'.repeat(64)}
    sifName: vllm-0.21
    protocol: openai
  - id: mlserver-1.6
    title: MLServer
    description: d
    runnerType: mlserver
    version: "1.6"
    image: oras://x/y:2@sha256:${'a'.repeat(64)}
    sifName: mlserver-1.6
    protocol: oip
    entrypoint: [python3, -m, sardeenz_mlserver_runner]
`;

  it('resolves protocol + entrypoint for a cataloged oip runnerType', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(CATALOG),
    });
    await svc.load();
    expect(await svc.resolveRunnerMetadata('mlserver')).toEqual({
      protocol: Protocol.oip,
      entrypoint: ['python3', '-m', 'sardeenz_mlserver_runner'],
    });
  });

  it('resolves protocol without entrypoint for a cataloged openai runnerType', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(CATALOG),
    });
    await svc.load();
    expect(await svc.resolveRunnerMetadata('vllm')).toEqual({ protocol: Protocol.openai });
  });

  it('defaults to openai for an unknown runnerType', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(CATALOG),
    });
    await svc.load();
    expect(await svc.resolveRunnerMetadata('unknown')).toEqual({ protocol: Protocol.openai });
  });

  it('defaults to openai (never throws) when the catalog source fails to load', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.reject(new Error('ENOENT')),
    });
    await expect(svc.resolveRunnerMetadata('mlserver')).resolves.toEqual({
      protocol: Protocol.openai,
    });
  });
});

describe('CatalogService shim provenance (#287)', () => {
  const SHIM = '337e0aeba53554c42b5e920011ed592fd4f30e8b';

  const catalog = (shimLine: string) => `
runners:
  - id: vllm-0.21
    title: vLLM 0.21
    description: desc
    runnerType: vllm
    version: "0.21"
    image: oras://quay.io/x/vllm:0.21@sha256:${'a'.repeat(64)}
    sifName: vllm-0.21
    protocol: openai
${shimLine}
`;

  it('keeps a valid 40-char lowercase shimSource', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(catalog(`    shimSource: ${SHIM}`)),
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0].shimSource).toBe(SHIM);
  });

  it('skips an entry whose shimSource is not 40 lowercase hex', async () => {
    for (const bad of ['XYZ', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40)]) {
      const svc = makeService('/c.yaml', logger, {
        readFile: () => Promise.resolve(catalog(`    shimSource: ${bad}`)),
      });
      const snap = await svc.load();
      expect(snap.entries).toHaveLength(0);
      expect(snap.invalidEntries[0].reason).toMatch(/shimSource/);
    }
  });

  it('skips an entry whose shimSource is not a string', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(catalog('    shimSource: 123456')),
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
    expect(snap.invalidEntries[0].reason).toMatch(/shimSource/);
  });

  it('accepts an entry without shimSource', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(catalog('')),
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0].shimSource).toBeUndefined();
  });

  it('truncates an oversized invalid shimSource in the reason and the log', async () => {
    const huge = 'a'.repeat(4096);
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(catalog(`    shimSource: ${huge}`)),
    });
    const snap = await svc.load();
    expect(snap.entries).toHaveLength(0);
    const reason = snap.invalidEntries[0].reason;
    expect(reason).toMatch(/shimSource/);
    expect(reason).toContain('…');
    expect(reason).not.toContain(huge);
    expect(reason.length).toBeLessThan(200);
    const logged = logger.warn.mock.calls.at(-1)?.[0] as { shimSource: string };
    expect(logged.shimSource).toContain('…');
    expect(logged.shimSource.length).toBeLessThan(100);
  });
});

describe('CatalogService YAML alias bound (#287)', () => {
  // Classic "billion laughs" shape: each anchor aliases the previous one nine times.
  const ALIAS_BOMB = `
a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]
b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]
c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]
d: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]
e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]
f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e]
runners: []
`;

  it('rejects a document whose alias expansion exceeds the cap', async () => {
    const svc = makeService('/c.yaml', logger, {
      readFile: () => Promise.resolve(ALIAS_BOMB),
    });
    await expect(svc.load()).rejects.toThrow(/alias/i);
  });
});

// #404: the snapshot lives in Redis so two replicas over the same Redis answer identically.
describe('CatalogService shared snapshot (#404)', () => {
  const SNAPSHOT_KEY = 'test:catalog:snapshot';

  it('load() fetches once on a miss and writes the shared snapshot', async () => {
    const fake = createFakeRedis();
    const readFile = vi.fn(() => Promise.resolve(VALID));
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', logger, { readFile });

    const snap = await svc.load();

    expect(readFile).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fake.raw.get(SNAPSHOT_KEY)!.value)).toMatchObject({
      source: '/c.yaml',
      fetchedAt: snap.fetchedAt,
    });
  });

  it('a second replica reads the snapshot without touching the source', async () => {
    const fake = createFakeRedis();
    const a = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });
    const b = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.reject(new Error('must not fetch')),
    });

    const snapA = await a.load();
    const snapB = await b.load();

    expect(snapB.fetchedAt).toBe(snapA.fetchedAt);
    expect(snapB.entries.map((e) => e.id)).toEqual(['vllm-0.21']);
  });

  it('refresh() on one replica is visible to load() on the other', async () => {
    const fake = createFakeRedis();
    const a = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });
    await a.load();
    const refreshed = await a.refresh();

    const b = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.reject(new Error('must not fetch')),
    });
    expect((await b.load()).fetchedAt).toBe(refreshed.fetchedAt);
  });

  it('load() prefers Redis over the source when both could answer', async () => {
    const fake = createFakeRedis();
    const seeded = {
      source: '/c.yaml',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      entries: [],
      invalidEntries: [],
    };
    await fake.client.set(SNAPSHOT_KEY, JSON.stringify(seeded));
    const readFile = vi.fn(() => Promise.resolve(VALID));
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', logger, { readFile });

    const snap = await svc.load();

    expect(snap.fetchedAt).toBe(seeded.fetchedAt);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('a malformed snapshot value is refetched and rewritten', async () => {
    const fake = createFakeRedis();
    await fake.client.set(SNAPSHOT_KEY, '{not json');
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', log, {
      readFile: () => Promise.resolve(VALID),
    });

    const snap = await svc.load();

    expect(snap.entries.map((e) => e.id)).toEqual(['vllm-0.21']);
    const rewritten = JSON.parse(fake.raw.get(SNAPSHOT_KEY)!.value) as { entries: unknown[] };
    expect(rewritten.entries).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith(
      { key: SNAPSHOT_KEY },
      expect.stringMatching(/malformed/i),
    );
  });

  it('a snapshot from a different source is refetched and rewritten', async () => {
    const fake = createFakeRedis();
    await fake.client.set(
      SNAPSHOT_KEY,
      JSON.stringify({
        source: 'https://old.example.com/runners.yaml',
        fetchedAt: '2026-01-01T00:00:00.000Z',
        entries: [],
        invalidEntries: [],
      }),
    );
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const readFile = vi.fn(() => Promise.resolve(VALID));
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', log, { readFile });

    const snap = await svc.load();

    expect(readFile).toHaveBeenCalledTimes(1);
    expect(snap.source).toBe('/c.yaml');
    expect(snap.fetchedAt).not.toBe('2026-01-01T00:00:00.000Z');
    expect(JSON.parse(fake.raw.get(SNAPSHOT_KEY)!.value)).toMatchObject({ source: '/c.yaml' });
    expect(log.warn).toHaveBeenCalledWith(
      {
        key: SNAPSHOT_KEY,
        storedSource: 'https://old.example.com/runners.yaml',
        source: '/c.yaml',
      },
      expect.stringMatching(/different source/i),
    );
  });

  it('a warm http:// snapshot cannot bypass the opt-out on load() or refresh()', async () => {
    const fake = createFakeRedis();
    const fetchImpl = vi.fn(() => Promise.resolve(new Response(VALID, { status: 200 })));
    // The snapshot was published while the operator explicitly opted in to plaintext http.
    const optedIn = new CatalogService(
      fake.client,
      'test',
      'http://example.com/runners.yaml',
      logger,
      { fetch: fetchImpl as unknown as typeof fetch, allowInsecureCatalog: true },
    );
    expect((await optedIn.load()).entries).toHaveLength(1);

    // The same URL after a restart with the opt-out gone must reject on every entry point: the
    // shared snapshot has no TTL, so serving it would outlive the opt-out indefinitely.
    const cold = new CatalogService(
      fake.client,
      'test',
      'http://example.com/runners.yaml',
      logger,
      {
        fetch: fetchImpl as unknown as typeof fetch,
      },
    );
    await expect(cold.load()).rejects.toThrow(/http:\/\//);
    await expect(cold.refresh()).rejects.toThrow(/http:\/\//);
    // Neither path reached the network: the policy is enforced before the snapshot is even read.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a Redis read error fails load()', async () => {
    const fake = createFakeRedis();
    (vi.spyOn(fake.client, 'get') as unknown as MockInstance).mockRejectedValue(
      new Error('redis down'),
    );
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });

    await expect(svc.load()).rejects.toThrow(/redis down/);
  });

  it('a Redis write error fails refresh()', async () => {
    const fake = createFakeRedis();
    (vi.spyOn(fake.client, 'set') as unknown as MockInstance).mockRejectedValue(
      new Error('redis down'),
    );
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });

    await expect(svc.refresh()).rejects.toThrow(/redis down/);
  });

  it('resolveRunnerMetadata / resolveProtocolStrict stay fail-open when the Redis read fails', async () => {
    const fake = createFakeRedis();
    (vi.spyOn(fake.client, 'get') as unknown as MockInstance).mockRejectedValue(
      new Error('redis down'),
    );
    const svc = new CatalogService(fake.client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve(VALID),
    });

    await expect(svc.resolveProtocolStrict('vllm')).resolves.toBeNull();
    await expect(svc.resolveRunnerMetadata('vllm')).resolves.toEqual({ protocol: Protocol.openai });
  });
});
