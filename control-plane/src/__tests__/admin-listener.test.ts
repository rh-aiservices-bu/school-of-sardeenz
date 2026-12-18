// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildServer, buildAdminServer } from '../server.js';
import { registry } from '../health/metrics.js';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import { RebalancingMode } from '@sardeenz/types';

// Same server-assembly fidelity as auth-hook.test.ts: the real factories over mocked deps, driven
// with `app.inject`, so the assertions cover the actual registration order and routing table.
function makeConfig(apiToken: string): Config {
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
    weightsApiToken: '',
    weightsPlacementTimeoutSecs: 3600,
    sifImporter: 'stub',
    apptainerBin: 'apptainer',
    verifySif: false,
    allowInsecureCatalog: false,
    apiToken,
    workerToken: '',
    tlsCertPath: '',
    tlsKeyPath: '',
    serviceCaPath: '',
  };
}

type LeaderElectionStub = { readonly isLeader: boolean; readonly consecutiveLeaseFailures: number };

const leaderElection: LeaderElectionStub = { isLeader: true, consecutiveLeaseFailures: 0 };

function makeRouteDeps(config: Config, leader: LeaderElectionStub = leaderElection): RouteDeps {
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
    leaderElection: leader,
    notifications: {},
    catalogService: {},
    moduleStore: {},
    weightsBrowser: {},
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient: vi.fn(() => ({})),
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;
}

const redisStub = { ping: vi.fn(() => Promise.resolve('PONG')) };
const dbStub = { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) };

async function buildApiApp(
  apiToken: string,
  leader: LeaderElectionStub = leaderElection,
): Promise<FastifyInstance> {
  const config = makeConfig(apiToken);
  const app = await buildServer({
    config,
    redis: redisStub as unknown as Parameters<typeof buildServer>[0]['redis'],
    db: dbStub as unknown as Parameters<typeof buildServer>[0]['db'],
    routes: makeRouteDeps(config, leader),
  });
  await app.ready();
  return app;
}

async function buildAdminApp(
  leaderElectionDeps: LeaderElectionStub = leaderElection,
): Promise<FastifyInstance> {
  const config = makeConfig('');
  const app = await buildAdminServer({
    config,
    redis: redisStub as unknown as Parameters<typeof buildAdminServer>[0]['redis'],
    db: dbStub as unknown as Parameters<typeof buildAdminServer>[0]['db'],
    leaderElection: leaderElectionDeps,
  });
  await app.ready();
  return app;
}

describe('control plane admin listener (#135)', () => {
  it('returns 404 for /metrics on the API app when a token is configured', async () => {
    const app = await buildApiApp('secret-token');
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('returns 404 for /metrics on the API app in unauthenticated mode', async () => {
    const app = await buildApiApp('');
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('keeps /healthz and /readyz on the API app', async () => {
    const app = await buildApiApp('secret-token');
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.json<{ status: string }>().status).toBe('ok');

    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    const body = ready.json<{ checks: Record<string, string> }>();
    expect(body.checks['redis']).toBe('ok');
    expect(body.checks['postgres']).toBe('ok');
    await app.close();
  });

  it('serves /metrics on the admin app', async () => {
    const app = await buildAdminApp();
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(registry.contentType);
    expect(res.body).toContain('sardeenz_control_plane_');
    expect(res.body).toContain('# HELP');
    expect(res.body).toContain('# TYPE');
    await app.close();
  });

  it('serves /healthz and /readyz on the admin app with the same verdicts', async () => {
    const app = await buildAdminApp();
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);

    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    const body = ready.json<{ checks: Record<string, string> }>();
    expect(body.checks['redis']).toBe('ok');
    expect(body.checks['postgres']).toBe('ok');
    expect(body.checks['leader']).toBe('leader');
    await app.close();
  });

  it('reports a follower as Ready on both listeners, leadership being informational (#329)', async () => {
    const follower = { isLeader: false, consecutiveLeaseFailures: 0 };
    const apiApp = await buildApiApp('', follower);
    const adminApp = await buildAdminApp(follower);

    // Readiness is dependency reachability, so a follower stays in the Endpoints; both listeners
    // mount the same `registerProbes` and must answer identically.
    const apiReady = await apiApp.inject({ method: 'GET', url: '/readyz' });
    expect(apiReady.statusCode).toBe(200);

    const adminReady = await adminApp.inject({ method: 'GET', url: '/readyz' });
    expect(adminReady.statusCode).toBe(200);
    const body = adminReady.json<{ checks: Record<string, string> }>();
    expect(body.checks['leader']).toBe('follower');
    expect(body.checks['lease_failures']).toBe('0');
    await apiApp.close();
    await adminApp.close();
  });

  it('keeps the admin surface closed', async () => {
    // No auth hook on the admin app: its access control is the NetworkPolicy admitting the
    // monitoring namespace, not a token. The API routes are simply absent.
    const config = makeConfig('secret-token');
    const app = await buildAdminServer({
      config,
      redis: redisStub as unknown as Parameters<typeof buildAdminServer>[0]['redis'],
      db: dbStub as unknown as Parameters<typeof buildAdminServer>[0]['db'],
      leaderElection,
    });
    await app.ready();

    const models = await app.inject({ method: 'GET', url: '/api/v1/models' });
    expect(models.statusCode).toBe(404);

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    await app.close();
  });
});
