// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  ClusterEventType,
  ModelImportExistingPolicy,
  ModelImportMode,
  ModelImportState,
  ModelLifecycleState,
  Protocol,
} from '@sardeenz/types';
import { registerModelRoutes } from '../models.js';
import type { RouteDeps } from '../deps.js';
import type { InstanceState, MoveOperation } from '../../services/model-lifecycle.js';
import type { NormalizedImportEntry } from '../../services/model-import-document.js';
import {
  EXISTING_REMOVAL_FAILED,
  ModelImportService,
  type ModelImportExecutor,
} from '../../services/model-import.js';
import {
  MoveInitiationService,
  REBALANCER_ACTOR,
  type MoveStartInput,
} from '../../services/move-initiation.js';
import { createFakeRedis } from '../../services/__tests__/fake-redis.js';
import { WorkerHttpError } from '../../clients/worker.js';
import { StateConflictError } from '../../errors.js';
import { registry } from '../../health/metrics.js';
import { WeightsPolicyService } from '../../services/weights-policy.js';
import { isContainedIn } from '../../utils/path-containment.js';

const INSTANCE_ID = 'inst-000000000001';

const ACTIVE_STATE: InstanceState = {
  instanceId: INSTANCE_ID,
  modelName: 'm1',
  state: ModelLifecycleState.ACTIVE,
  workerId: 'worker-1',
  runnerHost: 'localhost',
  runnerPort: 8000,
  runnerId: 'runner-1',
  deviceIndices: [0],
  lastInferenceAt: null,
  stateChangedAt: '2026-01-01T00:00:00Z',
  errorMessage: null,
};

const DURABLE_MOVE: MoveOperation = {
  operationId: 'move-existing',
  modelName: 'm1',
  sourceInstanceId: INSTANCE_ID,
  replacementInstanceId: 'inst-replacement',
  targetWorkerId: 'worker-2',
  targetDeviceIndices: [1],
  phase: 'REPLACEMENT_STARTING',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

interface Overrides {
  stopModel?: Mock;
  sleepModel?: Mock;
  wakeModel?: Mock;
  removeInstance?: Mock;
  deleteModel?: Mock;
  updateModel?: Mock;
  deleteInstance?: Mock;
  findByName?: Mock;
  getInstance?: Mock;
  getInstancesForModel?: Mock;
  getAllInstances?: Mock;
  findAll?: Mock;
  transition?: Mock;
  getWorker?: Mock;
  stopRunner?: Mock;
  getRunnerByInstance?: Mock;
  getMoveOperation?: Mock;
  removeMoveOperation?: Mock;
  removeModel?: Mock;
  releaseInstanceReservations?: Mock;
  clusterEvents?: Mock;
  weightsPolicy?: Pick<RouteDeps['weightsPolicy'], 'findRefusedWeightFiles'>;
  weightsDir?: string;
  modelImport?: Partial<RouteDeps['modelImport']>;
  isLeader?: boolean;
  resolveRunnerMetadata?: Mock;
  createModelRecord?: Mock;
}

function buildApp(over: Overrides = {}): {
  app: FastifyInstance;
  deps: RouteDeps;
  logInfo: Mock;
  logError: Mock;
  logWarn: Mock;
  stopRunner: Mock;
  createWorkerClient: Mock;
  publishClusterEvent: Mock;
} {
  const logInfo = vi.fn();
  const logError = vi.fn();
  const logWarn = vi.fn();
  // #303: the optional cluster-event sink, always wired so a test can assert a publish (or its absence).
  const publishClusterEvent = over.clusterEvents ?? vi.fn();

  const getInstance = over.getInstance ?? vi.fn(() => Promise.resolve(ACTIVE_STATE));
  const getInstancesForModel =
    over.getInstancesForModel ??
    vi.fn(async () => {
      const state = (await getInstance()) as InstanceState | null;
      return state ? [state] : [];
    });

  // #157: teardownInstance now reaps the runner process via workerPool.getWorker +
  // createWorkerClient(...).stopRunner(). Default mirrors ACTIVE_STATE (workerId 'worker-1',
  // runnerId 'runner-1') so every pre-existing teardown test still exercises (and succeeds
  // through) the new reap step without having to opt in.
  const stopRunner = over.stopRunner ?? vi.fn(() => Promise.resolve());
  const getRunnerByInstance =
    over.getRunnerByInstance ??
    vi.fn(() => Promise.resolve({ status: 'ready', runnerId: 'runner-1' }));
  const createWorkerClient = vi.fn(() => ({ stopRunner, getRunnerByInstance }));

  const deps = {
    config: {
      weightsDir: over.weightsDir ?? '/weights',
      modelImportMaxModels: 50,
      modelImportMaxDocumentBytes: 1048576,
    },
    leaderElection: { isLeader: over.isLeader ?? true },
    lifecycle: {
      getInstance,
      getInstancesForModel,
      getAllInstances: over.getAllInstances ?? vi.fn(() => Promise.resolve([])),
      getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
      removeInstance: over.removeInstance ?? vi.fn(() => Promise.resolve()),
      transition: over.transition ?? vi.fn(() => Promise.resolve()),
      getMoveOperation: over.getMoveOperation ?? vi.fn(() => Promise.resolve(null)),
      removeMoveOperation: over.removeMoveOperation ?? vi.fn(() => Promise.resolve(true)),
    },
    sleepWake: {
      stopModel: over.stopModel ?? vi.fn(() => Promise.resolve()),
      sleepModel: over.sleepModel ?? vi.fn(() => Promise.resolve()),
      wakeModel: over.wakeModel ?? vi.fn(() => Promise.resolve()),
    },
    routingMap: {
      setModelState: vi.fn(() => Promise.resolve()),
      removeModel: over.removeModel ?? vi.fn(() => Promise.resolve()),
    },
    modelRepository: {
      delete: over.deleteModel ?? vi.fn(() => Promise.resolve()),
      update: over.updateModel ?? vi.fn(() => Promise.resolve({ name: 'm1' })),
      findByName: over.findByName ?? vi.fn(() => Promise.resolve({ name: 'm1' })),
      findAll: over.findAll ?? vi.fn(() => Promise.resolve([])),
      create: over.createModelRecord ?? vi.fn(() => Promise.resolve({ name: 'm1' })),
    },
    instanceRepository: {
      delete: over.deleteInstance ?? vi.fn(() => Promise.resolve(true)),
    },
    notifications: {
      createNotification: vi.fn(() => Promise.resolve()),
    },
    // Advisory weights scan (#336): default finds nothing so pre-existing cases are unaffected.
    weightsPolicy: over.weightsPolicy ?? {
      findRefusedWeightFiles: vi.fn(() => Promise.resolve([])),
    },
    catalogService: {
      resolveRunnerMetadata:
        over.resolveRunnerMetadata ?? vi.fn(() => Promise.resolve({ protocol: Protocol.openai })),
    },
    modelImport: {
      start: vi.fn(() =>
        Promise.resolve({
          importId: 'import-1',
          state: 'RUNNING',
          mode: 'MERGE',
          onExisting: 'KEEP',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          operations: [],
          summary: {
            delete: { planned: 0, succeeded: 0, failed: 0 },
            create: { planned: 0, succeeded: 0, failed: 0 },
            skip: 0,
          },
        }),
      ),
      list: vi.fn(() => Promise.resolve([])),
      get: vi.fn(() => Promise.resolve(undefined)),
      syncLeadership: vi.fn(() => Promise.resolve()),
      ...(over.modelImport ?? {}),
    } as unknown as RouteDeps['modelImport'],
    workerPool: {
      getWorker:
        over.getWorker ??
        vi.fn(() => ({ workerId: 'worker-1', managementUrl: 'http://worker-1:9000' })),
    },
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient,
    memoryBudget: {
      releaseInstanceReservations: over.releaseInstanceReservations ?? vi.fn(() => undefined),
      getWorkerBudget: vi.fn(() => null),
      getReservationHolders: vi.fn(() => new Map()),
    },
    eviction: {
      selectVictims: vi.fn(() => []),
      startTimer: vi.fn(() => vi.fn()),
      recordEviction: vi.fn(),
    },
    clusterEvents: { publish: publishClusterEvent },
  } as unknown as RouteDeps;

  const app = Fastify({ logger: false });
  app.log.info = logInfo;
  app.log.error = logError;
  app.log.warn = logWarn;
  app.setErrorHandler(
    (
      error: Error & { statusCode?: number; code?: string; details?: Record<string, unknown> },
      _req,
      reply,
    ) => {
      return reply
        .code(error.statusCode ?? 500)
        .send({ error: error.message, code: error.code, details: error.details });
    },
  );
  registerModelRoutes(app, deps);
  return {
    app,
    deps,
    logInfo,
    logError,
    logWarn,
    stopRunner,
    createWorkerClient,
    publishClusterEvent,
  };
}

interface DeployOverrides {
  place?: Mock;
  eligibleWorkerIds?: Mock;
  selectVictims?: Mock;
  createInstance?: Mock;
  transition?: Mock;
  getAllInstances?: Mock;
  getInstancesForModel?: Mock;
  removeInstance?: Mock;
  stopModel?: Mock;
  sleepModel?: Mock;
  refreshAll?: Mock;
  deployModel?: Mock;
  findAll?: Mock;
  findByName?: Mock;
  createModelRecord?: Mock;
  deleteModelRecord?: Mock;
  setModelState?: Mock;
  createInstanceRecord?: Mock;
  resolveRunnerMetadata?: Mock;
  getMeasuredByInstance?: Mock;
  placeFixed?: Mock;
  getInstance?: Mock;
  getWorker?: Mock;
  updateEndpointWeight?: Mock;
  createMoveOperation?: Mock;
  getMoveOperation?: Mock;
  updateMoveOperation?: Mock;
  resumeMove?: Mock;
  getEntry?: Mock;
  weightsPolicy?: Pick<RouteDeps['weightsPolicy'], 'findRefusedWeightFiles'>;
  weightsDir?: string;
  modelImport?: Partial<RouteDeps['modelImport']>;
  isLeader?: boolean;
  moveInitiation?: MoveInitiationService;
}

function buildDeployApp(over: DeployOverrides = {}): {
  app: FastifyInstance;
  deps: Record<string, unknown>;
  logError: Mock;
  logWarn: Mock;
} {
  const logError = vi.fn();
  const logWarn = vi.fn();
  let currentMoveOperation: MoveOperation | null = null;
  const createMoveOperation = vi.fn((operation: MoveOperation) => {
    if (currentMoveOperation) return false;
    currentMoveOperation = operation;
    return true;
  });
  const getMoveOperation = vi.fn(() => Promise.resolve(currentMoveOperation));
  const updateMoveOperation = vi.fn(
    (_modelName: string, operationId: string, updates: Partial<MoveOperation>) => {
      if (currentMoveOperation?.operationId !== operationId) return Promise.resolve(null);
      currentMoveOperation = { ...currentMoveOperation, ...updates };
      return Promise.resolve(currentMoveOperation);
    },
  );
  const removeMoveOperation = vi.fn((_modelName: string, operationId: string) => {
    if (currentMoveOperation?.operationId !== operationId) return Promise.resolve(false);
    currentMoveOperation = null;
    return Promise.resolve(true);
  });

  const deps = {
    config: {
      weightsDir: over.weightsDir ?? '/weights',
      modelImportMaxModels: 50,
      modelImportMaxDocumentBytes: 1048576,
    },
    leaderElection: { isLeader: over.isLeader ?? true },
    modelRepository: {
      // Default mirrors ModelRepository.create: echoes params back as a ModelRecord, filling in
      // column defaults for anything the caller didn't set. deployFromRecord (shared by deploy and
      // start) reads every one of these fields off the returned record.
      create:
        over.createModelRecord ??
        vi.fn((params: Record<string, unknown>) =>
          Promise.resolve({
            id: 'rec-1',
            name: params.name,
            runnerType: params.runnerType,
            modelPath: params.modelPath,
            requiredMemory: (params.requiredMemory as number | undefined) ?? null,
            deviceType: (params.deviceType as string | undefined) ?? null,
            tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
            engineConfig: (params.engineConfig as Record<string, unknown> | undefined) ?? null,
            engineArgs: (params.engineArgs as string[] | undefined) ?? null,
            runtimeModule: (params.runtimeModule as string | undefined) ?? null,
            pinned: (params.pinned as boolean | undefined) ?? false,
            allowCoLocation: (params.allowCoLocation as boolean | undefined) ?? false,
            allowUnsafeWeights: (params.allowUnsafeWeights as boolean | undefined) ?? false,
            allowAutoMove: (params.allowAutoMove as boolean | undefined) ?? true,
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        ),
      findAll: over.findAll ?? vi.fn(() => Promise.resolve([])),
      findByName: over.findByName ?? vi.fn(() => Promise.resolve(null)),
      delete: over.deleteModelRecord ?? vi.fn(() => Promise.resolve()),
    },
    instanceRepository: {
      create: over.createInstanceRecord ?? vi.fn(() => Promise.resolve({})),
      delete: vi.fn(() => Promise.resolve(true)),
      findByModel: vi.fn(() => Promise.resolve([])),
    },
    lifecycle: {
      createInstance: over.createInstance ?? vi.fn(() => Promise.resolve()),
      getAllInstances: over.getAllInstances ?? vi.fn(() => Promise.resolve([])),
      getInstancesForModel: over.getInstancesForModel ?? vi.fn(() => Promise.resolve([])),
      getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
      getInstance: over.getInstance ?? vi.fn(() => Promise.resolve(null)),
      transition: over.transition ?? vi.fn(() => Promise.resolve()),
      removeInstance: over.removeInstance ?? vi.fn(() => Promise.resolve()),
      getMoveOperation: over.getMoveOperation ?? getMoveOperation,
      createMoveOperation: over.createMoveOperation ?? createMoveOperation,
      updateMoveOperation: over.updateMoveOperation ?? updateMoveOperation,
      removeMoveOperation,
    },
    workerPool: {
      getAllWorkers: vi.fn(() => []),
      getWorker: over.getWorker ?? vi.fn(() => null),
    },
    memoryBudget: {
      getAllBudgets: vi.fn(() => []),
      reserveCapacity: vi.fn(),
      releaseInstanceReservations: vi.fn(),
      refreshAll: over.refreshAll ?? vi.fn(() => Promise.resolve()),
      getMeasuredByInstance: over.getMeasuredByInstance ?? vi.fn(() => new Map()),
      getWorkerBudget: vi.fn(() => null),
      getReservationHolders: vi.fn(() => new Map()),
    },
    placement: {
      place: over.place ?? vi.fn(() => null),
      placeFixed: over.placeFixed ?? vi.fn(() => null),
      eligibleWorkerIds: over.eligibleWorkerIds ?? vi.fn(() => new Set(['w1'])),
    },
    eviction: {
      selectVictims: over.selectVictims ?? vi.fn(() => []),
      startTimer: vi.fn(() => vi.fn()),
      recordEviction: vi.fn(),
    },
    sleepWake: {
      stopModel: over.stopModel ?? vi.fn(() => Promise.resolve()),
      sleepModel: over.sleepModel ?? vi.fn(() => Promise.resolve()),
      wakeModel: vi.fn(() => Promise.resolve()),
    },
    deployOrchestration: {
      deployModel: over.deployModel ?? vi.fn(() => Promise.resolve()),
    },
    moveOrchestration: {
      resume: over.resumeMove ?? vi.fn(() => Promise.resolve()),
    },
    routingMap: {
      setModelState: over.setModelState ?? vi.fn(() => Promise.resolve()),
      removeModel: vi.fn(() => Promise.resolve()),
      updateEndpointWeight: over.updateEndpointWeight ?? vi.fn(() => Promise.resolve(true)),
      getEntry: over.getEntry ?? vi.fn(() => Promise.resolve(null)),
    },
    notifications: {
      createNotification: vi.fn(() => Promise.resolve()),
    },
    // Advisory weights scan (#336): default finds nothing so pre-existing cases are unaffected.
    weightsPolicy: over.weightsPolicy ?? {
      findRefusedWeightFiles: vi.fn(() => Promise.resolve([])),
    },
    catalogService: {
      resolveRunnerMetadata:
        over.resolveRunnerMetadata ?? vi.fn(() => Promise.resolve({ protocol: Protocol.openai })),
    },
    modelImport: {
      start: vi.fn(() =>
        Promise.resolve({
          importId: 'import-1',
          state: 'RUNNING',
          mode: 'MERGE',
          onExisting: 'KEEP',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          operations: [],
          summary: {
            delete: { planned: 0, succeeded: 0, failed: 0 },
            create: { planned: 0, succeeded: 0, failed: 0 },
            skip: 0,
          },
        }),
      ),
      list: vi.fn(() => Promise.resolve([])),
      get: vi.fn(() => Promise.resolve(undefined)),
      syncLeadership: vi.fn(() => Promise.resolve()),
      ...(over.modelImport ?? {}),
    } as unknown as RouteDeps['modelImport'],
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient: vi.fn(() => ({ stopRunner: vi.fn(() => Promise.resolve()) })),
    ...(over.moveInitiation ? { moveInitiation: over.moveInitiation } : {}),
  } as unknown as RouteDeps;

  const app = Fastify({ logger: false });
  app.log.error = logError;
  app.log.warn = logWarn;
  app.setErrorHandler(
    (
      error: Error & { statusCode?: number; code?: string; details?: Record<string, unknown> },
      _req,
      reply,
    ) => {
      return reply
        .code(error.statusCode ?? 500)
        .send({ error: error.message, code: error.code, details: error.details });
    },
  );
  registerModelRoutes(app, deps);
  return { app, deps: deps as unknown as Record<string, unknown>, logError, logWarn };
}

const DEPLOY_BODY = {
  modelName: 'm1',
  runnerType: 'vllm',
  modelPath: '/weights/m1',
  requiredMemory: 8e9,
};

describe('POST /api/v1/models deploy-path eviction', () => {
  it('returns 202 with capacity reclamation message when eviction is needed', async () => {
    const victim = {
      instanceId: 'inst-old',
      modelName: 'old-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'w1',
      memoryBytes: 8e9,
      lastInferenceAt: null,
      pinned: false,
    };
    const { app, deps } = buildDeployApp({
      selectVictims: vi.fn(() => [victim]),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string; message: string; instanceId: string }>()).toMatchObject({
      modelName: 'm1',
      state: ModelLifecycleState.PENDING,
      message: 'Capacity reclamation in progress',
      instanceId: expect.stringMatching(/^inst-/) as string,
    });

    const placement = deps.placement as { eligibleWorkerIds: Mock };
    expect(placement.eligibleWorkerIds).toHaveBeenCalledOnce();
  });

  it('transitions to ERROR and notifies when background reclamation fails', async () => {
    const victim = {
      instanceId: 'inst-old',
      modelName: 'old-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'w1',
      memoryBytes: 8e9,
      lastInferenceAt: null,
      pinned: false,
    };
    // place() returns null both on the initial attempt and after reclamation,
    // forcing the background block into its failure path.
    const { app, deps } = buildDeployApp({
      selectVictims: vi.fn(() => [victim]),
      place: vi.fn(() => null),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const lifecycle = deps.lifecycle as { transition: Mock };
    const routingMap = deps.routingMap as {
      setModelState: Mock;
      removeModel: Mock;
    };
    const notifications = deps.notifications as { createNotification: Mock };

    expect(lifecycle.transition).toHaveBeenCalledWith(
      'm1',
      expect.stringMatching(/^inst-/) as string,
      ModelLifecycleState.ERROR,
      expect.objectContaining({ errorMessage: expect.any(String) as string }),
    );
    // refreshModelRoutingState resolves the aggregate from getInstancesForModel — which defaults
    // to [] in buildDeployApp, so the failed-and-error'd instance has no live sibling and the
    // model is removed from the routing map entirely rather than set to ERROR.
    expect(routingMap.removeModel).toHaveBeenCalledWith('m1');
    void routingMap.setModelState;
    expect(notifications.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'danger' }),
    );
  });

  it('throws PLACEMENT_FAILED when no worker is eligible', async () => {
    const { app } = buildDeployApp({
      eligibleWorkerIds: vi.fn(() => new Set()),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string }>().code).toBe('PLACEMENT_FAILED');
  });

  it('throws PLACEMENT_FAILED when eligible workers exist but no victims are found', async () => {
    const { app } = buildDeployApp({
      selectVictims: vi.fn(() => []),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string }>().code).toBe('PLACEMENT_FAILED');
  });
});

describe('POST /api/v1/models/:modelName/instances/:instanceId/move', () => {
  it('persists a fixed-target replacement before returning 202', async () => {
    const source = { ...ACTIVE_STATE, deviceIndices: [0] };
    const createInstanceRecord = vi.fn(() => Promise.resolve({}));
    const { app, deps } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          pinned: false,
        }),
      ),
      getInstance: vi.fn(() => Promise.resolve(source)),
      getWorker: vi.fn(() => ({
        workerId: 'worker-2',
        managementUrl: 'http://worker-2',
        devices: [{ deviceIndex: 1 }],
      })),
      placeFixed: vi.fn(() => ({
        workerId: 'worker-2',
        runnerType: 'vllm',
        devices: [{ deviceIndex: 1, deviceType: 'CUDA' }],
      })),
      createInstanceRecord,
    });
    (deps.workerPool as { getAllWorkers: Mock }).getAllWorkers.mockReturnValue([
      { workerId: 'worker-2', devices: [{ deviceIndex: 1 }], capabilities: [], status: 'ONLINE' },
    ]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      modelName: 'm1',
      sourceInstanceId: INSTANCE_ID,
      replacementInstanceId: expect.stringMatching(/^inst-/) as string,
    });
    expect(createInstanceRecord).toHaveBeenCalledOnce();
    await app.close();
  });

  it('persists replacement cleanup and invokes the resumable executor when deployment fails', async () => {
    const source = { ...ACTIVE_STATE, deviceIndices: [0], runnerEnginePort: 8001 };
    const deployModel = vi.fn(() => Promise.reject(new Error('runner start failed')));
    const updateMoveOperation = vi.fn(() => Promise.resolve({}));
    const resumeMove = vi.fn(() => Promise.resolve());
    const { app, deps } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          pinned: false,
        }),
      ),
      getInstance: vi.fn(() => Promise.resolve(source)),
      getWorker: vi.fn(() => ({
        workerId: 'worker-2',
        managementUrl: 'http://worker-2',
        devices: [{ deviceIndex: 1 }],
      })),
      placeFixed: vi.fn(() => ({
        workerId: 'worker-2',
        runnerType: 'vllm',
        devices: [{ deviceIndex: 1, deviceType: 'CUDA' }],
      })),
      deployModel,
      updateMoveOperation,
      resumeMove,
    });
    (deps.workerPool as { getAllWorkers: Mock }).getAllWorkers.mockReturnValue([
      { workerId: 'worker-2', devices: [{ deviceIndex: 1 }], capabilities: [], status: 'ONLINE' },
    ]);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() =>
      expect(updateMoveOperation).toHaveBeenCalledWith(
        'm1',
        expect.any(String),
        expect.objectContaining({
          phase: 'REPLACEMENT_CLEANUP',
          errorMessage: 'runner start failed',
        }),
      ),
    );
    expect(resumeMove).toHaveBeenCalledWith('m1');
    await app.close();
  });

  it('does not dispatch a replacement after losing durable move ownership during placement', async () => {
    const source = { ...ACTIVE_STATE, deviceIndices: [0], runnerEnginePort: 8001 };
    const getMoveOperation = vi.fn(() => Promise.resolve(null));
    const deployModel = vi.fn(() => Promise.resolve());
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          pinned: false,
        }),
      ),
      getInstance: vi.fn(() => Promise.resolve(source)),
      getWorker: vi.fn(() => ({
        workerId: 'worker-2',
        managementUrl: 'http://worker-2',
        devices: [{ deviceIndex: 1 }],
      })),
      placeFixed: vi.fn(() => ({
        workerId: 'worker-2',
        runnerType: 'vllm',
        devices: [{ deviceIndex: 1, deviceType: 'CUDA' }],
      })),
      getMoveOperation,
      createMoveOperation: vi.fn(() => Promise.resolve(true)),
      deployModel,
      removeInstance,
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ details: { reason: string } }>().details.reason).toBe(
      'move-ownership-lost',
    );
    expect(deployModel).not.toHaveBeenCalled();
    expect(removeInstance).toHaveBeenCalled();
    await app.close();
  });

  it('rejects move admission while any instance operation on the model is claimed', async () => {
    let finishSleep!: () => void;
    const sleepModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSleep = resolve;
        }),
    );
    const source = { ...ACTIVE_STATE, deviceIndices: [0] };
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          pinned: false,
        }),
      ),
      getInstance: vi.fn(() => Promise.resolve(source)),
      sleepModel,
    });
    const sleep = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
    });
    expect(sleep.statusCode).toBe(202);
    const move = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(move.statusCode).toBe(409);
    expect(move.json<{ details: { reason: string } }>().details.reason).toBe(
      'operation-in-progress',
    );
    finishSleep();
    await app.close();
  });

  it('rejects move admission while a model-wide sleep is draining', async () => {
    let releaseSleep!: () => void;
    const source = { ...ACTIVE_STATE, deviceIndices: [0] };
    const sleepModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve;
        }),
    );
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          pinned: false,
        }),
      ),
      getInstancesForModel: vi.fn(() => Promise.resolve([source])),
      getInstance: vi.fn(() => Promise.resolve(source)),
      sleepModel,
    });

    const sleeping = await app.inject({ method: 'POST', url: '/api/v1/models/m1/sleep' });
    expect(sleeping.statusCode).toBe(202);
    // The model-wide sleep hands its request logger to every instance's background drain (#342).
    expect(sleepModel).toHaveBeenCalledWith(
      'm1',
      INSTANCE_ID,
      expect.anything(),
      expect.anything(),
    );
    const move = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(move.statusCode).toBe(409);
    releaseSleep();
    await app.close();
  });

  it('rejects a move on a new leader when Redis already holds the transaction fence', async () => {
    const source = { ...ACTIVE_STATE, deviceIndices: [0] };
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve({ name: 'm1' })),
      getInstance: vi.fn(() => Promise.resolve(source)),
      getMoveOperation: vi.fn(() => Promise.resolve(DURABLE_MOVE)),
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ details: { reason: string } }>().details.reason).toBe(
      'move-in-progress',
    );
    await app.close();
  });

  it('keeps move admission fenced through asynchronous capacity reclamation', async () => {
    let releaseVictim!: () => void;
    const victimStopped = new Promise<void>((resolve) => {
      releaseVictim = resolve;
    });
    const source = { ...ACTIVE_STATE, deviceIndices: [0], runnerEnginePort: 8001 };
    const victim = {
      instanceId: 'inst-victim',
      modelName: 'victim-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'worker-1',
      runnerHost: 'localhost',
      runnerPort: 8100,
      runnerId: 'runner-victim',
      deviceIndices: [0],
      lastInferenceAt: null,
      stateChangedAt: '2026-01-01T00:00:00Z',
      errorMessage: null,
    };
    const record = {
      name: 'm1',
      runnerType: 'vllm',
      modelPath: '/weights/m1',
      requiredMemory: 8e9,
      deviceType: null,
      tensorParallel: 1,
      engineConfig: null,
      engineArgs: null,
      runtimeModule: null,
      servedModelName: null,
      pinned: false,
    };
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(record)),
      getInstance: vi.fn((_modelName: string, instanceId: string) =>
        Promise.resolve(instanceId === INSTANCE_ID ? source : victim),
      ),
      getAllInstances: vi.fn(() => Promise.resolve([victim])),
      place: vi
        .fn()
        .mockReturnValueOnce(null)
        .mockReturnValue({ workerId: 'worker-1', devices: [{ deviceIndex: 0 }] }),
      selectVictims: vi.fn(() => [victim]),
      stopModel: vi.fn((modelName: string) =>
        modelName === victim.modelName ? victimStopped : Promise.resolve(),
      ),
      deployModel,
    });

    const adding = await app.inject({ method: 'POST', url: '/api/v1/models/m1/instances' });
    expect(adding.statusCode).toBe(202);

    const moving = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(moving.statusCode).toBe(409);
    expect(moving.json<{ details: { reason: string } }>().details.reason).toBe(
      'operation-in-progress',
    );

    releaseVictim();
    await vi.waitFor(() => expect(deployModel).toHaveBeenCalledOnce());
    await app.close();
  });
});

