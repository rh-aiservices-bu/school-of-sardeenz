// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildServer } from '../server.js';
import { isWeightsWriteRequest } from '../utils/api-token-hook.js';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import { RebalancingMode } from '@sardeenz/types';

function makeConfig(apiToken: string, weightsApiToken = ''): Config {
  return {
    listenAddr: '0.0.0.0',
    listenPort: 3000,
    adminListenAddr: '0.0.0.0',
    adminListenPort: 3001,
    logLevel: 'silent',
    redisUrl: 'redis://localhost:6379',
    databaseUrl: 'postgresql://sardeenz:sardeenz@localhost:5432/sardeenz',
    redisKeyPrefix: 'sardeenz',
    leaseName: 'sardeenz-control-plane',
    leaseNamespace: 'default',
    workerHeartbeatTimeoutSecs: 30,
    evictionMaxPerCycle: 3,
    colocationMaxPoolHeadroomPercent: 50,
    poolPressureEnabled: false,
    poolPressureThresholdPercent: 90,
    poolPressureReleaseTargetPercent: 75,
    poolPressureDebounceTicks: 3,
    rebalanceDefaultMode: RebalancingMode.off,
    rebalanceMemoryThresholdPercent: 80,
    rebalanceMemoryReleaseTargetPercent: 70,
    rebalancePoolThresholdPercent: 80,
    rebalancePoolReleaseTargetPercent: 70,
    rebalanceDebounceTicks: 3,
    rebalanceMinActiveSecs: 300,
    rebalanceAllowSimulatedTelemetry: false,
    rebalanceModelCooldownSecs: 900,
    rebalanceFailureCooldownSecs: 1800,
    rebalanceBreakerThreshold: 3,
    rebalanceBreakerWindowSecs: 1800,
    sleepTimeoutSecs: 300,
    wakeTimeoutSecs: 300,
    healthCheckIntervalSecs: 10,
    deployTimeoutSecs: 900,
    reconciliationIntervalSecs: 30,
    recoveryStalledAfterTicks: 10,
    workerVanishedAfterTicks: 3,
    modelImportMaxModels: 50,
    modelImportMaxDocumentBytes: 1048576,
    runnerCatalogUrl: 'http://catalog.test/runners.yaml',
    modulesDir: '/modules',
    weightsDir: '/weights',
    sifImporter: 'stub',
    apptainerBin: 'apptainer',
    verifySif: false,
    allowInsecureCatalog: false,
    apiToken,
    workerToken: '',
    weightsApiToken,
    weightsPlacementTimeoutSecs: 3600,
    tlsCertPath: '',
    tlsKeyPath: '',
    serviceCaPath: '',
  };
}

function makeRouteDeps(config: Config, weightsPlacement: unknown = {}): RouteDeps {
  return {
    config,
    modelRepository: { findAll: vi.fn(() => Promise.resolve([])) },
    lifecycle: {
      getAllInstances: vi.fn(() => Promise.resolve([])),
      getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
    },
    memoryBudget: {
      getAllBudgets: vi.fn(() => []),
      getWorkerBudget: vi.fn(() => undefined),
    },
    workerPool: { getAllWorkers: vi.fn(() => []) },
    routingMap: {},
    placement: {},
    eviction: {},
    sleepWake: {},
    deployOrchestration: {},
    leaderElection: { isLeader: true, consecutiveLeaseFailures: 0 },
    notifications: {},
    catalogService: {},
    moduleStore: {},
    weightsBrowser: {},
    weightsPlacement,
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient: vi.fn(() => ({})),
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;
}

async function buildTestApp(
  apiToken: string,
  options: { weightsApiToken?: string; weightsPlacement?: unknown } = {},
): Promise<FastifyInstance> {
  const config = makeConfig(apiToken, options.weightsApiToken ?? '');
  const redis = { ping: vi.fn(() => Promise.resolve('PONG')) };
  const db = { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) };
  const app = await buildServer({
    config,
    redis: redis as unknown as Parameters<typeof buildServer>[0]['redis'],
    db: db as unknown as Parameters<typeof buildServer>[0]['db'],
    routes: makeRouteDeps(config, options.weightsPlacement ?? {}),
  });
  await app.ready();
  return app;
}

