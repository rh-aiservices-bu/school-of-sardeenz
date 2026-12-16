// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';

import { registerRebalancingRoutes } from '../../routes/rebalancing.js';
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
  leaderRetryBudgetMs: 45_000,
  authMode: 'none',
  adminUsername: 'admin',
  adminPassword: '',
  jwtSecret: '',
  jwtExpirationHours: 8,
  oauthClientId: 'sardeenz',
  oauthClientSecret: '',
  oauthIssuerUrl: '',
  k8sApiUrl: '',
  namespace: 'sardeenz',
  controlPlaneApiToken: 'shared-token',
  weightsApiToken: 'weights-token',
  publicUrl: '',
  repoStatsUrl: '',
};

const simpleConfig: Config = {
  ...mockConfig,
  authMode: 'simple',
  adminPassword: 'secret',
  jwtSecret: 'test-jwt-secret-that-is-long-enough',
};

const ID = '11111111-1111-4111-8111-111111111111';
const STATUS = {
  settings: { mode: 'advisory', source: 'stored', updatedBy: 'alice' },
  policy: 'pressure-relief',
  thresholds: {
    memoryThresholdPercent: 80,
    memoryReleaseTargetPercent: 70,
    poolThresholdPercent: 80,
    poolReleaseTargetPercent: 70,
    debounceTicks: 3,
  },
  breaker: { open: false, consecutiveFailures: 0 },
  pressuredDevices: [],
  recommendations: [],
};

const getRebalancingFn = vi.fn();
const setRebalancingModeFn = vi.fn();
const applyRecommendationFn = vi.fn();
const dismissRecommendationFn = vi.fn();

function buildDeps(routeConfig: Config = mockConfig): RouteDeps {
  return {
    config: routeConfig,
    controlPlane: {
      proxyRequest: vi.fn(),
      getRebalancing: getRebalancingFn,
      setRebalancingMode: setRebalancingModeFn,
      applyRecommendation: applyRecommendationFn,
      dismissRecommendation: dismissRecommendationFn,
    } as unknown as RouteDeps['controlPlane'],
  } as unknown as RouteDeps;
}

// `authPlugin` needs an auth-capable config; the routes under test read the second argument.
async function buildApp(
  config: Config = simpleConfig,
  routeConfig: Config = mockConfig,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof BffError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: 'Internal error', code: 'INTERNAL_ERROR' });
  });
  await app.register(authPlugin, { config });
  registerRebalancingRoutes(app, buildDeps(routeConfig));
  await app.ready();
  return app;
}

function tokenFor(app: FastifyInstance, roles: string[]): string {
  return app.jwt.sign({ username: 'user', roles, authMode: 'simple' }, { expiresIn: 3600 });
}