describe('MoveInitiationService bound by registerModelRoutes (#416)', () => {
  const MOVE_RECORD = {
    name: 'm1',
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    deviceType: null,
    tensorParallel: 1,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: null,
    servedModelName: null,
    pinned: false,
  };
  const INPUT: MoveStartInput = {
    modelName: 'm1',
    instanceId: INSTANCE_ID,
    targetWorkerId: 'worker-2',
    targetDeviceIndices: [1],
  };
  const worker2 = {
    workerId: 'worker-2',
    managementUrl: 'http://worker-2',
    devices: [{ deviceIndex: 1 }],
  };

  function moveSetup(extra: DeployOverrides = {}): {
    app: FastifyInstance;
    deps: Record<string, unknown>;
    service: MoveInitiationService;
  } {
    const service = new MoveInitiationService();
    const { app, deps } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(MOVE_RECORD)),
      getInstance: vi.fn(() => Promise.resolve({ ...ACTIVE_STATE, deviceIndices: [0] })),
      getWorker: vi.fn(() => worker2),
      placeFixed: vi.fn(() => ({
        workerId: 'worker-2',
        runnerType: 'vllm',
        devices: [{ deviceIndex: 1, deviceType: 'CUDA' }],
      })),
      moveInitiation: service,
      ...extra,
    });
    return { app, deps, service };
  }

  const auditInfoLines = (app: FastifyInstance, spy: Mock): Record<string, unknown>[] => {
    void app;
    return spy.mock.calls
      .filter((call) => (call[0] as { audit?: unknown } | undefined)?.audit === true)
      .map((call) => call[0] as Record<string, unknown>);
  };

  it('binds the route closure at registration', async () => {
    const { app, service } = moveSetup();
    expect(service.isBound).toBe(true);
    await app.close();
  });

  it('start returns the operation, source and replacement ids', async () => {
    const { app, deps, service } = moveSetup();
    const result = await service.start(INPUT);
    expect(result.sourceInstanceId).toBe(INSTANCE_ID);
    expect(result.replacementInstanceId).toMatch(/^inst-/);
    const created = (deps.lifecycle as { createMoveOperation: Mock }).createMoveOperation;
    expect(created).toHaveBeenCalledOnce();
    expect((created.mock.calls[0]?.[0] as MoveOperation).operationId).toBe(result.operationId);
    await app.close();
  });

  const REFUSALS: [string, string, DeployOverrides, Partial<MoveStartInput>, string?][] = [
    ['empty targetDeviceIndices', 'invalid-move-target', {}, { targetDeviceIndices: [] }],
    [
      'unknown instance',
      'instance-not-found',
      { getInstance: vi.fn(() => Promise.resolve(null)) },
      {},
    ],
    [
      'sleeping source',
      'INVALID_STATE',
      {
        getInstance: vi.fn(() =>
          Promise.resolve({
            ...ACTIVE_STATE,
            state: ModelLifecycleState.SLEEPING,
            deviceIndices: [0],
          }),
        ),
      },
      {},
    ],
    ['tensor-parallel mismatch', 'tensor-parallel-mismatch', {}, { targetDeviceIndices: [1, 2] }],
    ['unknown worker', 'WORKER_NOT_FOUND', { getWorker: vi.fn(() => null) }, {}],
    ['unknown device', 'target-device-not-found', {}, { targetDeviceIndices: [7] }],
    [
      'identical placement',
      'identical-source-placement',
      {
        getWorker: vi.fn(() => ({
          workerId: 'worker-1',
          managementUrl: 'http://worker-1',
          devices: [{ deviceIndex: 0 }],
        })),
      },
      { targetWorkerId: 'worker-1', targetDeviceIndices: [0] },
    ],
    [
      'durable move present',
      'move-in-progress',
      { getMoveOperation: vi.fn(() => Promise.resolve(DURABLE_MOVE)) },
      {},
    ],
    [
      'ownership lost',
      'move-ownership-lost',
      {
        getMoveOperation: vi.fn(() => Promise.resolve(null)),
        createMoveOperation: vi.fn(() => Promise.resolve(true)),
      },
      {},
    ],
    ['invalid model name', 'INVALID_REQUEST', {}, { modelName: 'bad*name' }, 'bad%2Aname'],
    ['invalid instance id', 'INVALID_REQUEST', {}, { instanceId: 'bad id' }],
    [
      'active source without runner endpoint',
      'INTERNAL_ERROR',
      {
        getInstance: vi.fn(() =>
          Promise.resolve({ ...ACTIVE_STATE, runnerHost: null, runnerPort: null }),
        ),
      },
      {},
    ],
  ];

  it.each(REFUSALS)(
    'start refuses (%s) with the same error the route answers',
    async (_label, reason, overrides, inputPatch, urlModel) => {
      const viaRoute = moveSetup(overrides);
      const input = { ...INPUT, ...inputPatch };
      const res = await viaRoute.app.inject({
        method: 'POST',
        url: `/api/v1/models/${urlModel ?? input.modelName}/instances/${input.instanceId}/move`,
        payload: {
          targetWorkerId: input.targetWorkerId,
          targetDeviceIndices: input.targetDeviceIndices,
        },
      });
      const body = res.json<{ code: string; details?: Record<string, unknown> }>();
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(body.details?.['reason'] ?? body.code).toBe(reason);
      await viaRoute.app.close();

      const viaService = moveSetup(overrides);
      await expect(viaService.service.start(input)).rejects.toMatchObject({
        statusCode: res.statusCode,
        code: body.code,
        details: body.details,
      });
      await viaService.app.close();
    },
  );

  it('start refuses with operation-in-progress while an instance op is claimed, and isBusy reports it', async () => {
    let finishSleep!: () => void;
    const sleepModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSleep = resolve;
        }),
    );
    const { app, service } = moveSetup({ sleepModel });
    const sleep = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
    });
    expect(sleep.statusCode).toBe(202);
    expect(service.isBusy('m1')).toBe(true);
    await expect(service.start(INPUT)).rejects.toMatchObject({
      details: { reason: 'operation-in-progress' },
    });
    finishSleep();
    await vi.waitFor(() => expect(service.isBusy('m1')).toBe(false));
    await app.close();
  });

  it('isBusy is true while a started move is in flight and false once it settles', async () => {
    let releaseDeploy!: () => void;
    const deployModel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDeploy = resolve;
        }),
    );
    const resumeMove = vi.fn(() => Promise.resolve());
    const { app, service } = moveSetup({ deployModel, resumeMove });
    expect(service.isBusy('m1')).toBe(false);
    await service.start(INPUT);
    expect(service.isBusy('m1')).toBe(true);
    expect(service.isBusy('other')).toBe(false);
    releaseDeploy();
    await vi.waitFor(() => expect(resumeMove).toHaveBeenCalledWith('m1'));
    await vi.waitFor(() => expect(service.isBusy('m1')).toBe(false));
    await app.close();
  });

  it('a follower refuses before any read', async () => {
    const { app, deps, service } = moveSetup();
    (deps.leaderElection as { isLeader: boolean }).isLeader = false;
    await expect(service.start(INPUT)).rejects.toMatchObject({
      statusCode: 503,
      code: 'NOT_LEADER',
    });
    const lifecycle = deps.lifecycle as Record<string, Mock>;
    expect(lifecycle.getInstance).not.toHaveBeenCalled();
    expect(lifecycle.getMoveOperation).not.toHaveBeenCalled();
    expect(lifecycle.createMoveOperation).not.toHaveBeenCalled();
    await app.close();
  });

  it('a synchronous failure after the fence removes the operation and frees the model', async () => {
    const { app, deps, service } = moveSetup({
      getMoveOperation: vi.fn(() => Promise.resolve(null)),
      createMoveOperation: vi.fn(() => Promise.resolve(true)),
    });
    await expect(service.start(INPUT)).rejects.toMatchObject({
      details: { reason: 'move-ownership-lost' },
    });
    expect(
      (deps.lifecycle as { removeMoveOperation: Mock }).removeMoveOperation,
    ).toHaveBeenCalled();
    expect(service.isBusy('m1')).toBe(false);
    await app.close();
  });

  it('start throws a programming error when an audited actor lacks the system: prefix', async () => {
    const { app, service } = moveSetup();
    await expect(service.start({ ...INPUT, actor: 'alice' })).rejects.toThrow(/system:/);
    await app.close();
  });

  it('a rejected resume still clears the in-flight claim', async () => {
    const resumeMove = vi.fn(() => Promise.reject(new Error('resume failed')));
    const { app, service } = moveSetup({ resumeMove });
    await service.start(INPUT);
    await vi.waitFor(() => expect(resumeMove).toHaveBeenCalledWith('m1'));
    await vi.waitFor(() => expect(service.isBusy('m1')).toBe(false));
    await app.close();
  });

  it('a system-actor start emits exactly one audit line', async () => {
    const { app, service } = moveSetup();
    const info = vi.spyOn(app.log, 'info');
    await service.start({ ...INPUT, actor: REBALANCER_ACTOR, requestId: 'rebalance-1' });
    const lines = auditInfoLines(app, info);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      audit: true,
      requestId: 'rebalance-1',
      actor: 'system:rebalancer',
      action: 'moveModelInstance',
      target: { modelName: 'm1', instanceId: INSTANCE_ID },
      params: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
      outcome: { status: 202 },
    });
    const auditCall = info.mock.calls.find(
      (call) => (call[0] as { audit?: unknown }).audit === true,
    );
    expect(auditCall?.[1]).toBe('audit');
    await app.close();
  });

  it('a refused system-actor start emits exactly one line with the reason', async () => {
    const { app, service } = moveSetup({
      getMoveOperation: vi.fn(() => Promise.resolve(DURABLE_MOVE)),
    });
    const info = vi.spyOn(app.log, 'info');
    await expect(service.start({ ...INPUT, actor: REBALANCER_ACTOR })).rejects.toBeDefined();
    const lines = auditInfoLines(app, info);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['outcome']).toEqual({ status: 409, reason: 'move-in-progress' });
    await app.close();
  });

  it('a follower system-actor start is audited once', async () => {
    const { app, deps, service } = moveSetup();
    (deps.leaderElection as { isLeader: boolean }).isLeader = false;
    const info = vi.spyOn(app.log, 'info');
    await expect(service.start({ ...INPUT, actor: REBALANCER_ACTOR })).rejects.toBeDefined();
    const lines = auditInfoLines(app, info);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.['outcome']).toEqual({ status: 503, reason: 'NOT_LEADER' });
    await app.close();
  });

  it('the HTTP move emits no audit line from the seam', async () => {
    const { app } = moveSetup();
    const info = vi.spyOn(app.log, 'info');
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/move`,
      payload: { targetWorkerId: 'worker-2', targetDeviceIndices: [1] },
    });
    expect(res.statusCode).toBe(202);
    expect(auditInfoLines(app, info)).toHaveLength(0);
    await app.close();
  });
});

describe('durable move fence blocks ordinary lifecycle mutations after leader handoff', () => {
  it.each([
    ['POST', '/api/v1/models/m1/stop'],
    ['DELETE', '/api/v1/models/m1'],
    ['POST', `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`],
  ] as const)('%s %s returns move-in-progress', async (method, url) => {
    const { app } = buildApp({
      getMoveOperation: vi.fn(() => Promise.resolve(DURABLE_MOVE)),
    });

    const response = await app.inject({ method, url });

    expect(response.statusCode).toBe(409);
    expect(response.json<{ details: { reason: string } }>().details.reason).toBe(
      'move-in-progress',
    );
    await app.close();
  });

  it('allows delete to supersede a failed move awaiting replacement cleanup', async () => {
    const failedMove = {
      ...DURABLE_MOVE,
      phase: 'REPLACEMENT_CLEANUP' as const,
      errorMessage: 'runner requires a different CUDA version',
    };
    const removeMoveOperation = vi.fn(() => Promise.resolve(true));
    const deleteModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({
      getMoveOperation: vi.fn(() => Promise.resolve(failedMove)),
      removeMoveOperation,
      deleteModel,
    });

    const response = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(response.statusCode).toBe(202);
    expect(removeMoveOperation).toHaveBeenCalledWith('m1', failedMove.operationId);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deleteModel).toHaveBeenCalledWith('m1');
    await app.close();
  });

  it('allows force-delete to clear a stranded move in any phase', async () => {
    const removeMoveOperation = vi.fn(() => Promise.resolve(true));
    const deleteModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({
      getMoveOperation: vi.fn(() => Promise.resolve(DURABLE_MOVE)),
      removeMoveOperation,
      deleteModel,
    });

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/models/m1?force=true',
    });

    expect(response.statusCode).toBe(202);
    expect(removeMoveOperation).toHaveBeenCalledWith('m1', DURABLE_MOVE.operationId);
    expect(deleteModel).toHaveBeenCalledWith('m1');
    await app.close();
  });
});

describe('POST /api/v1/models refreshes memory budgets before placement (#163 staleness fix)', () => {
  it('calls memoryBudget.refreshAll() before placement.place() on the initial (non-eviction) path', async () => {
    const order: string[] = [];
    const refreshAll = vi.fn(() => {
      order.push('refreshAll');
      return Promise.resolve();
    });
    const place = vi.fn(() => {
      order.push('place');
      return { workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] };
    });
    const { app } = buildDeployApp({ refreshAll, place });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(202);
    expect(refreshAll).toHaveBeenCalledOnce();
    expect(place).toHaveBeenCalledOnce();
    expect(order).toEqual(['refreshAll', 'place']);
  });
});

describe('POST /api/v1/models modelName validation', () => {
  it('accepts a modelName with the org/model-name shape', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelName: 'meta-llama/Llama-3.1-8B-Instruct' },
    });

    expect(res.statusCode).not.toBe(400);
  });

  it.each([
    ['contains a space', 'my model'],
    ['contains a colon', 'model:tag'],
    ['exceeds 200 characters', 'a'.repeat(201)],
    ['is empty', ''],
  ])('rejects modelName that %s', async (_desc, modelName) => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelName },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('rejects a slashed modelName for an oip-protocol runnerType (#125)', async () => {
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: (params.requiredMemory as number | undefined) ?? null,
        deviceType: (params.deviceType as string | undefined) ?? null,
        tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
        engineConfig: null,
        engineArgs: null,
        runtimeModule: null,
        pinned: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const { app, deps } = buildDeployApp({
      createModelRecord,
      resolveRunnerMetadata: vi.fn(() => Promise.resolve({ protocol: Protocol.oip })),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelName: 'org/model', runnerType: 'mlserver' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');

    // The create-route rollback path: the Postgres row created for this attempt must not survive,
    // and the background deploy pipeline must never have been reached.
    const modelRepository = deps.modelRepository as { delete: Mock };
    expect(modelRepository.delete).toHaveBeenCalledWith('org/model');
    const deployOrchestration = deps.deployOrchestration as {
      deployModel: Mock;
    };
    expect(deployOrchestration.deployModel).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/models modelPath containment', () => {
  it.each([
    ['is outside the weights root', '/etc/passwd'],
    ['is relative', 'weights/m1'],
    ['traverses out of the weights root', '/weights/../etc/passwd'],
  ])('rejects modelPath that %s', async (_desc, modelPath) => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });
});

describe('modelPath filesystem validation (#370)', () => {
  const STOPPED_RECORD = {
    name: 'm1',
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    deviceType: 'CUDA',
    tensorParallel: 1,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: 'vllm-0.21',
    pinned: false,
  };

  const PLACEMENT = {
    workerId: 'w1',
    runnerType: 'vllm',
    devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
  };

  const tempDirs: string[] = [];
  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('refuses an absent path under a readable root', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const createModelRecord = vi.fn();
    const deployModel = vi.fn();
    const { app } = buildDeployApp({ weightsDir, createModelRecord, deployModel });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath: join(weightsDir, 'm1') },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    expect(res.json<{ error: string }>().error).toContain('does not exist');
    expect(createModelRecord).not.toHaveBeenCalled();
    expect(deployModel).not.toHaveBeenCalled();
  });

  it('refuses a marker-less directory', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const modelPath = join(weightsDir, 'm1');
    await mkdir(modelPath);
    const { app } = buildDeployApp({ weightsDir });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('does not contain model weights');
  });

  it('accepts a marker-less directory when allowUnsafeWeights is set', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const modelPath = join(weightsDir, 'm1');
    await mkdir(modelPath);
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: params.requiredMemory,
        tensorParallel: 1,
        allowUnsafeWeights: true,
      }),
    );
    const { app } = buildDeployApp({
      weightsDir,
      createModelRecord,
      place: vi.fn(() => PLACEMENT),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath, allowUnsafeWeights: true },
    });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord).toHaveBeenCalled();
  });

  it('refuses a symlink escaping the root after realpath', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const outsideDir = await makeTempDir('sardeenz-outside-');
    const modelPath = join(weightsDir, 'escape');
    await symlink(outsideDir, modelPath);
    // The syntactic check passes — only the real-path resolution catches the escape.
    expect(isContainedIn(modelPath, weightsDir)).toBe(true);
    const { app } = buildDeployApp({ weightsDir });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('resolves outside');
  });

  it('fails open with one warn when the weights root is missing', async () => {
    const root = await makeTempDir('sardeenz-deploy-weights-');
    const missingRoot = join(root, 'nope');
    const { app, logWarn } = buildDeployApp({
      weightsDir: missingRoot,
      place: vi.fn(() => PLACEMENT),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath: join(missingRoot, 'm1') },
    });

    expect(res.statusCode).toBe(202);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
      expect.any(String),
    );
  });

  it('reports the pickle refusal before the marker refusal', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const modelPath = join(weightsDir, 'pickled');
    await mkdir(modelPath);
    await writeFile(join(modelPath, 'pytorch_model.bin'), 'x');
    const weightsPolicy = {
      findRefusedWeightFiles: vi.fn(() => Promise.resolve(['pytorch_model.bin'])),
    };
    const { app } = buildDeployApp({ weightsDir, weightsPolicy });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    const message = res.json<{ error: string }>().error;
    expect(message).toContain('pickle-based weight files');
    expect(message).toContain('SARDEENZ_ALLOW_UNSAFE_WEIGHTS');
    expect(message).not.toContain('does not contain model weights');
  });

  const UPDATE_BODY = {
    runnerType: 'vllm',
    requiredMemory: 8e9,
    tensorParallel: 1,
    pinned: false,
    allowCoLocation: false,
    allowUnsafeWeights: false,
  };

  it('refuses an absent path at update', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const { app } = buildApp({
      weightsDir,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, modelPath: join(weightsDir, 'm1') },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('does not exist');
  });

  it('refuses a marker-less directory at update', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const modelPath = join(weightsDir, 'm1');
    await mkdir(modelPath);
    const { app } = buildApp({
      weightsDir,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('does not contain model weights');
  });

  it('refuses a symlink escape at update', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const outsideDir = await makeTempDir('sardeenz-outside-');
    const modelPath = join(weightsDir, 'escape');
    await symlink(outsideDir, modelPath);
    const { app } = buildApp({
      weightsDir,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, modelPath },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('resolves outside');
  });

  it('fails open with one warn when the root is missing at update', async () => {
    const root = await makeTempDir('sardeenz-deploy-weights-');
    const missingRoot = join(root, 'nope');
    const { app, logWarn } = buildApp({
      weightsDir: missingRoot,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, modelPath: join(missingRoot, 'm1') },
    });

    expect(res.statusCode).toBe(200);
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
      expect.any(String),
    );
  });

  it('refuses a stored modelPath that leaves the root through a symlink', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const outsideDir = await makeTempDir('sardeenz-outside-');
    const modelPath = join(weightsDir, 'escape');
    await symlink(outsideDir, modelPath);
    const deployModel = vi.fn();
    const { app } = buildDeployApp({
      weightsDir,
      deployModel,
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve({ ...STOPPED_RECORD, modelPath })),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('resolves outside');
    expect(deployModel).not.toHaveBeenCalled();
  });

  it('refuses a stored modelPath that no longer exists', async () => {
    const weightsDir = await makeTempDir('sardeenz-deploy-weights-');
    const { app } = buildDeployApp({
      weightsDir,
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() =>
        Promise.resolve({ ...STOPPED_RECORD, modelPath: join(weightsDir, 'gone') }),
      ),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('does not exist');
  });

  it('keeps starting when the weights root is unreadable', async () => {
    const root = await makeTempDir('sardeenz-deploy-weights-');
    const missingRoot = join(root, 'nope');
    const { app, logWarn } = buildDeployApp({
      weightsDir: missingRoot,
      place: vi.fn(() => PLACEMENT),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() =>
        Promise.resolve({ ...STOPPED_RECORD, modelPath: join(missingRoot, 'm1') }),
      ),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(202);
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
      expect.any(String),
    );
  });

  it('regression: the harness default weightsDir stays fail-open', async () => {
    const { app, logWarn } = buildDeployApp({
      place: vi.fn(() => PLACEMENT),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve(STOPPED_RECORD)),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(202);
    // '/weights' does not exist in CI, so the launch re-check fails open as designed.
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
      expect.any(String),
    );
  });
});

describe('deployFromRecord synchronous-failure reservation release (security L1)', () => {
  it('releases the instance reservation when a post-reserve step throws synchronously', async () => {
    const { app, deps } = buildDeployApp({
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      transition: vi.fn(() => Promise.reject(new Error('transition failed'))),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    // Synchronous placement failure surfaces as a 500 to the caller (the DB row is rolled back).
    expect(res.statusCode).toBe(500);

    const memoryBudget = deps.memoryBudget as {
      releaseInstanceReservations: Mock;
    };
    expect(memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith(
      expect.stringMatching(/^inst-/) as string,
    );
  });
});

describe('POST /api/v1/models/:modelName/instances', () => {
  it('creates an additional instance without 409ing when the model already has one', async () => {
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          tensorParallel: 1,
          pinned: false,
        }),
      ),
      place: vi.fn(() => ({ workerId: 'w2', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/instances' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ modelName: string; instanceId: string }>()).toMatchObject({
      modelName: 'm1',
      instanceId: expect.stringMatching(/^inst-/) as string,
    });
  });

  it('returns 404 when no model record exists', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(null)),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/instances' });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('MODEL_NOT_FOUND');
  });
});

describe('PUT /api/v1/models/:modelName configuration update', () => {
  const payload = {
    runnerType: 'vllm',
    modelPath: '/weights/new-model',
    requiredMemory: 4_294_967_296,
    deviceType: 'CUDA',
    tensorParallel: 1,
    runtimeModule: 'vllm-0.21',
    engineArgs: ['--max-model-len=4096'],
    servedModelName: 'new-served-name',
    displayName: '  Updated model  ',
    pinned: true,
    allowCoLocation: false,
    allowUnsafeWeights: false,
  };

  it('replaces a stopped configuration and trims the display name', async () => {
    const updateModel = vi.fn(() => Promise.resolve({ name: 'm1' }));
    const { app, logInfo } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      updateModel,
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ state: string }>().state).toBe(ModelLifecycleState.STOPPED);
    expect(updateModel).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({
        modelPath: '/weights/new-model',
        displayName: 'Updated model',
        engineArgs: ['--max-model-len=4096'],
      }),
    );
    expect(logInfo).toHaveBeenCalledWith(
      { modelName: 'm1' },
      'Stopped model configuration updated',
    );
  });

  it('rejects modification while a runtime instance exists', async () => {
    const updateModel = vi.fn();
    const { app } = buildApp({ updateModel });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('INVALID_STATE');
    expect(updateModel).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/models/:modelName background deletion', () => {
  let app: FastifyInstance;
  let logInfo: Mock;
  let logError: Mock;

  beforeEach(() => {
    ({ app, logInfo, logError } = buildApp());
  });

  it('background delete succeeds end-to-end', async () => {
    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    expect(logInfo).toHaveBeenCalledWith({ modelName: 'm1' }, 'Model removed');
    expect(logError).not.toHaveBeenCalled();
  });

  it('background delete survives modelRepository.delete rejection', async () => {
    const { app: a, logError: err } = buildApp({
      deleteModel: vi.fn(() => Promise.reject(new Error('db down'))),
    });

    const res = await a.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    expect(err).toHaveBeenCalledWith(
      { err: expect.any(Error) as Error, modelName: 'm1' },
      'Background model deletion failed',
    );
  });

  it('background delete isolates a failing instance teardown and still removes the record', async () => {
    const deleteModel = vi.fn(() => Promise.resolve());
    const {
      app: a,
      logError: err,
      logInfo: info,
    } = buildApp({
      removeInstance: vi.fn(() => Promise.reject(new Error('lifecycle failure'))),
      deleteModel,
    });

    const res = await a.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    // Per-instance failure is logged by teardownInstance itself...
    expect(err).toHaveBeenCalledWith(
      { err: expect.any(Error) as Error, modelName: 'm1', instanceId: INSTANCE_ID },
      'Delete: instance teardown failed',
    );
    // ...and summarized once for the whole fan-out...
    expect(err).toHaveBeenCalledWith(
      { modelName: 'm1', failures: 1, total: 1 },
      'Some instances failed teardown during model delete',
    );
    // ...but the model row and routing map are still cleaned up (M1: Delete must not abort on a
    // single instance's teardown failure).
    expect(deleteModel).toHaveBeenCalledWith('m1');
    expect(info).toHaveBeenCalledWith({ modelName: 'm1' }, 'Model removed');
  });

  it('isolates teardown across 3 instances — a middle failure does not strand the others or abort the delete', async () => {
    const instances = ['inst-a', 'inst-b', 'inst-c'].map((instanceId) => ({
      ...ACTIVE_STATE,
      instanceId,
    }));
    const removeInstance = vi.fn((_modelName: string, instanceId: string) => {
      if (instanceId === 'inst-b') return Promise.reject(new Error('inst-b teardown failed'));
      return Promise.resolve();
    });
    const deleteModel = vi.fn(() => Promise.resolve());
    const {
      app: a,
      logError: err,
      logInfo: info,
    } = buildApp({
      getInstancesForModel: vi.fn(() => Promise.resolve(instances)),
      removeInstance,
      deleteModel,
    });

    const res = await a.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(removeInstance).toHaveBeenCalledWith('m1', 'inst-a', 'runner-stopped');
    expect(removeInstance).toHaveBeenCalledWith('m1', 'inst-b', 'runner-stopped');
    expect(removeInstance).toHaveBeenCalledWith('m1', 'inst-c', 'runner-stopped');
    expect(err).toHaveBeenCalledWith(
      { modelName: 'm1', failures: 1, total: 3 },
      'Some instances failed teardown during model delete',
    );
    expect(deleteModel).toHaveBeenCalledWith('m1');
    expect(info).toHaveBeenCalledWith({ modelName: 'm1' }, 'Model removed');
  });
});

describe('DELETE /api/v1/models/:modelName tombstone and state guards', () => {
  it('force-deletes ambiguous bookkeeping without contacting the worker', async () => {
    const ambiguous = {
      ...ACTIVE_STATE,
      state: ModelLifecycleState.ERROR,
      runnerId: null,
      runnerStartAmbiguous: true,
    };
    const removeInstance = vi.fn(() => Promise.resolve());
    const removeModel = vi.fn(() => Promise.resolve());
    const deleteModel = vi.fn(() => Promise.resolve());
    const releaseInstanceReservations = vi.fn();
    const stopModel = vi.fn(() => Promise.resolve());
    const { app, stopRunner, logWarn } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ambiguous)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ambiguous])),
      removeInstance,
      removeModel,
      deleteModel,
      releaseInstanceReservations,
      stopModel,
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1?force=true' });

    expect(res.statusCode).toBe(202);
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'operator-forced');
    expect(releaseInstanceReservations).toHaveBeenCalledWith(INSTANCE_ID);
    expect(removeModel).toHaveBeenCalledWith('m1');
    expect(deleteModel).toHaveBeenCalledWith('m1');
    expect(stopModel).not.toHaveBeenCalled();
    expect(stopRunner).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { modelName: 'm1', instanceIds: [INSTANCE_ID] },
      'Model force-deleted without runner teardown',
    );
  });

  it('force-deletes an ACTIVE model as an audited operator-forced drop (#286)', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const removeModel = vi.fn(() => Promise.resolve());
    const deleteModel = vi.fn(() => Promise.resolve());
    const { app, stopRunner, logWarn } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ACTIVE_STATE)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ACTIVE_STATE])),
      removeInstance,
      removeModel,
      deleteModel,
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1?force=true' });

    expect(res.statusCode).toBe(202);
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'operator-forced');
    // The escape hatch stays an escape hatch: no worker call even for a record that names a runner.
    expect(stopRunner).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { modelName: 'm1', instanceIds: [INSTANCE_ID] },
      'Model force-deleted without runner teardown',
    );
  });

  it('returns 202 and removes DB row for evicted model (no instances)', async () => {
    const deleteModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve({ name: 'm1' })),
      deleteModel,
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string }>()).toMatchObject({
      modelName: 'm1',
      state: ModelLifecycleState.STOPPED,
      previousState: ModelLifecycleState.STOPPED,
    });
    expect(deleteModel).toHaveBeenCalledWith('m1');
  });

  it('returns 404 when model has neither instances nor DB record', async () => {
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve(null)),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('MODEL_NOT_FOUND');
  });

  it('allows delete when the (only) instance is in STOPPED state', async () => {
    const stopped = { ...ACTIVE_STATE, state: ModelLifecycleState.STOPPED };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(stopped)),
      getInstancesForModel: vi.fn(() => Promise.resolve([stopped])),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(202);
  });

  it.each([
    ModelLifecycleState.PENDING,
    ModelLifecycleState.DRAINING,
    ModelLifecycleState.STOPPING,
  ])('returns 409 when an instance is in %s (transient state, #140)', async (state) => {
    const transient = { ...ACTIVE_STATE, state };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(transient)),
      getInstancesForModel: vi.fn(() => Promise.resolve([transient])),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('INVALID_STATE');
  });

  it('returns 202 when an instance is in ERROR (delete is the escape hatch for wedged models, #140)', async () => {
    const errorState = { ...ACTIVE_STATE, state: ModelLifecycleState.ERROR };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(errorState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([errorState])),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(202);
  });

  it('returns 202 for mixed ACTIVE + STARTING because the start is cancellable', async () => {
    const starting = {
      ...ACTIVE_STATE,
      instanceId: 'inst-000000000002',
      state: ModelLifecycleState.STARTING,
    };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ACTIVE_STATE)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ACTIVE_STATE, starting])),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(202);
  });

  it('names the transient instance state and id in the 409 body, not the aggregate (#174)', async () => {
    const draining = {
      ...ACTIVE_STATE,
      instanceId: 'inst-000000000002',
      state: ModelLifecycleState.DRAINING,
    };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ACTIVE_STATE)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ACTIVE_STATE, draining])),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(409);
    const body = res.json<{ details: { instanceId: string; currentState: string } }>();
    expect(body.details.instanceId).toBe('inst-000000000002');
    expect(body.details.currentState).toBe(ModelLifecycleState.DRAINING);
  });

  it('rejects a concurrent second model DELETE while the first is still backgrounding (#140)', async () => {
    const { app } = buildApp();

    const [first, second] = await Promise.all([
      app.inject({ method: 'DELETE', url: '/api/v1/models/m1' }),
      app.inject({ method: 'DELETE', url: '/api/v1/models/m1' }),
    ]);

    const statusCodes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statusCodes).toEqual([202, 409]);

    const rejected = first.statusCode === 409 ? first : second;
    expect(rejected.json<{ code: string }>().code).toBe('INVALID_STATE');
  });

  it('releases the model-delete claim after background teardown so a retry is not claim-blocked (#140)', async () => {
    const { app } = buildApp();

    const first = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(first.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    // The default mocks do not mutate lifecycle state, so the instance is still ACTIVE
    // after the first delete and the retry takes the normal (claim-free) delete path —
    // the assertion is that the deletingInFlight claim was released by the background
    // teardown's finally, not that the model was tombstoned.
    const retry = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(retry.statusCode).toBe(202);
  });
});

describe('launch/stop/instance paths fenced against an in-flight model DELETE (#173)', () => {
  // A backgrounded model DELETE holds `deletingInFlight` until its teardown's finally runs. Hanging
  // stopModel keeps the teardown (and thus the claim) pending for the duration of the assertion.
  const hangingStop = () => new Promise<void>(() => {});

  it('POST /instances returns 409 (delete-in-progress) while a model DELETE is backgrounding', async () => {
    const { app } = buildApp({ stopModel: vi.fn(hangingStop) });

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(202);

    const add = await app.inject({ method: 'POST', url: '/api/v1/models/m1/instances' });
    expect(add.statusCode).toBe(409);
    const body = add.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('delete-in-progress');
  });

  it('POST /start returns 409 (delete-in-progress) while a model DELETE is backgrounding', async () => {
    // The delete snapshots the settled instance; start, landing after teardown cleared it, reads
    // zero instances (so it does not bail on "already has instances") but is caught by the
    // top-of-deployFromRecord delete fence.
    const settled = { ...ACTIVE_STATE };
    const getInstancesForModel = vi
      .fn()
      .mockResolvedValueOnce([settled]) // DELETE snapshot
      .mockResolvedValue([]); // START sees zero instances
    const { app } = buildApp({
      getInstancesForModel,
      getInstance: vi.fn(() => Promise.resolve(settled)),
      stopModel: vi.fn(hangingStop),
    });

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(202);

    const start = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });
    expect(start.statusCode).toBe(409);
    const body = start.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('delete-in-progress');
  });

  it('DELETE returns 409 (stop-in-progress) while a Stop is claimed but not yet transitioned', async () => {
    const { app } = buildApp({ stopModel: vi.fn(hangingStop) });

    const stop = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });
    expect(stop.statusCode).toBe(202);

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(409);
    const body = del.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('stop-in-progress');
  });

  it('DELETE returns 409 (instance-operation-in-progress) while an instance sleep is claimed', async () => {
    const { app } = buildApp({ sleepModel: vi.fn(hangingStop) });

    const sleep = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
    });
    expect(sleep.statusCode).toBe(202);

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(409);
    const body = del.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('instance-operation-in-progress');
    expect(body.details).toMatchObject({ modelName: 'm1' });
    expect(del.json<{ error: string }>().error).toContain(INSTANCE_ID);
  });

  it('capacity-reclamation skips the deployModel dispatch when a delete claims the model mid-flight', async () => {
    // The deploy path fails direct placement (place → null), evicts a victim, then re-places
    // successfully. Between instanceRepository.create and the fire-and-forget dispatch, we land a
    // model DELETE (via createInstanceRecord) that claims deletingInFlight; the reclamation re-check
    // must then release the reservation, error the instance, and NOT dispatch.
    const settled = {
      ...ACTIVE_STATE,
      instanceId: 'inst-000000000009',
    };
    const victim = {
      instanceId: 'inst-old',
      modelName: 'old-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'w1',
      memoryBytes: 8e9,
      lastInferenceAt: null,
      pinned: false,
    };

    // Holder so the createInstanceRecord closure (defined before buildDeployApp returns) can reach
    // the app once it exists, without a reassigned `let`.
    const appHolder: { app?: FastifyInstance } = {};
    let resolveErrored: () => void = () => {};
    const errored = new Promise<void>((r) => {
      resolveErrored = r;
    });

    // Only the DELETE's own instance ('m1') hangs, so the claim stays held past the re-check;
    // the victim ('old-model') tears down normally so reclamation can proceed to re-placement.
    const stopModel = vi.fn((modelName: string) =>
      modelName === 'm1' ? new Promise<void>(() => {}) : Promise.resolve(),
    );

    const createInstanceRecord = vi.fn(async () => {
      // Simulate a model DELETE arriving mid-reclamation, which claims deletingInFlight.
      await appHolder.app!.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
      return {};
    });

    const transition = vi.fn((_m: string, _i: string, state: ModelLifecycleState) => {
      if (state === ModelLifecycleState.ERROR) resolveErrored();
      return Promise.resolve();
    });

    const deployModel = vi.fn(() => Promise.resolve());

    const { app, deps } = buildDeployApp({
      place: vi
        .fn()
        .mockReturnValueOnce(null) // direct placement fails → reclamation
        .mockReturnValue({ workerId: 'w1', devices: [{ deviceIndex: 0 }] }), // re-placement succeeds
      selectVictims: vi.fn(() => [victim]),
      createInstanceRecord,
      transition,
      deployModel,
      stopModel,
      findByName: vi.fn(() => Promise.resolve({ name: 'm1' })),
      getInstancesForModel: vi.fn(() => Promise.resolve([settled])),
    });
    appHolder.app = app;

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });
    expect(res.statusCode).toBe(202);

    await errored;
    // Give any (erroneously) scheduled dispatch a tick to have fired.
    await new Promise((resolve) => setImmediate(resolve));

    expect(deployModel).not.toHaveBeenCalled();
    expect(transition).toHaveBeenCalledWith(
      'm1',
      expect.stringMatching(/^inst-/) as string,
      ModelLifecycleState.ERROR,
      expect.objectContaining({ errorMessage: expect.stringContaining('delete') as string }),
    );
    const budget = deps.memoryBudget as { releaseInstanceReservations: Mock };
    expect(budget.releaseInstanceReservations).toHaveBeenCalled();
  });

  it('direct placement refuses (409 delete-in-progress) and cleans up when a delete claims the model mid-flight', async () => {
    // Direct placement succeeds, but a model DELETE lands between instanceRepository.create and
    // the fire-and-forget dispatch (the same window as the reclamation case, minus the eviction).
    // The pre-dispatch re-check must throw: the caller gets 409, deployModel is never called, and
    // the Redis key / reservation / Postgres row created so far are all rolled back.
    const settled = { ...ACTIVE_STATE, instanceId: 'inst-000000000009' };
    const appHolder: { app?: FastifyInstance } = {};
    const stopModel = vi.fn(() => new Promise<void>(() => {}));
    const createInstanceRecord = vi.fn(async () => {
      await appHolder.app!.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
      return {};
    });
    const deployModel = vi.fn(() => Promise.resolve());
    const removeInstance = vi.fn(() => Promise.resolve());

    const { app, deps } = buildDeployApp({
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      createInstanceRecord,
      deployModel,
      stopModel,
      removeInstance,
      findByName: vi.fn(() => Promise.resolve({ name: 'm1' })),
      getInstancesForModel: vi.fn(() => Promise.resolve([settled])),
    });
    appHolder.app = app;

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });
    expect(res.statusCode).toBe(409);
    const body = res.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('delete-in-progress');

    await new Promise((resolve) => setImmediate(resolve));
    expect(deployModel).not.toHaveBeenCalled();
    expect(removeInstance).toHaveBeenCalledWith(
      'm1',
      expect.stringMatching(/^inst-/) as string,
      'not-dispatched',
    );
    const budget = deps.memoryBudget as { releaseInstanceReservations: Mock };
    expect(budget.releaseInstanceReservations).toHaveBeenCalled();
    const instanceRepo = deps.instanceRepository as { delete: Mock };
    expect(instanceRepo.delete).toHaveBeenCalled();
  });
});

describe('DELETE vs a concurrent deploy in the row-commit-to-Redis-instance window (#171)', () => {
  const MODEL_RECORD = {
    name: 'm1',
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    tensorParallel: 1,
    pinned: false,
  };

  it('refuses the DELETE (409 operation-in-progress) and lets the deploy launch with its row intact', async () => {
    // deployFromRecord awaits the catalog lookup after the Postgres row commit and before
    // lifecycle.createInstance — the exact window the issue describes. A DELETE injected there
    // sees zero instances plus the committed row, so without the deploy claim it takes the
    // record-only fast path and deletes the row out from under the launch.
    const appHolder: { app?: FastifyInstance } = {};
    let deleteStatus = 0;
    let deleteBody: { code?: string; details?: { reason?: string } } = {};
    const resolveRunnerMetadata = vi.fn(async () => {
      const res = await appHolder.app!.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
      deleteStatus = res.statusCode;
      deleteBody = res.json();
      return { protocol: Protocol.openai };
    });
    const deployModel = vi.fn(() => Promise.resolve());
    const { app, deps } = buildDeployApp({
      resolveRunnerMetadata,
      deployModel,
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      findByName: vi.fn(() => Promise.resolve(MODEL_RECORD)),
    });
    appHolder.app = app;

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(deleteStatus).toBe(409);
    expect(deleteBody.code).toBe('INVALID_STATE');
    expect(deleteBody.details?.reason).toBe('operation-in-progress');

    // The deploy was not disturbed: no row rollback, and the runner still dispatched.
    const modelRepo = deps.modelRepository as { delete: Mock };
    expect(modelRepo.delete).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    expect(deployModel).toHaveBeenCalledOnce();
  });

  it('releases the claim once deployFromRecord settles, so a later DELETE takes the record-only path', async () => {
    const { app, deps } = buildDeployApp({
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      deployModel: vi.fn(() => Promise.resolve()),
      findByName: vi.fn(() => Promise.resolve(MODEL_RECORD)),
    });

    const deploy = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: DEPLOY_BODY,
    });
    expect(deploy.statusCode).toBe(202);

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(202);
    expect(del.json<{ message: string }>().message).toBe('Model record removed');
    const modelRepo = deps.modelRepository as { delete: Mock };
    expect(modelRepo.delete).toHaveBeenCalledWith('m1');
  });

  it('releases the claim when the deploy fails synchronously', async () => {
    const { app } = buildDeployApp({
      place: vi.fn(() => null), // no capacity and no victims → PLACEMENT_FAILED
      selectVictims: vi.fn(() => []),
      findByName: vi.fn(() => Promise.resolve(MODEL_RECORD)),
    });

    const deploy = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: DEPLOY_BODY,
    });
    expect(deploy.statusCode).toBe(503);
    expect(deploy.json<{ code: string }>().code).toBe('PLACEMENT_FAILED');

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(202);
  });

  it('refuses the DELETE while an add-instance launch has not yet created its Redis instance', async () => {
    let signalCreate: () => void = () => {};
    const createCalled = new Promise<void>((resolve) => {
      signalCreate = resolve;
    });
    let releaseCreate: () => void = () => {};
    const createInstance = vi.fn(() => {
      signalCreate();
      return new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
    });
    const { app } = buildDeployApp({
      createInstance,
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      deployModel: vi.fn(() => Promise.resolve()),
      findByName: vi.fn(() => Promise.resolve(MODEL_RECORD)),
    });

    const add = app.inject({ method: 'POST', url: '/api/v1/models/m1/instances' });
    await createCalled; // launchingInFlight is held; no Redis instance exists yet

    const del = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(del.statusCode).toBe(409);
    const body = del.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('operation-in-progress');

    releaseCreate();
    const addRes = await add;
    expect(addRes.statusCode).toBe(202);
  });
});

describe('teardownInstance reaps the runner process (#157)', () => {
  it('resolves and cancels a runner when its start reply was ambiguous', async () => {
    const ambiguous = {
      ...ACTIVE_STATE,
      state: ModelLifecycleState.ERROR,
      runnerId: null,
      runnerStartAmbiguous: true,
    };
    const removeInstance = vi.fn(() => Promise.resolve());
    const deleteInstance = vi.fn(() => Promise.resolve(true));
    const stopModel = vi.fn(() => Promise.resolve());
    const getRunnerByInstance = vi.fn(() =>
      Promise.resolve({ status: 'starting', runnerId: 'runner-pending' }),
    );
    const { app, stopRunner } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ambiguous)),
      removeInstance,
      deleteInstance,
      stopModel,
      getRunnerByInstance,
    });

    const response = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });
    expect(response.statusCode).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    expect(getRunnerByInstance).toHaveBeenCalledWith(INSTANCE_ID);
    expect(stopRunner).toHaveBeenCalledWith('runner-pending');
    expect(stopModel).toHaveBeenCalled();
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
    expect(deleteInstance).toHaveBeenCalledWith(INSTANCE_ID);
    await app.close();
  });

  it('deletes a model after cancelling its ambiguously-started runner', async () => {
    const ambiguous = {
      ...ACTIVE_STATE,
      state: ModelLifecycleState.ERROR,
      runnerId: null,
      runnerStartAmbiguous: true,
    };
    const deleteModel = vi.fn(() => Promise.resolve());
    let instancePresent = true;
    const getInstance = vi.fn(() => Promise.resolve(instancePresent ? ambiguous : null));
    const removeInstance = vi.fn(() => {
      instancePresent = false;
      return Promise.resolve();
    });
    const { app, stopRunner } = buildApp({
      getInstance,
      removeInstance,
      deleteModel,
      getRunnerByInstance: vi.fn(() =>
        Promise.resolve({ status: 'starting', runnerId: 'runner-pending' }),
      ),
    });

    const response = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(response.statusCode).toBe(202);
    await vi.waitFor(() => expect(stopRunner).toHaveBeenCalledWith('runner-pending'));
    await vi.waitFor(() => expect(deleteModel).toHaveBeenCalledWith('m1'));
    await app.close();
  });

  it('POST stop cancels a STARTING runner resolved by instance id', async () => {
    const starting = {
      ...ACTIVE_STATE,
      state: ModelLifecycleState.STARTING,
      runnerHost: null,
      runnerPort: null,
      runnerId: null,
    };
    const getRunnerByInstance = vi.fn(() =>
      Promise.resolve({ status: 'starting', runnerId: 'runner-pending' }),
    );
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, stopRunner } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(starting)),
      getInstancesForModel: vi.fn(() => Promise.resolve([starting])),
      getRunnerByInstance,
      removeInstance,
    });

    const response = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });

    expect(response.statusCode).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(getRunnerByInstance).toHaveBeenCalledWith(INSTANCE_ID);
    expect(stopRunner).toHaveBeenCalledWith('runner-pending');
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
    await app.close();
  });

  it('DELETE /api/v1/models/:modelName calls stopRunner with the instance runnerId, then still cleans up state', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const deleteInstance = vi.fn(() => Promise.resolve(true));
    const { app, stopRunner, createWorkerClient } = buildApp({ removeInstance, deleteInstance });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // ACTIVE_STATE carries workerId 'worker-1' / runnerId 'runner-1' — resolved via
    // workerPool.getWorker('worker-1') to the worker's managementUrl, then stopRunner is called
    // with the instance's runnerId.
    expect(createWorkerClient).toHaveBeenCalledWith('http://worker-1:9000', expect.any(String));
    expect(stopRunner).toHaveBeenCalledWith('runner-1');
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
    expect(deleteInstance).toHaveBeenCalledWith(INSTANCE_ID);
  });

  it('POST /api/v1/models/:modelName/stop calls stopRunner with the instance runnerId (shared teardownInstance path)', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, stopRunner } = buildApp({ removeInstance });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).toHaveBeenCalledWith('runner-1');
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
  });

  it('tolerates a 404 from stopRunner (runner already exited and reaped) — teardown still succeeds', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const stopRunner = vi.fn(() =>
      Promise.reject(
        new WorkerHttpError('Worker DELETE /runners/runner-1 returned 404: gone', 404),
      ),
    );
    const { app, logError } = buildApp({ removeInstance, stopRunner });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).toHaveBeenCalledWith('runner-1');
    // Not treated as a teardown failure — cleanup proceeds and nothing is logged as an error.
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
    expect(logError).not.toHaveBeenCalled();
  });

  it('does NOT tolerate a plain Error whose message merely contains "returned 404" (round-3 review, Low 1: typed status check, not substring match)', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    // A genuine failure (e.g. a 500 whose body happens to echo the string "returned 404") must
    // not be misclassified as the tolerated 404 case just because the message contains that text.
    const stopRunner = vi.fn(() =>
      Promise.reject(
        new Error('Worker DELETE /runners/runner-1 returned 500: body says returned 404'),
      ),
    );
    const { app, logError } = buildApp({ removeInstance, stopRunner });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).toHaveBeenCalledWith('runner-1');
    // Falls through to the ordinary failure contract — not the 404 tolerance path.
    expect(removeInstance).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      { err: expect.any(Error) as Error, modelName: 'm1', instanceId: INSTANCE_ID },
      'Delete: instance teardown failed',
    );
  });

  it('propagates a non-404 stopRunner failure through the existing teardown-failure contract', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const stopRunner = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')));
    const { app, logError } = buildApp({ removeInstance, stopRunner });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).toHaveBeenCalledWith('runner-1');
    // Same failure contract as any other teardown error: logged, Redis record retained. Not
    // stranded forever — ReconciliationService.reapOrphanedInstances best-effort re-attempts the
    // reap on a later tick before it eventually drops the orphaned record (round-3 review).
    expect(logError).toHaveBeenCalledWith(
      { err: expect.any(Error) as Error, modelName: 'm1', instanceId: INSTANCE_ID },
      'Delete: instance teardown failed',
    );
    expect(removeInstance).not.toHaveBeenCalled();
  });

  it('cleans up when the worker confirms an instance with no runnerId is absent', async () => {
    const noRunner = { ...ACTIVE_STATE, runnerId: null };
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, stopRunner, createWorkerClient } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(noRunner)),
      getInstancesForModel: vi.fn(() => Promise.resolve([noRunner])),
      removeInstance,
      getRunnerByInstance: vi.fn(() => Promise.resolve({ status: 'absent' })),
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).not.toHaveBeenCalled();
    expect(createWorkerClient).toHaveBeenCalled();
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-absent');
  });

  it('audits a teardown drop when the record names a runner but no worker (#286)', async () => {
    // The pre-#286 hole: a record that claims a runner but cannot name the worker it runs on. The
    // process may well be alive, so the drop must be audited rather than called "not dispatched".
    const noWorker = { ...ACTIVE_STATE, workerId: null };
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, stopRunner } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(noWorker)),
      getInstancesForModel: vi.fn(() => Promise.resolve([noWorker])),
      removeInstance,
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).not.toHaveBeenCalled();
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'worker-unreachable');
  });

  it('retains bookkeeping when the worker is not found in the pool', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, stopRunner, logWarn } = buildApp({
      getWorker: vi.fn(() => null),
      removeInstance,
    });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopRunner).not.toHaveBeenCalled();
    expect(removeInstance).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { modelName: 'm1', instanceId: INSTANCE_ID, workerId: 'worker-1' },
      expect.stringContaining('cannot reap runner process; worker unknown') as string,
    );
  });
});

describe('POST /api/v1/models/:modelName/stop', () => {
  it('force-stops an ambiguous ERROR instance without contacting the worker and keeps the record', async () => {
    const ambiguous = {
      ...ACTIVE_STATE,
      state: ModelLifecycleState.ERROR,
      runnerId: null,
      runnerStartAmbiguous: true,
    };
    const removeInstance = vi.fn(() => Promise.resolve());
    const deleteInstance = vi.fn(() => Promise.resolve(true));
    const deleteModel = vi.fn();
    const releaseInstanceReservations = vi.fn();
    const removeModel = vi.fn(() => Promise.resolve());
    const { app, stopRunner, logWarn } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ambiguous)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ambiguous])),
      removeInstance,
      deleteInstance,
      deleteModel,
      releaseInstanceReservations,
      removeModel,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop?force=true' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string }>().state).toBe(ModelLifecycleState.STOPPED);
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'operator-forced');
    expect(deleteInstance).toHaveBeenCalledWith(INSTANCE_ID);
    expect(releaseInstanceReservations).toHaveBeenCalledWith(INSTANCE_ID);
    expect(removeModel).toHaveBeenCalledWith('m1');
    expect(stopRunner).not.toHaveBeenCalled();
    expect(deleteModel).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { modelName: 'm1', instanceIds: [INSTANCE_ID] },
      'Model force-stopped without runner teardown',
    );
  });

  it('force-stops an ACTIVE model as an audited operator-forced drop (#286)', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const deleteInstance = vi.fn(() => Promise.resolve(true));
    const deleteModel = vi.fn();
    const removeModel = vi.fn(() => Promise.resolve());
    const { app, stopRunner, logWarn } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(ACTIVE_STATE)),
      getInstancesForModel: vi.fn(() => Promise.resolve([ACTIVE_STATE])),
      removeInstance,
      deleteInstance,
      deleteModel,
      removeModel,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop?force=true' });

    expect(res.statusCode).toBe(202);
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'operator-forced');
    expect(stopRunner).not.toHaveBeenCalled();
    expect(deleteModel).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledWith(
      { modelName: 'm1', instanceIds: [INSTANCE_ID] },
      'Model force-stopped without runner teardown',
    );
  });

  it('stop on an ACTIVE model returns 202 and keeps the record', async () => {
    const deleteModel = vi.fn(() => Promise.resolve());
    const removeInstance = vi.fn(() => Promise.resolve());
    const stopModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({ deleteModel, removeInstance, stopModel });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string; previousState: string }>()).toMatchObject({
      modelName: 'm1',
      state: ModelLifecycleState.STOPPING,
      previousState: ModelLifecycleState.ACTIVE,
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(stopModel).toHaveBeenCalledWith('m1', INSTANCE_ID, expect.anything());
    expect(removeInstance).toHaveBeenCalledWith('m1', INSTANCE_ID, 'runner-stopped');
    expect(deleteModel).not.toHaveBeenCalled();
  });

  it('returns 404 when the model has no instances', async () => {
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('MODEL_NOT_FOUND');
  });

  it.each([
    ModelLifecycleState.PENDING,
    ModelLifecycleState.DRAINING,
    ModelLifecycleState.STOPPING,
  ])('returns 409 when the (only) instance is %s (transient state)', async (state) => {
    const transient = { ...ACTIVE_STATE, state };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(transient)),
      getInstancesForModel: vi.fn(() => Promise.resolve([transient])),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('INVALID_STATE');
  });

  it('rejects a concurrent second Stop while the first is still backgrounding', async () => {
    const { app } = buildApp();

    const [first, second] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' }),
      app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' }),
    ]);

    const statusCodes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statusCodes).toEqual([202, 409]);

    const rejected = first.statusCode === 409 ? first : second;
    expect(rejected.json<{ code: string }>().code).toBe('INVALID_STATE');
  });

  it('isolates a failing instance teardown and still clears the in-flight claim', async () => {
    const { app, logError } = buildApp({
      stopModel: vi.fn(() => Promise.reject(new Error('runner gone'))),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    expect(logError).toHaveBeenCalledWith(
      { err: expect.any(Error) as Error, modelName: 'm1', instanceId: INSTANCE_ID },
      'Stop: instance teardown failed',
    );
    expect(logError).toHaveBeenCalledWith(
      { modelName: 'm1', failures: 1, total: 1 },
      'Some instances failed teardown during model stop',
    );

    // The in-flight claim was released despite the failure — a retry is possible.
    const retry = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });
    expect(retry.statusCode).toBe(202);
  });

  it('isolates teardown across 3 instances — a middle failure does not strand the others', async () => {
    const instances = ['inst-a', 'inst-b', 'inst-c'].map((instanceId) => ({
      ...ACTIVE_STATE,
      instanceId,
    }));
    const stopModel = vi.fn((_modelName: string, instanceId: string) => {
      if (instanceId === 'inst-b') return Promise.reject(new Error('inst-b runner gone'));
      return Promise.resolve();
    });
    const removeInstance = vi.fn(() => Promise.resolve());
    const { app, logInfo, logError } = buildApp({
      getInstancesForModel: vi.fn(() => Promise.resolve(instances)),
      stopModel,
      removeInstance,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/stop' });
    expect(res.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopModel).toHaveBeenCalledWith('m1', 'inst-a', expect.anything());
    expect(stopModel).toHaveBeenCalledWith('m1', 'inst-b', expect.anything());
    expect(stopModel).toHaveBeenCalledWith('m1', 'inst-c', expect.anything());
    expect(removeInstance).toHaveBeenCalledWith('m1', 'inst-a', 'runner-stopped');
    expect(removeInstance).not.toHaveBeenCalledWith('m1', 'inst-b', expect.any(String) as string);
    expect(removeInstance).toHaveBeenCalledWith('m1', 'inst-c', 'runner-stopped');
    expect(logError).toHaveBeenCalledWith(
      { modelName: 'm1', failures: 1, total: 3 },
      'Some instances failed teardown during model stop',
    );
    expect(logInfo).not.toHaveBeenCalledWith(
      { modelName: 'm1', count: 3 },
      'Model instances stopped',
    );
  });
});

describe('POST /api/v1/models/:modelName/start', () => {
  const STOPPED_RECORD = {
    name: 'm1',
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    deviceType: 'CUDA',
    tensorParallel: 1,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: 'vllm-0.21',
    pinned: false,
  };

  it('deploys from the stored record', async () => {
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve(STOPPED_RECORD)),
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string; previousState: string; instanceId: string }>()).toMatchObject({
      modelName: 'm1',
      state: ModelLifecycleState.STARTING,
      previousState: ModelLifecycleState.STOPPED,
      instanceId: expect.stringMatching(/^inst-/) as string,
    });

    await new Promise((resolve) => setImmediate(resolve));

    // Params come from the stored record, not a request body — start takes no body.
    expect(deployModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelName: 'm1',
        instanceId: expect.stringMatching(/^inst-/) as string,
        modelPath: '/weights/m1',
        requiredMemory: 8e9,
        runtimeModule: 'vllm-0.21',
      }),
    );
  });

  it('returns 409 when the model already has an instance', async () => {
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([ACTIVE_STATE])),
      findByName: vi.fn(() => Promise.resolve(STOPPED_RECORD)),
      deployModel,
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('INVALID_STATE');
    expect(deployModel).not.toHaveBeenCalled();
  });

  it('returns 404 when no record exists', async () => {
    const { app } = buildDeployApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve(null)),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('MODEL_NOT_FOUND');
  });

  it('rejects Start when the stored modelPath escapes the weights directory', async () => {
    const { app } = buildDeployApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve({ ...STOPPED_RECORD, modelPath: '/etc/passwd' })),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('reclaims capacity via eviction when no worker has room', async () => {
    const victim = {
      instanceId: 'inst-old',
      modelName: 'old-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'w1',
      memoryBytes: 8e9,
      lastInferenceAt: null,
      pinned: false,
    };
    const { app } = buildDeployApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      findByName: vi.fn(() => Promise.resolve(STOPPED_RECORD)),
      place: vi.fn(() => null),
      selectVictims: vi.fn(() => [victim]),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string }>()).toMatchObject({
      modelName: 'm1',
      state: ModelLifecycleState.PENDING,
    });
  });
});

describe('engineArgs (#126)', () => {
  it('POST /api/v1/models with engineArgs persists it and forwards it to deployOrchestration', async () => {
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: (params.requiredMemory as number | undefined) ?? null,
        deviceType: (params.deviceType as string | undefined) ?? null,
        tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
        engineConfig: (params.engineConfig as Record<string, unknown> | undefined) ?? null,
        engineArgs: (params.engineArgs as string[] | undefined) ?? null,
        runtimeModule: (params.runtimeModule as string | undefined) ?? null,
        pinned: (params.pinned as boolean | undefined) ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      createModelRecord,
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, engineArgs: ['--max-model-len=8192'] },
    });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord).toHaveBeenCalledWith(
      expect.objectContaining({ engineArgs: ['--max-model-len=8192'] }),
    );

    await new Promise((resolve) => setImmediate(resolve));
    expect(deployModel).toHaveBeenCalledWith(
      expect.objectContaining({ engineArgs: ['--max-model-len=8192'] }),
    );
  });

  it('POST /api/v1/models rejects a non-array engineArgs with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, engineArgs: 'not-an-array' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('engineArgs must be an array of strings');
  });

  it('POST /api/v1/models rejects engineArgs with non-string elements with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, engineArgs: ['--ok', 42] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('engineArgs must be an array of strings');
  });

  it('POST /api/v1/models rejects engineArgs with more than 128 elements with 400 (#126 review)', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, engineArgs: Array.from({ length: 129 }, (_, i) => `--x${i}`) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('at most 128 elements');
  });

  it('POST /api/v1/models rejects an engineArgs element longer than 512 characters with 400 (#126 review)', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, engineArgs: [`--x=${'a'.repeat(509)}`] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('at most 512 characters');
  });

  it('POST /api/v1/models accepts engineArgs at the 128-element / 512-char caps (#126 review)', async () => {
    const { app } = buildDeployApp({
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel: vi.fn(() => Promise.resolve()),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        ...DEPLOY_BODY,
        engineArgs: [...Array.from({ length: 127 }, (_, i) => `--x${i}`), `--y=${'a'.repeat(508)}`],
      },
    });

    expect(res.statusCode).toBe(202);
  });

  it('GET /api/v1/models/:modelName round-trips a stored engineArgs value', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: 'CUDA',
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: ['--foo=1'],
          runtimeModule: 'vllm-0.21',
          pinned: false,
        }),
      ),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ engineArgs?: string[] }>().engineArgs).toEqual(['--foo=1']);
  });
});

describe('servedModelName (ADR-020, #154)', () => {
  it('POST /api/v1/models rejects a servedModelName with spaces/invalid characters with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, servedModelName: 'invalid name!' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('servedModelName');
  });

  it('POST /api/v1/models accepts a valid servedModelName and forwards it to the repository and deployOrchestration', async () => {
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: (params.requiredMemory as number | undefined) ?? null,
        deviceType: (params.deviceType as string | undefined) ?? null,
        tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
        engineConfig: (params.engineConfig as Record<string, unknown> | undefined) ?? null,
        engineArgs: (params.engineArgs as string[] | undefined) ?? null,
        runtimeModule: (params.runtimeModule as string | undefined) ?? null,
        servedModelName: (params.servedModelName as string | undefined) ?? null,
        pinned: (params.pinned as boolean | undefined) ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const deployModel = vi.fn(() => Promise.resolve());
    const { app } = buildDeployApp({
      createModelRecord,
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, servedModelName: 'meta-llama/Llama-3.1-8B-Instruct' },
    });

    // Same 202 the equivalent request without servedModelName would get (engineArgs test above).
    expect(res.statusCode).toBe(202);
    expect(createModelRecord).toHaveBeenCalledWith(
      expect.objectContaining({ servedModelName: 'meta-llama/Llama-3.1-8B-Instruct' }),
    );

    await new Promise((resolve) => setImmediate(resolve));
    expect(deployModel).toHaveBeenCalledWith(
      expect.objectContaining({ servedModelName: 'meta-llama/Llama-3.1-8B-Instruct' }),
    );
  });

  it('GET /api/v1/models/:modelName round-trips a stored servedModelName value', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: 'CUDA',
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: 'vllm-0.21',
          servedModelName: 'meta-llama/Llama-3.1-8B-Instruct',
          pinned: false,
        }),
      ),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ servedModelName?: string }>().servedModelName).toBe(
      'meta-llama/Llama-3.1-8B-Instruct',
    );
  });
});

describe('displayName (presentation-only label)', () => {
  it('POST /api/v1/models rejects a whitespace-only displayName with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, displayName: '   ' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('displayName');
  });

  it('POST /api/v1/models rejects a displayName longer than 200 characters with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, displayName: 'a'.repeat(201) },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('displayName');
  });

  it('POST /api/v1/models rejects a non-string displayName with 400', async () => {
    const { app } = buildDeployApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, displayName: 42 },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('displayName');
  });

  it('POST /api/v1/models trims displayName, forwards the trimmed value to the repository, and never forwards it to deployOrchestration (presentation-only)', async () => {
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: (params.requiredMemory as number | undefined) ?? null,
        deviceType: (params.deviceType as string | undefined) ?? null,
        tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
        engineConfig: (params.engineConfig as Record<string, unknown> | undefined) ?? null,
        engineArgs: (params.engineArgs as string[] | undefined) ?? null,
        runtimeModule: (params.runtimeModule as string | undefined) ?? null,
        servedModelName: (params.servedModelName as string | undefined) ?? null,
        displayName: (params.displayName as string | undefined) ?? null,
        pinned: (params.pinned as boolean | undefined) ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const deployModel = vi.fn<(params: Record<string, unknown>) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const { app } = buildDeployApp({
      createModelRecord,
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0, deviceType: 'CUDA' }] })),
      deployModel,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, displayName: '  Qwen test 1  ' },
    });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'Qwen test 1' }),
    );

    await new Promise((resolve) => setImmediate(resolve));
    expect(deployModel).toHaveBeenCalledOnce();
    const forwardedParams = deployModel.mock.calls[0][0];
    expect('displayName' in forwardedParams).toBe(false);
    expect(forwardedParams.displayName).toBeUndefined();
  });

  it('GET /api/v1/models includes displayName and runtimeModule in the list view', async () => {
    const { app } = buildDeployApp({
      findAll: vi.fn(() =>
        Promise.resolve([
          {
            name: 'm1',
            runnerType: 'vllm',
            modelPath: '/weights/m1',
            requiredMemory: 8e9,
            deviceType: 'CUDA',
            tensorParallel: 1,
            engineConfig: null,
            engineArgs: null,
            runtimeModule: 'vllm-0.21',
            servedModelName: null,
            displayName: 'Qwen test 1',
            pinned: false,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ]),
      ),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      models: Array<{ modelName: string; displayName?: string; runtimeModule?: string }>;
    }>();
    expect(body.models).toEqual([
      expect.objectContaining({
        modelName: 'm1',
        displayName: 'Qwen test 1',
        runtimeModule: 'vllm-0.21',
      }),
    ]);
  });

  it('GET /api/v1/models/:modelName round-trips a stored displayName value', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: 'CUDA',
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          displayName: 'Qwen test 1',
          pinned: false,
        }),
      ),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ displayName?: string }>().displayName).toBe('Qwen test 1');
  });
});

describe('currentMemory (#163 measured telemetry)', () => {
  const RECORD_M1 = {
    name: 'm1',
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    deviceType: 'CUDA',
    tensorParallel: 1,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: null,
    servedModelName: null,
    displayName: null,
    pinned: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };

  it('GET /api/v1/models sums memory and deduplicates workers across instances', async () => {
    const instances = [
      { ...ACTIVE_STATE, instanceId: 'inst-a' },
      { ...ACTIVE_STATE, instanceId: 'inst-b', workerId: 'worker-2' },
      { ...ACTIVE_STATE, instanceId: 'inst-c' },
    ];
    const getMeasuredByInstance = vi.fn(
      () =>
        new Map([
          ['inst-a', 3e9],
          ['inst-b', 2e9],
          ['inst-c', 1e9],
        ]),
    );
    const { app } = buildDeployApp({
      findAll: vi.fn(() => Promise.resolve([RECORD_M1])),
      getAllInstances: vi.fn(() => Promise.resolve(instances)),
      getMeasuredByInstance,
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      models: Array<{ modelName: string; currentMemory?: number; workerIds?: string[] }>;
    }>();
    expect(body.models.find((m) => m.modelName === 'm1')).toMatchObject({
      currentMemory: 6e9,
      workerIds: ['worker-1', 'worker-2'],
    });
  });

  it('GET /api/v1/models omits currentMemory when no instance of the model has a measurement', async () => {
    const instances = [{ ...ACTIVE_STATE, instanceId: 'inst-a' }];
    const { app } = buildDeployApp({
      findAll: vi.fn(() => Promise.resolve([RECORD_M1])),
      getAllInstances: vi.fn(() => Promise.resolve(instances)),
      getMeasuredByInstance: vi.fn(() => new Map()),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ models: Array<Record<string, unknown>> }>();
    const model = body.models.find((m) => m['modelName'] === 'm1');
    expect(model).toBeDefined();
    expect('currentMemory' in (model as Record<string, unknown>)).toBe(false);
  });

  it('GET /api/v1/models/:modelName includes currentMemory on the InstanceDetail entries that have a measurement', async () => {
    const instances = [
      { ...ACTIVE_STATE, instanceId: 'inst-a' },
      { ...ACTIVE_STATE, instanceId: 'inst-b' },
    ];
    const getMeasuredByInstance = vi.fn(() => new Map([['inst-a', 4e9]]));
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(RECORD_M1)),
      getInstancesForModel: vi.fn(() => Promise.resolve(instances)),
      getMeasuredByInstance,
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ instances: Array<{ instanceId: string; currentMemory?: number }> }>();
    const instA = body.instances.find((i) => i.instanceId === 'inst-a');
    const instB = body.instances.find((i) => i.instanceId === 'inst-b');
    expect(instA?.currentMemory).toBe(4e9);
    expect(instB && 'currentMemory' in instB).toBe(false);
  });
});

describe('modelName glob rejection (security M1: SCAN-glob boundary validation)', () => {
  it('DELETE /api/v1/models/* is rejected with 400 and nothing is deleted', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const deleteModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({ removeInstance, deleteModel });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/*' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    await new Promise((resolve) => setImmediate(resolve));
    expect(removeInstance).not.toHaveBeenCalled();
    expect(deleteModel).not.toHaveBeenCalled();
  });

  it.each<['GET' | 'POST' | 'DELETE', string]>([
    ['GET', '/api/v1/models/*'],
    ['POST', '/api/v1/models/*/sleep'],
    ['POST', '/api/v1/models/*/wake'],
    ['POST', '/api/v1/models/*/stop'],
    ['POST', '/api/v1/models/*/start'],
    ['POST', '/api/v1/models/*/instances'],
    ['DELETE', '/api/v1/models/*/instances/inst-x'],
    ['POST', '/api/v1/models/*/instances/inst-x/sleep'],
    ['POST', '/api/v1/models/*/instances/inst-x/wake'],
  ])('%s %s is rejected with 400 before touching Redis/DB', async (method, url) => {
    const { app } = buildApp();

    const res = await app.inject({ method, url });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });
});

describe('instanceId validation (#236: boundary check before Redis key composition)', () => {
  it('DELETE /api/v1/models/m/instances/foo%3Abar is rejected with 400 and nothing is deleted', async () => {
    const removeInstance = vi.fn(() => Promise.resolve());
    const getInstance = vi.fn(() => Promise.resolve(ACTIVE_STATE));
    const { app } = buildApp({ removeInstance, getInstance });

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/models/m/instances/foo%3Abar' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    await new Promise((resolve) => setImmediate(resolve));
    expect(removeInstance).not.toHaveBeenCalled();
    expect(getInstance).not.toHaveBeenCalled();
  });

  it.each<[string, 'GET' | 'POST' | 'DELETE', string]>([
    ['sleep', 'POST', '/api/v1/models/m/instances/foo%3Abar/sleep'],
    ['wake', 'POST', '/api/v1/models/m/instances/foo%3Fbar/wake'],
    ['move', 'POST', '/api/v1/models/m/instances/foo*bar/move'],
    ['delete', 'DELETE', '/api/v1/models/m/instances/foo[bar'],
    ['sleep (raw colon)', 'POST', '/api/v1/models/m/instances/foo:bar/sleep'],
    ['wake (percent-encoded space)', 'POST', '/api/v1/models/m/instances/foo%20bar/wake'],
  ])(
    '%s on a malformed instanceId is rejected with 400 before touching Redis/DB',
    async (_op, method, url) => {
      const getInstance = vi.fn();
      const { app } = buildApp({ getInstance });

      const res = await app.inject({ method, url });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
      expect(getInstance).not.toHaveBeenCalled();
    },
  );
});

describe('instance-scoped op dedup (quality L4 / security L2)', () => {
  it('rejects a concurrent second DELETE on the same instance', async () => {
    const { app } = buildApp();

    const [first, second] = await Promise.all([
      app.inject({ method: 'DELETE', url: `/api/v1/models/m1/instances/${INSTANCE_ID}` }),
      app.inject({ method: 'DELETE', url: `/api/v1/models/m1/instances/${INSTANCE_ID}` }),
    ]);

    const statusCodes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statusCodes).toEqual([202, 409]);
  });

  it('releases the claim after background teardown so a retry succeeds', async () => {
    const { app } = buildApp();

    const first = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });
    expect(first.statusCode).toBe(202);

    await new Promise((resolve) => setImmediate(resolve));

    const retry = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });
    expect(retry.statusCode).toBe(202);
  });

  it.each([
    ModelLifecycleState.PENDING,
    ModelLifecycleState.DRAINING,
    ModelLifecycleState.STOPPING,
  ])('DELETE of an instance in %s returns 409 (transient state, #140)', async (state) => {
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...ACTIVE_STATE, state })),
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('INVALID_STATE');
  });

  it('DELETE of a STARTING instance returns 202 and cancels its launch', async () => {
    const starting = { ...ACTIVE_STATE, state: ModelLifecycleState.STARTING, runnerId: null };
    const { app, stopRunner } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(starting)),
      getRunnerByInstance: vi.fn(() =>
        Promise.resolve({ status: 'starting', runnerId: 'runner-pending' }),
      ),
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });

    expect(res.statusCode).toBe(202);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopRunner).toHaveBeenCalledWith('runner-pending');
  });

  it('DELETE of an ACTIVE instance returns 202 (settled state, #140)', async () => {
    const { app } = buildApp();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}`,
    });

    expect(res.statusCode).toBe(202);
  });

  it('rejects a concurrent second sleep on the same instance', async () => {
    const { app } = buildApp();

    const [first, second] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep` }),
      app.inject({ method: 'POST', url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep` }),
    ]);

    const statusCodes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statusCodes).toEqual([202, 409]);
  });

  it('passes the request logger to sleepModel on an instance-level sleep (#342)', async () => {
    const sleepModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({ sleepModel });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
      headers: { 'x-request-id': 'ops-42' },
    });

    expect(res.statusCode).toBe(202);
    // The background drain's routing-map lines must carry the request id, not the service
    // logger's — `request.log` already binds it (`requestIdLogLabel` in server.ts).
    expect(sleepModel).toHaveBeenCalledWith(
      'm1',
      INSTANCE_ID,
      expect.anything(),
      expect.anything(),
    );
  });

  it('rejects a concurrent second wake on the same instance', async () => {
    const sleepingState = { ...ACTIVE_STATE, state: ModelLifecycleState.SLEEPING };
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(sleepingState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState])),
    });

    const [first, second] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/v1/models/m1/instances/${INSTANCE_ID}/wake` }),
      app.inject({ method: 'POST', url: `/api/v1/models/m1/instances/${INSTANCE_ID}/wake` }),
    ]);

    const statusCodes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
    expect(statusCodes).toEqual([202, 409]);
  });

  it('passes the satisfied claim to wakeModel on an instance-level wake (#323)', async () => {
    const sleepingState = { ...ACTIVE_STATE, state: ModelLifecycleState.SLEEPING };
    const wakeModel = vi.fn(() => Promise.resolve());
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(sleepingState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState])),
      wakeModel,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/wake`,
    });

    expect(res.statusCode).toBe(202);
    // The route claimed SLEEPING → STARTING; an unclaimed wake would be a counted no-op.
    expect(wakeModel).toHaveBeenCalledWith('m1', INSTANCE_ID, expect.anything(), {
      claimed: true,
    });
  });

  it('releases the sleep claim when transition throws after the claim so a retry succeeds', async () => {
    const transition = vi.fn<() => Promise<void>>(() =>
      Promise.reject(new Error('INVALID_TRANSITION')),
    );
    const { app } = buildApp({ transition });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
    });
    expect(res.statusCode).toBe(500);

    transition.mockImplementationOnce(() => Promise.resolve());
    const retry = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/sleep`,
    });
    expect(retry.statusCode).toBe(202);
  });

  it('releases the wake claim when transition throws after the claim so a retry succeeds', async () => {
    const sleepingState = { ...ACTIVE_STATE, state: ModelLifecycleState.SLEEPING };
    const transition = vi.fn<() => Promise<void>>(() =>
      Promise.reject(new Error('INVALID_TRANSITION')),
    );
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(sleepingState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState])),
      transition,
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/wake`,
    });
    expect(res.statusCode).toBe(500);

    transition.mockImplementationOnce(() => Promise.resolve());
    const retry = await app.inject({
      method: 'POST',
      url: `/api/v1/models/m1/instances/${INSTANCE_ID}/wake`,
    });
    expect(retry.statusCode).toBe(202);
  });
});

