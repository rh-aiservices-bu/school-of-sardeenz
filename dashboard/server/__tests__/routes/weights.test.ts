// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';

import { registerWeightsRoutes } from '../../routes/weights.js';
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

const STATUS = {
  id: 'placement-1',
  name: 'model-a',
  reference: `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`,
  state: 'PULLING',
  percentComplete: 12,
  startedAt: '2026-12-01T00:00:00.000Z',
};

const PROVENANCE = {
  reference: `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`,
  digest: `sha256:${'a'.repeat(64)}`,
  actor: 'alice',
  placedAt: '2026-12-01T00:00:00.000Z',
};

const startWeightsPlacementFn = vi.fn();
const listWeightsPlacementsFn = vi.fn();
const getWeightsPlacementFn = vi.fn();
const cancelWeightsPlacementFn = vi.fn();
const getWeightsProvenanceFn = vi.fn();

function buildDeps(): RouteDeps {
  return {
    config: mockConfig,
    controlPlane: {
      proxyRequest: vi.fn(),
      browseWeights: vi.fn(),
      startWeightsPlacement: startWeightsPlacementFn,
      listWeightsPlacements: listWeightsPlacementsFn,
      getWeightsPlacement: getWeightsPlacementFn,
      cancelWeightsPlacement: cancelWeightsPlacementFn,
      getWeightsProvenance: getWeightsProvenanceFn,
    } as unknown as RouteDeps['controlPlane'],
  } as unknown as RouteDeps;
}

async function buildApp(config: Config = simpleConfig): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof BffError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: 'Internal error', code: 'INTERNAL_ERROR' });
  });
  await app.register(authPlugin, { config });
  registerWeightsRoutes(app, buildDeps());
  await app.ready();
  return app;
}

function tokenFor(app: FastifyInstance, roles: string[]): string {
  return app.jwt.sign({ username: 'user', roles, authMode: 'simple' }, { expiresIn: 3600 });
}

describe('BFF weights placement routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('non-admin-cannot-place', async () => {
    const app = await buildApp();
    const token = tokenFor(app, ['admin-readonly']);

    const res = await app.inject({
      method: 'POST',
      url: '/api/weights/placements',
      headers: { authorization: `Bearer ${token}` },
      payload: { reference: STATUS.reference, name: 'model-a' },
    });
    await app.close();

    expect(res.statusCode).toBe(403);
    expect(startWeightsPlacementFn).not.toHaveBeenCalled();
  });

  it('admin-places-202 forwards the body', async () => {
    startWeightsPlacementFn.mockResolvedValue({ status: 202, data: STATUS });
    const app = await buildApp();
    const token = tokenFor(app, ['admin']);

    const res = await app.inject({
      method: 'POST',
      url: '/api/weights/placements',
      headers: { authorization: `Bearer ${token}` },
      payload: { reference: STATUS.reference, name: 'model-a' },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual(STATUS);
    expect(startWeightsPlacementFn).toHaveBeenCalledWith(
      { reference: STATUS.reference, name: 'model-a' },
      expect.any(AbortSignal),
    );
  });

  it('admin-readonly-can-list-and-read', async () => {
    listWeightsPlacementsFn.mockResolvedValue({ status: 200, data: [STATUS] });
    getWeightsPlacementFn.mockResolvedValue({ status: 200, data: STATUS });
    const app = await buildApp();
    const token = tokenFor(app, ['admin-readonly']);

    const list = await app.inject({
      method: 'GET',
      url: '/api/weights/placements',
      headers: { authorization: `Bearer ${token}` },
    });
    const one = await app.inject({
      method: 'GET',
      url: '/api/weights/placements/placement-1',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([STATUS]);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual(STATUS);
    expect(getWeightsPlacementFn).toHaveBeenCalledWith('placement-1', expect.any(AbortSignal));
  });

  it('admin-cancels-202', async () => {
    cancelWeightsPlacementFn.mockResolvedValue({
      status: 202,
      data: { ...STATUS, state: 'CANCELLED' },
    });
    const app = await buildApp();
    const token = tokenFor(app, ['admin']);

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/weights/placements/placement-1',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    expect(cancelWeightsPlacementFn).toHaveBeenCalledWith('placement-1', expect.any(AbortSignal));
  });

  it('missing-id-404 refuses a placement path with no id', async () => {
    const app = await buildApp();
    const token = tokenFor(app, ['admin']);

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/weights/placements/',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(404);
    expect(cancelWeightsPlacementFn).not.toHaveBeenCalled();
  });

  it('404-passthrough keeps "no provenance" a 404 for the client', async () => {
    getWeightsProvenanceFn.mockResolvedValue({
      status: 404,
      data: { error: 'No weights provenance recorded for: model-a', code: 'WEIGHTS_PROVENANCE_NOT_FOUND' },
    });
    const app = await buildApp();
    const token = tokenFor(app, ['admin-readonly']);

    const res = await app.inject({
      method: 'GET',
      url: '/api/weights/provenance?path=model-a',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('WEIGHTS_PROVENANCE_NOT_FOUND');
  });

  it('provenance-forwards-path', async () => {
    getWeightsProvenanceFn.mockResolvedValue({ status: 200, data: PROVENANCE });
    const app = await buildApp();
    const token = tokenFor(app, ['admin-readonly']);

    const res = await app.inject({
      method: 'GET',
      url: '/api/weights/provenance?path=org-a/model',
      headers: { authorization: `Bearer ${token}` },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(PROVENANCE);
    expect(getWeightsProvenanceFn).toHaveBeenCalledWith('org-a/model', expect.any(AbortSignal));
  });
});
