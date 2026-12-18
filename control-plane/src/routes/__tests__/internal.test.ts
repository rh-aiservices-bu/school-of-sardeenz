import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ModelLifecycleState } from '@sardeenz/types';

import { registerInternalRoutes } from '../internal.js';
import { ControlPlaneError, StateConflictError } from '../../errors.js';
import type { RouteDeps } from '../deps.js';
import type { InstanceState } from '../../services/model-lifecycle.js';
import type { WakeModelOptions } from '../../services/sleep-wake.js';

const INSTANCE_ID = 'inst-000000000001';

interface WakeResponse {
  accepted: boolean;
  modelName: string;
  currentState: string;
  message: string;
}

interface ErrorResponse {
  error: string;
  code: string;
  details?: Record<string, unknown>;
}

function makeSleepingState(overrides: Partial<InstanceState> = {}): InstanceState {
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
    stateChangedAt: new Date().toISOString(),
    errorMessage: null,
    ...overrides,
  };
}

// Mocks keyed by method name for easy vi.fn() access without unbound-method warnings.
interface MockLifecycle {
  getInstancesForModel: Mock;
  transition: Mock;
  getAllInstances: Mock;
  createInstance: Mock;
  removeInstance: Mock;
}

interface MockSleepWake {
  wakeModel: Mock;
}

interface MockRoutingMap {
  getRoutingMap: Mock;
  setModelState: Mock;
  removeModel: Mock;
}

interface Mocks {
  lifecycle: MockLifecycle;
  sleepWake: MockSleepWake;
  routingMap: MockRoutingMap;
  createRunnerClient: Mock;
  leaderElection: { isLeader: boolean };
}

function createMocks(): Mocks {
  return {
    lifecycle: {
      getInstancesForModel: vi.fn().mockResolvedValue([]),
      transition: vi.fn().mockResolvedValue({}),
      getAllInstances: vi.fn(),
      createInstance: vi.fn(),
      removeInstance: vi.fn(),
    },
    sleepWake: {
      wakeModel: vi.fn().mockResolvedValue(undefined),
    },
    routingMap: {
      getRoutingMap: vi.fn().mockResolvedValue({}),
      setModelState: vi.fn().mockResolvedValue(undefined),
      removeModel: vi.fn().mockResolvedValue(undefined),
    },
    createRunnerClient: vi.fn().mockReturnValue({
      wake: vi.fn().mockResolvedValue(undefined),
      getHealth: vi.fn(),
    }),
    leaderElection: { isLeader: true },
  };
}

function toDeps(mocks: Mocks): RouteDeps {
  return {
    config: {} as RouteDeps['config'],
    modelRepository: {} as RouteDeps['modelRepository'],
    instanceRepository: {} as RouteDeps['instanceRepository'],
    lifecycle: mocks.lifecycle as unknown as RouteDeps['lifecycle'],
    memoryBudget: {} as RouteDeps['memoryBudget'],
    workerPool: {} as RouteDeps['workerPool'],
    routingMap: mocks.routingMap as unknown as RouteDeps['routingMap'],
    placement: {} as RouteDeps['placement'],
    eviction: {} as RouteDeps['eviction'],
    sleepWake: mocks.sleepWake as unknown as RouteDeps['sleepWake'],
    deployOrchestration: {} as RouteDeps['deployOrchestration'],
    moveOrchestration: {} as RouteDeps['moveOrchestration'],
    leaderElection: mocks.leaderElection as unknown as RouteDeps['leaderElection'],
    notifications: {} as RouteDeps['notifications'],
    catalogService: {} as RouteDeps['catalogService'],
    moduleStore: {} as RouteDeps['moduleStore'],
    weightsBrowser: {} as RouteDeps['weightsBrowser'],
    weightsPolicy: {} as RouteDeps['weightsPolicy'],
    rebalancingSettings: {} as RouteDeps['rebalancingSettings'],
    rebalancer: {} as RouteDeps['rebalancer'],
    memoryProfiles: {} as RouteDeps['memoryProfiles'],
    weightsPlacement: {} as RouteDeps['weightsPlacement'],
    modelImport: {} as RouteDeps['modelImport'],
    proxyProtocols: {} as RouteDeps['proxyProtocols'],
    createRunnerClient: mocks.createRunnerClient,
    createWorkerClient: vi.fn(),
  };
}

async function buildTestApp(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ControlPlaneError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
  });

  registerInternalRoutes(app, deps);
  await app.ready();
  return app;
}