describe('allowCoLocation (Phase 5 #276)', () => {
  it('deploy passes allowCoLocation to the repository and the placement request', async () => {
    const place: Mock = vi.fn(() => ({
      workerId: 'w1',
      runnerType: 'vllm',
      devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    }));
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({
        id: 'rec-1',
        name: params.name,
        runnerType: params.runnerType,
        modelPath: params.modelPath,
        requiredMemory: params.requiredMemory ?? null,
        deviceType: (params.deviceType as string | undefined) ?? null,
        tensorParallel: (params.tensorParallel as number | undefined) ?? 1,
        engineConfig: null,
        engineArgs: null,
        runtimeModule: null,
        pinned: false,
        allowCoLocation: params.allowCoLocation ?? false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    const { app, deps } = buildDeployApp({ place, createModelRecord });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowCoLocation: true },
    });
    expect(res.statusCode).toBe(202);

    expect(createModelRecord.mock.calls[0]?.[0]).toMatchObject({ allowCoLocation: true });
    expect(place.mock.calls[0]?.[0]).toMatchObject({ allowCoLocation: true });
    // Fourth argument is the CoLocationContext (instances + runnerTypeByModel + holdsByDevice).
    const context = place.mock.calls[0]?.[3] as {
      instances: unknown[];
      runnerTypeByModel: Map<string, string>;
      holdsByDevice: Map<string, Set<string>>;
    };
    expect(context).toBeDefined();
    expect(context.runnerTypeByModel).toBeInstanceOf(Map);
    expect(context.holdsByDevice).toBeInstanceOf(Map);
    void deps;
  });

  it('deploy defaults the context to undefined when the record does not opt in', async () => {
    const place: Mock = vi.fn(() => ({
      workerId: 'w1',
      runnerType: 'vllm',
      devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    }));
    const { app } = buildDeployApp({ place });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });
    expect(res.statusCode).toBe(202);
    const firstCall = place.mock.calls[0] ?? [];
    const requestArg = firstCall[0] as Record<string, unknown> | undefined;
    expect(requestArg && 'allowCoLocation' in requestArg).toBe(false);
    expect(firstCall[3]).toBeUndefined();
  });

  it('rejects a non-boolean allowCoLocation at deploy', async () => {
    const { app } = buildDeployApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowCoLocation: 'yes' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('requires a boolean allowCoLocation at update', async () => {
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: {
        runnerType: 'vllm',
        modelPath: '/weights/m1',
        requiredMemory: 8e9,
        tensorParallel: 1,
        pinned: false,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('serializes allowCoLocation on ModelDetail', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() =>
        Promise.resolve({
          id: 'rec-1',
          name: 'm1',
          runnerType: 'vllm',
          modelPath: '/weights/m1',
          requiredMemory: 8e9,
          deviceType: null,
          tensorParallel: 1,
          engineConfig: null,
          engineArgs: null,
          runtimeModule: null,
          servedModelName: null,
          displayName: null,
          pinned: false,
          allowCoLocation: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      ),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ allowCoLocation?: boolean }>().allowCoLocation).toBe(true);
  });
});

describe('allowUnsafeWeights (#336)', () => {
  const PLACEMENT = {
    workerId: 'w1',
    runnerType: 'vllm',
    devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
  };

  function storeRecord(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rec-1',
      name: 'm1',
      runnerType: 'vllm',
      modelPath: '/weights/m1',
      requiredMemory: 8e9,
      deviceType: null,
      tensorParallel: 1,
      engineConfig: null,
      engineArgs: null,
      runtimeModule: null,
      servedModelName: null,
      displayName: null,
      pinned: false,
      allowCoLocation: false,
      allowUnsafeWeights: false,
      allowAutoMove: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    };
  }

  it('deploy persists allowUnsafeWeights and forwards it in StartRunnerRequest', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve(storeRecord({ ...params, id: 'rec-1' })),
    );
    const deployModel = vi.fn<(params: Record<string, unknown>) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const { app } = buildDeployApp({ place, createModelRecord, deployModel });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowUnsafeWeights: true },
    });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord.mock.calls[0]?.[0]).toMatchObject({ allowUnsafeWeights: true });
    expect(deployModel.mock.calls[0]?.[0]).toMatchObject({ allowUnsafeWeights: true });
  });

  it('deploy omits allowUnsafeWeights by default', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const deployModel = vi.fn<(params: Record<string, unknown>) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const { app } = buildDeployApp({ place, deployModel });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(202);
    const requestArg = deployModel.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    // The persisted default is a real `false`; absent and false are the same launch identity.
    expect(requestArg?.allowUnsafeWeights).toBe(false);
  });

  it('rejects a non-boolean allowUnsafeWeights at deploy', async () => {
    const { app } = buildDeployApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowUnsafeWeights: 'yes' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('requires allowUnsafeWeights to be a boolean at update', async () => {
    const { app } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: {
        runnerType: 'vllm',
        modelPath: '/weights/m1',
        requiredMemory: 8e9,
        tensorParallel: 1,
        pinned: false,
        allowCoLocation: false,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('rebuilt start keeps allowUnsafeWeights from the stored record', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const deployModel = vi.fn<(params: Record<string, unknown>) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const { app } = buildDeployApp({
      place,
      deployModel,
      findByName: vi.fn(() => Promise.resolve(storeRecord({ allowUnsafeWeights: true }))),
    });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/start' });

    expect(res.statusCode).toBe(202);
    // Without the persisted flag a start-after-stop would silently downgrade to deny.
    expect(deployModel.mock.calls[0]?.[0]).toMatchObject({ allowUnsafeWeights: true });
  });

  it('capacity-reclamation path keeps allowUnsafeWeights', async () => {
    const victim = {
      instanceId: 'inst-old',
      modelName: 'old-model',
      state: ModelLifecycleState.ACTIVE,
      workerId: 'w1',
      memoryBytes: 8e9,
      lastInferenceAt: null,
      pinned: false,
    };
    const place: Mock = vi
      .fn()
      .mockReturnValueOnce(null) // initial attempt: no capacity
      .mockReturnValue(PLACEMENT); // post-teardown placement succeeds
    const deployModel = vi.fn<(params: Record<string, unknown>) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve(storeRecord({ ...params, id: 'rec-1' })),
    );
    const { app } = buildDeployApp({
      place,
      deployModel,
      createModelRecord,
      selectVictims: vi.fn(() => [victim]),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowUnsafeWeights: true },
    });
    expect(res.statusCode).toBe(202);

    await vi.waitFor(() => expect(deployModel).toHaveBeenCalledOnce());
    expect(deployModel.mock.calls[0]?.[0]).toMatchObject({ allowUnsafeWeights: true });
  });

  it('serializes allowUnsafeWeights on ModelDetail', async () => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(storeRecord({ allowUnsafeWeights: true }))),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ allowUnsafeWeights?: boolean }>().allowUnsafeWeights).toBe(true);
  });

  it('refuses a deploy whose weights are pickle-based', async () => {
    const createModelRecord = vi.fn();
    const weightsPolicy = {
      findRefusedWeightFiles: vi.fn(() => Promise.resolve(['pytorch_model.bin'])),
    };
    const { app } = buildDeployApp({ weightsPolicy, createModelRecord });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    const message = res.json<{ error: string }>().error;
    expect(message).toContain('pytorch_model.bin');
    expect(message).toContain('allowUnsafeWeights');
    expect(message).toContain('SARDEENZ_ALLOW_UNSAFE_WEIGHTS');
    expect(createModelRecord).not.toHaveBeenCalled();
  });

  it('allows the deploy when the opt-in is set', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const weightsPolicy = {
      findRefusedWeightFiles: vi.fn(() => Promise.resolve(['pytorch_model.bin'])),
    };
    const { app } = buildDeployApp({ place, weightsPolicy });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowUnsafeWeights: true },
    });

    expect(res.statusCode).toBe(202);
    // The opt-in skips the advisory scan entirely — the shim is the enforcement point.
    expect(weightsPolicy.findRefusedWeightFiles).not.toHaveBeenCalled();
  });

  it('allows the deploy when the scan finds nothing', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const { app } = buildDeployApp({ place });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(202);
  });

  it('fails open when the weights directory is unreadable', async () => {
    // A weights root that is absent on the control plane (its parent exists, the root does not):
    // the pickle scan's readdir throws ENOENT on the model path itself, so
    // findRefusedWeightFiles logs at warn and returns [], and the filesystem check fails open
    // because it cannot read the root — the shim (the enforcement point) reports the real error.
    // A fail-closed regression would surface as a 500 here. (#370 moved the "absent path under a
    // *readable* root" case to a refusal; see the #370 block above.)
    const parent = await mkdtemp(join(tmpdir(), 'weights-policy-route-'));
    const weightsDir = join(parent, 'missing-root');
    const warn = vi.fn();
    try {
      const place: Mock = vi.fn(() => PLACEMENT);
      const { app } = buildDeployApp({
        place,
        weightsDir,
        weightsPolicy: new WeightsPolicyService({ warn }),
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/models',
        payload: { ...DEPLOY_BODY, modelPath: join(weightsDir, 'missing-model') },
      });

      expect(res.statusCode).toBe(202);
      expect(warn).toHaveBeenCalled();
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('refuses an update whose weights are pickle-based', async () => {
    const weightsPolicy = { findRefusedWeightFiles: vi.fn(() => Promise.resolve(['model.pt'])) };
    const { app } = buildApp({
      weightsPolicy,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: {
        runnerType: 'vllm',
        modelPath: '/weights/m1',
        requiredMemory: 8e9,
        tensorParallel: 1,
        pinned: false,
        allowCoLocation: false,
        allowUnsafeWeights: false,
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: string }>().error).toContain('model.pt');
  });

  it('allows the update when the opt-in is set and persists it', async () => {
    const weightsPolicy = { findRefusedWeightFiles: vi.fn(() => Promise.resolve(['model.pt'])) };
    const updateModel = vi.fn<(name: string, params: Record<string, unknown>) => Promise<unknown>>(
      () => Promise.resolve(storeRecord({ allowUnsafeWeights: true })),
    );
    const { app } = buildApp({
      weightsPolicy,
      updateModel,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: {
        runnerType: 'vllm',
        modelPath: '/weights/m1',
        requiredMemory: 8e9,
        tensorParallel: 1,
        pinned: false,
        allowCoLocation: false,
        allowUnsafeWeights: true,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(updateModel.mock.calls[0]?.[1]).toMatchObject({ allowUnsafeWeights: true });
  });
});

describe('allowAutoMove (M29 #418)', () => {
  const PLACEMENT = {
    workerId: 'w1',
    runnerType: 'vllm',
    devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
  };

  function storeRecord(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rec-1',
      name: 'm1',
      runnerType: 'vllm',
      modelPath: '/weights/m1',
      requiredMemory: 8e9,
      deviceType: null,
      tensorParallel: 1,
      engineConfig: null,
      engineArgs: null,
      runtimeModule: null,
      servedModelName: null,
      displayName: null,
      pinned: false,
      allowCoLocation: false,
      allowUnsafeWeights: false,
      allowAutoMove: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    };
  }

  const UPDATE_BODY = {
    runnerType: 'vllm',
    modelPath: '/weights/m1',
    requiredMemory: 8e9,
    tensorParallel: 1,
    pinned: false,
    allowCoLocation: false,
    allowUnsafeWeights: false,
  };

  function buildUpdateApp() {
    const updateModel = vi.fn<(name: string, params: Record<string, unknown>) => Promise<unknown>>(
      () => Promise.resolve(storeRecord()),
    );
    const { app } = buildApp({
      updateModel,
      getInstance: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
    });
    return { app, updateModel };
  }

  it('deploy persists allowAutoMove: false', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve(storeRecord({ ...params, id: 'rec-1' })),
    );
    const { app } = buildDeployApp({ place, createModelRecord });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowAutoMove: false },
    });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord.mock.calls[0]?.[0]).toMatchObject({ allowAutoMove: false });
  });

  it('deploy without the field leaves the default to the repository', async () => {
    const place: Mock = vi.fn(() => PLACEMENT);
    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve(storeRecord({ ...params, id: 'rec-1' })),
    );
    const { app } = buildDeployApp({ place, createModelRecord });

    const res = await app.inject({ method: 'POST', url: '/api/v1/models', payload: DEPLOY_BODY });

    expect(res.statusCode).toBe(202);
    expect(createModelRecord.mock.calls[0]?.[0].allowAutoMove).toBeUndefined();
  });

  it('rejects a non-boolean allowAutoMove at deploy', async () => {
    const { app } = buildDeployApp({ place: vi.fn(() => PLACEMENT) });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      payload: { ...DEPLOY_BODY, allowAutoMove: 'no' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    expect(res.json<{ error: string }>().error).toContain('allowAutoMove must be a boolean');
  });

  it.each([true, false])('serializes allowAutoMove: %s on ModelDetail', async (value) => {
    const { app } = buildDeployApp({
      findByName: vi.fn(() => Promise.resolve(storeRecord({ allowAutoMove: value }))),
    });

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/m1' });

    expect(res.statusCode).toBe(200);
    expect(res.json<{ allowAutoMove?: boolean }>().allowAutoMove).toBe(value);
  });

  it('update accepts an omitted allowAutoMove and passes undefined (keep stored value)', async () => {
    const { app, updateModel } = buildUpdateApp();

    const res = await app.inject({ method: 'PUT', url: '/api/v1/models/m1', payload: UPDATE_BODY });

    expect(res.statusCode).toBe(200);
    expect(updateModel.mock.calls[0]?.[1].allowAutoMove).toBeUndefined();
  });

  it('update forwards allowAutoMove: false', async () => {
    const { app, updateModel } = buildUpdateApp();

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, allowAutoMove: false },
    });

    expect(res.statusCode).toBe(200);
    expect(updateModel.mock.calls[0]?.[1]).toMatchObject({ allowAutoMove: false });
  });

  it('rejects a non-boolean allowAutoMove at update', async () => {
    const { app, updateModel } = buildUpdateApp();

    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/models/m1',
      payload: { ...UPDATE_BODY, allowAutoMove: 'no' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
    expect(updateModel).not.toHaveBeenCalled();
  });
});

