// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import {
  ModelLifecycleState,
  ModelState,
  Protocol,
  RunnerProcessState,
  WorkerStatus,
} from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

import { StateRecoveryService, type StateRecoveryDeps } from '../state-recovery.js';
import { ModelLifecycleService, type InstanceState } from '../model-lifecycle.js';
import { CatalogService } from '../catalog-service.js';
import { createFakeRedis } from './fake-redis.js';
import type { InstanceRecord } from '../instance-repository.js';
import type { ModelRecord } from '../model-repository.js';
import type { WorkerRecord } from '../worker-pool.js';
import type { RunnerSummary, WorkerClient } from '../../clients/worker.js';
import type { RunnerClient } from '../../clients/runner.js';
import type { Redis } from '../../clients/redis.js';
import { registry } from '../../health/metrics.js';

const MODEL = 'model-a';
const INSTANCE = 'inst-a';
const WORKER = 'w1';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

function row(overrides: Partial<InstanceRecord> = {}): InstanceRecord {
  return {
    instanceId: INSTANCE,
    modelName: MODEL,
    workerId: WORKER,
    deviceIndices: [0, 1],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function modelRecord(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: 'rec-1',
    name: MODEL,
    runnerType: 'vllm',
    modelPath: '/weights/a',
    requiredMemory: 8_000_000_000,
    deviceType: 'CUDA',
    tensorParallel: 2,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: null,
    servedModelName: null,
    displayName: null,
    pinned: false,
    allowCoLocation: true,
    allowUnsafeWeights: false,
    allowAutoMove: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function workerRecord(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId: WORKER,
    status: WorkerStatus.ONLINE,
    capabilities: [],
    devices: [],
    lastHeartbeatAt: new Date().toISOString(),
    joinedAt: new Date().toISOString(),
    managementUrl: 'http://w1:9100',
    ...overrides,
  };
}

function runnerSummary(overrides: Partial<RunnerSummary> = {}): RunnerSummary {
  return {
    runnerId: 'runner-1',
    instanceId: INSTANCE,
    modelName: MODEL,
    state: RunnerProcessState.READY,
    host: '127.0.0.1',
    port: 8000,
    enginePort: 8001,
    ...overrides,
  };
}

interface Mocks {
  instanceRepository: { findAll: Mock };
  modelRepository: { findByName: Mock };
  lifecycle: {
    getAllInstances: Mock;
    getInstancesForModel: Mock;
    rehydrateInstance: Mock;
  };
  workerPool: { getWorker: Mock; getAllWorkers: Mock };
  routingMap: { addEndpoint: Mock; setModelState: Mock; removeModel: Mock };
  memoryBudget: { reserveCapacity: Mock };
  resolveProtocol: Mock;
  listRunners: Mock;
  getSleepStatus: Mock;
  publish: Mock;
  logger: { debug: Mock; info: Mock; warn: Mock; error: Mock };
}

function createMocks(): Mocks {
  return {
    instanceRepository: { findAll: vi.fn().mockResolvedValue([]) },
    modelRepository: { findByName: vi.fn().mockResolvedValue(modelRecord()) },
    lifecycle: {
      getAllInstances: vi.fn().mockResolvedValue([]),
      getInstancesForModel: vi.fn().mockResolvedValue([]),
      rehydrateInstance: vi.fn().mockResolvedValue(true),
    },
    workerPool: {
      getWorker: vi.fn().mockReturnValue(workerRecord()),
      getAllWorkers: vi.fn().mockReturnValue([workerRecord()]),
    },
    routingMap: {
      addEndpoint: vi.fn().mockResolvedValue(undefined),
      setModelState: vi.fn().mockResolvedValue(undefined),
      removeModel: vi.fn().mockResolvedValue(undefined),
    },
    memoryBudget: { reserveCapacity: vi.fn() },
    resolveProtocol: vi.fn().mockResolvedValue(Protocol.openai),
    listRunners: vi.fn().mockResolvedValue([runnerSummary()]),
    getSleepStatus: vi.fn().mockResolvedValue({ isSleeping: false }),
    publish: vi.fn(),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

function createService(mocks: Mocks, overrides: Partial<StateRecoveryDeps> = {}) {
  return new StateRecoveryService({
    instanceRepository:
      mocks.instanceRepository as unknown as StateRecoveryDeps['instanceRepository'],
    modelRepository: mocks.modelRepository as unknown as StateRecoveryDeps['modelRepository'],
    lifecycle: mocks.lifecycle as unknown as StateRecoveryDeps['lifecycle'],
    workerPool: mocks.workerPool as unknown as StateRecoveryDeps['workerPool'],
    routingMap: mocks.routingMap as unknown as StateRecoveryDeps['routingMap'],
    memoryBudget: mocks.memoryBudget as unknown as StateRecoveryDeps['memoryBudget'],
    resolveProtocol: mocks.resolveProtocol,
    createWorkerClient: () => ({ listRunners: mocks.listRunners }) as unknown as WorkerClient,
    createRunnerClient: () => ({ getSleepStatus: mocks.getSleepStatus }) as unknown as RunnerClient,
    events: { publish: mocks.publish },
    logger: mocks.logger,
    stalledAfterTicks: 10,
    ...overrides,
  });
}

/** Current value of one `verdict` label of the recovery counter. */
async function verdictCount(verdict: string): Promise<number> {
  const metrics = await registry.getMetricsAsJSON();
  const metric = metrics.find((m) => m.name === 'sardeenz_control_plane_recovery_verdicts_total');
  return metric?.values.find((v) => v.labels.verdict === verdict)?.value ?? 0;
}

/** Current value of the recovery stall gauge. */
async function stallGauge(): Promise<number> {
  const metric = registry.getSingleMetric('sardeenz_control_plane_recovery_stalled');
  if (!metric) throw new Error('recovery stall gauge is not registered');
  const snapshot = await metric.get();
  return snapshot.values[0]?.value ?? 0;
}

describe('StateRecoveryService — verdict taxonomy (#241)', () => {
  let mocks: Mocks;

  beforeEach(() => {
    mocks = createMocks();
  });

  it('adopts a READY runner as ACTIVE with its holds, endpoint and model-level routing state', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([
      { state: ModelLifecycleState.ACTIVE, protocol: Protocol.openai },
    ]);
    const service = createService(mocks);

    await service.run();

    const state = mocks.lifecycle.rehydrateInstance.mock.calls[0]?.[0] as InstanceState;
    expect(state).toMatchObject({
      instanceId: INSTANCE,
      modelName: MODEL,
      state: ModelLifecycleState.ACTIVE,
      protocol: Protocol.openai,
      workerId: WORKER,
      runnerId: 'runner-1',
      runnerHost: '127.0.0.1',
      runnerPort: 8000,
      runnerEnginePort: 8001,
      deviceIndices: [0, 1],
      lastInferenceAt: null,
      errorMessage: null,
    });
    expect(state.stateChangedAt).toEqual(expect.any(String));

    // requiredMemory / tensorParallel per device index, with the co-location flag.
    expect(mocks.memoryBudget.reserveCapacity).toHaveBeenCalledTimes(2);
    expect(mocks.memoryBudget.reserveCapacity).toHaveBeenCalledWith(
      WORKER,
      0,
      INSTANCE,
      4_000_000_000,
      {
        coLocated: true,
      },
    );
    expect(mocks.memoryBudget.reserveCapacity).toHaveBeenCalledWith(
      WORKER,
      1,
      INSTANCE,
      4_000_000_000,
      {
        coLocated: true,
      },
    );

    // The routing endpoint targets the engine port, and the protocol is passed explicitly.
    expect(mocks.routingMap.addEndpoint).toHaveBeenCalledWith(
      MODEL,
      { host: '127.0.0.1', port: 8001, weight: 1, healthy: true, runnerId: 'runner-1' },
      Protocol.openai,
    );
    // Model-level state goes through the service, never a direct entry write.
    expect(mocks.routingMap.setModelState).toHaveBeenCalledWith(
      MODEL,
      ModelState.ACTIVE,
      Protocol.openai,
    );
    expect(await verdictCount('adopt_ready')).toBeGreaterThanOrEqual(1);
    expect(await stallGauge()).toBe(0);
  });

  it('adopts a sleeping runner as SLEEPING without a routing endpoint', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.getSleepStatus.mockResolvedValue({ isSleeping: true });
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        state: ModelLifecycleState.SLEEPING,
        runnerHost: '127.0.0.1',
        runnerPort: 8000,
        runnerEnginePort: 8001,
      }),
    );
    // A sleeping runner must not receive traffic.
    expect(mocks.routingMap.addEndpoint).not.toHaveBeenCalled();
    // The holds are still reserved: a sleeping runner keeps its VRAM.
    expect(mocks.memoryBudget.reserveCapacity).toHaveBeenCalledTimes(2);
    expect(await verdictCount('adopt_sleeping')).toBeGreaterThanOrEqual(1);
  });

  it('classifies a row whose worker is not in the pool as worker_unreachable', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.workerPool.getAllWorkers.mockReturnValue([]);
    mocks.workerPool.getWorker.mockReturnValue(null);
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(mocks.listRunners).not.toHaveBeenCalled();
    expect(await verdictCount('worker_unreachable')).toBeGreaterThanOrEqual(1);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: INSTANCE, reason: 'worker-unreachable' }),
      expect.any(String),
    );
  });

  it('classifies a row whose registry omits its instance as runner_absent', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.listRunners.mockResolvedValue([runnerSummary({ instanceId: 'other-instance' })]);
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(await verdictCount('runner_absent')).toBeGreaterThanOrEqual(1);
  });

  it('classifies a STARTING runner as ambiguous and keeps the row', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.listRunners.mockResolvedValue([
      runnerSummary({
        state: RunnerProcessState.STARTING,
        host: undefined,
        port: undefined,
        enginePort: undefined,
      }),
    ]);
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(await verdictCount('ambiguous')).toBeGreaterThanOrEqual(1);
  });

  it('classifies a row with no placement as ambiguous (no fabricated record)', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row({ deviceIndices: null })]);
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(await verdictCount('ambiguous')).toBeGreaterThanOrEqual(1);
  });

  it('defers a model whose protocol the catalog cannot resolve, logging once per model', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row(), row({ instanceId: 'inst-b' })]);
    mocks.listRunners.mockResolvedValue([
      runnerSummary(),
      runnerSummary({ runnerId: 'runner-2', instanceId: 'inst-b' }),
    ]);
    mocks.resolveProtocol.mockResolvedValue(null);
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(await verdictCount('deferred_catalog')).toBeGreaterThanOrEqual(2);
    expect(
      mocks.logger.warn.mock.calls.filter((call) =>
        String(call[1]).includes('Deferring state recovery'),
      ),
    ).toHaveLength(1);
  });

  it('classifies a failing sleep-status probe as ambiguous', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.getSleepStatus.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(await verdictCount('ambiguous')).toBeGreaterThanOrEqual(1);
  });

  it('classifies a malformed sleep-status answer as ambiguous instead of adopting', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    // A contract-violating 200 body: the client blind-casts it, so an unknown sleep state must
    // never become evidence (a possibly-sleeping runner must not enter the routing map).
    mocks.getSleepStatus.mockResolvedValue({});
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).not.toHaveBeenCalled();
    expect(mocks.routingMap.addEndpoint).not.toHaveBeenCalled();
    expect(await verdictCount('ambiguous')).toBeGreaterThanOrEqual(1);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: INSTANCE, reason: 'ambiguous' }),
      expect.stringContaining('sleep-status answer is malformed'),
    );
  });

  it('does no routing or budget work when a record appeared concurrently (SET NX lost)', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.lifecycle.rehydrateInstance.mockResolvedValue(false);
    const service = createService(mocks);

    await service.run();

    expect(mocks.memoryBudget.reserveCapacity).not.toHaveBeenCalled();
    expect(mocks.routingMap.addEndpoint).not.toHaveBeenCalled();
    expect(mocks.routingMap.setModelState).not.toHaveBeenCalled();
    // The outcome is the same — the instance is present — so the verdict is counted.
    expect(await verdictCount('adopt_ready')).toBeGreaterThanOrEqual(1);
  });

  it('caps adoptions per tick and leaves the remainder unclassified', async () => {
    mocks.instanceRepository.findAll.mockResolvedValue(
      Array.from({ length: 51 }, (_, i) => row({ instanceId: `inst-${i}` })),
    );
    mocks.listRunners.mockResolvedValue(
      Array.from({ length: 51 }, (_, i) =>
        runnerSummary({ runnerId: `runner-${i}`, instanceId: `inst-${i}` }),
      ),
    );
    const service = createService(mocks);

    await service.run();

    expect(mocks.lifecycle.rehydrateInstance).toHaveBeenCalledTimes(50);
  });
});

