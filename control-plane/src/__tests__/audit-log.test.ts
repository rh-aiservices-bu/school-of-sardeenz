// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { MockInstance } from 'vitest';

import { buildServer } from '../server.js';
import { ControlPlaneError } from '../errors.js';
import {
  assertedActor,
  buildSystemAuditLine,
  registerAuditHooks,
  sanitizeAssertedActor,
} from '../utils/audit-log.js';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import { RebalancingMode } from '@sardeenz/types';

// Same server-assembly fidelity as auth-hook.test.ts: the real `buildServer` over mocked deps,
// driven with `app.inject`. That is what proves the hooks see a real routing table.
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

function makeRouteDeps(config: Config): RouteDeps {
  const activeInstance = {
    modelName: 'llama-3',
    instanceId: 'inst-0a1b2c3d4e5f',
    state: 'ACTIVE',
    runnerHost: '10.0.0.1',
    runnerPort: 8000,
  };
  return {
    config,
    modelRepository: {
      findByName: vi.fn(() => Promise.resolve(null)),
      findAll: vi.fn(() => Promise.resolve([])),
      create: vi.fn(() => Promise.reject(new Error('database exploded'))),
      delete: vi.fn(() => Promise.resolve(true)),
    },
    lifecycle: {
      getInstancesForModel: vi.fn(() => Promise.resolve([activeInstance])),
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
    rebalancingSettings: {
      setMode: vi.fn(() =>
        Promise.resolve({
          mode: 'automatic',
          source: 'stored',
          updatedAt: '2026-12-11T10:00:00.000Z',
          updatedBy: 'alice',
        }),
      ),
    },
    rebalancer: {
      readShared: vi.fn(() => Promise.resolve({ episodes: [], recommendations: [] })),
      applyRecommendation: vi.fn((id: string) => Promise.resolve({ id, status: 'APPLYING' })),
      dismissRecommendation: vi.fn((id: string) => Promise.resolve({ id, status: 'DISMISSED' })),
    },
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;
}

interface BuiltApp {
  app: FastifyInstance;
  routes: RouteDeps;
}

async function buildApp(apiToken: string): Promise<BuiltApp> {
  const config = makeConfig(apiToken);
  const routes = makeRouteDeps(config);
  const redis = { ping: vi.fn(() => Promise.resolve('PONG')) };
  const db = { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) };
  const app = await buildServer({
    config,
    redis: redis as unknown as Parameters<typeof buildServer>[0]['redis'],
    db: db as unknown as Parameters<typeof buildServer>[0]['db'],
    routes,
  });
  await app.ready();
  return { app, routes };
}

function spyOnAudit(app: FastifyInstance): MockInstance {
  return vi.spyOn(app.log, 'info');
}

/** The audit lines only — the same logger carries ordinary request/lifecycle output. */
function auditLines(infoSpy: MockInstance): Record<string, unknown>[] {
  return infoSpy.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((line) => line['audit'] === true);
}

describe('control plane audit log', () => {
  it('emits exactly one audit line for a successful mutating request', async () => {
    const { app } = await buildApp('');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/llama-3/sleep' });
    await app.close();

    expect(res.statusCode).toBe(202);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line['action']).toBe('sleepModel');
    expect(line['actor']).toBe('service');
    expect(line['actorRoles']).toBeUndefined();
    expect(line['target']).toEqual({ modelName: 'llama-3' });
    expect(line['params']).toEqual({});
    expect(line['outcome']).toEqual({ status: 202 });
    expect(typeof line['requestId']).toBe('string');
    // the line is emitted with `audit` as its log message, on the root logger
    expect(infoSpy.mock.calls.some((call) => call[1] === 'audit')).toBe(true);
  });

  it('reports the error code as the reason when the error carries no details.reason', async () => {
    const { app, routes } = await buildApp('');
    (routes.lifecycle.getInstancesForModel as unknown as MockInstance).mockResolvedValue([]);
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/llama-3/sleep' });
    await app.close();

    expect(res.statusCode).toBe(404);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['outcome']).toEqual({ status: 404, reason: 'MODEL_NOT_FOUND' });
  });

  it('emits exactly one line with details.reason when a dep throws operationInProgress', async () => {
    const { app, routes } = await buildApp('');
    (routes.lifecycle.getInstancesForModel as unknown as MockInstance).mockRejectedValue(
      ControlPlaneError.operationInProgress(
        'llama-3',
        'delete',
        'delete-in-progress',
        'a delete is already in progress',
      ),
    );
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/llama-3/sleep' });
    await app.close();

    expect(res.statusCode).toBe(409);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['outcome']).toEqual({ status: 409, reason: 'delete-in-progress' });
  });

  it('emits exactly one line when an unexpected error becomes a 500', async () => {
    const { app, routes } = await buildApp('');
    (routes.lifecycle.getInstancesForModel as unknown as MockInstance).mockRejectedValue(
      new Error('boom'),
    );
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/llama-3/sleep' });
    await app.close();

    expect(res.statusCode).toBe(500);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['outcome']).toEqual({ status: 500, reason: 'INTERNAL_ERROR' });
  });

  it('records the asserted actor when the bearer token authenticates', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models/llama-3/sleep',
      headers: {
        authorization: 'Bearer secret-token',
        'x-sardeenz-actor': 'alice',
        'x-sardeenz-actor-roles': 'admin,viewer',
      },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['actor']).toBe('alice');
    expect(lines[0]?.['actorRoles']).toEqual(['admin', 'viewer']);
  });

  it('ignores a spoofed actor header on an unauthenticated request', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models/llama-3/sleep',
      headers: { 'x-sardeenz-actor': 'root' },
    });
    await app.close();

    expect(res.statusCode).toBe(401);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['actor']).toBe('service');
    expect(lines[0]?.['outcome']).toEqual({ status: 401, reason: 'UNAUTHORIZED' });
  });

  it('rejects PUT /api/v1/rebalancing/mode without the bearer token', async () => {
    const { app, routes } = await buildApp('secret-token');
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/rebalancing/mode',
      payload: { mode: 'automatic' },
    });
    await app.close();

    expect(res.statusCode).toBe(401);
    const { setMode } = routes.rebalancingSettings as unknown as { setMode: MockInstance };
    expect(setMode).not.toHaveBeenCalled();
  });

  it('ignores the actor header when no apiToken is configured', async () => {
    const { app } = await buildApp('');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models/llama-3/sleep',
      headers: {
        authorization: 'Bearer any-token',
        'x-sardeenz-actor': 'root',
        'x-sardeenz-actor-roles': 'admin',
      },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['actor']).toBe('service');
    expect(lines[0]?.['actorRoles']).toBeUndefined();
  });

  it('does not emit an audit line for non-mutating requests', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const models = await app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: { authorization: 'Bearer secret-token' },
    });
    const workers = await app.inject({
      method: 'GET',
      url: '/api/v1/workers',
      headers: { authorization: 'Bearer secret-token' },
    });
    await app.close();

    expect(models.statusCode).toBe(200);
    expect(workers.statusCode).toBe(200);
    expect(auditLines(infoSpy)).toHaveLength(0);
  });

  it('never logs engine args, authorization headers or the request body', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { authorization: 'Bearer secret-token' },
      payload: {
        modelName: 'llama-3',
        runnerType: 'vllm',
        modelPath: '/weights/llama-3',
        requiredMemory: 4096,
        engineArgs: ['--api-key', 'sekret-value'],
      },
    });
    await app.close();

    // The mocked repository rejects, so this is an audited failure — one line, not two.
    expect(res.statusCode).toBe(500);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['action']).toBe('deployModel');
    expect(lines[0]?.['target']).toEqual({ modelName: 'llama-3' });
    expect(lines[0]?.['params']).toEqual({ runnerType: 'vllm', requiredMemory: 4096 });
    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain('sekret-value');
    expect(serialized).not.toContain('secret-token');
  });

  it('bounds body-derived strings and the request id so one request cannot flood the stream', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { authorization: 'Bearer secret-token' },
      payload: {
        modelName: 'm'.repeat(10_000),
        runnerType: 'r'.repeat(10_000),
        modelPath: '/weights/llama-3',
        requiredMemory: 4096,
      },
    });
    await app.close();

    // The oversize modelName fails schema validation — and the failure path still emits a line.
    expect(res.statusCode).toBe(400);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect((lines[0]?.['target'] as Record<string, string>)['modelName']).toHaveLength(256);
    expect((lines[0]?.['params'] as Record<string, string>)['runnerType']).toHaveLength(256);
  });

  it('never puts an over-long x-request-id in the emitted line', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models/llama-3/sleep',
      headers: {
        authorization: 'Bearer secret-token',
        'x-request-id': 'r'.repeat(500),
      },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    // #342: the adoption edge replaces an over-long id with a generated one, so `request.id` is
    // already bounded; the cap in `buildLine` stays as belt-and-braces.
    const requestId = lines[0]?.['requestId'];
    expect(requestId).toBeTypeOf('string');
    expect((requestId as string).length).toBeLessThanOrEqual(128);
    expect(requestId).not.toBe('r'.repeat(500));
    expect(res.headers['x-request-id']).toBe(requestId);
  });

  it('caps targetDeviceIndices at 64 entries and targetWorkerId at 256 characters', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const indices = Array.from({ length: 1000 }, (_, index) => index);
    await app.inject({
      method: 'POST',
      url: '/api/v1/models/llama-3/instances/inst-1/move',
      headers: { authorization: 'Bearer secret-token' },
      payload: { targetWorkerId: 'w'.repeat(1000), targetDeviceIndices: indices },
    });
    await app.close();

    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    const params = lines[0]?.['params'] as Record<string, unknown>;
    expect(params['targetDeviceIndices']).toEqual(indices.slice(0, 64));
    expect(params['targetWorkerId']).toHaveLength(256);
  });

  it('refuses to build when a mutating /api/v1 route has no action name', async () => {
    const bare = Fastify({ logger: false });
    registerAuditHooks(bare);

    expect(() => bare.post('/api/v1/unmapped', () => ({ ok: true }))).toThrow(
      'audit: no action name for POST /api/v1/unmapped',
    );
    await bare.close();
  });

  it('builds with the real route set, including the proxy-only wake route', async () => {
    const { app } = await buildApp('secret-token');
    expect(app.hasRoute({ method: 'POST', url: '/api/v1/wake' })).toBe(true);
    await app.close();
  });

  it('builds with the tabled model-import route (the boot guard covers it)', async () => {
    // `onRoute` throws for an untabled mutating /api/v1 route, so this is the proof the import
    // submission route carries an ACTION_NAMES entry: buildServer completes.
    const { app } = await buildApp('secret-token');
    expect(app.hasRoute({ method: 'POST', url: '/api/v1/model-imports' })).toBe(true);
    await app.close();
  });

  describe('reserved system: actor (ADR-045 decision 8)', () => {
    const asserted = async (
      actor: string,
    ): Promise<{ lines: Record<string, unknown>[]; status: number }> => {
      const { app } = await buildApp('secret-token');
      const infoSpy = spyOnAudit(app);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/models/llama-3/sleep',
        headers: {
          authorization: 'Bearer secret-token',
          'x-sardeenz-actor': actor,
          'x-sardeenz-actor-roles': 'admin',
        },
      });
      await app.close();
      return { lines: auditLines(infoSpy), status: res.statusCode };
    };

    it('ignores a client-asserted system: actor and its roles', async () => {
      const { lines, status } = await asserted('system:rebalancer');
      expect(status).toBe(202);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.['actor']).toBe('service');
      expect(lines[0]?.['actorRoles']).toBeUndefined();
    });

    it('ignores the reserved prefix in any case', async () => {
      const { lines } = await asserted('SYSTEM:Rebalancer');
      expect(lines[0]?.['actor']).toBe('service');
    });

    it('still honours actors that merely start with "system" without the colon', async () => {
      const { lines } = await asserted('systemd-admin');
      expect(lines[0]?.['actor']).toBe('systemd-admin');
    });

    it.each([
      ['a leading NEL', '\x85system:rebalancer'],
      ['a soft hyphen', 'sys\xADtem:rebalancer'],
      ['an embedded NEL', 'sys\x85tem:rebalancer'],
      ['a zero-width space', '\u200Bsystem:rebalancer'],
      ['a combining grapheme joiner', 's\u034Fystem:rebalancer'],
      ['a variation selector prefix', '\uFE0Fsystem:x'],
      ['fullwidth letters and colon', '\uFF53\uFF59\uFF53\uFF54\uFF45\uFF4D\uFF1Ax'],
      ['a long s (NFKC folds to s)', '\u017Fystem:x'],
      ['a fullwidth colon', 'system\uFF1Ax'],
      ['a Hangul filler prefix', '\u3164system:x'],
    ])('strips control/format characters before the reserved test (%s)', async (_label, actor) => {
      const { lines } = await asserted(actor);
      expect(lines[0]?.['actor']).toBe('service');
    });

    it('stores a normal name without embedded control characters', async () => {
      const { lines } = await asserted('al\x85ice\u200B');
      expect(lines[0]?.['actor']).toBe('alice');
    });

    it('sanitizeAssertedActor filters replayed persisted actors', () => {
      expect(sanitizeAssertedActor('system:x')).toBeUndefined();
      expect(sanitizeAssertedActor('\x85system:x')).toBeUndefined();
      expect(sanitizeAssertedActor(' bob ')).toBe('bob');
    });

    it('stores every asserted actor NFKC-normalised, not only system: ones', () => {
      const actor = (value: string): string | undefined =>
        assertedActor({ headers: { 'x-sardeenz-actor': value } } as unknown as FastifyRequest);
      expect(actor('\uFF42\uFF4F\uFF42')).toBe('bob');
      expect(actor('a\u200Bb')).toBe('ab');
      expect(actor('a\tb')).toBe('ab');
      expect(actor('\uFB01ona')).toBe('fiona');
    });

    it('assertedActor never returns a reserved actor', () => {
      const request = { headers: { 'x-sardeenz-actor': 'system:x' } } as unknown as FastifyRequest;
      expect(assertedActor(request)).toBe('service');
    });
  });

  describe('buildSystemAuditLine', () => {
    it('has the hook field set on success and omits an unsupplied requestId', () => {
      const base = {
        actor: 'system:rebalancer',
        action: 'moveModelInstance',
        target: { modelName: 'm1', instanceId: 'inst-1' },
        params: { targetWorkerId: 'w2' },
      };
      const line = buildSystemAuditLine({ ...base, result: { status: 202 } });
      expect(line).toEqual({ audit: true, ...base, outcome: { status: 202 } });
      expect(Object.keys(line)).toEqual([
        'audit',
        'actor',
        'action',
        'target',
        'params',
        'outcome',
      ]);
      expect(
        buildSystemAuditLine({ ...base, requestId: 'r-1', result: { status: 202 } })['requestId'],
      ).toBe('r-1');
    });

    it('derives status and reason on failure and caps long fields', () => {
      const base = { actor: 'system:rebalancer', action: 'moveModelInstance', params: {} };
      const refused = buildSystemAuditLine({
        ...base,
        target: {},
        result: {
          error: ControlPlaneError.operationInProgress('m1', 'move', 'move-in-progress', 'busy'),
        },
      });
      expect(refused['outcome']).toEqual({ status: 409, reason: 'move-in-progress' });
      const unknown = buildSystemAuditLine({
        ...base,
        target: {},
        result: { error: new Error('x') },
      });
      expect(unknown['outcome']).toEqual({ status: 500, reason: 'INTERNAL_ERROR' });
      const capped = buildSystemAuditLine({
        ...base,
        actor: 'a'.repeat(1000),
        target: { modelName: 'm'.repeat(1000) },
        result: { status: 202 },
      });
      expect((capped['actor'] as string).length).toBe(256);
      expect((capped['target'] as Record<string, string>)['modelName'].length).toBe(256);
    });
  });
});