const sleepingState = { ...ACTIVE_STATE, state: ModelLifecycleState.SLEEPING };
const WAKER_RECORD = {
  id: 'rec-w1',
  name: 'm1',
  runnerType: 'vllm',
  modelPath: '/weights/m1',
  requiredMemory: 12e9,
  deviceType: null,
  tensorParallel: 1,
  engineConfig: null,
  engineArgs: null,
  runtimeModule: null,
  servedModelName: null,
  displayName: null,
  pinned: false,
  allowCoLocation: false,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function budgetFor(devices: Array<{ deviceIndex: number; availableBytes: number }>) {
  return {
    workerId: 'worker-1',
    stale: false,
    devices: devices.map((d) => ({
      deviceIndex: d.deviceIndex,
      deviceType: 'CUDA',
      totalBytes: 16e9,
      usedBytes: 16e9 - d.availableBytes,
      availableBytes: d.availableBytes,
    })),
    lastReportAt: new Date().toISOString(),
  };
}

function coTenant(instanceId: string, deviceIndices: number[], modelName = 'other-model') {
  return {
    instanceId,
    modelName,
    state: ModelLifecycleState.ACTIVE,
    workerId: 'worker-1',
    runnerHost: null,
    runnerPort: null,
    runnerId: null,
    deviceIndices,
    lastInferenceAt: null,
    stateChangedAt: '2026-01-01T00:00:00Z',
    errorMessage: null,
  };
}

describe('wake per-device shortfall (#276)', () => {
  it('skips eviction when the phantom shortfall is the waker own hold', async () => {
    // requiredMemory 12e9, two devices → 6e9/device. Worker-wide available = 4+4 = 8e9
    // (< 12e9 — the old check evicted an innocent co-tenant). Per device: 4e9 + waker hold
    // 2e9 = 6e9 → no shortfall on either device.
    const holds = new Map([['inst-000000000001', { bytes: 2e9, coLocated: false }]]);
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...sleepingState, deviceIndices: [0, 1] })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([{ ...sleepingState, deviceIndices: [0, 1] }]),
      ),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
    });
    const selectVictims: Mock = vi.fn(() => []);
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([
        { deviceIndex: 0, availableBytes: 4e9 },
        { deviceIndex: 1, availableBytes: 4e9 },
      ]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn((_workerId: string, deviceIndex: number) =>
      deviceIndex === 0 || deviceIndex === 1 ? holds : new Map(),
    ) as never;
    deps.eviction.selectVictims = selectVictims as never;
    const { wakeModel } = deps.sleepWake as unknown as { wakeModel: Mock };

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(res.statusCode).toBe(202);
    // The shortfall check now runs in the detached wake task; wakeModel proves the loop passed it.
    await vi.waitFor(() => expect(wakeModel).toHaveBeenCalledOnce());
    expect(selectVictims).not.toHaveBeenCalled();
  });

  it('evicts only from the waker device co-location group on a real shortfall', async () => {
    // Device 0 really short (3e9 avail + 0 hold < 6e9); device 1 healthy (9e9 >= 6e9).
    // A device-1 co-tenant must never enter the victim list.
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...sleepingState, deviceIndices: [0, 1] })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([{ ...sleepingState, deviceIndices: [0, 1] }]),
      ),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      getAllInstances: vi.fn(() =>
        Promise.resolve([coTenant('i-dev0', [0]), coTenant('i-dev1', [1])]),
      ),
      findAll: vi.fn(() =>
        Promise.resolve([
          WAKER_RECORD,
          { ...WAKER_RECORD, name: 'other-model', requiredMemory: 36e9, tensorParallel: 4 },
        ]),
      ),
    });
    const selectVictims: Mock = vi.fn(() => []);
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([
        { deviceIndex: 0, availableBytes: 3e9 },
        { deviceIndex: 1, availableBytes: 9e9 },
      ]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn(() => new Map()) as never;
    deps.eviction.selectVictims = selectVictims as never;

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(selectVictims).toHaveBeenCalled());
    const candidates = (selectVictims.mock.calls[0]?.[0] ?? []) as Array<{
      instanceId: string;
    }>;
    expect(candidates.map((c) => c.instanceId)).toEqual(['i-dev0']);
    // Shortfall figure is per-device: requiredPerDevice 6e9 − 3e9 available = 3e9.
    expect(selectVictims.mock.calls[0]?.[2]).toBe(3e9);
    // Victim sizing is per-device too: the candidate map carries requiredMemory / TP.
    const sizing = (selectVictims.mock.calls[0]?.[4] ?? new Map()) as Map<string, number>;
    expect(sizing.get('other-model')).toBe(9e9); // victim TP 4, requiredMemory 36e9 → 9e9/device
  });

  it('sizes per-device victims by their own tensor parallel share', async () => {
    // Review round 1 (qual MEDIUM-1): the shortfall is a per-device figure, so a TP-4 victim
    // must be sized at requiredMemory/4 on that device — the whole-model figure makes the LRU
    // strategy stop after one victim that frees only a quarter of its size on this device
    // (under-eviction → the wake proceeds short). The legacy fallback keeps whole-model sizing.
    const victimRecord = {
      ...WAKER_RECORD,
      name: 'other-model',
      requiredMemory: 36e9,
      tensorParallel: 4,
    };
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...sleepingState, deviceIndices: [0] })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([{ ...sleepingState, deviceIndices: [0] }]),
      ),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      getAllInstances: vi.fn(() => Promise.resolve([coTenant('i-victim', [0])])),
      findAll: vi.fn(() => Promise.resolve([WAKER_RECORD, victimRecord])),
    });
    const selectVictims: Mock = vi.fn(() => []);
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([{ deviceIndex: 0, availableBytes: 3e9 }]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn(() => new Map()) as never;
    deps.eviction.selectVictims = selectVictims as never;

    await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    await vi.waitFor(() => expect(selectVictims).toHaveBeenCalled());
    // requiredPerDevice 12e9 − 3e9 available = 9e9 shortfall; sizing map is per-device.
    expect(selectVictims.mock.calls[0]?.[2]).toBe(9e9);
    const sizing = (selectVictims.mock.calls[0]?.[4] ?? new Map()) as Map<string, number>;
    expect(sizing.get('other-model')).toBe(9e9); // 36e9 / TP 4
    expect(sizing.get('m1')).toBe(12e9); // waker record TP 1 (pinned out anyway)
  });

  it('bounds the deduped victim union at the per-cycle eviction cap', async () => {
    // Review round 1 (conf MEDIUM-1): selectVictims caps EACH per-device call, so two short
    // devices could union 2× maxPerCycle victims in one wake — the per-cycle bound the
    // single-call path had. Two short devices, ≥3 evictable each, cap 3 → at most 3 teardowns.
    const victimsOf = (instanceId: string) => {
      const n = Number(instanceId.slice(2));
      return {
        instanceId,
        modelName: n % 2 === 0 ? 'model-a' : 'model-b',
        state: ModelLifecycleState.ACTIVE,
        workerId: 'worker-1',
        memoryBytes: 1e9,
        lastInferenceAt: null,
        pinned: false,
      };
    };
    const recordA = { ...WAKER_RECORD, name: 'model-a', requiredMemory: 1e9 };
    const recordB = { ...WAKER_RECORD, name: 'model-b', requiredMemory: 1e9 };
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...sleepingState, deviceIndices: [0, 1] })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([{ ...sleepingState, deviceIndices: [0, 1] }]),
      ),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      getAllInstances: vi.fn(() =>
        Promise.resolve(
          [0, 1, 2, 3, 4, 5].map((i) =>
            coTenant(`i-${i}`, [i % 2], i % 2 === 0 ? 'model-a' : 'model-b'),
          ),
        ),
      ),
      findAll: vi.fn(() => Promise.resolve([WAKER_RECORD, recordA, recordB])),
    });
    // Echo the candidates back with distinct ids (each device group has 3 members).
    const selectVictims: Mock = vi.fn((candidates: Array<{ instanceId: string }>) =>
      candidates.map((c) => victimsOf(c.instanceId)),
    );
    deps.config = { ...deps.config, evictionMaxPerCycle: 3 };
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([
        { deviceIndex: 0, availableBytes: 0 },
        { deviceIndex: 1, availableBytes: 0 },
      ]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn(() => new Map()) as never;
    deps.eviction.selectVictims = selectVictims as never;

    const { recordEviction } = deps.eviction as unknown as { recordEviction: Mock };

    await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    // Both devices are short; each selectVictims call returns its 3 candidates, but the
    // deduped union handed to teardown must be sliced to the per-cycle cap (3), not 6.
    await vi.waitFor(() => expect(recordEviction).toHaveBeenCalledTimes(3));
    // Three recorded evictions imply both per-device selections ran.
    expect(selectVictims).toHaveBeenCalledTimes(2);
  });

  it('falls back to the worker-wide check for an instance without deviceIndices', async () => {
    const legacy = { ...sleepingState, deviceIndices: null };
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve(legacy)),
      getInstancesForModel: vi.fn(() => Promise.resolve([legacy])),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      findAll: vi.fn(() => Promise.resolve([WAKER_RECORD])),
    });
    const selectVictims: Mock = vi.fn(() => []);
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([{ deviceIndex: 0, availableBytes: 4e9 }]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn(() => new Map()) as never;
    deps.eviction.selectVictims = selectVictims as never;

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(res.statusCode).toBe(202);
    await vi.waitFor(() => expect(selectVictims).toHaveBeenCalled());
    // Legacy verbatim: requiredBytes = full requiredMemory, worker scope.
    expect(selectVictims.mock.calls[0]?.[2]).toBe(12e9);
    expect(selectVictims.mock.calls[0]?.[3]).toEqual(new Set(['worker-1']));
  });

  it('excludes the waker own model via pinnedModels', async () => {
    const { app, deps } = buildApp({
      getInstance: vi.fn(() => Promise.resolve({ ...sleepingState, deviceIndices: [0] })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([{ ...sleepingState, deviceIndices: [0] }]),
      ),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      getAllInstances: vi.fn(() =>
        Promise.resolve([coTenant('i-replica', [0], 'm1'), coTenant('i-other', [0])]),
      ),
      findAll: vi.fn(() => Promise.resolve([WAKER_RECORD])),
    });
    const selectVictims: Mock = vi.fn(() => []);
    deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([{ deviceIndex: 0, availableBytes: 2e9 }]),
    );
    deps.memoryBudget.getReservationHolders = vi.fn(() => new Map()) as never;
    deps.eviction.selectVictims = selectVictims as never;

    await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    await vi.waitFor(() => expect(selectVictims).toHaveBeenCalled());
    const pinned = (selectVictims.mock.calls[0]?.[1] ?? new Set()) as Set<string>;
    expect(pinned.has('m1')).toBe(true);
    const candidates = (selectVictims.mock.calls[0]?.[0] ?? []) as Array<{
      modelName: string;
    }>;
    expect(candidates.some((c) => c.modelName === 'm1')).toBe(true);
  });
});