describe('StateRecoveryService — stall episodes (#241)', () => {
  let mocks: Mocks;

  beforeEach(() => {
    mocks = createMocks();
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.workerPool.getAllWorkers.mockReturnValue([]);
    mocks.workerPool.getWorker.mockReturnValue(null);
  });

  it('publishes exactly one RECOVERY_STALLED event per instance per episode and drives the gauge', async () => {
    const service = createService(mocks, { stalledAfterTicks: 2 });

    await service.run(); // tick 1 — below the threshold
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(await stallGauge()).toBe(0);

    await service.run(); // tick 2 — threshold reached, one event
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'RECOVERY_STALLED',
      modelName: MODEL,
      workerId: WORKER,
      data: {
        reason: 'recovery-stalled',
        instanceIds: [INSTANCE],
        modelNames: [MODEL],
        stalledTicks: 2,
      },
    });
    expect(await stallGauge()).toBe(1);

    await service.run(); // tick 3 — same episode, no second row
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(1);

    // The worker returns: the row is adopted, the episode ends, the gauge drops.
    mocks.workerPool.getAllWorkers.mockReturnValue([workerRecord()]);
    mocks.workerPool.getWorker.mockReturnValue(workerRecord());
    await service.run();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(0);
  });

  it('ends the episode when the record is back without publishing anything new', async () => {
    const service = createService(mocks, { stalledAfterTicks: 1 });
    await service.run();
    expect(mocks.publish).toHaveBeenCalledTimes(1);

    // A record reappears (a route, another leader): the row is no longer a candidate.
    mocks.lifecycle.getAllInstances.mockResolvedValue([
      { instanceId: INSTANCE, modelName: MODEL, state: ModelLifecycleState.ACTIVE },
    ]);
    await service.run();

    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(0);
  });

  it('keeps a stalled row’s episode when the adoption budget skips it (mixed tick)', async () => {
    const STALLED = 'inst-stalled';
    const SKIPPED = 'inst-50';
    const stalledRow = row({ instanceId: STALLED, workerId: 'w-gone' });
    // Records written by the adoptions, so adopted rows stop being candidates — as in Redis.
    const written = new Set<string>();
    mocks.lifecycle.getAllInstances.mockImplementation(() =>
      Promise.resolve([...written].map((instanceId) => ({ instanceId, modelName: MODEL }))),
    );
    mocks.lifecycle.rehydrateInstance.mockImplementation((state: InstanceState) => {
      if (written.has(state.instanceId)) return Promise.resolve(false);
      written.add(state.instanceId);
      return Promise.resolve(true);
    });
    // The stalled row's worker is never in the pool; the returning worker is asked every tick.
    mocks.workerPool.getAllWorkers.mockReturnValue([workerRecord({ workerId: 'w-back' })]);
    mocks.workerPool.getWorker.mockImplementation((workerId: string) =>
      workerId === 'w-back' ? workerRecord({ workerId }) : null,
    );
    mocks.instanceRepository.findAll.mockResolvedValue([stalledRow]);
    const service = createService(mocks, { stalledAfterTicks: 2 });

    await service.run(); // tick 1 — the stalled row's episode starts
    await service.run(); // tick 2 — threshold crossed: one event, gauge 1
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(1);

    // Tick 3: 51 adoptable rows on the returning worker, the still-stalled row listed last so the
    // budget runs out before it (and the 51st adoptable row) is evaluated.
    const adoptable = Array.from({ length: 51 }, (_, i) =>
      row({ instanceId: `inst-${i}`, workerId: 'w-back' }),
    );
    mocks.instanceRepository.findAll.mockResolvedValue([...adoptable, stalledRow]);
    mocks.listRunners.mockResolvedValue(
      adoptable.map((candidate, i) =>
        runnerSummary({ runnerId: `runner-${i}`, instanceId: candidate.instanceId }),
      ),
    );
    const unreachableBefore = await verdictCount('worker_unreachable');
    await service.run();

    expect(written.size).toBe(50);
    expect(written.has(STALLED)).toBe(false);
    expect(written.has(SKIPPED)).toBe(false);
    // No verdict for the rows the budget skipped…
    expect(await verdictCount('worker_unreachable')).toBe(unreachableBefore);
    // …so the still-stalled row keeps its episode: no second event, the gauge does not drop.
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(1);

    // Tick 4: budget free again — the skipped rows are re-derived. The previously skipped
    // adoptable row is adopted; the stalled row continues its episode (counter 3) silently.
    await service.run();
    expect(written.has(SKIPPED)).toBe(true);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(1);

    // Tick 5: two more stalling ticks would re-cross the threshold with a fresh counter, so a
    // reset episode would publish a second event here.
    mocks.workerPool.getAllWorkers.mockReturnValue([]);
    mocks.workerPool.getWorker.mockReturnValue(null);
    await service.run();
    await service.run();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(await stallGauge()).toBe(1);
    // The event payload is free-form (`additionalProperties`), so narrow it before reading.
    const stalledEvents = mocks.publish.mock.calls.filter((call) => {
      const event = call[0] as ClusterEvent;
      const data: unknown = event.data;
      return (
        typeof data === 'object' &&
        data !== null &&
        'instanceIds' in data &&
        Array.isArray(data.instanceIds) &&
        data.instanceIds.includes(STALLED)
      );
    });
    expect(stalledEvents).toHaveLength(1);
  });
});

