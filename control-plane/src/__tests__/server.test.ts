// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

import { buildServer } from '../server.js';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import { RebalancingMode } from '@sardeenz/types';

// Real `buildServer` over mocked deps, so the assertions cover the production error handler and
// the production route registration (body limits included).
function makeConfig(): Config {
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
    modelImportMaxDocumentBytes: 1_048_576,
    runnerCatalogUrl: 'http://catalog.test/runners.yaml',
    modulesDir: '/modules',
    weightsDir: '/weights',
    weightsApiToken: '',
    weightsPlacementTimeoutSecs: 3600,
    sifImporter: 'stub',
    apptainerBin: 'apptainer',
    verifySif: false,
    allowInsecureCatalog: false,
    apiToken: '',
    workerToken: '',
    tlsCertPath: '',
    tlsKeyPath: '',
    serviceCaPath: '',
  };
}

function makeRouteDeps(config: Config): RouteDeps {
  return {
    config,
    modelRepository: {
      findByName: vi.fn(() => Promise.resolve(null)),
      findAll: vi.fn(() => Promise.resolve([])),
      create: vi.fn(() => Promise.resolve({})),
      delete: vi.fn(() => Promise.resolve(true)),
    },
    lifecycle: {
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      getMoveOperation: vi.fn(() => Promise.resolve(undefined)),
      transition: vi.fn(() => Promise.resolve()),
      getAllInstances: vi.fn(() => Promise.resolve([])),
      getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
    },
    routingMap: {
      setModelState: vi.fn(() => Promise.resolve()),
      removeModel: vi.fn(() => Promise.resolve()),
    },
    notifications: {
      createNotification: vi.fn(() => Promise.resolve()),
      listNotifications: vi.fn(() => Promise.resolve([])),
      markAsRead: vi.fn(() => Promise.resolve()),
      markAllAsRead: vi.fn(() => Promise.resolve()),
      removeNotification: vi.fn(() => Promise.resolve()),
      clearAll: vi.fn(() => Promise.resolve()),
    },
    sleepWake: {
      sleepModel: vi.fn(() => Promise.resolve()),
      wakeModel: vi.fn(() => Promise.resolve()),
    },
    eviction: { recordEviction: vi.fn() },
    weightsPolicy: { findRefusedWeightFiles: vi.fn(() => Promise.resolve([])) },
    weightsPlacement: {},
    memoryBudget: {
      getAllBudgets: vi.fn(() => []),
      getWorkerBudget: vi.fn(() => undefined),
      getMeasuredByInstance: vi.fn(() => new Map()),
    },
    workerPool: { getAllWorkers: vi.fn(() => []) },
    leaderElection: { isLeader: true, consecutiveLeaseFailures: 0 },
    placement: {},
    catalogService: {},
    moduleStore: {},
    weightsBrowser: {},
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient: vi.fn(() => ({})),
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;
}

async function buildApp(config = makeConfig()) {
  const app = await buildServer({
    config,
    redis: { ping: vi.fn(() => Promise.resolve('PONG')) } as unknown as Parameters<
      typeof buildServer
    >[0]['redis'],
    db: { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) } as unknown as Parameters<
      typeof buildServer
    >[0]['db'],
    routes: makeRouteDeps(config),
  });
  await app.ready();
  return app;
}

const jsonPost = (url: string, body: unknown) => ({
  method: 'POST' as const,
  url,
  headers: { 'content-type': 'application/json' },
  payload: JSON.stringify(body),
});

describe('control plane error envelopes', () => {
  it('maps a body-too-large rejection on the import route to 400 IMPORT_DOCUMENT_INVALID/too-large', async () => {
    const app = await buildApp();
    const res = await app.inject(
      jsonPost('/api/v1/model-imports', { mode: 'MERGE', document: 'x'.repeat(5 * 1024 * 1024) }),
    );
    await app.close();

    // The 4 MiB route body limit rejects before the handler; the answer is the contract's own
    // document error, not a 500 (and never a bare Fastify 413).
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('IMPORT_DOCUMENT_INVALID');
    expect(
      res.json<{ details: { reason: string; errors: Array<{ field?: string }> } }>().details.reason,
    ).toBe('too-large');
    expect(
      res.json<{ details: { errors: Array<{ field?: string }> } }>().details.errors[0]?.field,
    ).toBe('document');
  });

  it('keeps other routes at 413 but answers in the project envelope', async () => {
    const app = await buildApp();
    const res = await app.inject(
      jsonPost('/api/v1/models', { modelName: 'm1', pad: 'x'.repeat(2 * 1024 * 1024) }),
    );
    await app.close();

    expect(res.statusCode).toBe(413);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('answers an empty JSON body with 400 INVALID_REQUEST', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/rebalancing/mode',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    await app.close();

    // jsonPost() is POST-only, so the route that carries the empty-body case is injected directly.
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe("Body cannot be empty when content-type is set to 'application/json'");
    expect('details' in body).toBe(false);
  });

  it('answers malformed JSON with 400 INVALID_REQUEST', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { 'content-type': 'application/json' },
      payload: '{"mode":',
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe("Body is not valid JSON but content-type is set to 'application/json'");
    expect('details' in body).toBe(false);
  });

  it('answers a __proto__-poisoned JSON body with 400 INVALID_REQUEST', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { 'content-type': 'application/json' },
      payload: '{"__proto__": {"polluted": true}, "modelName": "m1"}',
    });
    await app.close();

    // secureJsonParse's default protoAction is 'error'; the throw is re-wrapped as
    // FST_ERR_CTP_INVALID_JSON_BODY, so no special case is needed — only this coverage.
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe("Body is not valid JSON but content-type is set to 'application/json'");
    expect('details' in body).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('answers a constructor-poisoned JSON body with 400 INVALID_REQUEST', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { 'content-type': 'application/json' },
      payload: '{"constructor": {"prototype": {"polluted": true}}}',
    });
    await app.close();

    // secureJsonParse's default constructorAction is 'error', re-wrapped like the __proto__ case,
    // so the contract paragraph's constructor clause needs no special case — only this coverage.
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe("Body is not valid JSON but content-type is set to 'application/json'");
    expect('details' in body).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('answers an unsupported media type with 415 in the project envelope', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { 'content-type': 'application/xml' },
      payload: '<modelName>m1</modelName>',
    });
    await app.close();

    // text/plain is a default parser (it delivers a string to the handler), so the 415 case must use
    // a media type no parser accepts.
    expect(res.statusCode).toBe(415);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe('Unsupported Media Type');
    expect('details' in body).toBe(false);
  });

  it('answers a Content-Length mismatch with 400 INVALID_REQUEST', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { 'content-type': 'application/json', 'content-length': '40' },
      payload: '{"modelName": "m1"}',
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string; code: string }>();
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.code).not.toBe('INTERNAL_ERROR');
    expect(body.error).toBe('Request body size did not match Content-Length');
    expect('details' in body).toBe(false);
  });
});