describe('model wake returns promptly and backgrounds eviction (#242)', () => {
  const victim = {
    instanceId: 'i-victim',
    modelName: 'other-model',
    state: ModelLifecycleState.ACTIVE,
    workerId: 'worker-1',
    memoryBytes: 1e9,
    lastInferenceAt: null,
    pinned: false,
  };

  function buildWakeApp(over: Overrides = {}) {
    const built = buildApp({
      getInstance: vi.fn(() => Promise.resolve(sleepingState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState])),
      findByName: vi.fn(() => Promise.resolve(WAKER_RECORD)),
      getAllInstances: vi.fn(() => Promise.resolve([coTenant('i-victim', [0])])),
      findAll: vi.fn(() =>
        Promise.resolve([
          WAKER_RECORD,
          { ...WAKER_RECORD, name: 'other-model', requiredMemory: 12e9 },
        ]),
      ),
      ...over,
    });
    const selectVictims: Mock = vi.fn(() => [victim]);
    built.deps.eviction.selectVictims = selectVictims as never;
    built.deps.memoryBudget.getWorkerBudget = vi.fn(() =>
      budgetFor([{ deviceIndex: 0, availableBytes: 3e9 }]),
    );
    built.deps.config = { ...built.deps.config, evictionMaxPerCycle: 3 };
    const { wakeModel } = built.deps.sleepWake as unknown as { wakeModel: Mock };
    return { ...built, selectVictims, wakeModel };
  }

  it('returns 202 while a victim drain is still in flight (#242)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopModel = vi.fn().mockReturnValueOnce(gate).mockResolvedValue(undefined);
    const { app, wakeModel } = buildWakeApp({ stopModel });

    const first = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({
      modelName: 'm1',
      state: ModelLifecycleState.STARTING,
      previousState: ModelLifecycleState.SLEEPING,
      message: 'Wake initiated for 1 instance(s)',
    });

    // The detached task reached victim teardown and is pinned there: the never-resolving
    // stopModel holds the claim, so wakeModel is not dispatched and a retry is refused.
    await vi.waitFor(() => expect(stopModel).toHaveBeenCalled());
    expect(wakeModel).not.toHaveBeenCalled();

    const second = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(second.statusCode).toBe(409);
    const body = second.json<{ code: string; details: { reason: string } }>();
    expect(body.code).toBe('INVALID_STATE');
    expect(body.details.reason).toBe('operation-in-progress');

    // Let the pinned teardown finish so nothing is left pending in the background.
    release();
  });

  it('releases the wake claim after the background orchestration settles (#242)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stopModel = vi.fn().mockReturnValueOnce(gate).mockResolvedValue(undefined);
    const { app, wakeModel } = buildWakeApp({ stopModel });

    const first = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(first.statusCode).toBe(202);

    release();
    await vi.waitFor(() => expect(wakeModel).toHaveBeenCalledOnce());
    // `wakeModel` resolves before the detached task's `finally` runs; one macrotask turn lets
    // the catch chain, Promise.all and the finally drain.
    await new Promise((resolve) => setImmediate(resolve));

    const second = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(second.statusCode).toBe(202);
  });

  it('releases the wake claim when background setup throws (#242)', async () => {
    const { app, logError, wakeModel } = buildWakeApp({
      findByName: vi.fn().mockRejectedValueOnce(new Error('repository unavailable')),
    });

    const first = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(first.statusCode).toBe(202);

    await vi.waitFor(() =>
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'm1' }),
        'Background wake orchestration failed',
      ),
    );
    expect(wakeModel).not.toHaveBeenCalled();

    await new Promise((resolve) => setImmediate(resolve));

    const second = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(second.statusCode).toBe(202);
  });
});