describe('StateRecoveryService — worker probe set (#241)', () => {
  it('probes the union of ledger worker ids and pool workers, once each', async () => {
    const mocks = createMocks();
    mocks.instanceRepository.findAll.mockResolvedValue([row({ workerId: 'w-row' })]);
    mocks.workerPool.getAllWorkers.mockReturnValue([workerRecord({ workerId: 'w-pool' })]);
    mocks.workerPool.getWorker.mockImplementation((workerId: string) =>
      workerId === 'w-pool' ? workerRecord({ workerId }) : null,
    );
    const service = createService(mocks);

    await service.run();

    // w-row is not in the pool (cannot be asked); w-pool is.
    expect(mocks.listRunners).toHaveBeenCalledTimes(1);
  });

  it('skips probing an OFFLINE pool worker', async () => {
    const mocks = createMocks();
    mocks.workerPool.getAllWorkers.mockReturnValue([
      workerRecord({ status: WorkerStatus.OFFLINE }),
    ]);
    mocks.workerPool.getWorker.mockReturnValue(workerRecord({ status: WorkerStatus.OFFLINE }));
    const service = createService(mocks);

    await service.run();

    expect(mocks.listRunners).not.toHaveBeenCalled();
  });

  it('logs the probe failure cause when a worker cannot answer', async () => {
    const mocks = createMocks();
    mocks.instanceRepository.findAll.mockResolvedValue([row()]);
    mocks.listRunners.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const service = createService(mocks);

    await service.run();

    // Inconclusive, never evidence — and the operator gets the cause, like every other probe.
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: WORKER, err: 'connect ECONNREFUSED' }),
      expect.stringContaining('Worker probe failed'),
    );
    expect(await verdictCount('worker_unreachable')).toBeGreaterThanOrEqual(1);
  });
});