describe('POST /api/v1/wake — internal wake route', () => {
  let app: FastifyInstance;
  let mocks: Mocks;

  beforeEach(() => {
    mocks = createMocks();
  });

  afterEach(async () => {
    if (app) await app.close();
  });

  // -------------------------------------------------------------------------
  // Leader gate
  // -------------------------------------------------------------------------

  it('rejects requests when this instance is not the leader', async () => {
    mocks.leaderElection.isLeader = false;
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json<ErrorResponse>().code).toBe('NOT_LEADER');
    // Must not have attempted any state transition or background work
    expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    expect(mocks.sleepWake.wakeModel).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Atomic CAS transition
  // -------------------------------------------------------------------------

  it('atomically transitions SLEEPING → STARTING before launching background wake', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(202);

    // The atomic transition must happen BEFORE wakeModel is called
    const transitionOrder = mocks.lifecycle.transition.mock.invocationCallOrder[0];
    const wakeOrder = mocks.sleepWake.wakeModel.mock.invocationCallOrder[0];

    expect(transitionOrder).toBeDefined();
    expect(wakeOrder).toBeDefined();
    expect(transitionOrder).toBeLessThan(wakeOrder);

    expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
      'test-model',
      INSTANCE_ID,
      ModelLifecycleState.STARTING,
    );
    // #323: the route hands its successful claim to wakeModel so an unclaimed wake is a no-op.
    expect(mocks.sleepWake.wakeModel).toHaveBeenCalledWith(
      'test-model',
      INSTANCE_ID,
      expect.anything(),
      expect.objectContaining({ claimed: true }),
    );
    // #342: the background wake also gets a child logger labelled with the correlation id.
    const wakeOptions = mocks.sleepWake.wakeModel.mock.calls[0]?.[3] as
      WakeModelOptions | undefined;
    expect(wakeOptions?.logger).toBeDefined();
  });

  it('returns the benign already-waking 202 when the CAS transition loses the race', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    // Simulate CAS failure: another request already moved the state to STARTING
    mocks.lifecycle.transition.mockRejectedValue(
      new StateConflictError('test-model', ModelLifecycleState.STARTING, 'transition to STARTING'),
    );
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    // Idempotent 202 (proxy-control-plane.yaml): a 409 would make the losing proxy abort its herd
    expect(res.statusCode).toBe(202);
    expect(res.json<WakeResponse>()).toEqual({
      accepted: true,
      modelName: 'test-model',
      currentState: ModelLifecycleState.STARTING,
      message: 'Model is already waking up',
    });

    // Background wake must NOT have been started, and the loser does not refresh the routing map
    expect(mocks.sleepWake.wakeModel).not.toHaveBeenCalled();
    expect(mocks.routingMap.setModelState).not.toHaveBeenCalled();
  });

  it('propagates a non-conflict transition error', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    mocks.lifecycle.transition.mockRejectedValue(new Error('redis unavailable'));
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(500);
    expect(res.json<ErrorResponse>()).toEqual({
      error: 'redis unavailable',
      code: 'INTERNAL_ERROR',
    });
    expect(mocks.sleepWake.wakeModel).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Idempotent responses for non-SLEEPING states
  // -------------------------------------------------------------------------

  it('returns 200 when model is already ACTIVE', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([
      makeSleepingState({ state: ModelLifecycleState.ACTIVE }),
    ]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<WakeResponse>().currentState).toBe(ModelLifecycleState.ACTIVE);
    expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    expect(mocks.sleepWake.wakeModel).not.toHaveBeenCalled();
  });

  it('returns 202 idempotently when model is already STARTING', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([
      makeSleepingState({ state: ModelLifecycleState.STARTING }),
    ]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(202);
    expect(res.json<WakeResponse>().currentState).toBe(ModelLifecycleState.STARTING);
    expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    expect(mocks.sleepWake.wakeModel).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Happy path
  // -------------------------------------------------------------------------

  it('returns 202 with STARTING state on successful wake initiation', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(202);
    const body = res.json<WakeResponse>();
    expect(body.accepted).toBe(true);
    expect(body.modelName).toBe('test-model');
    expect(body.currentState).toBe(ModelLifecycleState.STARTING);
    expect(body.message).toBe('Wake initiated');
  });

  it('creates a runner client and calls wakeModel with it', async () => {
    const mockRunnerClient = { wake: vi.fn(), getHealth: vi.fn() };
    mocks.createRunnerClient.mockReturnValue(mockRunnerClient);
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([makeSleepingState()]);
    app = await buildTestApp(toDeps(mocks));

    await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    // The route's correlation id rides along so the runner's /wake log line joins the trace.
    expect(mocks.createRunnerClient).toHaveBeenCalledWith('10.0.0.1', 5001, expect.any(String));
    expect(mocks.sleepWake.wakeModel).toHaveBeenCalledWith(
      'test-model',
      INSTANCE_ID,
      mockRunnerClient,
      expect.objectContaining({ claimed: true }),
    );
    // The child logger carries the request correlation id into the background wake (#342).
    const wakeOptions = mocks.sleepWake.wakeModel.mock.calls[0]?.[3] as
      WakeModelOptions | undefined;
    expect(wakeOptions?.logger).toBeDefined();
  });

  it('wakes the most-recently-active SLEEPING instance when several exist', async () => {
    const older = makeSleepingState({
      instanceId: 'inst-older',
      lastInferenceAt: '2026-01-01T00:00:00.000Z',
      stateChangedAt: '2026-01-01T00:00:00.000Z',
    });
    const newer = makeSleepingState({
      instanceId: 'inst-newer',
      lastInferenceAt: '2026-06-01T00:00:00.000Z',
      stateChangedAt: '2026-06-01T00:00:00.000Z',
    });
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([older, newer]);
    app = await buildTestApp(toDeps(mocks));

    await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
      'test-model',
      'inst-newer',
      ModelLifecycleState.STARTING,
    );
  });

  // -------------------------------------------------------------------------
  // Validation
  // -------------------------------------------------------------------------

  it('rejects request with missing modelName', async () => {
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: {},
    });

    expect(res.statusCode).toBe(400);
  });

  it('returns 404 for unknown model', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'nonexistent' },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorResponse>().code).toBe('MODEL_NOT_FOUND');
  });

  it('returns 500 when the target instance has no runner endpoint', async () => {
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([
      makeSleepingState({ runnerHost: null, runnerPort: null }),
    ]);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/wake',
      payload: { modelName: 'test-model' },
    });

    expect(res.statusCode).toBe(500);
  });
});