describe('BFF rebalancing routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET is open to admin-readonly and passes the status through', async () => {
    getRebalancingFn.mockResolvedValue({ status: 200, data: STATUS });
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/rebalancing',
      headers: { authorization: `Bearer ${tokenFor(app, ['admin-readonly'])}` },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(STATUS);
  });

  it('GET without a token is 401', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/rebalancing' });
    await app.close();
    expect(res.statusCode).toBe(401);
    expect(getRebalancingFn).not.toHaveBeenCalled();
  });

  it('PUT mode, apply and dismiss are 401 without a token', async () => {
    const app = await buildApp();
    const put = await app.inject({
      method: 'PUT',
      url: '/api/rebalancing/mode',
      payload: { mode: 'advisory' },
    });
    const apply = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/${ID}/apply`,
    });
    const dismiss = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/${ID}/dismiss`,
    });
    await app.close();
    expect([put.statusCode, apply.statusCode, dismiss.statusCode]).toEqual([401, 401, 401]);
    expect(setRebalancingModeFn).not.toHaveBeenCalled();
    expect(applyRecommendationFn).not.toHaveBeenCalled();
    expect(dismissRecommendationFn).not.toHaveBeenCalled();
  });

  it('PUT mode is 403 for admin-readonly', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/rebalancing/mode',
      headers: { authorization: `Bearer ${tokenFor(app, ['admin-readonly'])}` },
      payload: { mode: 'advisory' },
    });
    await app.close();
    expect(res.statusCode).toBe(403);
    expect(setRebalancingModeFn).not.toHaveBeenCalled();
  });

  it('apply and dismiss are 403 for admin-readonly', async () => {
    const app = await buildApp();
    const headers = { authorization: `Bearer ${tokenFor(app, ['admin-readonly'])}` };
    const apply = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/${ID}/apply`,
      headers,
    });
    const dismiss = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/${ID}/dismiss`,
      headers,
    });
    await app.close();
    expect(apply.statusCode).toBe(403);
    expect(dismiss.statusCode).toBe(403);
    expect(applyRecommendationFn).not.toHaveBeenCalled();
    expect(dismissRecommendationFn).not.toHaveBeenCalled();
  });

  it('PUT mode forwards only the mode for an admin', async () => {
    setRebalancingModeFn.mockResolvedValue({ status: 200, data: STATUS.settings });
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/rebalancing/mode',
      headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
      payload: { mode: 'advisory', extra: 1 },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(setRebalancingModeFn).toHaveBeenCalledWith('advisory', expect.anything());
    expect(res.json()).toEqual(STATUS.settings);
  });

  it.each([{}, { mode: 'on' }, { mode: 3 }])(
    'PUT mode rejects a missing or unknown mode with 400 INVALID_REQUEST (%j)',
    async (payload) => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'PUT',
        url: '/api/rebalancing/mode',
        headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
        payload,
      });
      await app.close();
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
      expect(setRebalancingModeFn).not.toHaveBeenCalled();
    },
  );

  it.each(['apply', 'dismiss'])('%s rejects a non-UUID id with 400 INVALID_REQUEST', async (op) => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/not-a-uuid/${op}`,
      headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
    });
    await app.close();
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    expect(applyRecommendationFn).not.toHaveBeenCalled();
    expect(dismissRecommendationFn).not.toHaveBeenCalled();
  });

  it('apply passes 202 through', async () => {
    const record = { id: ID, status: 'APPLYING' };
    applyRecommendationFn.mockResolvedValue({ status: 202, data: record });
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/rebalancing/recommendations/${ID}/apply`,
      headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
    });
    await app.close();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual(record);
    expect(applyRecommendationFn).toHaveBeenCalledWith(ID, expect.anything());
  });

  describe('leader-gated budget (ADR-037, #447)', () => {
    // Real timers at millisecond scale, on purpose: the composed signal's lifetime is observed
    // directly instead of through a spy on composeUpstreamSignal, and `AbortSignal.timeout` is a
    // Node primitive the fake clock does not drive, so deterministic time control cannot work here.
    const shortConfig: Config = { ...mockConfig, upstreamTimeoutMs: 40, leaderRetryBudgetMs: 300 };
    const record = { id: ID, status: 'APPLYING' };

    it.each(['apply', 'dismiss'] as const)(
      "%s's composed signal outlives upstreamTimeoutMs up to the leader budget",
      async (op) => {
        const fn = op === 'apply' ? applyRecommendationFn : dismissRecommendationFn;
        let aborted: boolean | undefined;
        fn.mockImplementation(
          (_id: string, signal: AbortSignal) =>
            new Promise((resolve) => {
              setTimeout(() => {
                aborted = signal.aborted;
                resolve({ status: 202, data: record });
              }, 120);
            }),
        );
        const app = await buildApp(simpleConfig, shortConfig);
        const res = await app.inject({
          method: 'POST',
          url: `/api/rebalancing/recommendations/${ID}/${op}`,
          headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
        });
        await app.close();
        expect(res.statusCode).toBe(202);
        // The 40 ms upstream signal would have fired; only the leader budget keeps the wait
        // alive, and both halves of the wiring are what this pins.
        expect(aborted).toBe(false);
      },
    );

    it('PUT /mode keeps the upstream bound', async () => {
      let aborted: boolean | undefined;
      setRebalancingModeFn.mockImplementation(
        (_mode: unknown, signal: AbortSignal) =>
          new Promise((resolve) => {
            setTimeout(() => {
              aborted = signal.aborted;
              resolve({ status: 200, data: STATUS.settings });
            }, 120);
          }),
      );
      const app = await buildApp(simpleConfig, shortConfig);
      const res = await app.inject({
        method: 'PUT',
        url: '/api/rebalancing/mode',
        headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
        payload: { mode: 'automatic' },
      });
      await app.close();
      expect(res.statusCode).toBe(200);
      // The mode PUT is a Postgres write any replica serves: it is not leader-gated.
      expect(aborted).toBe(true);
    });
  });

  describe('upstream errors pass through unchanged', () => {
    const cases: Array<{
      name: string;
      method: 'PUT' | 'POST';
      url: string;
      fn: ReturnType<typeof vi.fn>;
      payload?: unknown;
      status: number;
      body: unknown;
    }> = [
      {
        name: 'PUT 503 DATABASE_ERROR',
        method: 'PUT',
        url: '/api/rebalancing/mode',
        fn: setRebalancingModeFn,
        payload: { mode: 'automatic' },
        status: 503,
        body: { error: 'db down', code: 'DATABASE_ERROR' },
      },
      {
        name: 'PUT 400 INVALID_REQUEST',
        method: 'PUT',
        url: '/api/rebalancing/mode',
        fn: setRebalancingModeFn,
        payload: { mode: 'automatic' },
        status: 400,
        body: { error: 'bad', code: 'INVALID_REQUEST' },
      },
      {
        name: 'apply 409 move-in-progress',
        method: 'POST',
        url: `/api/rebalancing/recommendations/${ID}/apply`,
        fn: applyRecommendationFn,
        status: 409,
        body: { error: 'busy', code: 'INVALID_STATE', details: { reason: 'move-in-progress' } },
      },
      {
        name: 'dismiss 409 recommendation-not-proposed',
        method: 'POST',
        url: `/api/rebalancing/recommendations/${ID}/dismiss`,
        fn: dismissRecommendationFn,
        status: 409,
        body: {
          error: 'no',
          code: 'INVALID_STATE',
          details: { reason: 'recommendation-not-proposed' },
        },
      },
      {
        name: 'apply 404 REBALANCE_RECOMMENDATION_NOT_FOUND',
        method: 'POST',
        url: `/api/rebalancing/recommendations/${ID}/apply`,
        fn: applyRecommendationFn,
        status: 404,
        body: { error: 'gone', code: 'REBALANCE_RECOMMENDATION_NOT_FOUND' },
      },
      {
        name: 'apply 503 NOT_LEADER',
        method: 'POST',
        url: `/api/rebalancing/recommendations/${ID}/apply`,
        fn: applyRecommendationFn,
        status: 503,
        body: { error: 'not leader', code: 'NOT_LEADER' },
      },
    ];

    it.each(cases)('$name', async ({ method, url, fn, payload, status, body }) => {
      fn.mockResolvedValue({ status, data: body });
      const app = await buildApp();
      const res = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
        payload: payload as Record<string, unknown> | undefined,
      });
      await app.close();
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual(body);
    });
  });

  it('a client transport failure is 502 UPSTREAM_ERROR', async () => {
    getRebalancingFn.mockRejectedValue(BffError.upstreamError('connect failed'));
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/rebalancing',
      headers: { authorization: `Bearer ${tokenFor(app, ['admin'])}` },
    });
    await app.close();
    expect(res.statusCode).toBe(502);
    expect(res.json<{ code: string }>().code).toBe('UPSTREAM_ERROR');
  });
});
