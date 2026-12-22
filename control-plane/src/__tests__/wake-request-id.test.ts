// @vitest-environment node
/**
 * Control-plane adoption, echo and wake-correlation coverage for #342.
 *
 * Built like `admin-listener.test.ts`: the real `buildServer` over mocked `RouteDeps`, driven with
 * `app.inject`, so the assertions cover the actual Fastify option/hook wiring rather than a
 * hand-assembled app. Before #342 the control plane adopted the raw `x-request-id` (unvalidated,
 * because `requestIdHeader` short-circuits `genReqId`), echoed nothing, and `/wake` read only
 * `modelName`.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Mock, MockInstance } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { ModelLifecycleState, RebalancingMode } from '@sardeenz/types';

import { buildServer } from '../server.js';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import type { InstanceState } from '../services/model-lifecycle.js';

const INSTANCE_ID = 'inst-000000000342';

function makeConfig(apiToken = ''): Config {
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

function sleepingInstance(): InstanceState {
  return {
    instanceId: INSTANCE_ID,
    modelName: 'test-model',
    state: ModelLifecycleState.SLEEPING,
    workerId: 'worker-1',
    runnerHost: '10.0.0.1',
    runnerPort: 5001,
    runnerId: 'runner-abc',
    deviceIndices: null,
    lastInferenceAt: null,
    stateChangedAt: '2026-01-01T00:00:00.000Z',
    errorMessage: null,
  };
}

/** A recording stand-in for a pino logger: every level is a mock and `child()` recurses. */
interface FakeLogger {
  debug: Mock;
  info: Mock;
  warn: Mock;
  error: Mock;
  child: Mock;
}

interface CapturedChild {
  bindings: Record<string, unknown>;
  logger: FakeLogger;
}

interface Harness {
  app: FastifyInstance;
  sleepWake: { wakeModel: Mock };
  lifecycle: { getInstancesForModel: Mock; transition: Mock };
  createRunnerClient: Mock;
  childSpy: MockInstance<FastifyBaseLogger['child']>;
  /** Every `child(bindings)` call, so a test can find the logger a specific correlation id got. */
  childBindings: CapturedChild[];
}

/**
 * Replace `app.log.child` with a recording fake. Fastify derives `request.log` from it, so the
 * fake must itself support `.child` — which is exactly how the route's correlated child logger
 * becomes observable without a live log stream.
 */
function captureLogChildren(app: FastifyInstance): {
  childSpy: MockInstance<FastifyBaseLogger['child']>;
  childBindings: CapturedChild[];
} {
  const childBindings: CapturedChild[] = [];

  const makeFake = (): FakeLogger => {
    const fake: FakeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    };
    fake.child.mockImplementation((bindings: Record<string, unknown>) => {
      const child = makeFake();
      childBindings.push({ bindings, logger: child });
      return child;
    });
    return fake;
  };

  const childSpy = vi.spyOn(app.log, 'child').mockImplementation(((
    bindings: Record<string, unknown>,
  ) => {
    const child = makeFake();
    childBindings.push({ bindings, logger: child });
    return child;
  }) as unknown as FastifyBaseLogger['child']);

  return { childSpy, childBindings };
}

/**
 * Whether some logger was opened under this `requestId`. Fastify itself asks for one per request
 * (`requestIdLogLabel: 'requestId'`), so this proves the id the request *ran under*.
 */
function hasChildForRequestId(bindings: CapturedChild[], requestId: string): boolean {
  return bindings.some((entry) => entry.bindings['requestId'] === requestId);
}

/** The child logger handed to the background wake. */
function wakeLogger(sleepWake: { wakeModel: Mock }): FakeLogger {
  const options = sleepWake.wakeModel.mock.calls[0]?.[3] as { logger?: FakeLogger } | undefined;
  expect(options?.logger, 'wakeModel must receive a child logger').toBeDefined();
  return options?.logger as FakeLogger;
}

async function buildHarness(apiToken = ''): Promise<Harness> {
  const sleepWake = { wakeModel: vi.fn(() => Promise.resolve()) };
  const lifecycle = {
    getInstancesForModel: vi.fn(() => Promise.resolve([sleepingInstance()])),
    transition: vi.fn(() => Promise.resolve()),
    getAllInstances: vi.fn(() => Promise.resolve([])),
    getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
  };

  const createRunnerClient = vi.fn(() => ({}));
  const routes = {
    config: makeConfig(apiToken),
    modelRepository: { findAll: vi.fn(() => Promise.resolve([])) },
    lifecycle,
    memoryBudget: { getAllBudgets: vi.fn(() => []), getWorkerBudget: vi.fn(() => undefined) },
    workerPool: { getAllWorkers: vi.fn(() => []) },
    routingMap: { setModelState: vi.fn(() => Promise.resolve()), getRoutingMap: vi.fn() },
    placement: {},
    eviction: {},
    sleepWake,
    deployOrchestration: {},
    moveOrchestration: {},
    leaderElection: { isLeader: true, consecutiveLeaseFailures: 0 },
    notifications: {},
    catalogService: {},
    moduleStore: {},
    weightsBrowser: {},
    weightsPolicy: {},
    weightsPlacement: {},
    proxyProtocols: {},
    createRunnerClient,
    createWorkerClient: vi.fn(() => ({})),
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;

  const app = await buildServer({
    config: routes.config,
    redis: { ping: vi.fn(() => Promise.resolve('PONG')) } as unknown as Parameters<
      typeof buildServer
    >[0]['redis'],
    db: { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) } as unknown as Parameters<
      typeof buildServer
    >[0]['db'],
    routes,
  });
  await app.ready();

  const { childSpy, childBindings } = captureLogChildren(app);

  return { app, sleepWake, lifecycle, createRunnerClient, childSpy, childBindings };
}

function requestIdOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['x-request-id'];
  expect(value, 'response must carry x-request-id').toBeTypeOf('string');
  return value as string;
}

describe('x-request-id adoption and echo (#342)', () => {
  it('adopts a valid inbound id and echoes it', async () => {
    const { app } = await buildHarness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'client-rid-1' },
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(202);
    expect(requestIdOf(res)).toBe('client-rid-1');
    await app.close();
  });

  it('generates one when the caller sends none', async () => {
    const { app } = await buildHarness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(202);
    expect(requestIdOf(res)).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });

  it('replaces an over-long inbound id instead of adopting it', async () => {
    const { app } = await buildHarness();
    const oversize = 'a'.repeat(129);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': oversize },
      payload: { modelName: 'test-model' },
    });

    const echoed = requestIdOf(res);
    expect(echoed).not.toBe(oversize);
    expect(echoed.length).toBeLessThanOrEqual(128);
    expect(echoed).toMatch(/^[A-Za-z0-9._:-]+$/);
    await app.close();
  });

  it('echoes the id on error responses too', async () => {
    const { app } = await buildHarness('secret-token');

    const unauthorized = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'err-401' },
      payload: { modelName: 'test-model' },
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(requestIdOf(unauthorized)).toBe('err-401');

    const notFound = await app.inject({
      method: 'GET',
      url: '/api/v1/no-such-route',
      headers: { 'x-request-id': 'err-404', authorization: 'Bearer secret-token' },
    });
    expect(notFound.statusCode).toBe(404);
    expect(requestIdOf(notFound)).toBe('err-404');
    await app.close();
  });
});

describe('/api/v1/wake correlation (#342)', () => {
  it('builds the background child logger with the body requestId', async () => {
    const { app, sleepWake, childBindings } = await buildHarness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'header-rid' },
      payload: { modelName: 'test-model', requestId: 'body-rid' },
    });
    expect(res.statusCode).toBe(202);

    // The body field is the explicit correlation slot, so it wins for the wake's own lines...
    const wakeChild = wakeLogger(sleepWake);
    expect(childBindings.find((entry) => entry.logger === wakeChild)?.bindings).toEqual({
      requestId: 'body-rid',
    });
    // ...while the request itself ran under the header's id, which the response carries.
    expect(hasChildForRequestId(childBindings, 'header-rid')).toBe(true);
    expect(requestIdOf(res)).toBe('header-rid');
    await app.close();
  });

  it('falls back to the adopted request id when the body has no requestId', async () => {
    const { app, sleepWake, childBindings } = await buildHarness();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'header-only-rid' },
      payload: { modelName: 'test-model' },
    });
    expect(res.statusCode).toBe(202);
    expect(hasChildForRequestId(childBindings, 'header-only-rid')).toBe(true);
    // No body field → the wake's logger is labelled with the adopted header id.
    expect(childBindings.find((entry) => entry.logger === wakeLogger(sleepWake))?.bindings).toEqual(
      { requestId: 'header-only-rid' },
    );
    await app.close();
  });

  it('gives the runner client the wake correlation id', async () => {
    const { app, createRunnerClient } = await buildHarness();
    await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'header-rid-3' },
      payload: { modelName: 'test-model', requestId: 'body-rid-3' },
    });

    // The runner's /wake carries the header, so the shim's log line joins the same trace.
    expect(createRunnerClient).toHaveBeenCalledWith('10.0.0.1', 5001, 'body-rid-3');
    await app.close();
  });

  it('replaces an invalid body requestId with the request id', async () => {
    const { app, sleepWake, childBindings } = await buildHarness();
    await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'header-rid-2' },
      payload: { modelName: 'test-model', requestId: 'bad id with spaces' },
    });

    expect(hasChildForRequestId(childBindings, 'header-rid-2')).toBe(true);
    expect(childBindings.find((entry) => entry.logger === wakeLogger(sleepWake))?.bindings).toEqual(
      { requestId: 'header-rid-2' },
    );
    await app.close();
  });

  it('routes the background failure through the correlated child logger', async () => {
    const { app, sleepWake } = await buildHarness();
    sleepWake.wakeModel.mockRejectedValue(new Error('runner went away'));

    await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      headers: { 'x-request-id': 'bg-rid' },
      payload: { modelName: 'test-model' },
    });
    const childLogger = wakeLogger(sleepWake);
    // Poll the observable condition instead of sleeping: the wake is fire-and-forget, so the
    // catch handler runs after the 202 has been sent.
    await vi.waitFor(() =>
      expect(childLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'test-model', instanceId: INSTANCE_ID }),
        'Background wake failed',
      ),
    );
    await app.close();
  });
});