describe('ModelLifecycleService.rehydrateInstance (#241)', () => {
  it('writes the whole record with SET NX and reports false when a record exists', async () => {
    const set = vi.fn().mockResolvedValue('OK');
    const lifecycle = new ModelLifecycleService({ set } as unknown as Redis, 'test');
    const state = {
      instanceId: INSTANCE,
      modelName: MODEL,
      state: ModelLifecycleState.ACTIVE,
      workerId: WORKER,
      runnerHost: '127.0.0.1',
      runnerPort: 8000,
      runnerId: 'runner-1',
      deviceIndices: [0],
      lastInferenceAt: null,
      stateChangedAt: new Date().toISOString(),
      errorMessage: null,
    } satisfies InstanceState;

    await expect(lifecycle.rehydrateInstance(state)).resolves.toBe(true);
    expect(set).toHaveBeenCalledWith(
      `test:models:${MODEL}:${INSTANCE}`,
      JSON.stringify(state),
      'NX',
    );

    set.mockResolvedValueOnce(null);
    await expect(lifecycle.rehydrateInstance(state)).resolves.toBe(false);
  });
});

describe('CatalogService.resolveProtocolStrict (#241)', () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  it('maps the catalog protocol family', async () => {
    const svc = new CatalogService(createFakeRedis().client, 'test', '/c.yaml', logger, {
      readFile: () =>
        Promise.resolve(`
runners:
  - id: ml-1
    title: MLServer
    description: d
    runnerType: mlserver
    version: "1"
    image: oras://x/y:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    sifName: ml
    protocol: oip
  - id: vllm-1
    title: vLLM
    description: d
    runnerType: vllm
    version: "1"
    image: oras://x/y:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
    sifName: vllm
    protocol: openai
`),
    });

    await expect(svc.resolveProtocolStrict('mlserver')).resolves.toBe(Protocol.oip);
    await expect(svc.resolveProtocolStrict('vllm')).resolves.toBe(Protocol.openai);
  });

  it('returns null for an unknown runner type instead of defaulting', async () => {
    const svc = new CatalogService(createFakeRedis().client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.resolve('runners: []\n'),
    });

    await expect(svc.resolveProtocolStrict('nope')).resolves.toBeNull();
  });

  it('returns null when the catalog cannot be loaded', async () => {
    const svc = new CatalogService(createFakeRedis().client, 'test', '/c.yaml', logger, {
      readFile: () => Promise.reject(new Error('ENOENT')),
    });

    await expect(svc.resolveProtocolStrict('vllm')).resolves.toBeNull();
    // The fail-open deploy path still answers with its pre-MLServer default.
    await expect(svc.resolveRunnerMetadata('vllm')).resolves.toEqual({ protocol: Protocol.openai });
  });
});
