// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerMemoryProfileRoutes } from '../memory-profiles.js';
import { ControlPlaneError } from '../../errors.js';
import type { RouteDeps } from '../deps.js';

const WEIGHTS_DIR = '/weights';

function buildApp(overrides: Partial<{ findBest: ReturnType<typeof vi.fn> }> = {}): {
  app: FastifyInstance;
  findBest: ReturnType<typeof vi.fn>;
} {
  const findBest =
    overrides.findBest ??
    vi.fn(() => Promise.resolve(null));
  const deps = {
    config: { weightsDir: WEIGHTS_DIR } as unknown as RouteDeps['config'],
    memoryProfiles: { findBest } as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ControlPlaneError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: (error as Error).message, code: 'INTERNAL_ERROR' });
  });
  registerMemoryProfileRoutes(app, deps);
  return { app, findBest };
}

const SAMPLE_ROW = {
  id: '00000000-0000-0000-0000-000000000001',
  weightsPath: '/weights/org/model',
  runnerType: 'vllm',
  engineArgs: ['--max-num-seqs=32'],
  tensorParallel: 1,
  deviceType: 'CUDA',
  deviceCount: 1,
  loadedBytes: 4 * 1024 ** 3,
  peakBytes: 8 * 1024 ** 3,
  samples: 3,
  measuredAt: new Date('2026-12-01T00:00:00.000Z'),
  source: 'nvml',
};

describe('GET /api/v1/memory-profiles', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 200 with null profile for unknown weightsPath', async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/weights/unknown/model',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ profile: null });
  });

  it('returns 200 with profile when found', async () => {
    const findBest = vi.fn(() => Promise.resolve(SAMPLE_ROW));
    const { app } = buildApp({ findBest });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/weights/org/model',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ profile: Record<string, unknown> }>();
    expect(body.profile).toMatchObject({
      weightsPath: '/weights/org/model',
      peakBytes: 8 * 1024 ** 3,
      runnerType: 'vllm',
      deviceType: 'CUDA',
    });
    expect(body.profile.measuredAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('rejects missing weightsPath', async () => {
    const { app } = buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/memory-profiles' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects repeated weightsPath', async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/weights/a&weightsPath=/weights/b',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects path outside weightsDir', async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/etc/passwd',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects traversal that resolves outside weightsDir', async () => {
    const { app } = buildApp();
    const encoded = encodeURIComponent('/etc/passwd');
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/memory-profiles?weightsPath=${encoded}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('best-by-peak is proven by the store query (findBest orders by peakBytes DESC)', async () => {
    // The route delegates ranking to the store; we verify the store receives the normalized path
    // and the route returns whatever the store ranks highest.
    const higherRow = { ...SAMPLE_ROW, peakBytes: 16 * 1024 ** 3, runnerType: 'vllm-large' };
    const findBest = vi.fn(() => Promise.resolve(higherRow));
    const { app } = buildApp({ findBest });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/weights/org/model/',
    });
    expect(findBest).toHaveBeenCalledWith('/weights/org/model');
    expect(res.json()).toMatchObject({ profile: { peakBytes: 16 * 1024 ** 3 } });
  });

  it('normalizes trailing slash before lookup', async () => {
    const findBest = vi.fn(() => Promise.resolve(null));
    const { app } = buildApp({ findBest });
    await app.inject({
      method: 'GET',
      url: '/api/v1/memory-profiles?weightsPath=/weights/org/model/',
    });
    expect(findBest).toHaveBeenCalledWith('/weights/org/model');
  });
});