describe('#303 wake claim loop', () => {
  /** Current value of the model-wake claim-failure counter (prom-client global registry). */
  async function claimFailures(): Promise<number> {
    const metrics = await registry.getMetricsAsJSON();
    const metric = metrics.find(
      (m) => m.name === 'sardeenz_control_plane_wake_claim_failures_total',
    );
    return metric?.values[0]?.value ?? 0;
  }

  function buildWakeApp(over: Overrides = {}) {
    return buildApp({
      getInstance: vi.fn(() => Promise.resolve(sleepingState)),
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState])),
      findByName: vi.fn(() => Promise.resolve({ name: 'm1' })),
      ...over,
    });
  }

  it('logs, counts and emits an event when a claim fails with a non-conflict error', async () => {
    const transition = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));
    const { app, deps, logError, publishClusterEvent } = buildWakeApp({ transition });
    const { wakeModel } = deps.sleepWake as unknown as { wakeModel: Mock };
    const before = await claimFailures();

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });

    // D5: the response body is unchanged — a partial (here empty) wake is honest via its count.
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      modelName: 'm1',
      state: ModelLifecycleState.STARTING,
      previousState: ModelLifecycleState.SLEEPING,
      message: 'Wake initiated for 0 instance(s)',
    });

    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'm1', instanceId: INSTANCE_ID }),
      'Wake claim failed',
    );
    expect(await claimFailures()).toBe(before + 1);
    expect(publishClusterEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: ClusterEventType.MODEL_STATE_CHANGED,
        modelName: 'm1',
        data: { instanceId: INSTANCE_ID, reason: 'wake-claim-failed' },
      }),
    );

    // The instance was never claimed, so no background wake is dispatched for it.
    await new Promise((resolve) => setImmediate(resolve));
    expect(wakeModel).not.toHaveBeenCalled();
  });

  it('skips a lost CAS quietly', async () => {
    const transition = vi.fn(() =>
      Promise.reject(
        new StateConflictError('m1', ModelLifecycleState.STARTING, 'transition to STARTING'),
      ),
    );
    const { app, logError, publishClusterEvent } = buildWakeApp({ transition });
    const before = await claimFailures();

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      modelName: 'm1',
      state: ModelLifecycleState.STARTING,
      previousState: ModelLifecycleState.SLEEPING,
      message: 'Wake initiated for 0 instance(s)',
    });
    expect(logError).not.toHaveBeenCalledWith(expect.anything(), 'Wake claim failed');
    expect(await claimFailures()).toBe(before);
    expect(publishClusterEvent).not.toHaveBeenCalled();
  });

  it('claims the remaining instances when only some lose the race', async () => {
    const second = { ...sleepingState, instanceId: 'inst-000000000002' };
    const transition = vi
      .fn()
      .mockRejectedValueOnce(
        new StateConflictError('m1', ModelLifecycleState.STARTING, 'transition to STARTING'),
      )
      .mockResolvedValue(undefined);
    const { app, deps } = buildWakeApp({
      getInstancesForModel: vi.fn(() => Promise.resolve([sleepingState, second])),
      transition,
    });
    const { wakeModel } = deps.sleepWake as unknown as { wakeModel: Mock };
    const before = await claimFailures();

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      modelName: 'm1',
      state: ModelLifecycleState.STARTING,
      previousState: ModelLifecycleState.SLEEPING,
      message: 'Wake initiated for 1 instance(s)',
    });
    // The wake runs in the detached task.
    await vi.waitFor(() => expect(wakeModel).toHaveBeenCalledOnce());
    expect(await claimFailures()).toBe(before);
  });

  it('passes the satisfied claim to wakeModel (#323)', async () => {
    const { app, deps } = buildWakeApp();
    const { wakeModel } = deps.sleepWake as unknown as { wakeModel: Mock };

    const res = await app.inject({ method: 'POST', url: '/api/v1/models/m1/wake' });
    expect(res.statusCode).toBe(202);

    await vi.waitFor(() => expect(wakeModel).toHaveBeenCalledOnce());
    // The loop above claimed SLEEPING → STARTING; an unclaimed wake would be a counted no-op.
    expect(wakeModel).toHaveBeenCalledWith('m1', INSTANCE_ID, expect.anything(), {
      claimed: true,
    });
  });
});