describe('control plane API auth hook', () => {
  it('rejects a request to a protected route with no Authorization header', async () => {
    const app = await buildTestApp('secret-token');
    const res = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect(res.statusCode).toBe(401);
    expect(res.json<{ code: string }>().code).toBe('UNAUTHORIZED');
    await app.close();
  });

  it('rejects a request with the wrong token', async () => {
    const app = await buildTestApp('secret-token');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('allows a request with the correct Bearer token through to the route', async () => {
    const app = await buildTestApp('secret-token');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/workers',
      headers: { authorization: 'Bearer secret-token' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ workers: unknown[] }>().workers).toEqual([]);
    await app.close();
  });

  it('exempts /healthz even when a token is configured', async () => {
    const app = await buildTestApp('secret-token');
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('exempts /readyz even when a token is configured', async () => {
    const app = await buildTestApp('secret-token');
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('allows requests without a header when no token is configured (auth disabled)', async () => {
    const app = await buildTestApp('');
    const res = await app.inject({ method: 'GET', url: '/api/v1/workers' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('rejects a token of a different length without crashing (timingSafeEqual guard)', async () => {
    const app = await buildTestApp('a-much-longer-secret-token-value');
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: { authorization: 'Bearer short' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('weights placement token split (#372)', () => {
  const SHARED = 'secret-token';
  const WEIGHTS = 'weights-secret';
  const REFERENCE = `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`;

  const placementStub = () => ({
    start: vi.fn((input: { reference: string; name: string; actor: string }) =>
      Promise.resolve({
        id: 'placement-1',
        name: input.name,
        reference: input.reference,
        state: 'PULLING',
        percentComplete: 1,
        startedAt: '2026-12-01T00:00:00.000Z',
      }),
    ),
  });

  it('full-server-shared-token-cannot-place', async () => {
    const app = await buildTestApp(SHARED, { weightsApiToken: WEIGHTS });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: { authorization: `Bearer ${SHARED}` },
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('full-server-weights-token-places', async () => {
    const placement = placementStub();
    const app = await buildTestApp(SHARED, {
      weightsApiToken: WEIGHTS,
      weightsPlacement: placement,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: { authorization: `Bearer ${WEIGHTS}` },
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string }>().state).toBe('PULLING');
    expect(placement.start).toHaveBeenCalledWith({
      reference: REFERENCE,
      name: 'model-a',
      actor: 'service',
    });
    await app.close();
  });

  it('full-server-weights-token-cannot-read-models', async () => {
    const app = await buildTestApp(SHARED, { weightsApiToken: WEIGHTS });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: { authorization: `Bearer ${WEIGHTS}` },
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('placement-503-when-unconfigured never accepts a request', async () => {
    const app = await buildTestApp(SHARED, { weightsApiToken: '' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: { authorization: `Bearer ${SHARED}` },
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string }>().code).toBe('PLACEMENT_FAILED');
    await app.close();
  });

  it('isWeightsWriteRequest-matches-exactly-post-and-delete', () => {
    expect(isWeightsWriteRequest('POST', '/api/v1/weights/placements')).toBe(true);
    expect(isWeightsWriteRequest('POST', '/api/v1/weights/placements/')).toBe(true);
    expect(isWeightsWriteRequest('POST', '/api/v1/weights/placements?x=1')).toBe(true);
    expect(isWeightsWriteRequest('POST', '/api/v1/weights/placements/abc')).toBe(false);
    expect(isWeightsWriteRequest('DELETE', '/api/v1/weights/placements/abc')).toBe(true);
    expect(isWeightsWriteRequest('DELETE', '/api/v1/weights/placements/')).toBe(true);
    expect(isWeightsWriteRequest('DELETE', '/api/v1/weights/placements')).toBe(false);
    expect(isWeightsWriteRequest('GET', '/api/v1/weights/placements')).toBe(false);
    expect(isWeightsWriteRequest('DELETE', '/api/v1/weights')).toBe(false);
  });
});