describe('control plane audit log — rebalancing mode (#417)', () => {
  it('audits PUT /api/v1/rebalancing/mode with the asserted actor and the mode', async () => {
    const { app } = await buildApp('secret-token');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/rebalancing/mode',
      headers: { authorization: 'Bearer secret-token', 'x-sardeenz-actor': 'alice' },
      payload: { mode: 'automatic' },
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      action: 'setRebalancingMode',
      actor: 'alice',
      target: {},
      params: { mode: 'automatic' },
      outcome: { status: 200 },
    });
  });

  it('records no params for an invalid mode and the 400 as the outcome', async () => {
    const { app } = await buildApp('');
    const infoSpy = spyOnAudit(app);

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/rebalancing/mode',
      payload: { mode: 'bogus' },
    });
    await app.close();

    expect(res.statusCode).toBe(400);
    const lines = auditLines(infoSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      action: 'setRebalancingMode',
      params: {},
      outcome: { status: 400, reason: 'INVALID_REQUEST' },
    });
  });
});

describe('control plane audit log — rebalancing recommendations (#421)', () => {
  const ID = '11111111-2222-4333-8444-555555555555';

  it.each([
    ['apply', 'applyRebalanceRecommendation', 202],
    ['dismiss', 'dismissRebalanceRecommendation', 200],
  ] as const)(
    'audits %s with the action, target.recommendationId and the asserted actor',
    async (verb, action, status) => {
      const { app } = await buildApp('secret-token');
      const infoSpy = spyOnAudit(app);

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${ID}/${verb}`,
        headers: { authorization: 'Bearer secret-token', 'x-sardeenz-actor': 'alice' },
      });
      await app.close();

      expect(res.statusCode).toBe(status);
      const lines = auditLines(infoSpy);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        action,
        actor: 'alice',
        target: { recommendationId: ID },
        params: {},
        outcome: { status },
      });
    },
  );

  it('records allowAutoMove in deployModel params only when it is a boolean', async () => {
    const run = async (allowAutoMove: unknown): Promise<unknown> => {
      const { app } = await buildApp('secret-token');
      const infoSpy = spyOnAudit(app);
      await app.inject({
        method: 'POST',
        url: '/api/v1/models',
        headers: { authorization: 'Bearer secret-token' },
        payload: {
          modelName: 'llama-3',
          runnerType: 'vllm',
          modelPath: '/weights/llama-3',
          requiredMemory: 4096,
          allowAutoMove,
        },
      });
      await app.close();
      return auditLines(infoSpy)[0]?.['params'];
    };
    expect(await run(false)).toEqual({
      runnerType: 'vllm',
      requiredMemory: 4096,
      allowAutoMove: false,
    });
    expect(await run('false')).toEqual({ runnerType: 'vllm', requiredMemory: 4096 });
  });
});