describe('model export / import', () => {
  const importTempDirs: string[] = [];
  async function importMakeTempDir(prefix: string): Promise<string> {
    const d = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    importTempDirs.push(d);
    return d;
  }
  afterEach(async () => {
    await Promise.all(importTempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  const MODEL_RECORD = {
    id: 'rec-1',
    name: 'meta-llama/Llama-3.1-8B-Instruct',
    runnerType: 'vllm',
    modelPath: '/weights/meta-llama',
    requiredMemory: 1024,
    deviceType: 'CUDA',
    tensorParallel: 1,
    engineConfig: { hello: 'world' },
    engineArgs: ['--max-model-len=8192'],
    runtimeModule: 'vllm-0.21',
    servedModelName: 'meta-llama/Llama-3.1-8B-Instruct',
    displayName: 'Llama 8B',
    pinned: false,
    allowCoLocation: false,
    allowUnsafeWeights: false,
    allowAutoMove: true,
    createdAt: new Date('2026-12-10T12:00:00.000Z'),
    updatedAt: new Date('2026-12-10T12:00:00.000Z'),
  };

  it('GET /api/v1/model-export returns configuration only', async () => {
    const { app } = buildApp({
      findAll: vi.fn(() => Promise.resolve([MODEL_RECORD])),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/model-export?format=json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json<{
      kind: string;
      version: number;
      exportedAt: string;
      models: Array<Record<string, unknown>>;
    }>();
    expect(doc.models[0]).toMatchObject({
      modelName: MODEL_RECORD.name,
      runnerType: MODEL_RECORD.runnerType,
      engineConfig: { hello: 'world' },
      engineArgs: ['--max-model-len=8192'],
    });
    const text = res.body;
    expect(text).not.toContain('currentMemory');
    expect(text).not.toContain('lastInferenceAt');
    expect(text).not.toContain('"state"');
    expect(text).not.toContain('createdAt');
  });

  it('export omits allowAutoMove when true and emits allowAutoMove: false when false', async () => {
    const exportDoc = async (record: typeof MODEL_RECORD) => {
      const { app } = buildApp({
        findAll: vi.fn(() => Promise.resolve([record])),
        getAllInstances: vi.fn(() => Promise.resolve([])),
      });
      const res = await app.inject({ method: 'GET', url: '/api/v1/model-export?format=json' });
      expect(res.statusCode).toBe(200);
      return res.json<{ models: Array<Record<string, unknown>> }>();
    };

    const on = await exportDoc(MODEL_RECORD);
    expect('allowAutoMove' in on.models[0]).toBe(false);
    const off = await exportDoc({ ...MODEL_RECORD, allowAutoMove: false });
    expect(off.models[0].allowAutoMove).toBe(false);
  });

  it('serves application/yaml when asked', async () => {
    const { app } = buildApp({
      findAll: vi.fn(() => Promise.resolve([MODEL_RECORD])),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/model-export?format=yaml' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/yaml/);
    expect(res.body).toContain('kind: SardeenzModelList');
  });

  it('400 on an unknown format', async () => {
    const { app } = buildApp({ findAll: vi.fn(() => Promise.resolve([])) });
    const res = await app.inject({ method: 'GET', url: '/api/v1/model-export?format=toml' });
    expect(res.statusCode).toBe(400);
  });

  it('logs a warn for an instance-only name', async () => {
    const { app, logWarn } = buildApp({
      findAll: vi.fn(() => Promise.resolve([])),
      getAllInstances: vi.fn(() =>
        Promise.resolve([
          { modelName: 'instance-only', instanceId: 'inst-1', state: 'ACTIVE' } as never,
        ]),
      ),
    });
    await app.inject({ method: 'GET', url: '/api/v1/model-export?format=json' });
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'instance-only' }),
      expect.stringContaining('no configuration row'),
    );
  });

  it('POST /api/v1/model-imports returns 400 with entry errors and writes nothing', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-400-');
    const createModel = vi.fn();
    const { app } = buildDeployApp({
      weightsDir,
      createModelRecord: createModel,
      findAll: vi.fn(() => Promise.resolve([])),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });

    const payload = {
      mode: 'MERGE',
      document: `kind: SardeenzModelList
version: 1
models:
  - modelName: bad-name
    runnerType: vllm
    modelPath: /weights/bad
    requiredMemory: 1024
    servedModelName: "bad name"
`,
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('IMPORT_DOCUMENT_INVALID');
    expect(res.json<{ details: { errors: unknown[] } }>().details.errors.length).toBeGreaterThan(0);
    expect(createModel).not.toHaveBeenCalled();
  });

  it('400 on an unparseable document', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-unparseable-');
    const { app } = buildDeployApp({
      weightsDir,
      findAll: vi.fn(() => Promise.resolve([])),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: {
        mode: 'MERGE',
        document: 'kind: [unclosed',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('IMPORT_DOCUMENT_INVALID');
    expect(res.json<{ details: { reason: string } }>().details.reason).toBe('unparseable');
  });

  it('409 with blockers', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-blocked-');
    const markerDir = join(weightsDir, 'ok-model');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const { app } = buildDeployApp({
      weightsDir,
      modelImport: {
        start: vi.fn(() => {
          throw Object.assign(new Error('blocked'), {
            statusCode: 409,
            code: 'INVALID_STATE',
            details: {
              reason: 'import-blocked',
              blockers: [
                {
                  modelName: 'a',
                  reason: 'transient-state',
                  state: 'DRAINING',
                  instanceId: 'inst-1',
                },
              ],
            },
          });
          return undefined as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: {
        mode: 'MERGE',
        onExisting: 'REPLACE',
        document: `kind: SardeenzModelList
version: 1
models:
  - modelName: a
    runnerType: vllm
    modelPath: ${markerDir}
    requiredMemory: 1024
`,
      },
    });
    expect(res.statusCode).toBe(409);
    expect(
      res.json<{ code: string; details: { reason: string; blockers: unknown[] } }>().details.reason,
    ).toBe('import-blocked');
    expect(
      res.json<{ code: string; details: { reason: string; blockers: unknown[] } }>().details
        .blockers[0],
    ).toMatchObject({ modelName: 'a' });
  });

  it('409 import-in-progress', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-in-progress-');
    const markerDir = join(weightsDir, 'ok-model-2');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const { app } = buildDeployApp({
      isLeader: true,
      weightsDir,
      modelImport: {
        start: vi.fn(() => {
          throw Object.assign(new Error('in progress'), {
            statusCode: 409,
            code: 'INVALID_STATE',
            details: { reason: 'import-in-progress', importId: 'running-1' },
          });
          return undefined as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: {
        mode: 'MERGE',
        document: `kind: SardeenzModelList
version: 1
models:
  - modelName: a
    runnerType: vllm
    modelPath: ${markerDir}
    requiredMemory: 1024
`,
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ details: { importId: string } }>().details.importId).toBe('running-1');
  });

  it('202 + plan for merge/keep, merge/replace and replace-all', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-202-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const start = vi.fn(
      (input: {
        mode: ModelImportMode;
        onExisting: ModelImportExistingPolicy;
        entries: NormalizedImportEntry[];
      }) =>
        Promise.resolve({
          importId: 'import-1',
          state: ModelImportState.RUNNING,
          mode: input.mode,
          onExisting: input.onExisting,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          operations: input.entries.map(
            (entry: NormalizedImportEntry) =>
              ({
                modelName: entry.modelName,
                action: ModelImportState.RUNNING, // placeholder; typed loosely — the route renders 202 after the call
                state: ModelImportState.RUNNING,
              }) as never,
          ),
          summary: {
            delete: { planned: 0, succeeded: 0, failed: 0 },
            create: { planned: input.entries.length, succeeded: 0, failed: 0 },
            skip: 0,
          },
        } as never),
    );

    for (const [mode, onExisting] of [
      ['MERGE', 'KEEP'],
      ['MERGE', 'REPLACE'],
      ['REPLACE_ALL', 'KEEP'],
    ] as const) {
      const { app } = buildDeployApp({
        weightsDir,
        modelImport: { start },
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/model-imports',
        payload: {
          mode,
          onExisting,
          document: `kind: SardeenzModelList
version: 1
models:
  - modelName: m1
    runnerType: vllm
    modelPath: ${markerDir}
    requiredMemory: 1024
`,
        },
      });
      expect(res.statusCode).toBe(202);
      expect(start.mock.calls.at(-1)?.[0]).toMatchObject({ mode, entries: [{ modelName: 'm1' }] });
    }
  });

  it('503 NOT_LEADER on a follower while export still 200', async () => {
    const { app } = buildDeployApp({
      isLeader: false,
      modelImport: {
        start: vi.fn(() =>
          Promise.resolve({ importId: 'x', state: ModelImportState.RUNNING }),
        ) as never,
      },
      findAll: vi.fn(() => Promise.resolve([])),
      getAllInstances: vi.fn(() => Promise.resolve([])),
    });

    const postRes = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: { mode: 'MERGE', document: 'x' },
    });
    expect(postRes.statusCode).toBe(503);
    expect(postRes.json<{ code: string }>().code).toBe('NOT_LEADER');

    const getRes = await app.inject({ method: 'GET', url: '/api/v1/model-export?format=json' });
    expect(getRes.statusCode).toBe(200);
  });

  it('GET /api/v1/model-imports/:id returns the ledger row and 404s with MODEL_IMPORT_NOT_FOUND', async () => {
    const status = {
      importId: 'id-1',
      state: ModelImportState.SUCCEEDED,
      mode: ModelImportMode.MERGE,
      onExisting: ModelImportExistingPolicy.KEEP,
      startedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      operations: [],
      summary: {
        delete: { planned: 0, succeeded: 0, failed: 0 },
        create: { planned: 0, succeeded: 0, failed: 0 },
        skip: 0,
      },
    };
    const { app } = buildApp({
      modelImport: {
        get: vi.fn((id: string) => Promise.resolve(id === 'id-1' ? status : undefined)),
      },
    });

    const ok = await app.inject({ method: 'GET', url: '/api/v1/model-imports/id-1' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ importId: string }>().importId).toBe('id-1');

    const miss = await app.inject({ method: 'GET', url: '/api/v1/model-imports/missing' });
    expect(miss.statusCode).toBe(404);
    expect(miss.json<{ code: string }>().code).toBe('MODEL_IMPORT_NOT_FOUND');
  });

  it('rejects an importId with a path separator/glob char', async () => {
    const get = vi.fn();
    const { app } = buildApp({ modelImport: { get } });
    const ids = ['bad*id', 'bad?id', 'bad[id', 'bad:id', 'bad/id', ' '];
    for (const id of ids) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/model-imports/${encodeURIComponent(id)}`,
      });
      expect(res.statusCode).toBe(400);
    }
    expect(get).not.toHaveBeenCalled();
  });

  // The route hands the real executor to `modelImport.start`; these cases drive it directly so
  // the executor's refusal classification, claim lifetime and ledger wording are covered.
  type StartInput = Parameters<RouteDeps['modelImport']['start']>[0];

  const IMPORT_STATUS = {
    importId: 'import-1',
    state: ModelImportState.RUNNING,
    mode: ModelImportMode.MERGE,
    onExisting: ModelImportExistingPolicy.KEEP,
    startedAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    operations: [],
    summary: {
      delete: { planned: 0, succeeded: 0, failed: 0 },
      create: { planned: 0, succeeded: 0, failed: 0 },
      skip: 0,
    },
  };

  function importDocFor(modelPath: string): { mode: string; document: string } {
    return {
      mode: 'MERGE',
      document: `kind: SardeenzModelList
version: 1
models:
  - modelName: m1
    runnerType: vllm
    modelPath: ${modelPath}
    requiredMemory: 1024
`,
    };
  }

  it('a row-only delete releases the claim so the same import can recreate the model', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-rowonly-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    let destroyResult: { ok: boolean; removed?: boolean } | undefined;
    let createResult: { ok: boolean; state?: string } | undefined;
    const { app } = buildDeployApp({
      weightsDir,
      findByName: vi.fn(() => Promise.resolve({ ...MODEL_RECORD, name: 'm1' })),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      modelImport: {
        start: vi.fn(async (_input: unknown, executor: ModelImportExecutor) => {
          const entry: NormalizedImportEntry = {
            modelName: 'm1',
            runnerType: 'vllm',
            modelPath: markerDir,
            requiredMemory: 1024,
            tensorParallel: 1,
            pinned: false,
            allowCoLocation: false,
            allowUnsafeWeights: false,
            allowAutoMove: true,
          };
          destroyResult = await executor.destroy('m1', 'req-1');
          createResult = await executor.create(entry, 'req-1');
          return IMPORT_STATUS as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(res.statusCode).toBe(202);
    expect(destroyResult).toEqual({ ok: true });
    // Without the claim release this is refused by `assertLaunchAllowed` (delete-in-progress).
    expect(createResult).toMatchObject({ ok: true, state: 'STOPPED' });
  });

  it('import executor create forwards allowAutoMove (#418)', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-automove-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const createModelRecord = vi.fn((params: Record<string, unknown>) =>
      Promise.resolve({ ...MODEL_RECORD, ...params }),
    );
    const { app } = buildDeployApp({
      weightsDir,
      createModelRecord,
      findByName: vi.fn(() => Promise.resolve(null)),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      place: vi.fn(() => ({ workerId: 'w1', devices: [{ deviceIndex: 0 }] })),
      modelImport: {
        start: vi.fn(async (_input: unknown, executor: ModelImportExecutor) => {
          const entry: NormalizedImportEntry = {
            modelName: 'm1',
            runnerType: 'vllm',
            modelPath: markerDir,
            requiredMemory: 1024,
            tensorParallel: 1,
            pinned: false,
            allowCoLocation: false,
            allowUnsafeWeights: false,
            allowAutoMove: false,
          };
          await executor.create(entry, 'req-1');
          return IMPORT_STATUS as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(res.statusCode).toBe(202);
    expect(createModelRecord.mock.calls[0]?.[0]).toMatchObject({ allowAutoMove: false });
  });

  it('reports a transient instance as transient-state for an import delete, with state and id', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-transient-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    let destroyResult: { ok: boolean; message?: string } | undefined;
    const { app, logWarn } = buildDeployApp({
      weightsDir,
      findByName: vi.fn(() => Promise.resolve({ ...MODEL_RECORD, name: 'm1' })),
      getInstancesForModel: vi.fn(() =>
        Promise.resolve([
          { ...ACTIVE_STATE, modelName: 'm1', state: ModelLifecycleState.DRAINING },
        ]),
      ),
      modelImport: {
        start: vi.fn(async (_input: unknown, executor: ModelImportExecutor) => {
          destroyResult = await executor.destroy('m1', 'req-1');
          return IMPORT_STATUS as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(res.statusCode).toBe(202);
    expect(destroyResult?.ok).toBe(false);
    expect(destroyResult?.message).toContain('is in DRAINING state');
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        modelName: 'm1',
        reason: 'transient-state',
        state: 'DRAINING',
        instanceId: INSTANCE_ID,
      }),
      'Model import delete refused',
    );
  });

  it('stores a generic message, never the raw error, when an import destroy fails unexpectedly', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-destroy-raw-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    let destroyResult: { ok: boolean; message?: string } | undefined;
    const { app, logError } = buildDeployApp({
      weightsDir,
      findByName: vi.fn(() => Promise.resolve({ ...MODEL_RECORD, name: 'm1' })),
      getInstancesForModel: vi.fn(() => Promise.resolve([])),
      deleteModelRecord: vi.fn(() =>
        Promise.reject(new Error('connect ECONNREFUSED 10.0.0.9:5432')),
      ),
      modelImport: {
        start: vi.fn(async (_input: unknown, executor: ModelImportExecutor) => {
          destroyResult = await executor.destroy('m1', 'req-1');
          return IMPORT_STATUS as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(res.statusCode).toBe(202);
    expect(destroyResult).toEqual({
      ok: false,
      message: 'operation failed; see control-plane logs',
    });
    expect(JSON.stringify(destroyResult)).not.toContain('10.0.0.9');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'm1' }),
      'Model import delete failed',
    );
  });

  it('stores a generic message, never the raw error, when an import row create fails unexpectedly', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-create-raw-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    let createResult: { ok: boolean; message?: string } | undefined;
    const { app, logError } = buildDeployApp({
      weightsDir,
      createModelRecord: vi.fn(() =>
        Promise.reject(new Error('connection terminated unexpectedly host=10.0.0.9')),
      ),
      modelImport: {
        start: vi.fn(async (_input: unknown, executor: ModelImportExecutor) => {
          const entry: NormalizedImportEntry = {
            modelName: 'm1',
            runnerType: 'vllm',
            modelPath: markerDir,
            requiredMemory: 1024,
            tensorParallel: 1,
            pinned: false,
            allowCoLocation: false,
            allowUnsafeWeights: false,
            allowAutoMove: true,
          };
          createResult = await executor.create(entry, 'req-1');
          return IMPORT_STATUS as never;
        }),
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(res.statusCode).toBe(202);
    expect(createResult).toEqual({
      ok: false,
      message: 'operation failed; see control-plane logs',
    });
    expect(JSON.stringify(createResult)).not.toContain('10.0.0.9');
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'm1' }),
      'Model import row create failed',
    );
  });

  it('fails the import delete and keeps the row when the runner teardown is unconfirmed', async () => {
    // Matrix row 21 through the real executor and the real service: an ordinary (non-404)
    // stopRunner failure must fail the DELETE, retain the configuration row, and fail the paired
    // CREATE without dispatching it, leaving the job PARTIAL.
    const weightsDir = await importMakeTempDir('sardeenz-import-teardown-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const fake = createFakeRedis();
    const service = new ModelImportService(
      fake.client,
      'sardeenz',
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      () => true,
      { maxModels: 50 },
      { createNotification: vi.fn(() => Promise.resolve()) },
    );
    const deleteModelRecord = vi.fn(() => Promise.resolve());
    const createModelRecord = vi.fn(() => Promise.resolve({}));
    const { app, logError } = buildApp({
      weightsDir,
      stopRunner: vi.fn(() => Promise.reject(new Error('worker exploded'))),
      findByName: vi.fn(() => Promise.resolve({ name: 'm1', runnerType: 'vllm' })),
      findAll: vi.fn(() => Promise.resolve([{ name: 'm1' }])),
      deleteModel: deleteModelRecord,
      createModelRecord,
      modelImport: { start: service.start.bind(service) },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: { ...importDocFor(markerDir), onExisting: 'REPLACE' },
    });
    expect(res.statusCode).toBe(202);
    const { importId } = res.json<{ importId: string }>();
    await service.settled(importId);

    const final = await service.get(importId);
    expect(final?.state).toBe(ModelImportState.PARTIAL);
    expect(final?.operations).toEqual([
      {
        modelName: 'm1',
        action: 'DELETE',
        state: 'FAILED',
        message: 'runner teardown could not be confirmed',
      },
      {
        modelName: 'm1',
        action: 'CREATE',
        state: 'FAILED',
        message: EXISTING_REMOVAL_FAILED,
      },
    ]);
    expect(deleteModelRecord).not.toHaveBeenCalled();
    expect(createModelRecord).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ modelName: 'm1', failures: 1, total: 1 }),
      'Some instances failed teardown during model delete',
    );
  });

  it('forwards the asserted actor to the import job (service when none is asserted)', async () => {
    const weightsDir = await importMakeTempDir('sardeenz-import-actor-');
    const markerDir = join(weightsDir, 'm1');
    await mkdir(markerDir, { recursive: true });
    await writeFile(join(markerDir, 'config.json'), '{}');

    const start = vi.fn((input: StartInput) =>
      Promise.resolve({ ...IMPORT_STATUS, mode: input.mode } as never),
    );
    const { app } = buildDeployApp({ weightsDir, modelImport: { start } });
    await app.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      headers: { 'x-sardeenz-actor': 'alice' },
      payload: importDocFor(markerDir),
    });
    expect(start.mock.calls[0]?.[0]).toMatchObject({ actor: 'alice' });

    const second = vi.fn((input: StartInput) =>
      Promise.resolve({ ...IMPORT_STATUS, mode: input.mode } as never),
    );
    const { app: app2 } = buildDeployApp({ weightsDir, modelImport: { start: second } });
    await app2.inject({
      method: 'POST',
      url: '/api/v1/model-imports',
      payload: importDocFor(markerDir),
    });
    expect(second.mock.calls[0]?.[0]).toMatchObject({ actor: 'service' });
  });
});
