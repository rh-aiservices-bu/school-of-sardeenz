// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { registerMemoryProfileRoutes } from '../../routes/memory-profiles.js';
import { authPlugin } from '../../plugins/auth.js';
import { BffError } from '../../errors.js';
import type { RouteDeps } from '../../routes/deps.js';
import type { Config } from '../../config.js';

const mockConfig: Config = {
  listenAddr: '0.0.0.0',
  listenPort: 4000,
  logLevel: 'silent',
  controlPlaneUrl: 'http://cp.test',
  serviceCaPath: '',
  redisUrl: 'redis://localhost:6379',
  redisKeyPrefix: 'sardeenz',
  prometheusUrl: 'http://prom.test',
  prometheusBearerTokenPath: '',
  prometheusCaPath: '',
  prometheusTenantNamespace: '',
  inferenceUrl: 'http://inference.test',
  maxConcurrentInferenceRequestsPerUser: 4,
  upstreamTimeoutMs: 15_000,
  leaderRetryBudgetMs: 50_000,
  authMode: 'simple',
  adminUsername: 'admin',
  adminPassword: 'test-password',
  jwtSecret: 'test-jwt-secret-that-is-long-enough',
  jwtExpirationHours: 8,
  oauthClientId: 'sardeenz',
  oauthClientSecret: '',
  oauthIssuerUrl: '',
  k8sApiUrl: '',
  namespace: 'sardeenz',
  controlPlaneApiToken: '',
  weightsApiToken: '',
  publicUrl: '',
  repoStatsUrl: '',
};

function buildDeps(overrides: Partial<{ getMemoryProfile: unknown }> = {}): RouteDeps {
  return {
    config: mockConfig,
    controlPlane: {
      proxyRequest: vi.fn(),
      listModels: vi.fn(),
      getModel: vi.fn(),
      deployModel: vi.fn(),
      deleteModel: vi.fn(),
      sleepModel: vi.fn(),
      wakeModel: vi.fn(),
      listWorkers: vi.fn(),
      getWorker: vi.fn(),
      getClusterStatus: vi.fn(),
      getClusterMemory: vi.fn(),
      getMemoryProfile:
        (overrides.getMemoryProfile as RouteDeps['controlPlane']['getMemoryProfile']) ??
        vi.fn(() => Promise.resolve({ status: 200, data: { profile: null } })),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['controlPlane'],
    redis: {
      listModels: vi.fn(),
      getModel: vi.fn(),
      getModelNames: vi.fn(),
      listWorkers: vi.fn(),
      getClusterStatus: vi.fn(),
      getClusterMemory: vi.fn(),
      getWorkerDetail: vi.fn(),
      createSubscriber: vi.fn(),
      isHealthy: vi.fn(),
      keyPrefix: 'sardeenz',
      close: vi.fn(),
    } as unknown as RouteDeps['redis'],
    prometheus: {
      queryRange: vi.fn(),
      queryInstant: vi.fn(),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['prometheus'],
    inference: {
      chatCompletions: vi.fn(),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['inference'],
    githubRepoStats: {
      getStats: () => Promise.resolve({ stars: null, forks: null, fetchedAt: null }),
      setLogger: () => {},
    } as unknown as RouteDeps['githubRepoStats'],
  };
}

async function buildApp(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof BffError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: 'Internal error', code: 'INTERNAL_ERROR' });
  });
  await app.register(authPlugin, { config: mockConfig });
  registerMemoryProfileRoutes(app, deps);
  await app.ready();
  return app;
}

describe('GET /api/memory-profiles', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns 401 when not authenticated', async () => {
    const deps = buildDeps();
    const app = await buildApp(deps);
    const res = await app.inject({
      method: 'GET',
      url: '/api/memory-profiles?weightsPath=/weights/a',
    });
    await app.close();
    expect(res.statusCode).toBe(401);
  });

  it('proxies to control plane and returns 200 passthrough', async () => {
    const getMemoryProfile = vi.fn(() =>
      Promise.resolve({
        status: 200,
        data: { profile: { weightsPath: '/weights/a', peakBytes: 1024 } },
      }),
    );
    const deps = buildDeps({ getMemoryProfile });
    const app = await buildApp(deps);

    // Sign a token to authenticate
    const token = app.jwt.sign({
      username: 'admin',
      authMode: 'simple',
      roles: ['admin', 'admin-readonly'],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/memory-profiles?weightsPath=/weights/a',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ profile: { weightsPath: '/weights/a' } });
    expect(getMemoryProfile).toHaveBeenCalledWith('/weights/a', expect.any(AbortSignal));
  });

  it('returns 502 when upstream is unreachable', async () => {
    const getMemoryProfile = vi.fn(() => Promise.reject(BffError.upstreamError('down')));
    const deps = buildDeps({ getMemoryProfile });
    const app = await buildApp(deps);
    const token = app.jwt.sign({
      username: 'admin',
      authMode: 'simple',
      roles: ['admin', 'admin-readonly'],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/memory-profiles?weightsPath=/weights/a',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(502);
  });

  it('validates weightsPath presence', async () => {
    const deps = buildDeps();
    const app = await buildApp(deps);
    const token = app.jwt.sign({
      username: 'admin',
      authMode: 'simple',
      roles: ['admin', 'admin-readonly'],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/memory-profiles',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
  });

  it('validates repeated weightsPath', async () => {
    const deps = buildDeps();
    const app = await buildApp(deps);
    const token = app.jwt.sign({
      username: 'admin',
      authMode: 'simple',
      roles: ['admin', 'admin-readonly'],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/memory-profiles?weightsPath=/a&weightsPath=/b',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
  });

  it('passes encoded separators without breaking query framing', async () => {
    const getMemoryProfile = vi.fn(() => Promise.resolve({ status: 200, data: { profile: null } }));
    const deps = buildDeps({ getMemoryProfile });
    const app = await buildApp(deps);
    const token = app.jwt.sign({
      username: 'admin',
      authMode: 'simple',
      roles: ['admin', 'admin-readonly'],
    });
    const path = '/weights/org/model with spaces';
    const res = await app.inject({
      method: 'GET',
      url: `/api/memory-profiles?weightsPath=${encodeURIComponent(path)}`,
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(getMemoryProfile).toHaveBeenCalledWith(path, expect.any(AbortSignal));
  });
});
