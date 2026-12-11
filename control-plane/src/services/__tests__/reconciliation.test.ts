import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import {
  ClusterEventType,
  ModelLifecycleState,
  RunnerProcessState,
  WorkerStatus,
} from '@sardeenz/types';
import type { ControlPlaneComponents, RebalancingMode } from '@sardeenz/types';
import type { RebalancerTickStep } from '../rebalancer.js';
import type { RebalancingModeSource } from '../rebalancing-settings.js';

import { ReconciliationService } from '../reconciliation.js';
import type { ReconciliationConfig } from '../reconciliation.js';
import type { ModelLifecycleService, InstanceState } from '../model-lifecycle.js';
import { WorkerPoolService, type WorkerRecord } from '../worker-pool.js';
import type { MemoryBudgetService, WorkerBudget } from '../memory-budget.js';
import type { RoutingMapService } from '../routing-map.js';
import type { ModelRepository, ModelRecord } from '../model-repository.js';
import type { EvictionEngine, EvictionCandidate } from '../eviction.js';
import type { SleepWakeService } from '../sleep-wake.js';
import type { InstanceRepository, InstanceRecord } from '../instance-repository.js';
import type { NotificationService } from '../notification.js';
import { ControlPlaneError } from '../../errors.js';
import { deviceMemoryBytes, instanceStateAge, poolBytes, registry } from '../../health/metrics.js';
import { WorkerHttpError, type WorkerClient, type RunnerSummary } from '../../clients/worker.js';
import type { Redis } from '../../clients/redis.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

/**
 * Structural mirrors of `services/state-recovery.ts`'s snapshot/verdict surface (#241). Kept local
 * (not imported) so these reconciliation tests stay independent of the recovery module: the
 * constructor's last slot is a `StateRecoveryService`, and a fake only has to answer `run()`.
 */
type SnapshotEntry = { reachable: boolean; runners: RunnerSummary[] | null };
type FakeSnapshot = Map<string, SnapshotEntry>;
interface FakeStateRecovery {
  run: Mock;
}
type StateRecoverySlot = ConstructorParameters<typeof ReconciliationService>[17];

function makeModelState(overrides: Partial<InstanceState> & { modelName: string }): InstanceState {
  return {
    instanceId: `inst-${overrides.modelName}`,
    state: ModelLifecycleState.ACTIVE,
    workerId: 'w1',
    runnerHost: null,
    runnerPort: null,
    runnerId: null,
    deviceIndices: null,
    lastInferenceAt: null,
    stateChangedAt: new Date().toISOString(),
    errorMessage: null,
    ...overrides,
  };
}

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId: 'dead-worker',
    status: WorkerStatus.OFFLINE,
    capabilities: [],
    devices: [],
    lastHeartbeatAt: null,
    joinedAt: new Date().toISOString(),
    managementUrl: 'http://dead-worker:9100',
    ...overrides,
  };
}

/** A minimal WorkerInfo payload the real WorkerPoolService accepts (see worker-pool.test.ts). */
function validWorkerInfoPayload(): string {
  return JSON.stringify({
    capabilities: [
      {
        runnerType: 'vllm',
        engineName: 'vLLM',
        supportedModelTypes: ['LLM'],
        supportedDeviceTypes: ['CUDA'],
        supportedSleepLevels: ['L1_HOST_RAM'],
      },
    ],
    devices: [{ deviceIndex: 0, deviceType: 'CUDA', memoryTotalBytes: 16_000_000_000 }],
    managementUrl: 'http://w1:9100',
  });
}

/**
 * Map-backed Redis good enough for a REAL WorkerPoolService: SCAN with a single `*`, pipelines
 * carrying get/set, and del. Deliberately ignores TTLs — the #240 test deletes keys explicitly
 * rather than waiting for expiry.
 */
function makeFakeWorkerRedis(seed: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(seed));
  const matches = (pattern: string, key: string): boolean => {
    const re = new RegExp(
      '^' +
        pattern
          .split('*')
          .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*') +
        '$',
    );
    return re.test(key);
  };
  const scan = vi.fn((_cursor: string, _match: string, pattern: string) => {
    const keys = Array.from(store.keys()).filter((k) => matches(pattern, k));
    return Promise.resolve(['0', keys] as [string, string[]]);
  });
  const pipeline = vi.fn(() => {
    const ops: Array<() => [null, unknown]> = [];
    const pipe = {
      get: vi.fn((key: string) => {
        ops.push(() => [null, store.get(key) ?? null]);
        return pipe;
      }),
      set: vi.fn((...args: unknown[]) => {
        const [key, value] = args as [string, string];
        ops.push(() => {
          store.set(key, value);
          return [null, 'OK'];
        });
        return pipe;
      }),
      exec: vi.fn(() => Promise.resolve(ops.map((op) => op()))),
    };
    return pipe;
  });
  const del = vi.fn((...keys: string[]) => {
    let removed = 0;
    for (const key of keys) if (store.delete(key)) removed += 1;
    return Promise.resolve(removed);
  });
  const redis = { scan, pipeline, del } as unknown as Redis;
  return { redis, store };
}

/** Cluster events published on the fake publisher, in publish order. */
function publishedEvents(mocks: MockDeps, type: ClusterEventType): ClusterEvent[] {
  return mocks.redis.publish.mock.calls
    .map((c) => JSON.parse(c[1] as string) as ClusterEvent)
    .filter((e) => e.type === type);
}

interface MockDeps {
  instanceRepository: {
    findAll: Mock;
    delete: Mock;
  };
  lifecycle: {
    getAllInstances: Mock;
    getInstancesForModel: Mock;
    removeInstance: Mock;
    getInstance: Mock;
    transition: Mock;
    getLastInferenceTimestamps: Mock;
    pruneLegacyInstanceKeys: Mock;
  };
  workerPool: {
    discoverWorkers: Mock;
    checkHeartbeats: Mock;
    getDeadWorkers: Mock;
    getAllWorkers: Mock;
    removeWorker: Mock;
    getWorker: Mock;
    deleteWorkerState: Mock;
  };
  memoryBudget: {
    refreshAll: Mock;
    getAllBudgets: Mock;
    clearWorkerReservations: Mock;
    releaseInstanceReservations: Mock;
    getReservationHolders: Mock;
    publishHolds: Mock;
  };
  routingMap: {
    removeModel: Mock;
    removeEndpoint: Mock;
    setModelState: Mock;
  };
  leaderElection: {
    isLeader: boolean;
  };
  logger: {
    debug: Mock;
    info: Mock;
    warn: Mock;
    error: Mock;
  };
  redis: {
    publish: Mock;
  };
  modelRepository: {
    findAll: Mock;
    findByName: Mock;
  };
  workerClient: {
    stopRunner: Mock;
    getRunner: Mock;
    getRunnerByInstance: Mock;
    listRunners: Mock;
  };
  // Phase 5 (#277) pool-pressure collaborators (opt-in via createService options).
  eviction: {
    selectVictims: Mock;
    recordEviction: Mock;
    startTimer: Mock;
  };
  sleepWake: {
    stopModel: Mock;
  };
  notifications: {
    createNotification: Mock;
  };
  // #406-pattern import ledger: opt-in via createService({ withModelImport: true }).
  modelImport: {
    syncLeadership: Mock;
  };
}

function makeModelRecord(overrides: Partial<ModelRecord> & { name: string }): ModelRecord {
  return {
    id: `rec-${overrides.name}`,
    runnerType: 'vllm',
    modelPath: '/weights/x',
    requiredMemory: null,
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

const DEFAULT_CONFIG: ReconciliationConfig = {
  reconciliationIntervalSecs: 30,
  deployTimeoutSecs: 600,
  sleepTimeoutSecs: 300,
  missingRunnerProbeGraceSecs: 600,
  // Pool pressure off by default in the shared config; the #277 describe block overrides
  // via its own config object.
  poolPressureEnabled: false,
  poolPressureThresholdPercent: 90,
  poolPressureReleaseTargetPercent: 75,
  poolPressureDebounceTicks: 3,
  evictionMaxPerCycle: 3,
  workerVanishedAfterTicks: 3,
};

const KEY_PREFIX = 'sardeenz';

function createMocks(): MockDeps {
  return {
    // Phase 5 (#277): row-delete spy; only wired into the service when a test opts in via
    // withInstanceRepository (see createService). findAll backs reconcileInstanceTable
    // (empty table by default).
    instanceRepository: {
      findAll: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    lifecycle: {
      getAllInstances: vi.fn().mockResolvedValue([]),
      // refreshModelRoutingState (called by handleDeadWorkers/recoverStuckInstances after
      // removing the affected instance's endpoint) resolves the model-level routing aggregate
      // from this. Default: no other instances remain, so it drives routingMap.removeModel —
      // matching the pre-#120 single-instance-per-model behavior these tests assert on.
      getInstancesForModel: vi.fn().mockResolvedValue([]),
      removeInstance: vi.fn().mockResolvedValue(undefined),
      // Default "instance readable" — the #277 per-victim state re-read succeeds unless a
      // test simulates a concurrent-action collision with null.
      getInstance: vi.fn().mockResolvedValue(null),
      transition: vi.fn().mockResolvedValue({}),
      // Empty LRU map by default — the #277 wave enriches candidates from this.
      getLastInferenceTimestamps: vi.fn().mockResolvedValue(new Map()),
      pruneLegacyInstanceKeys: vi.fn().mockResolvedValue([]),
    },
    workerPool: {
      discoverWorkers: vi.fn().mockResolvedValue(undefined),
      checkHeartbeats: vi.fn().mockResolvedValue(undefined),
      getDeadWorkers: vi.fn().mockReturnValue([]),
      getAllWorkers: vi.fn().mockReturnValue([]),
      removeWorker: vi.fn(),
      // Defaults to "no worker" — matches the pre-#157-round-3 orphan-reap tests, none of which
      // set a runnerId on their fixtures (see makeModelState's default `runnerId: null` below),
      // so the new reap-attempt branch never engages unless a test opts in explicitly.
      getWorker: vi.fn().mockReturnValue(null),
      // #240: the reap deletes the worker's Redis keys; default "success" so existing dead-worker
      // tests exercise the normal path, and the #240 DEL-failure test overrides with a rejection.
      deleteWorkerState: vi.fn().mockResolvedValue(undefined),
    },
    memoryBudget: {
      refreshAll: vi.fn().mockResolvedValue(undefined),
      getAllBudgets: vi.fn().mockReturnValue([]),
      clearWorkerReservations: vi.fn(),
      releaseInstanceReservations: vi.fn(),
      // Empty hold ledger by default — the #277 group builder calls this per device; only a
      // hold-membership test overrides it.
      getReservationHolders: vi.fn().mockReturnValue(new Map()),
      // #405: the tick publishes the shared hold projection at its start and after the budget
      // refresh; no test asserts the write itself through this mock.
      publishHolds: vi.fn().mockResolvedValue(undefined),
    },
    routingMap: {
      removeModel: vi.fn().mockResolvedValue(undefined),
      removeEndpoint: vi.fn().mockResolvedValue(undefined),
      setModelState: vi.fn().mockResolvedValue(undefined),
    },
    leaderElection: {
      isLeader: true,
    },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    redis: {
      publish: vi.fn().mockResolvedValue(1),
    },
    modelRepository: {
      findAll: vi.fn().mockResolvedValue([]),
      // Defaults to "no row" so existing reap-path tests (which only set up findAll) still reap;
      // tests exercising the race set this explicitly.
      findByName: vi.fn().mockResolvedValue(null),
    },
    workerClient: {
      stopRunner: vi.fn().mockResolvedValue(undefined),
      // Default "runner present" — the missing-runner step is a no-op for existing tests that
      // never wire createWorkerClient, and safe for the new tests that don't set it explicitly.
      getRunner: vi.fn().mockResolvedValue(true),
      getRunnerByInstance: vi.fn().mockResolvedValue({ status: 'absent' }),
      // Default "hosts nothing" — the reverse sweep (#286) short-circuits on an empty registry, so
      // every test that does not populate it stays unaffected.
      listRunners: vi.fn().mockResolvedValue([]),
    },
    // Phase 5 (#277): pool-pressure collaborators. selectVictims defaults to "no victims";
    // individual tests override. recordEviction is a plain spy (the engine would also run its
    // breaker, but the service never reads engine internals). startTimer backs the wave's
    // evictionDuration instrumentation (returns a no-op stop function).
    eviction: {
      selectVictims: vi.fn().mockReturnValue([] as EvictionCandidate[]),
      recordEviction: vi.fn(),
      startTimer: vi.fn(() => () => {}),
    },
    sleepWake: {
      stopModel: vi.fn().mockResolvedValue(undefined),
    },
    notifications: {
      createNotification: vi.fn().mockResolvedValue({ id: 'n1' }),
    },
    modelImport: {
      syncLeadership: vi.fn().mockResolvedValue(undefined),
    },
  };
}

function createService(
  mocks: MockDeps,
  options: {
    withModelRepository?: boolean;
    withWorkerClient?: boolean;
    withNotifications?: boolean;
    withEviction?: boolean;
    withInstanceRepository?: boolean;
    config?: ReconciliationConfig;
    workerPool?: WorkerPoolService;
    /** #241: the tick's recovery step. Unwired (undefined) = the pre-#241 posture, where the
     * instance-table step has no evidence and must prune nothing. */
    stateRecovery?: FakeStateRecovery;
    /** Model import ledger sync: opt-in so pre-existing harnesses stay unaffected. */
    withModelImport?: boolean;
    /** #417: the effective-mode source for the gauge step. Unwired (undefined) by default. */
    rebalancingSettings?: RebalancingModeSource;
    /** #421: the leader-only rebalancer step. Unwired (undefined) by default. */
    rebalancer?: RebalancerTickStep;
  } = {},
): ReconciliationService {
  return new ReconciliationService(
    mocks.lifecycle as unknown as ModelLifecycleService,
    options.workerPool ?? (mocks.workerPool as unknown as WorkerPoolService),
    mocks.memoryBudget as unknown as MemoryBudgetService,
    mocks.routingMap as unknown as RoutingMapService,
    mocks.leaderElection,
    options.config ?? DEFAULT_CONFIG,
    mocks.logger,
    mocks.redis as unknown as Redis,
    KEY_PREFIX,
    // Notifications slot: undefined by default; the #277 observability tests opt in.
    options.withNotifications
      ? ({
          createNotification: mocks.notifications.createNotification,
        } as unknown as NotificationService)
      : undefined,
    // instanceRepository slot: left undefined by default so the many pre-existing tests in
    // this file aren't affected; the #277 row-delete coverage opts in.
    options.withInstanceRepository
      ? ({
          findAll: mocks.instanceRepository.findAll,
          delete: mocks.instanceRepository.delete,
        } as unknown as InstanceRepository)
      : undefined,
    // Left undefined by default so pre-existing tests that populate getAllInstances without
    // modelRepository aren't affected by the orphan-reap step; only its describe opts in.
    options.withModelRepository ? (mocks.modelRepository as unknown as ModelRepository) : undefined,
    // Same rationale — only the round-3 reap-attempt tests opt in.
    options.withWorkerClient ? () => mocks.workerClient as unknown as WorkerClient : undefined,
    // moveOrchestration / startupLogCapture slots: nothing in this file exercises them.
    undefined,
    undefined,
    // Phase 5 (#277): only the pool-pressure tests wire the engine/sleep-wake collaborators.
    options.withEviction ? (mocks.eviction as unknown as EvictionEngine) : undefined,
    options.withEviction ? (mocks.sleepWake as unknown as SleepWakeService) : undefined,
    // #241: the recovery step runs between reconcileMissingRunners and reconcileInstanceTable and
    // hands the tick its evidence snapshot.
    options.stateRecovery as unknown as StateRecoverySlot,
    // weightsPlacement slot: not exercised in this file.
    undefined,
    options.withModelImport
      ? {
          syncLeadership: mocks.modelImport.syncLeadership,
        }
      : undefined,
    // moveInitiation slot (#416): not exercised in this file.
    undefined,
    options.rebalancingSettings,
    options.rebalancer,
  );
}

describe('ReconciliationService', () => {
  let mocks: MockDeps;
  let service: ReconciliationService;

  /** Current value of one `action` label of the #286/#328 reconciliation counter. */
  async function unclaimedCount(
    action: 'reaped' | 'refused_row_guard' | 'refused_runner_sweep',
  ): Promise<number> {
    const metrics = await registry.getMetricsAsJSON();
    const metric = metrics.find(
      (m) => m.name === 'sardeenz_control_plane_reconciliation_unclaimed_runners_total',
    );
    const sample = metric?.values.find((v) => v.labels.action === action);
    return sample?.value ?? 0;
  }

  /** RUNNER_ORPHANED events published on the fake publisher, in publish order. */
  function publishedOrphanEvents(): ClusterEvent[] {
    return (mocks.redis.publish.mock.calls as unknown as [string, string][])
      .map(([, payload]) => JSON.parse(payload) as ClusterEvent)
      .filter((event) => event.type === ClusterEventType.RUNNER_ORPHANED);
  }

  beforeEach(() => {
    mocks = createMocks();
    service = createService(mocks);
  });

  describe('tick — rebalance mode gauge (#417)', () => {
    async function gauge(): Promise<Record<string, number>> {
      const metrics = await registry.getMetricsAsJSON();
      const metric = metrics.find((m) => m.name === 'sardeenz_control_plane_rebalance_mode');
      const out: Record<string, number> = {};
      for (const v of metric?.values ?? []) out[String(v.labels['mode'])] = v.value;
      return out;
    }

    function source(mode: RebalancingMode | Error): {
      source: RebalancingModeSource;
      getEffectiveMode: Mock;
    } {
      const getEffectiveMode = vi.fn(() =>
        mode instanceof Error ? Promise.reject(mode) : Promise.resolve(mode),
      );
      return { source: { getEffectiveMode }, getEffectiveMode };
    }

    it('sets the gauge from the mode read on a leader tick', async () => {
      const { source: modes } = source('advisory' as RebalancingMode);
      mocks.leaderElection.isLeader = true;
      await createService(mocks, { rebalancingSettings: modes }).tick();
      expect(await gauge()).toEqual({ off: 0, advisory: 1, automatic: 0 });
    });

    it('sets the gauge on a follower tick too', async () => {
      const { source: modes } = source('automatic' as RebalancingMode);
      mocks.leaderElection.isLeader = false;
      await createService(mocks, { rebalancingSettings: modes }).tick();
      expect(await gauge()).toEqual({ off: 0, advisory: 0, automatic: 1 });
    });

    it('reflects a mode change on the next tick (nothing cached)', async () => {
      const { source: modes, getEffectiveMode } = source('advisory' as RebalancingMode);
      const svc = createService(mocks, { rebalancingSettings: modes });
      await svc.tick();
      expect((await gauge())['advisory']).toBe(1);
      getEffectiveMode.mockResolvedValue('off');
      await svc.tick();
      expect(await gauge()).toEqual({ off: 1, advisory: 0, automatic: 0 });
      expect(getEffectiveMode).toHaveBeenCalledTimes(2);
    });

    it('isolates a failing mode read', async () => {
      const { source: modes } = source(new Error('boom'));
      await expect(
        createService(mocks, { rebalancingSettings: modes }).tick(),
      ).resolves.toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'refreshRebalanceMode' }),
        'Reconciliation step failed',
      );
    });

    it('records off on the gauge when the mode read rejects', async () => {
      const { source: good } = source('automatic' as RebalancingMode);
      const { source: bad } = source(new Error('boom'));
      await createService(mocks, { rebalancingSettings: good }).tick();
      expect((await gauge())['automatic']).toBe(1);
      await createService(mocks, { rebalancingSettings: bad }).tick();
      expect(await gauge()).toEqual({ off: 1, advisory: 0, automatic: 0 });
    });

    it('leaves the tick unaffected when unwired', async () => {
      await expect(service.tick()).resolves.toBeUndefined();
      expect(mocks.logger.error).not.toHaveBeenCalled();
    });
  });

  describe('tick — rebalancer step (#421)', () => {
    function step() {
      const evaluate = vi.fn(() => Promise.resolve());
      const resetForLeadershipChange = vi.fn();
      return { evaluate, resetForLeadershipChange } satisfies RebalancerTickStep;
    }
    const modes = (mode: RebalancingMode | Error): RebalancingModeSource => ({
      getEffectiveMode: vi.fn(() =>
        mode instanceof Error ? Promise.reject(mode) : Promise.resolve(mode),
      ),
    });

    it('a leader tick calls evaluate once with the mode read this tick', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = true;
      await createService(mocks, {
        rebalancer,
        rebalancingSettings: modes('automatic' as RebalancingMode),
      }).tick();
      expect(rebalancer.evaluate).toHaveBeenCalledTimes(1);
      expect(rebalancer.evaluate).toHaveBeenCalledWith('automatic');
    });

    it('a failed mode read evaluates as frozen (not off: nothing is expired, O27)', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = true;
      await createService(mocks, {
        rebalancer,
        rebalancingSettings: modes(new Error('db')),
      }).tick();
      expect(rebalancer.evaluate).toHaveBeenCalledWith('frozen');
    });

    it('unwired settings evaluate as off', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = true;
      await createService(mocks, { rebalancer }).tick();
      expect(rebalancer.evaluate).toHaveBeenCalledWith('off');
    });

    it('runs after publishMemoryHolds and before evaluatePoolPressure', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = true;
      const svc = createService(mocks, { rebalancer });
      const pool = vi
        .spyOn(svc as unknown as { evaluatePoolPressure(): Promise<void> }, 'evaluatePoolPressure')
        .mockResolvedValue(undefined);
      await svc.tick();
      const holds = mocks.memoryBudget.publishHolds.mock.invocationCallOrder;
      const lastHolds = holds[holds.length - 1];
      const evalOrder = rebalancer.evaluate.mock.invocationCallOrder[0];
      expect(evalOrder).toBeGreaterThan(lastHolds);
      expect(evalOrder).toBeLessThan(pool.mock.invocationCallOrder[0]);
    });

    it('a follower tick resets and never evaluates', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = false;
      await createService(mocks, { rebalancer }).tick();
      expect(rebalancer.resetForLeadershipChange).toHaveBeenCalledTimes(1);
      expect(rebalancer.evaluate).not.toHaveBeenCalled();
    });

    it('a promotion tick resets before evaluating', async () => {
      const rebalancer = step();
      mocks.leaderElection.isLeader = true;
      await createService(mocks, { rebalancer }).tick();
      expect(rebalancer.resetForLeadershipChange).toHaveBeenCalledTimes(1);
      expect(rebalancer.resetForLeadershipChange.mock.invocationCallOrder[0]).toBeLessThan(
        rebalancer.evaluate.mock.invocationCallOrder[0],
      );
    });

    it('a throwing evaluate is isolated and later steps still run', async () => {
      const rebalancer = step();
      rebalancer.evaluate.mockRejectedValue(new Error('ledger down'));
      mocks.leaderElection.isLeader = true;
      const svc = createService(mocks, { rebalancer });
      const pool = vi
        .spyOn(svc as unknown as { evaluatePoolPressure(): Promise<void> }, 'evaluatePoolPressure')
        .mockResolvedValue(undefined);
      await expect(svc.tick()).resolves.toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'evaluateRebalancing' }),
        'Reconciliation step failed',
      );
      expect(pool).toHaveBeenCalled();
    });

    it('an unwired rebalancer leaves the tick unaffected', async () => {
      mocks.leaderElection.isLeader = true;
      await expect(service.tick()).resolves.toBeUndefined();
      expect(mocks.logger.error).not.toHaveBeenCalled();
    });
  });

  describe('tick — leader guard', () => {
    it('refreshes the read models when not leader', async () => {
      mocks.leaderElection.isLeader = false;

      await service.tick();

      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();
      expect(mocks.workerPool.checkHeartbeats).toHaveBeenCalledOnce();
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
    });

    it('calls modelImport.syncLeadership every tick for leader and follower', async () => {
      const svc = createService(mocks, { withModelImport: true });
      mocks.leaderElection.isLeader = true;
      await svc.tick();
      expect(mocks.modelImport.syncLeadership).toHaveBeenCalledWith(true);

      mocks.leaderElection.isLeader = false;
      await svc.tick();
      expect(mocks.modelImport.syncLeadership).toHaveBeenLastCalledWith(false);
    });

    it('isolates a throwing import sync step', async () => {
      mocks.modelImport.syncLeadership.mockRejectedValueOnce(new Error('redis down'));
      const svc = createService(mocks, { withModelImport: true });

      await expect(svc.tick()).resolves.toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'syncModelImportLeadership' }),
        'Reconciliation step failed',
      );
    });

    it('runs no leader-only step when not leader', async () => {
      mocks.leaderElection.isLeader = false;

      await service.tick();

      expect(mocks.lifecycle.getAllInstances).not.toHaveBeenCalled();
      expect(mocks.redis.publish).not.toHaveBeenCalled();
      expect(mocks.workerPool.deleteWorkerState).not.toHaveBeenCalled();
      expect(mocks.workerClient.listRunners).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(mocks.logger.info).not.toHaveBeenCalledWith(
        {},
        'Leader promotion detected — running full state rebuild',
      );
    });

    it('does not publish WORKER_JOINED when a follower discovers a new worker', async () => {
      mocks.leaderElection.isLeader = false;
      mocks.workerPool.getAllWorkers.mockReturnValue([
        makeWorker({ workerId: 'new-w1', status: WorkerStatus.ONLINE }),
      ]);

      await service.tick();

      const joinCalls = (mocks.redis.publish.mock.calls as unknown as [string, string][]).filter(
        ([, payload]) => payload.includes(ClusterEventType.WORKER_JOINED),
      );
      expect(joinCalls).toHaveLength(0);
    });

    it('does not re-announce a worker discovered before promotion', async () => {
      // Follower tick first: discovery populates the read model with the worker.
      const worker = makeWorker({ workerId: 'carried-w1', status: WorkerStatus.ONLINE });
      const pool: WorkerRecord[] = [];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.discoverWorkers.mockImplementation(() => {
        pool.length = 0;
        pool.push(worker);
      });
      mocks.leaderElection.isLeader = false;
      await service.tick();

      // Promotion: the worker is already in the pool, so the first leader tick is silent about it.
      mocks.leaderElection.isLeader = true;
      await service.tick();

      const joinCalls = (mocks.redis.publish.mock.calls as unknown as [string, string][]).filter(
        ([, payload]) => payload.includes(ClusterEventType.WORKER_JOINED),
      );
      expect(joinCalls).toHaveLength(0);
    });

    it('prunes dead workers from the read model without leader effects', async () => {
      mocks.leaderElection.isLeader = false;
      const live = makeWorker({ workerId: 'live-w1', status: WorkerStatus.ONLINE });
      const dead = makeWorker({ workerId: 'dead-w1', status: WorkerStatus.OFFLINE });
      let pool: WorkerRecord[] = [live, dead];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.getDeadWorkers.mockReturnValue([dead]);
      mocks.workerPool.removeWorker.mockImplementation((id: string) => {
        pool = pool.filter((w) => w.workerId !== id);
      });

      await service.tick();

      expect(mocks.workerPool.removeWorker).toHaveBeenCalledOnce();
      expect(mocks.workerPool.removeWorker).toHaveBeenCalledWith('dead-w1');
      // The refresh is restricted to the pool the replica still lists: a
      // `workers:<id>:memory` key that outlives the worker's pool record must not re-add the
      // budget or reach the snapshot.
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      const restricted = mocks.memoryBudget.refreshAll.mock.calls[0][0] as ReadonlySet<string>;
      expect(restricted).toBeInstanceOf(Set);
      expect([...restricted]).toEqual(['live-w1']);
      // …and the prune precedes the refresh it feeds.
      expect(mocks.memoryBudget.refreshAll.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.workerPool.getDeadWorkers.mock.invocationCallOrder[0],
      );
      expect(mocks.redis.publish).not.toHaveBeenCalled();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.workerPool.deleteWorkerState).not.toHaveBeenCalled();
    });

    it('restricts each tick to the current pool, so a lingering memory key cannot resurrect a pruned worker', async () => {
      mocks.leaderElection.isLeader = false;
      const live = makeWorker({ workerId: 'live-w1', status: WorkerStatus.ONLINE });
      const dead = makeWorker({ workerId: 'dead-w1', status: WorkerStatus.OFFLINE });
      let pool: WorkerRecord[] = [live, dead];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.getDeadWorkers.mockReturnValue([dead]);
      mocks.workerPool.removeWorker.mockImplementation((id: string) => {
        pool = pool.filter((w) => w.workerId !== id);
      });

      await service.tick();
      expect(mocks.workerPool.removeWorker).toHaveBeenCalledWith('dead-w1');
      expect([...(mocks.memoryBudget.refreshAll.mock.calls[0][0] as ReadonlySet<string>)]).toEqual([
        'live-w1',
      ]);

      // Next tick: the dead worker's `info` key has expired, so discovery adds nothing and
      // `getDeadWorkers` has no pool record to prune — only its `memory` key still lingers.
      mocks.workerPool.getDeadWorkers.mockReturnValue([]);
      await service.tick();

      // The restriction, not the prune, is what keeps the dead worker's budget absent.
      expect(mocks.workerPool.removeWorker).toHaveBeenCalledTimes(1);
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledTimes(2);
      const restricted = mocks.memoryBudget.refreshAll.mock.calls[1][0] as ReadonlySet<string>;
      expect(restricted).toBeInstanceOf(Set);
      expect([...restricted]).toEqual(['live-w1']);
    });

    it('restricts the refresh to an empty set when the follower lists no workers', async () => {
      mocks.leaderElection.isLeader = false;

      await service.tick();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      const restricted = mocks.memoryBudget.refreshAll.mock.calls[0][0] as ReadonlySet<string>;
      expect(restricted.size).toBe(0);
    });

    it('isolates a failing refresh and resets the running guard', async () => {
      mocks.leaderElection.isLeader = false;
      mocks.memoryBudget.refreshAll.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.tick()).resolves.toBeUndefined();

      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'refreshMemoryBudgets' }),
        'Reconciliation step failed',
      );

      await service.tick();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledTimes(2);
    });

    it('runs all steps when leader', async () => {
      await service.tick();

      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();
      expect(mocks.workerPool.checkHeartbeats).toHaveBeenCalledOnce();
      expect(mocks.workerPool.getDeadWorkers).toHaveBeenCalledOnce();
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      // The leader refreshes every reporting worker — no restriction argument.
      expect(mocks.memoryBudget.refreshAll.mock.calls[0]).toEqual([]);
      expect(mocks.lifecycle.getAllInstances).toHaveBeenCalled();
    });
  });

  describe('tick — hold projection publishing (#405)', () => {
    it('publishes before the read-model refresh on a leader tick', async () => {
      await service.tick();

      expect(mocks.memoryBudget.publishHolds).toHaveBeenCalled();
      expect(mocks.memoryBudget.publishHolds.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.memoryBudget.refreshAll.mock.invocationCallOrder[0],
      );
    });

    it('publishes again after the budget refresh', async () => {
      await service.tick();

      expect(mocks.memoryBudget.publishHolds).toHaveBeenCalledTimes(2);
      expect(mocks.memoryBudget.publishHolds.mock.invocationCallOrder[1]).toBeGreaterThan(
        mocks.memoryBudget.refreshAll.mock.invocationCallOrder[0],
      );
    });

    it('never publishes on a follower tick', async () => {
      mocks.leaderElection.isLeader = false;

      await service.tick();

      expect(mocks.memoryBudget.publishHolds).not.toHaveBeenCalled();
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
    });

    it('isolates a failing publish', async () => {
      mocks.memoryBudget.publishHolds.mockRejectedValue(new Error('redis down'));

      await expect(service.tick()).resolves.toBeUndefined();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'publishMemoryHolds' }),
        'Reconciliation step failed',
      );
    });
  });

  describe('tick — leader promotion', () => {
    it('logs on first tick after becoming leader', async () => {
      await service.tick();

      expect(mocks.logger.info).toHaveBeenCalledWith(
        {},
        'Leader promotion detected — running full state rebuild',
      );
    });

    it('does not log promotion on subsequent ticks', async () => {
      await service.tick();
      mocks.logger.info.mockClear();

      await service.tick();

      expect(mocks.logger.info).not.toHaveBeenCalledWith(
        {},
        'Leader promotion detected — running full state rebuild',
      );
    });

    it('re-detects promotion after losing and regaining leadership', async () => {
      await service.tick();
      mocks.logger.info.mockClear();

      mocks.leaderElection.isLeader = false;
      await service.tick();

      mocks.leaderElection.isLeader = true;
      await service.tick();

      expect(mocks.logger.info).toHaveBeenCalledWith(
        {},
        'Leader promotion detected — running full state rebuild',
      );
    });
  });

  describe('tick — dead worker handling', () => {
    it('transitions models on dead workers to ERROR', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'model-a',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'model-a',
        'inst-model-a',
        ModelLifecycleState.ERROR,
        { errorMessage: 'Worker w1 is dead' },
      );
    });

    it('removes routing for dead worker models', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'model-a',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);

      await service.tick();

      expect(mocks.routingMap.removeModel).toHaveBeenCalledWith('model-a');
    });

    it('removes dead workers from the pool', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);

      await service.tick();

      expect(mocks.workerPool.removeWorker).toHaveBeenCalledWith('w1');
    });

    it('clears VRAM reservations for dead workers so their capacity is not leaked (#87)', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);

      await service.tick();

      expect(mocks.memoryBudget.clearWorkerReservations).toHaveBeenCalledWith('w1');
    });

    it('keeps the Postgres ledger row when a worker is presumed dead (#241)', async () => {
      // Row lifetime has one owner (the evidence-based prune in reconcileInstanceTable): a worker
      // that is merely late must not cost the only durable record of a runner still holding VRAM.
      const service = createService(mocks, { withInstanceRepository: true });
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'model-a',
          instanceId: 'inst-model-a',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);

      await service.tick();

      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      // Everything else about the dead-worker path is unchanged.
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'model-a',
        'inst-model-a',
        'worker-unreachable',
      );
      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith('inst-model-a');
    });

    it('skips models in STOPPED or ERROR state on dead workers', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stopped-model',
          workerId: 'w1',
          state: ModelLifecycleState.STOPPED,
        }),
        makeModelState({
          modelName: 'errored-model',
          workerId: 'w1',
          state: ModelLifecycleState.ERROR,
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    });

    it('continues processing if one model transition fails', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'model-a',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
        makeModelState({
          modelName: 'model-b',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);
      mocks.lifecycle.transition
        .mockRejectedValueOnce(new Error('transition failed'))
        .mockResolvedValueOnce({});

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(2);
      expect(mocks.routingMap.removeModel).toHaveBeenCalledWith('model-b');
    });
  });

  describe('tick — dead worker Redis key cleanup (#240)', () => {
    const INFO_KEY = 'sardeenz:workers:w1:info';
    const HEARTBEAT_KEY = 'sardeenz:workers:w1:heartbeat';
    const MEMORY_KEY = 'sardeenz:workers:w1:memory';

    it('publishes exactly one WORKER_LEFT and never re-joins a worker whose heartbeat expired but whose info key remains (#240)', async () => {
      const { redis: workerRedis, store } = makeFakeWorkerRedis({
        [INFO_KEY]: validWorkerInfoPayload(),
        [HEARTBEAT_KEY]: new Date().toISOString(),
        [MEMORY_KEY]: JSON.stringify({ devices: [], reportedAt: new Date().toISOString() }),
      });
      const pool = new WorkerPoolService(workerRedis, KEY_PREFIX, 300);
      service = createService(mocks, { workerPool: pool, withNotifications: true });

      // Tick 1: a genuine first sighting — exactly one JOINED, no LEFT, worker ONLINE.
      await service.tick();
      expect(pool.getWorker('w1')?.status).toBe(WorkerStatus.ONLINE);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_JOINED)).toHaveLength(1);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);

      // The crash: heartbeat gone, info + memory remain (exactly what an ungracefully killed
      // worker leaves behind).
      store.delete(HEARTBEAT_KEY);

      // Tick 2: reaped once, its Redis state deleted, no re-join.
      await service.tick();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_JOINED)).toHaveLength(1);
      expect(pool.getWorker('w1')).toBeNull();
      expect(pool.getDeadWorkers()).toEqual([]);
      expect(store.has(INFO_KEY)).toBe(false);
      expect(store.has(HEARTBEAT_KEY)).toBe(false);
      expect(store.has(MEMORY_KEY)).toBe(false);

      // Tick 3: nothing left to discover or reap — no cluster event of any kind.
      const publishCallsAfterTick2 = mocks.redis.publish.mock.calls.length;
      await service.tick();
      expect(mocks.redis.publish.mock.calls.length).toBe(publishCallsAfterTick2);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_JOINED)).toHaveLength(1);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);

      // Notifications: one legitimate "joined" (tick 1) and one "lost" (tick 2) — never a pair
      // per tick.
      const titles = mocks.notifications.createNotification.mock.calls.map(
        (c) => (c[0] as { title: string }).title,
      );
      expect(titles.filter((t) => t === 'Worker joined')).toHaveLength(1);
      expect(titles.filter((t) => t === 'Worker lost')).toHaveLength(1);
    });

    it('still reaps and publishes WORKER_LEFT when the Redis delete fails (#240)', async () => {
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      mocks.workerPool.deleteWorkerState.mockRejectedValue(new Error('redis down'));

      await expect(service.tick()).resolves.toBeUndefined();

      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      expect(mocks.workerPool.deleteWorkerState).toHaveBeenCalledWith('w1');
      expect(mocks.workerPool.removeWorker).toHaveBeenCalledWith('w1');
      expect(mocks.memoryBudget.clearWorkerReservations).toHaveBeenCalledWith('w1');
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'w1', err: 'redis down' }),
        'Failed to delete dead worker Redis state — the next reconciliation tick retries the deletion',
      );
      // Ordering: WORKER_LEFT publish → deleteWorkerState → removeWorker.
      const leftPublishOrder = mocks.redis.publish.mock.calls.findIndex((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_LEFT),
      );
      expect(leftPublishOrder).toBeGreaterThanOrEqual(0);
      expect(mocks.redis.publish.mock.invocationCallOrder[leftPublishOrder]).toBeLessThan(
        mocks.workerPool.deleteWorkerState.mock.invocationCallOrder[0],
      );
      expect(mocks.workerPool.deleteWorkerState.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.workerPool.removeWorker.mock.invocationCallOrder[0],
      );
    });
  });

  describe('tick — vanished worker reaping (#403)', () => {
    /** A completed (proving) scan that lists no workers. */
    function provingScan(workerIds: string[] = []) {
      return { ok: true, workerIds };
    }

    /** How many "Worker lost" notifications the tick recorded. */
    function lostWorkerNotifications(): number {
      return mocks.notifications.createNotification.mock.calls.filter((call) => {
        const payload: unknown = call[0];
        return (
          typeof payload === 'object' &&
          payload !== null &&
          'title' in payload &&
          payload.title === 'Worker lost'
        );
      }).length;
    }

    it('reaps the instances of a worker absent from both pool and scan only after N ticks', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          state: ModelLifecycleState.ACTIVE,
          runnerHost: '10.0.0.1',
          runnerPort: 8000,
          runnerEnginePort: 8001,
        }),
      ]);

      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();

      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        ModelLifecycleState.ERROR,
        { errorMessage: 'Worker gone-w1 is no longer registered' },
      );
      // Only the instance's engine endpoint goes; removeEndpoint receives the engine port.
      expect(mocks.routingMap.removeEndpoint).toHaveBeenCalledWith('ghost', '10.0.0.1', 8001);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
    });

    it('resets the confirmation window when the worker reappears in the scan', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'ghost', workerId: 'gone-w1' }),
      ]);

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['gone-w1']));
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      // The third consecutive proving tick after the reappearance is the first action.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
    });

    it('never counts a worker held in the pool as vanished, even when the scan omits it', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.workerPool.getAllWorkers.mockReturnValue([
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      ]);
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-a', workerId: 'w1' }),
      ]);

      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
    });

    it('treats a thrown discovery step as no evidence', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'ghost', workerId: 'gone-w1' }),
      ]);

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockRejectedValue(new Error('redis down'));
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
    });

    it('treats a failed (ok:false) discovery scan as no evidence', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'ghost', workerId: 'gone-w1' }),
      ]);

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockResolvedValue({ ok: false });
      await svc.tick();

      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
    });

    it('resets the confirmation window on a follower tick so a re-promoted leader re-earns it', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'ghost', instanceId: 'inst-ghost', workerId: 'gone-w1' }),
      ]);

      // Two proving leader ticks, then a tick where this same process is a follower: it runs no
      // reap, so the proofs on either side of the break cannot be chained.
      await svc.tick();
      await svc.tick();
      mocks.leaderElection.isLeader = false;
      await svc.tick();
      mocks.leaderElection.isLeader = true;

      // Re-promoted: the next leader tick is only the first after the break.
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      // Three fresh consecutive leader ticks re-earn the window and reap exactly once.
      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
      expect(mocks.instanceRepository.delete).toHaveBeenCalledTimes(1);
    });

    it('leaves an in-pool OFFLINE worker to handleDeadWorkers, cleaning once with the dead message', async () => {
      const svc = createService(mocks, { withInstanceRepository: true });
      const offline = makeWorker({ workerId: 'w1', status: WorkerStatus.OFFLINE });
      let pool: WorkerRecord[] = [offline];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.getDeadWorkers.mockImplementation(() =>
        pool.filter((w) => w.status === WorkerStatus.OFFLINE),
      );
      mocks.workerPool.removeWorker.mockImplementation((workerId: string) => {
        pool = pool.filter((w) => w.workerId !== workerId);
      });
      // The scan still lists the worker: it is registered, only its heartbeat is stale.
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['w1']));
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'model-a',
          instanceId: 'inst-model-a',
          workerId: 'w1',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);

      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'model-a',
        'inst-model-a',
        ModelLifecycleState.ERROR,
        { errorMessage: 'Worker w1 is dead' },
      );
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].message).toBe('Worker w1 left the cluster (dead)');
    });

    it('deletes the ledger row, releases reservations and removes the endpoint together', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.1',
          runnerPort: 8000,
          runnerEnginePort: null,
        }),
      ]);

      await svc.tick();

      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        'worker-unreachable',
      );
      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith('inst-ghost');
      expect(mocks.routingMap.removeEndpoint).toHaveBeenCalledWith('ghost', '10.0.0.1', 8000);
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
    });

    it('publishes one WORKER_LEFT and one notification per worker episode, not per instance', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        withNotifications: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      let instances = [
        makeModelState({ modelName: 'a', instanceId: 'inst-a', workerId: 'gone-w1' }),
        makeModelState({ modelName: 'b', instanceId: 'inst-b', workerId: 'gone-w1' }),
      ];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...instances]));
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        instances = instances.filter((i) => i.instanceId !== instanceId);
        return Promise.resolve();
      });

      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(2);
      expect(mocks.instanceRepository.delete).toHaveBeenCalledTimes(2);
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].workerId).toBe('gone-w1');
      expect(lefts[0].message).toBe('Worker gone-w1 is no longer registered');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('claims no episode and keeps retrying while every per-instance cleanup fails (#403 LOW-1)', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        withNotifications: true,
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'ghost', instanceId: 'inst-ghost', workerId: 'gone-w1' }),
      ]);
      mocks.lifecycle.transition.mockRejectedValue(new Error('postgres down'));

      // Tick 3 is the first proving tick; its cleanup fails like every other one.
      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      // Nothing was cleaned, so no episode is claimed towards operators.
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(lostWorkerNotifications()).toBe(0);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'gone-w1', failedInstances: 1 }),
        expect.stringContaining('Failed to clean up every instance'),
      );

      // The counter stayed at the threshold, so the next tick retries at once instead of waiting a
      // fresh N-tick window.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(2);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
    });

    it('claims no episode while any instance of the worker is left, so one absence publishes once', async () => {
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      let instances = [
        makeModelState({ modelName: 'a', instanceId: 'inst-a', workerId: 'gone-w1' }),
        makeModelState({ modelName: 'b', instanceId: 'inst-b', workerId: 'gone-w1' }),
      ];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...instances]));
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        instances = instances.filter((i) => i.instanceId !== instanceId);
        return Promise.resolve();
      });
      // inst-a cleans normally; inst-b's transition rejects once, before any mutation, so this
      // tick ends with mixed success on a worker that never reappears.
      let failOnce = true;
      mocks.lifecycle.transition.mockImplementation((_model: string, instanceId: string) => {
        if (instanceId === 'inst-b' && failOnce) {
          failOnce = false;
          return Promise.reject(new Error('redis blip'));
        }
        return Promise.resolve({});
      });

      // Ticks 1–2 build the window; tick 3 is the first acting tick and cleans only inst-a.
      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'a',
        'inst-a',
        'worker-unreachable',
      );
      // One instance is still orphaned, so the absence has not ended: claim nothing.
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(lostWorkerNotifications()).toBe(0);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'gone-w1', failedInstances: 1 }),
        expect.stringContaining('Failed to clean up every instance'),
      );

      // The counter stayed at the threshold: the next tick retries at once, finishes the episode
      // and publishes exactly one worker-loss event and notification for the whole absence.
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledTimes(2);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'b',
        'inst-b',
        'worker-unreachable',
      );
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].workerId).toBe('gone-w1');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('retires an already-ERROR instance only when this path selected it earlier (#403 ownership)', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        withNotifications: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 2 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['w-live']));
      const instances = [
        // Pre-existing ERROR on the vanished worker that this path never selected. It must NOT be
        // adopted even while the worker's absence is being counted for its ACTIVE sibling: this is
        // the shape a dead-worker departure leaves behind (#241), and only ownership — never the
        // worker's proof counter — separates it from the teardown's own residue.
        makeModelState({
          modelName: 'errored-ghost',
          instanceId: 'inst-errored-ghost',
          workerId: 'gone-w1',
          state: ModelLifecycleState.ERROR,
          runnerHost: '10.0.0.2',
          runnerPort: 8010,
          runnerEnginePort: 8011,
        }),
        makeModelState({
          modelName: 'active-ghost',
          instanceId: 'inst-active-ghost',
          workerId: 'gone-w1',
          state: ModelLifecycleState.ACTIVE,
        }),
        // ERROR on a worker this tick observed: never a vanished-worker candidate.
        makeModelState({
          modelName: 'errored-live',
          instanceId: 'inst-errored-live',
          workerId: 'w-live',
          state: ModelLifecycleState.ERROR,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      // The real lifecycle persists the ERROR write; mirror it so the later candidate filter sees
      // the state the next read of Redis would return.
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );

      // Tick 1 earns the window for gone-w1 through the ACTIVE instance, which it now owns.
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      await svc.tick();

      // Only the selected instance is torn down; the pre-existing ERROR row is not this path's.
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'active-ghost',
        'inst-active-ghost',
        ModelLifecycleState.ERROR,
        { errorMessage: 'Worker gone-w1 is no longer registered' },
      );
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'active-ghost',
        'inst-active-ghost',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-active-ghost');
      expect(mocks.memoryBudget.releaseInstanceReservations).not.toHaveBeenCalledWith(
        'inst-errored-ghost',
      );
      expect(mocks.routingMap.removeEndpoint).not.toHaveBeenCalledWith(
        'errored-ghost',
        '10.0.0.2',
        8011,
      );
      // The observed worker's ERROR instance is untouched too.
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalledWith('inst-errored-live');
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].workerId).toBe('gone-w1');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it("leaves the dead-worker path's retained ERROR row out of the reap, so one departure is announced once", async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        withNotifications: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      const offline = makeWorker({ workerId: 'w1', status: WorkerStatus.OFFLINE });
      let pool: WorkerRecord[] = [offline];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.getDeadWorkers.mockImplementation(() =>
        pool.filter((w) => w.status === WorkerStatus.OFFLINE),
      );
      mocks.workerPool.removeWorker.mockImplementation((workerId: string) => {
        pool = pool.filter((w) => w.workerId !== workerId);
      });
      // The dead-worker path deletes the worker's `info` key, so every later scan is empty: the
      // vanished path sees exactly the absence that path created.
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      let instances = [
        makeModelState({ modelName: 'active', instanceId: 'inst-active', workerId: 'w1' }),
        makeModelState({
          modelName: 'errored',
          instanceId: 'inst-errored',
          workerId: 'w1',
          state: ModelLifecycleState.ERROR,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...instances]));
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        instances = instances.filter((i) => i.instanceId !== instanceId);
        return Promise.resolve();
      });

      // The dead-worker path cleans the ACTIVE instance and retains the ERROR row (#241)…
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'active',
        'inst-active',
        'worker-unreachable',
      );

      // …and five further proving ticks never adopt that row: its worker was in the pool whenever
      // the dead-worker path ran, so the vanished path never counted it. The single departure has
      // exactly one event and one notification, and the retained row survives.
      for (let i = 0; i < 5; i += 1) await svc.tick();
      expect(instances.map((i) => i.instanceId)).toEqual(['inst-errored']);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].message).toBe('Worker w1 left the cluster (dead)');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('retries a cleanup that failed after its ERROR write and claims the episode once', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        withNotifications: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      const instances = [
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.9',
          runnerPort: 8020,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      // The first acting tick dies after the ERROR write, leaving a terminal record behind.
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(lostWorkerNotifications()).toBe(0);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'gone-w1', failedInstances: 1 }),
        expect.stringContaining('Failed to clean up every instance'),
      );

      // The retained counter keeps the worker tracked, so the now-ERROR record is selected again
      // and the retry finishes the teardown — one event for the whole episode, no second ERROR
      // write.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].message).toBe('Worker gone-w1 is no longer registered');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('defers an overdue start on an unregistered worker to the vanished-worker reap', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 2 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['w-live']));
      const instances = [
        makeModelState({
          modelName: 'timed-out',
          instanceId: 'inst-timed-out',
          workerId: 'gone-w1',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 700_000).toISOString(),
        }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );

      // The timeout does not fire: the worker is in no pool and the completed scan omits it, so
      // the vanished path (not the timeout) owns the instance.
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.STARTING);
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 'inst-timed-out', workerId: 'gone-w1' }),
        expect.stringContaining('deferring the stuck-instance timeout'),
      );

      // The vanished path tracks the still-STARTING instance and retires it after its window.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'timed-out',
        'inst-timed-out',
        ModelLifecycleState.ERROR,
        { errorMessage: 'Worker gone-w1 is no longer registered' },
      );
      expect(mocks.lifecycle.transition).not.toHaveBeenCalledWith(
        'timed-out',
        'inst-timed-out',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in'),
        }),
      );
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'timed-out',
        'inst-timed-out',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-timed-out');
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
    });

    it('times out a stuck DRAINING instance of an unregistered worker instead of deferring it', async () => {
      // The deferral is STARTING-only: the reap's candidate set never admits DRAINING/STOPPING, so
      // deferring one would leave an immortal transitional record. These keep the old timeout.
      const svc = createService(mocks, {
        withInstanceRepository: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 2 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['w-live']));
      const instances = [
        makeModelState({
          modelName: 'stuck-draining',
          instanceId: 'inst-stuck-draining',
          workerId: 'gone-w1',
          state: ModelLifecycleState.DRAINING,
          stateChangedAt: new Date(Date.now() - 400_000).toISOString(),
        }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );

      // Same worker proof as the STARTING deferral case (no pool member, scan omits it) — but the
      // timeout fires anyway, with the stuck-recovery message.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-draining',
        'inst-stuck-draining',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in DRAINING'),
        }),
      );
      expect(mocks.logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('deferring the stuck-instance timeout'),
      );

      // The vanished path never tracked this worker (it only counts ACTIVE/STARTING and the ERROR
      // rows it writes itself), so the record stays ERROR rather than being reaped — the #241
      // residue, never a record stuck in a transitional state.
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
    });

    it('still times out an overdue start whose worker is in the pool', async () => {
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stuck-starting',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 700_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-starting',
        'inst-stuck-starting',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in STARTING'),
        }),
      );
    });

    it('still times out an overdue start whose worker a completed scan lists', async () => {
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['w1']));
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stuck-starting',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 700_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-starting',
        'inst-stuck-starting',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in STARTING'),
        }),
      );
    });

    it('never reaps a null-worker or STOPPED instance', async () => {
      const svc = createService(mocks, {
        withInstanceRepository: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'no-worker', workerId: null }),
        makeModelState({
          modelName: 'stopped',
          workerId: 'gone-w1',
          state: ModelLifecycleState.STOPPED,
        }),
      ]);

      await svc.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
    });

    it('resets the proof when a completed scan lists the worker even if the inventory read throws', async () => {
      // Acceptance gap (b): a positive observation must invalidate past proofs before the fallible
      // inventory read, or two stale proofs plus one absence would authorize a reap.
      const svc = createService(mocks, { withInstanceRepository: true });
      const instances = [
        makeModelState({ modelName: 'ghost', instanceId: 'inst-ghost', workerId: 'gone-w1' }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());

      await svc.tick();
      await svc.tick();

      // The scan proves the worker is registered while the instance inventory cannot be read.
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan(['gone-w1']));
      mocks.lifecycle.getAllInstances.mockRejectedValue(new Error('scan read failed'));
      await svc.tick();

      // One absence tick cannot chain onto the proofs collected before the observation.
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();

      await svc.tick();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();

      // Three fresh absence ticks reap exactly once.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledTimes(1);
      expect(mocks.instanceRepository.delete).toHaveBeenCalledTimes(1);
    });

    it('retries an owned ERROR instance at once after a follower tick clears the proof', async () => {
      // Acceptance gap (e): the ERROR write commits before removeEndpoint fails. The follower tick
      // clears the proof counter but the teardown is still this path's, so the retry needs no fresh
      // window — and the departure is announced exactly once for the whole absence.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      const instances = [
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.9',
          runnerPort: 8020,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockResolvedValue(instances);
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      // The first acting tick dies after the ERROR write, leaving a terminal record behind.
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      await svc.tick();
      await svc.tick();
      await svc.tick();

      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(lostWorkerNotifications()).toBe(0);

      // A follower tick proves nothing and clears the proof counter; it must not erase ownership.
      mocks.leaderElection.isLeader = false;
      await svc.tick();
      mocks.leaderElection.isLeader = true;

      // The next completed scan retries the owned ERROR instance immediately.
      await svc.tick();
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].message).toBe('Worker gone-w1 is no longer registered');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('shares departure ownership with the dead-worker path, so a partial failure is finished silently', async () => {
      // Acceptance gap (d): the dead path announces and drops the worker while one ACTIVE record
      // survives a failed ERROR transition. The vanished path finishes that leftover later — with
      // no second WORKER_LEFT — and never adopts the #241 ERROR sibling the dead path retained.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      const offline = makeWorker({ workerId: 'w1', status: WorkerStatus.OFFLINE });
      let pool: WorkerRecord[] = [offline];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.getDeadWorkers.mockImplementation(() =>
        pool.filter((w) => w.status === WorkerStatus.OFFLINE),
      );
      mocks.workerPool.removeWorker.mockImplementation((workerId: string) => {
        pool = pool.filter((w) => w.workerId !== workerId);
      });
      // The dead-worker path deletes the worker's `info` key, so every later scan is empty.
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      let instances = [
        makeModelState({ modelName: 'active', instanceId: 'inst-active', workerId: 'w1' }),
        makeModelState({
          modelName: 'errored',
          instanceId: 'inst-errored',
          workerId: 'w1',
          state: ModelLifecycleState.ERROR,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...instances]));
      let failFirstTransition = true;
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          if (instanceId === 'inst-active' && failFirstTransition) {
            failFirstTransition = false;
            return Promise.reject(new Error('redis blip'));
          }
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        instances = instances.filter((i) => i.instanceId !== instanceId);
        return Promise.resolve();
      });

      // The dead-worker path announces the departure once, retains the ERROR row (#241) and cannot
      // retire the ACTIVE record whose ERROR transition rejected.
      await svc.tick();
      expect(pool).toHaveLength(0);
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      expect(lostWorkerNotifications()).toBe(1);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();

      // The vanish path counts the proven absence and erases the leftover after its window…
      await svc.tick();
      await svc.tick();
      expect(instances.map((i) => i.instanceId)).toEqual(['inst-errored']);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'active',
        'inst-active',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-active');

      // …while the departure stays announced once: no second event, no second notification, and
      // the retained ERROR row is still the instance-table prune's.
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].message).toBe('Worker w1 left the cluster (dead)');
      expect(lostWorkerNotifications()).toBe(1);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalledWith('inst-errored');
    });

    it('keeps ownership when a partial inventory hides a sibling, announcing the absence once', async () => {
      // Acceptance gap (f): a tolerant inventory read can skip one of two selected instances. The
      // tick that cleans the visible one knows the teardown is not finished — its sibling is still
      // owned — so nothing is claimed; the complete read retries and announces exactly once.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      const all = [
        makeModelState({ modelName: 'a', instanceId: 'inst-a', workerId: 'gone-w1' }),
        makeModelState({ modelName: 'b', instanceId: 'inst-b', workerId: 'gone-w1' }),
      ];
      let visible: InstanceState[] = [...all];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...visible]));
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        const index = all.findIndex((i) => i.instanceId === instanceId);
        if (index >= 0) all.splice(index, 1);
        return Promise.resolve();
      });

      await svc.tick();
      await svc.tick();

      // At the threshold tick the inventory returns only inst-a: its cleanup succeeds, inst-b is
      // invisible but still owned, so the absence has not ended and nothing is claimed.
      visible = all.filter((i) => i.instanceId === 'inst-a');
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'a',
        'inst-a',
        'worker-unreachable',
      );
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(lostWorkerNotifications()).toBe(0);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'gone-w1', pendingInstances: 1 }),
        expect.stringContaining('still pending for instances selected on an earlier tick'),
      );

      // The next complete read sees inst-b, retries it at once and claims the episode once.
      visible = [...all];
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledTimes(2);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'b',
        'inst-b',
        'worker-unreachable',
      );
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].workerId).toBe('gone-w1');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('survives one tolerant inventory miss so the interrupted teardown retries at once', async () => {
      // Acceptance gap (e), round 7: `getAllInstances` is tolerant — a failed per-key GET is
      // skipped and a null pipeline batch yields []. One read returning nothing is therefore not
      // evidence that another path retired the record: the ownership survives it and the next good
      // read finishes the teardown without re-earning the window.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      const instances = [
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.9',
          runnerPort: 8020,
        }),
      ];
      let visible: InstanceState[] = [...instances];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...visible]));
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      // The armed tick commits the ERROR write, then dies at endpoint removal.
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      await svc.tick();
      await svc.tick();
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.lifecycle.transition).toHaveBeenCalledOnce();

      // One completed read returns nothing at all — an unreadable record, not a retired one.
      visible = [];
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();

      // The next good read returns the owned ERROR record; the retry needs no fresh window, and
      // the whole absence is announced exactly once.
      visible = [...instances];
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost',
        'inst-ghost',
        'worker-unreachable',
      );
      expect(mocks.instanceRepository.delete).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
      const lefts = publishedEvents(mocks, ClusterEventType.WORKER_LEFT);
      expect(lefts).toHaveLength(1);
      expect(lefts[0].workerId).toBe('gone-w1');
      expect(lostWorkerNotifications()).toBe(1);
    });

    it('keeps ownership across two inventory misses and retries on the next readable tick', async () => {
      // The grace is bounded but not shorter than the floor of three: two consecutive misses still
      // leave the record retryable, and a readable tick resets the miss count.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      const instances = [
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.9',
          runnerPort: 8020,
        }),
      ];
      let visible: InstanceState[] = [...instances];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...visible]));
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      await svc.tick();
      await svc.tick();
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);

      visible = [];
      await svc.tick();
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();

      visible = [...instances];
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-ghost');
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
    });

    it('drops ownership after three consecutive inventory misses so a retired record is not adopted', async () => {
      // The grace is bounded so the ownership map cannot leak an entry for a record another path
      // retired. After the third absent read the ERROR row that reappears is pre-existing #241
      // residue: not adopted, not torn down, and no departure claimed for it.
      const svc = createService(mocks, {
        withInstanceRepository: true,
        config: { ...DEFAULT_CONFIG, workerVanishedAfterTicks: 1 },
      });
      const instances = [
        makeModelState({
          modelName: 'ghost',
          instanceId: 'inst-ghost',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.9',
          runnerPort: 8020,
        }),
      ];
      let visible: InstanceState[] = [...instances];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...visible]));
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      // One armed tick (the window is 1 here) leaves the owned ERROR record behind.
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();

      // Three completed reads without the record exhaust the floor of three misses.
      visible = [];
      await svc.tick();
      await svc.tick();
      await svc.tick();

      // The record reappears, but ownership is gone: a pre-existing ERROR stays with the
      // instance-table prune (#241) instead of being adopted and torn down.
      visible = [...instances];
      await svc.tick();
      expect(instances[0].state).toBe(ModelLifecycleState.ERROR);
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);
    });

    it('counts the owned-ERROR retry tick as proof while an ACTIVE sibling still needs three', async () => {
      // The immediate-retry tick carries its own completed, key-derived scan proving the worker
      // absent, so it is one of the N consecutive proving ticks the issue requires — accepting it
      // does not shorten any other instance's window. After a follower reset, with an owned ERROR
      // sibling and an ACTIVE sibling on the same worker, the retry lands on the first tick and
      // the ACTIVE sibling is reaped on exactly the third.
      const svc = createService(mocks, { withInstanceRepository: true, withNotifications: true });
      let instances: InstanceState[] = [
        makeModelState({
          modelName: 'errored',
          instanceId: 'inst-errored',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.2',
          runnerPort: 8010,
        }),
        makeModelState({
          modelName: 'active',
          instanceId: 'inst-active',
          workerId: 'gone-w1',
          runnerHost: '10.0.0.3',
          runnerPort: 8020,
        }),
      ];
      mocks.lifecycle.getAllInstances.mockImplementation(() => Promise.resolve([...instances]));
      mocks.lifecycle.removeInstance.mockImplementation((_model: string, instanceId: string) => {
        instances = instances.filter((i) => i.instanceId !== instanceId);
        return Promise.resolve();
      });
      let failActiveTransition = true;
      mocks.lifecycle.transition.mockImplementation(
        (_modelName: string, instanceId: string, to: ModelLifecycleState) => {
          if (instanceId === 'inst-active' && failActiveTransition) {
            failActiveTransition = false;
            return Promise.reject(new Error('redis blip'));
          }
          const record = instances.find((i) => i.instanceId === instanceId);
          if (record) record.state = to;
          return Promise.resolve({});
        },
      );
      mocks.workerPool.discoverWorkers.mockResolvedValue(provingScan());
      // The armed tick commits the ERROR write for inst-errored and dies at endpoint removal;
      // inst-active's ERROR transition rejects, so it stays ACTIVE. Both stay owned.
      mocks.routingMap.removeEndpoint.mockRejectedValueOnce(new Error('redis blip'));

      await svc.tick();
      await svc.tick();
      await svc.tick();
      expect(instances).toHaveLength(2);
      expect(instances.find((i) => i.instanceId === 'inst-errored')?.state).toBe(
        ModelLifecycleState.ERROR,
      );
      expect(instances.find((i) => i.instanceId === 'inst-active')?.state).toBe(
        ModelLifecycleState.ACTIVE,
      );
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();

      // A follower tick proves nothing and clears the proof counter; ownership stays.
      mocks.leaderElection.isLeader = false;
      await svc.tick();
      mocks.leaderElection.isLeader = true;

      // Tick 1 after the reset: only the owned ERROR retry acts, and it counts as proof 1.
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'errored',
        'inst-errored',
        'worker-unreachable',
      );
      expect(instances.map((i) => i.instanceId)).toEqual(['inst-active']);

      // Tick 2: one proving tick short — the ACTIVE sibling is untouched.
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledOnce();
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(0);

      // Tick 3: the window arms and the ACTIVE sibling is reaped exactly three ticks after the
      // reset, so the retry never shortened its window.
      await svc.tick();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledTimes(2);
      expect(mocks.lifecycle.removeInstance).toHaveBeenLastCalledWith(
        'active',
        'inst-active',
        'worker-unreachable',
      );
      expect(publishedEvents(mocks, ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      expect(lostWorkerNotifications()).toBe(1);
    });
  });

  describe('tick — stuck model recovery', () => {
    it('transitions STARTING models stuck past deployTimeoutSecs to ERROR', async () => {
      // #403: a timeout is only spent while the worker is still ours — a pool member (or a scan
      // listing it) keeps the pre-#403 behaviour.
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stuck-starting',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 700_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-starting',
        'inst-stuck-starting',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in STARTING'),
        }),
      );
      expect(mocks.routingMap.removeModel).toHaveBeenCalledWith('stuck-starting');
    });

    it('transitions DRAINING models stuck past sleepTimeoutSecs to ERROR', async () => {
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stuck-draining',
          state: ModelLifecycleState.DRAINING,
          stateChangedAt: new Date(Date.now() - 400_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-draining',
        'inst-stuck-draining',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in DRAINING'),
        }),
      );
    });

    it('transitions STOPPING models stuck past sleepTimeoutSecs to ERROR', async () => {
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stuck-stopping',
          state: ModelLifecycleState.STOPPING,
          stateChangedAt: new Date(Date.now() - 400_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'stuck-stopping',
        'inst-stuck-stopping',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('Stuck in STOPPING'),
        }),
      );
    });

    it('does not touch models within their timeout window', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'recent-starting',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        makeModelState({
          modelName: 'recent-draining',
          state: ModelLifecycleState.DRAINING,
          stateChangedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    });

    it('does not touch non-transitional states', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'active',
          state: ModelLifecycleState.ACTIVE,
          stateChangedAt: new Date(Date.now() - 999_999).toISOString(),
        }),
        makeModelState({
          modelName: 'sleeping',
          state: ModelLifecycleState.SLEEPING,
          stateChangedAt: new Date(Date.now() - 999_999).toISOString(),
        }),
        makeModelState({
          modelName: 'pending',
          state: ModelLifecycleState.PENDING,
          stateChangedAt: new Date(Date.now() - 999_999).toISOString(),
        }),
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
    });
  });

  describe('tick — missing-runner reconciliation (#166)', () => {
    // A live (ONLINE) worker record — this step only probes workers the pool still reports as
    // present; OFFLINE/unknown workers belong to the dead-worker path.
    const liveWorker = makeWorker({
      workerId: 'w1',
      status: WorkerStatus.ONLINE,
      managementUrl: 'http://w1:9000',
    });

    it('is a no-op when createWorkerClient is not wired', async () => {
      const unwired = createService(mocks);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'ghost-model',
          workerId: 'w1',
          runnerId: 'runner-ghost',
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockResolvedValue(false);

      await unwired.tick();

      expect(mocks.workerClient.getRunner).not.toHaveBeenCalled();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('reaps an ACTIVE instance whose runner the (live) worker no longer hosts', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'ghost-model',
          workerId: 'w1',
          runnerId: 'runner-ghost',
          runnerHost: 'w1',
          runnerPort: 8000,
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockResolvedValue(false);
      const probeService = createService(mocks, { withWorkerClient: true });

      await probeService.tick();

      expect(mocks.workerClient.getRunner).toHaveBeenCalledWith('runner-ghost');
      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'ghost-model',
        'inst-ghost-model',
        ModelLifecycleState.ERROR,
        expect.objectContaining({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          errorMessage: expect.stringContaining('runner-ghost'),
        }),
      );
      expect(mocks.routingMap.removeEndpoint).toHaveBeenCalledWith('ghost-model', 'w1', 8000);
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ghost-model',
        'inst-ghost-model',
        'runner-absent',
      );
      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith(
        'inst-ghost-model',
      );
    });

    it('does not touch an instance whose runner is still present on the worker', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'healthy-model',
          workerId: 'w1',
          runnerId: 'runner-healthy',
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockResolvedValue(true);
      const probeService = createService(mocks, { withWorkerClient: true });

      await probeService.tick();

      expect(mocks.workerClient.getRunner).toHaveBeenCalledWith('runner-healthy');
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('never probes instances on OFFLINE workers — that is the dead-worker path', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'offline-model',
          workerId: 'w1',
          runnerId: 'runner-x',
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.OFFLINE }),
      );
      const probeService = createService(mocks, { withWorkerClient: true });

      await probeService.tick();

      expect(mocks.workerClient.getRunner).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('skips instances without a runnerId (startRunner not returned yet)', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'no-runner-id', workerId: 'w1', runnerId: null }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      const probeService = createService(mocks, { withWorkerClient: true });

      await probeService.tick();

      expect(mocks.workerClient.getRunner).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('does not probe a fresh STARTING instance within the probe-grace window', async () => {
      // deployTimeoutSecs (600) > grace (60), so a 30s-old STARTING is NOT reaped by
      // recoverStuckInstances — the only path that could touch it is the probe, which must
      // respect its own grace window (30s <= 60s → skip).
      const probeService = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'cold-start',
          state: ModelLifecycleState.STARTING,
          workerId: 'w1',
          runnerId: 'runner-cold',
          stateChangedAt: new Date(Date.now() - 30_000).toISOString(),
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockResolvedValue(false);

      await probeService.tick();

      expect(mocks.workerClient.getRunner).not.toHaveBeenCalled();
      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('probes and reaps a STARTING instance past the grace window when its runner is absent', async () => {
      const probeService = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stale-starting',
          state: ModelLifecycleState.STARTING,
          workerId: 'w1',
          runnerId: 'runner-stale',
          stateChangedAt: new Date(Date.now() - 120_000).toISOString(),
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockResolvedValue(false);

      await probeService.tick();

      expect(mocks.workerClient.getRunner).toHaveBeenCalledWith('runner-stale');
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'stale-starting',
        'inst-stale-starting',
        'runner-absent',
      );
    });

    it('treats a failed probe as inconclusive — skips the reap and retries next tick', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'flaky-model',
          workerId: 'w1',
          runnerId: 'runner-flaky',
        }),
      ]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunner.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const probeService = createService(mocks, { withWorkerClient: true });

      await probeService.tick();

      expect(mocks.lifecycle.transition).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'flaky-model', instanceId: 'inst-flaky-model' }),
        'Runner liveness probe failed — skipping reap, will retry next tick',
      );
    });
  });

  describe('tick — ambiguous runner-start recovery (#146)', () => {
    const liveWorker = makeWorker({
      workerId: 'w1',
      status: WorkerStatus.ONLINE,
      managementUrl: 'http://w1:9000',
    });

    function ambiguous(ageMs: number): InstanceState {
      return makeModelState({
        modelName: 'ambiguous-start',
        state: ModelLifecycleState.ERROR,
        workerId: 'w1',
        runnerId: null,
        runnerStartAmbiguous: true,
        stateChangedAt: new Date(Date.now() - ageMs).toISOString(),
      });
    }

    it('stops a recovered live runner and releases its retained capacity after the grace', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([ambiguous(120_000)]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunnerByInstance.mockResolvedValue({
        status: 'ready',
        runnerId: 'runner-recovered',
        host: 'w1',
        port: 8000,
        enginePort: 8001,
      });
      const recovering = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });

      await recovering.tick();

      expect(mocks.workerClient.getRunnerByInstance).toHaveBeenCalledWith('inst-ambiguous-start');
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-recovered');
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ambiguous-start',
        'inst-ambiguous-start',
        'runner-stopped',
      );
      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith(
        'inst-ambiguous-start',
      );
    });

    it('retains an in-flight runner start for a later reconciliation tick', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([ambiguous(120_000)]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunnerByInstance.mockResolvedValue({
        status: 'starting',
        runnerId: 'runner-starting',
      });
      const recovering = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });

      await recovering.tick();

      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.memoryBudget.releaseInstanceReservations).not.toHaveBeenCalled();
    });

    it('stops a retained failed launch and reaps the instance without waiting for the grace', async () => {
      // Well inside the absent grace (60 s): an absent verdict here would defer, so the reap can
      // only come from the definitive FAILED verdict (#288).
      mocks.lifecycle.getAllInstances.mockResolvedValue([ambiguous(1_000)]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      mocks.workerClient.getRunnerByInstance.mockResolvedValue({
        status: 'failed',
        runnerId: 'runner-zombie',
      });
      const recovering = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });

      await recovering.tick();

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledOnce();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-zombie');
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'ambiguous-start',
        'inst-ambiguous-start',
        'runner-stopped',
      );
      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith(
        'inst-ambiguous-start',
      );
    });

    it('probes early but does not treat a 404 as proof that a dispatched start cannot still arrive', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([ambiguous(30_000)]);
      mocks.workerPool.getWorker.mockReturnValue(liveWorker);
      const recovering = createService(mocks, {
        withWorkerClient: true,
        config: { ...DEFAULT_CONFIG, missingRunnerProbeGraceSecs: 60 },
      });

      await recovering.tick();

      expect(mocks.workerClient.getRunnerByInstance).toHaveBeenCalledWith('inst-ambiguous-start');
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });
  });

  describe('tick — error isolation', () => {
    it('continues to subsequent steps when discoverWorkers throws', async () => {
      mocks.workerPool.discoverWorkers.mockRejectedValue(new Error('redis down'));

      await service.tick();

      expect(mocks.workerPool.checkHeartbeats).toHaveBeenCalledOnce();
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
    });

    it('continues to subsequent steps when checkHeartbeats throws', async () => {
      mocks.workerPool.checkHeartbeats.mockRejectedValue(new Error('redis down'));

      await service.tick();

      expect(mocks.workerPool.getDeadWorkers).toHaveBeenCalledOnce();
      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
    });

    it('continues to subsequent steps when refreshAll throws', async () => {
      mocks.memoryBudget.refreshAll.mockRejectedValue(new Error('redis down'));

      await service.tick();

      expect(mocks.lifecycle.getAllInstances).toHaveBeenCalled();
    });

    it('logs errors for failed steps', async () => {
      mocks.workerPool.discoverWorkers.mockRejectedValue(new Error('connection lost'));

      await service.tick();

      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'discoverWorkers', err: 'connection lost' }),
        'Reconciliation step failed',
      );
    });
  });

  describe('tick — legacy Redis key pruning (boundary review MEDIUM-1 / LOW-1)', () => {
    it('calls pruneLegacyInstanceKeys on the first tick', async () => {
      await service.tick();

      expect(mocks.lifecycle.pruneLegacyInstanceKeys).toHaveBeenCalledOnce();
    });

    it('does not call pruneLegacyInstanceKeys again on a second tick (round-2 LOW-1)', async () => {
      await service.tick();
      await service.tick();

      expect(mocks.lifecycle.pruneLegacyInstanceKeys).toHaveBeenCalledOnce();
    });

    it('logs once per legacy key removed', async () => {
      mocks.lifecycle.pruneLegacyInstanceKeys.mockResolvedValue(['legacy-a', 'legacy-b']);

      await service.tick();

      expect(mocks.logger.warn).toHaveBeenCalledWith(
        { modelName: 'legacy-a' },
        'Removed orphaned pre-#120 Redis lifecycle key (single-segment, no instanceId) — see ADR-019',
      );
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        { modelName: 'legacy-b' },
        'Removed orphaned pre-#120 Redis lifecycle key (single-segment, no instanceId) — see ADR-019',
      );
    });

    it('does not log anything when there are no legacy keys', async () => {
      await service.tick();

      expect(mocks.logger.warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ modelName: expect.anything() as string }),
        expect.stringContaining('orphaned') as string,
      );
    });

    it('a pruneLegacyInstanceKeys failure does not abort the rest of the tick', async () => {
      mocks.lifecycle.pruneLegacyInstanceKeys.mockRejectedValue(new Error('scan failed'));

      await service.tick();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ step: 'pruneLegacyInstanceKeys', err: 'scan failed' }),
        'Reconciliation step failed',
      );
    });
  });

  describe('tick — orphaned instance reaping (boundary review round-2 MEDIUM-2)', () => {
    it('reaps a Redis instance whose model has no Postgres row', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'deleted-model',
          instanceId: 'inst-orphan',
          state: ModelLifecycleState.ERROR,
          runnerHost: 'worker-1',
          runnerPort: 8000,
        }),
      ]);
      mocks.modelRepository.findAll.mockResolvedValue([]);
      const orphanService = createService(mocks, { withModelRepository: true });

      await orphanService.tick();

      expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith('inst-orphan');
      expect(mocks.routingMap.removeEndpoint).toHaveBeenCalledWith(
        'deleted-model',
        'worker-1',
        8000,
      );
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'deleted-model',
        'inst-orphan',
        'not-dispatched',
      );
      expect(mocks.logger.info).toHaveBeenCalledWith(
        { modelName: 'deleted-model', instanceId: 'inst-orphan' },
        'Reaped orphaned Redis instance with no matching model row',
      );
    });

    it('leaves a Redis instance alone when its model still has a Postgres row', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'live-model',
          instanceId: 'inst-live',
          state: ModelLifecycleState.ACTIVE,
        }),
      ]);
      mocks.modelRepository.findAll.mockResolvedValue([makeModelRecord({ name: 'live-model' })]);
      const liveService = createService(mocks, { withModelRepository: true });

      await liveService.tick();

      expect(mocks.memoryBudget.releaseInstanceReservations).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
    });

    it('does not remove an endpoint for an orphan with no runner endpoint', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'deleted-model',
          instanceId: 'inst-orphan',
          state: ModelLifecycleState.ERROR,
          runnerHost: null,
          runnerPort: null,
        }),
      ]);
      mocks.modelRepository.findAll.mockResolvedValue([]);
      const orphanService = createService(mocks, { withModelRepository: true });

      await orphanService.tick();

      expect(mocks.routingMap.removeEndpoint).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'deleted-model',
        'inst-orphan',
        'not-dispatched',
      );
    });

    it('is a no-op when modelRepository is not wired', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'deleted-model', instanceId: 'inst-orphan' }),
      ]);
      const unwiredService = createService(mocks);

      await unwiredService.tick();

      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.modelRepository.findAll).not.toHaveBeenCalled();
    });

    it('skips reaping when the model row appears between the initial diff and the per-candidate recheck (round-3 HIGH-1)', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'racing-model',
          instanceId: 'inst-racing',
          state: ModelLifecycleState.STARTING,
          runnerHost: 'worker-1',
          runnerPort: 8000,
        }),
      ]);
      // Initial diff: findAll() doesn't see the model row yet (it committed after this read's
      // snapshot but before the Redis read observed the instance) — the candidate looks orphaned.
      mocks.modelRepository.findAll.mockResolvedValue([]);
      // But the per-candidate recheck runs later and now sees the row a concurrent deploy created.
      mocks.modelRepository.findByName.mockResolvedValue(makeModelRecord({ name: 'racing-model' }));
      const orphanService = createService(mocks, { withModelRepository: true });

      await orphanService.tick();

      expect(mocks.modelRepository.findByName).toHaveBeenCalledWith('racing-model');
      expect(mocks.memoryBudget.releaseInstanceReservations).not.toHaveBeenCalled();
      expect(mocks.routingMap.removeEndpoint).not.toHaveBeenCalled();
      expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalled();
      expect(mocks.logger.debug).toHaveBeenCalledWith(
        { modelName: 'racing-model', instanceId: 'inst-racing' },
        'Skipping reap: model row now exists (race with concurrent deploy)',
      );
    });

    it('still reaps a genuine orphan when the per-candidate recheck also finds no model row', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'deleted-model',
          instanceId: 'inst-orphan',
          state: ModelLifecycleState.ERROR,
          runnerHost: 'worker-1',
          runnerPort: 8000,
        }),
      ]);
      mocks.modelRepository.findAll.mockResolvedValue([]);
      mocks.modelRepository.findByName.mockResolvedValue(null);
      const orphanService = createService(mocks, { withModelRepository: true });

      await orphanService.tick();

      expect(mocks.modelRepository.findByName).toHaveBeenCalledWith('deleted-model');
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'deleted-model',
        'inst-orphan',
        'not-dispatched',
      );
    });

    it('a reap failure for one orphan does not abort the rest of the tick', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'deleted-model', instanceId: 'inst-orphan' }),
      ]);
      mocks.modelRepository.findAll.mockResolvedValue([]);
      mocks.lifecycle.removeInstance.mockRejectedValueOnce(new Error('redis down'));
      const orphanService = createService(mocks, { withModelRepository: true });

      await orphanService.tick();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'deleted-model',
          instanceId: 'inst-orphan',
          err: 'redis down',
        }),
        'Failed to reap orphaned instance',
      );
    });

    describe('reaping the orphan runner process before dropping its record (round-3 review, Medium)', () => {
      it('resolves the worker and calls stopRunner with the runnerId before removing the record', async () => {
        mocks.lifecycle.getAllInstances.mockResolvedValue([
          makeModelState({
            modelName: 'deleted-model',
            instanceId: 'inst-orphan',
            workerId: 'w1',
            runnerId: 'runner-1',
          }),
        ]);
        mocks.modelRepository.findAll.mockResolvedValue([]);
        mocks.workerPool.getWorker.mockReturnValue(
          makeWorker({ workerId: 'w1', managementUrl: 'http://w1:9000' }),
        );
        const orphanService = createService(mocks, {
          withModelRepository: true,
          withWorkerClient: true,
        });

        await orphanService.tick();

        expect(mocks.workerPool.getWorker).toHaveBeenCalledWith('w1');
        expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-1');
        expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
          'deleted-model',
          'inst-orphan',
          'runner-stopped',
        );
      });

      it('still removes the record when stopRunner reports 404 (runner already gone)', async () => {
        mocks.lifecycle.getAllInstances.mockResolvedValue([
          makeModelState({
            modelName: 'deleted-model',
            instanceId: 'inst-orphan',
            workerId: 'w1',
            runnerId: 'runner-1',
          }),
        ]);
        mocks.modelRepository.findAll.mockResolvedValue([]);
        mocks.workerPool.getWorker.mockReturnValue(
          makeWorker({ workerId: 'w1', managementUrl: 'http://w1:9000' }),
        );
        mocks.workerClient.stopRunner.mockRejectedValueOnce(
          new WorkerHttpError('Worker DELETE /runners/runner-1 returned 404: gone', 404),
        );
        const orphanService = createService(mocks, {
          withModelRepository: true,
          withWorkerClient: true,
        });

        await orphanService.tick();

        expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-1');
        expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
          'deleted-model',
          'inst-orphan',
          'runner-stopped',
        );
      });

      it('retains the record this tick on a non-404 stopRunner failure, without affecting other orphans in the same tick', async () => {
        mocks.lifecycle.getAllInstances.mockResolvedValue([
          makeModelState({
            modelName: 'stuck-orphan',
            instanceId: 'inst-stuck',
            workerId: 'w1',
            runnerId: 'runner-stuck',
          }),
          makeModelState({
            modelName: 'clean-orphan',
            instanceId: 'inst-clean',
            workerId: null,
            runnerId: null,
          }),
        ]);
        mocks.modelRepository.findAll.mockResolvedValue([]);
        mocks.workerPool.getWorker.mockReturnValue(
          makeWorker({ workerId: 'w1', managementUrl: 'http://w1:9000' }),
        );
        mocks.workerClient.stopRunner.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        const orphanService = createService(mocks, {
          withModelRepository: true,
          withWorkerClient: true,
        });

        await orphanService.tick();

        expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-stuck');
        // Reap failed — the whole cleanup for this orphan is skipped, not just removeInstance, so
        // a later tick redoes it cleanly rather than double-releasing budget/routing.
        expect(mocks.memoryBudget.releaseInstanceReservations).not.toHaveBeenCalledWith(
          'inst-stuck',
        );
        expect(mocks.lifecycle.removeInstance).not.toHaveBeenCalledWith(
          'stuck-orphan',
          'inst-stuck',
          expect.any(String) as string,
        );
        expect(mocks.logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ modelName: 'stuck-orphan', instanceId: 'inst-stuck' }),
          'Failed to reap orphan runner process — retaining record for retry next tick',
        );
        // Isolated per-instance: the other orphan in the same tick is still fully processed.
        expect(mocks.memoryBudget.releaseInstanceReservations).toHaveBeenCalledWith('inst-clean');
        expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
          'clean-orphan',
          'inst-clean',
          'not-dispatched',
        );
      });

      it('removes the record without attempting stopRunner when the worker is not in the pool', async () => {
        mocks.lifecycle.getAllInstances.mockResolvedValue([
          makeModelState({
            modelName: 'deleted-model',
            instanceId: 'inst-orphan',
            workerId: 'w-gone',
            runnerId: 'runner-1',
          }),
        ]);
        mocks.modelRepository.findAll.mockResolvedValue([]);
        mocks.workerPool.getWorker.mockReturnValue(null);
        const orphanService = createService(mocks, {
          withModelRepository: true,
          withWorkerClient: true,
        });

        await orphanService.tick();

        expect(mocks.workerPool.getWorker).toHaveBeenCalledWith('w-gone');
        expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
        expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
          'deleted-model',
          'inst-orphan',
          'worker-unreachable',
        );
        expect(mocks.logger.debug).toHaveBeenCalledWith(
          expect.objectContaining({
            modelName: 'deleted-model',
            instanceId: 'inst-orphan',
            workerId: 'w-gone',
          }),
          'Cannot reap orphan runner process; worker not in pool — dropping record anyway',
        );
      });
    });
  });

  describe('tick — cluster event publishing', () => {
    const CHANNEL = `${KEY_PREFIX}:cluster-events`;

    it('publishes WORKER_JOINED when a new worker is discovered', async () => {
      mocks.workerPool.getAllWorkers
        .mockReturnValueOnce([])
        .mockReturnValue([makeWorker({ workerId: 'new-w1', status: WorkerStatus.ONLINE })]);

      await service.tick();

      expect(mocks.redis.publish).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining(ClusterEventType.WORKER_JOINED),
      );
      const call = mocks.redis.publish.mock.calls.find((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_JOINED),
      )!;
      const event = JSON.parse(call[1] as string) as ClusterEvent;
      expect(event.workerId).toBe('new-w1');
    });

    it('does not publish WORKER_JOINED when the same workers are rediscovered', async () => {
      const existingWorker = makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE });
      mocks.workerPool.getAllWorkers.mockReturnValue([existingWorker]);

      await service.tick();

      const joinCalls = mocks.redis.publish.mock.calls.filter((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_JOINED),
      );
      expect(joinCalls).toHaveLength(0);
    });

    it('does not publish WORKER_JOINED for a dead worker rediscovered on promotion', async () => {
      // A promoted leader re-discovers a pruned dead worker from its lingering `info` key; the
      // same tick's handleDeadWorkers publishes WORKER_LEFT for it, so a join would be noise.
      const dead = makeWorker({ workerId: 'ghost-w1', status: WorkerStatus.OFFLINE });
      const live = makeWorker({ workerId: 'fresh-w1', status: WorkerStatus.ONLINE });
      const pool: WorkerRecord[] = [];
      mocks.workerPool.getAllWorkers.mockImplementation(() => [...pool]);
      mocks.workerPool.discoverWorkers.mockImplementation(() => {
        pool.push(dead, live);
        return Promise.resolve();
      });
      mocks.workerPool.getDeadWorkers.mockReturnValue([dead]);

      await service.tick();

      const joins = publishedEvents(mocks, ClusterEventType.WORKER_JOINED);
      expect(joins).toHaveLength(1);
      expect(joins[0].workerId).toBe('fresh-w1');
    });

    it('publishes WORKER_LEFT before removing a dead worker', async () => {
      mocks.workerPool.getAllWorkers.mockReturnValue([]);
      mocks.workerPool.getDeadWorkers.mockReturnValue([makeWorker({ workerId: 'dead-w1' })]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);

      await service.tick();

      expect(mocks.redis.publish).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining(ClusterEventType.WORKER_LEFT),
      );
      const call = mocks.redis.publish.mock.calls.find((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_LEFT),
      )!;
      const event = JSON.parse(call[1] as string) as ClusterEvent;
      expect(event.workerId).toBe('dead-w1');

      expect(mocks.workerPool.removeWorker).toHaveBeenCalledWith('dead-w1');
    });

    it('publishes WORKER_MEMORY_UPDATED after refreshing budgets', async () => {
      mocks.workerPool.getAllWorkers.mockReturnValue([]);
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        { workerId: 'w1', devices: [], lastReportAt: new Date().toISOString(), stale: false },
        { workerId: 'w2', devices: [], lastReportAt: new Date().toISOString(), stale: false },
      ]);

      await service.tick();

      expect(mocks.redis.publish).toHaveBeenCalledWith(
        CHANNEL,
        expect.stringContaining(ClusterEventType.WORKER_MEMORY_UPDATED),
      );
      const call = mocks.redis.publish.mock.calls.find((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_MEMORY_UPDATED),
      )!;
      const event = JSON.parse(call[1] as string) as ClusterEvent;
      expect(event.data!.workerCount).toBe(2);
    });

    it('does not publish WORKER_MEMORY_UPDATED when no budgets exist', async () => {
      mocks.workerPool.getAllWorkers.mockReturnValue([]);
      mocks.memoryBudget.getAllBudgets.mockReturnValue([]);

      await service.tick();

      const memoryCalls = mocks.redis.publish.mock.calls.filter((c: string[]) =>
        c[1].includes(ClusterEventType.WORKER_MEMORY_UPDATED),
      );
      expect(memoryCalls).toHaveLength(0);
    });

    it('continues reconciliation when redis.publish fails', async () => {
      mocks.workerPool.getAllWorkers
        .mockReturnValueOnce([])
        .mockReturnValue([makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE })]);
      mocks.redis.publish.mockRejectedValue(new Error('publish failed'));

      await service.tick();

      expect(mocks.memoryBudget.refreshAll).toHaveBeenCalledOnce();
      expect(mocks.lifecycle.getAllInstances).toHaveBeenCalled();
    });
  });

  describe('tick — refreshMetrics device labels', () => {
    it('sets distinct device_index labels for each device on a worker with multiple GPUs', async () => {
      mocks.workerPool.getAllWorkers.mockReturnValue([]);
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        {
          workerId: 'w1',
          lastReportAt: new Date().toISOString(),
          stale: false,
          devices: [
            {
              deviceIndex: 0,
              deviceType: 'gpu',
              totalBytes: 16e9,
              usedBytes: 4e9,
              availableBytes: 12e9,
            },
            {
              deviceIndex: 1,
              deviceType: 'gpu',
              totalBytes: 16e9,
              usedBytes: 2e9,
              availableBytes: 14e9,
            },
          ],
        },
      ]);

      const setSpy = vi.spyOn(deviceMemoryBytes, 'set');

      await service.tick();

      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w1', device_index: '0', state: 'total' },
        16e9,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w1', device_index: '1', state: 'total' },
        16e9,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w1', device_index: '0', state: 'used' },
        4e9,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w1', device_index: '1', state: 'used' },
        2e9,
      );

      setSpy.mockRestore();
    });

    describe('series removal (#254)', () => {
      /** A measured worker report in the shape MemoryBudgetService.getAllBudgets returns. */
      function deviceBudget(
        workerId: string,
        devices: Array<{ deviceIndex: number; usedBytes: number }>,
        stale = false,
      ): WorkerBudget {
        return {
          workerId,
          lastReportAt: new Date().toISOString(),
          stale,
          devices: devices.map((device) => ({
            deviceIndex: device.deviceIndex,
            deviceType: 'gpu',
            totalBytes: 16e9,
            usedBytes: device.usedBytes,
            availableBytes: 16e9 - device.usedBytes,
          })),
        };
      }

      /** The real gauge's current series (the device-memory gauge is registry-backed). */
      async function series(): Promise<
        Array<{ worker_id: string; device_index: string; state: string; value: number }>
      > {
        const { values } = await deviceMemoryBytes.get();
        return values.map((metric) => {
          const labels = metric.labels as Record<string, string | number>;
          return {
            worker_id: String(labels.worker_id),
            device_index: String(labels.device_index),
            state: String(labels.state),
            value: metric.value,
          };
        });
      }

      beforeEach(() => {
        deviceMemoryBytes.reset();
      });

      afterEach(() => {
        deviceMemoryBytes.reset();
      });

      it('removes every series once a worker departs', async () => {
        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [
            { deviceIndex: 0, usedBytes: 1e9 },
            { deviceIndex: 1, usedBytes: 2e9 },
          ]),
        ]);

        await service.tick();
        expect(await series()).toHaveLength(6);

        mocks.memoryBudget.getAllBudgets.mockReturnValue([]);
        await service.tick();

        expect((await series()).filter((value) => value.worker_id === 'w254a')).toEqual([]);
      });

      it('removes the series of a worker whose report went stale', async () => {
        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [{ deviceIndex: 0, usedBytes: 3e9 }]),
        ]);

        await service.tick();
        expect((await series()).filter((value) => value.worker_id === 'w254a')).toHaveLength(3);

        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [{ deviceIndex: 0, usedBytes: 3e9 }], true),
        ]);
        await service.tick();

        expect((await series()).filter((value) => value.worker_id === 'w254a')).toEqual([]);
      });

      it('removes a device that disappeared from a live worker and updates the survivor', async () => {
        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [
            { deviceIndex: 0, usedBytes: 1e9 },
            { deviceIndex: 1, usedBytes: 2e9 },
          ]),
        ]);

        await service.tick();

        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [{ deviceIndex: 0, usedBytes: 5e9 }]),
        ]);
        await service.tick();

        const after = await series();
        expect(after.filter((value) => value.device_index === '1')).toEqual([]);
        expect(
          after.find((value) => value.device_index === '0' && value.state === 'used')?.value,
        ).toBe(5e9);
      });

      it('does not resurrect removed series and stops tracking them', async () => {
        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254a', [{ deviceIndex: 0, usedBytes: 1e9 }]),
        ]);
        await service.tick();

        mocks.memoryBudget.getAllBudgets.mockReturnValue([]);
        await service.tick();

        const removeSpy = vi.spyOn(deviceMemoryBytes, 'remove');
        try {
          await service.tick();
          // The tracked set was swapped with the pass that removed the pair, so a further empty
          // tick has nothing left to remove.
          expect(removeSpy).not.toHaveBeenCalled();
        } finally {
          removeSpy.mockRestore();
        }
        expect(await series()).toEqual([]);
      });

      it('keeps the previous series when the pass throws and removes on the next tick', async () => {
        mocks.memoryBudget.getAllBudgets.mockReturnValue([
          deviceBudget('w254b', [{ deviceIndex: 0, usedBytes: 4e9 }]),
        ]);
        await service.tick();
        expect((await series()).filter((value) => value.worker_id === 'w254b')).toHaveLength(3);

        mocks.lifecycle.getAllInstances.mockRejectedValue(new Error('instances unavailable'));
        await expect(service.tick()).resolves.toBeUndefined();
        expect(mocks.logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ step: 'refreshMetrics' }),
          'Reconciliation step failed',
        );
        expect((await series()).filter((value) => value.worker_id === 'w254b')).toHaveLength(3);

        mocks.lifecycle.getAllInstances.mockResolvedValue([]);
        mocks.memoryBudget.getAllBudgets.mockReturnValue([]);
        await service.tick();

        expect((await series()).filter((value) => value.worker_id === 'w254b')).toEqual([]);
      });
    });
  });

  describe('tick — refreshMetrics pool bytes and instance-state age (#341)', () => {
    /** A measured worker report whose devices optionally carry a kvcached pool block. */
    function poolBudget(
      workerId: string,
      devices: Array<{
        deviceIndex: number;
        kvCache?: {
          totalBytes: number;
          usedBytes: number;
          preallocBytes: number;
          freeBytes: number;
        };
      }>,
    ): WorkerBudget {
      return {
        workerId,
        lastReportAt: new Date().toISOString(),
        stale: false,
        devices: devices.map((device) => ({
          deviceIndex: device.deviceIndex,
          deviceType: 'gpu',
          totalBytes: 16e9,
          usedBytes: 1e9,
          availableBytes: 15e9,
          ...(device.kvCache ? { kvCache: device.kvCache } : {}),
        })),
      };
    }

    const POOL = { totalBytes: 1000, usedBytes: 600, preallocBytes: 300, freeBytes: 100 };

    /** The real pool gauge's current series (registry-backed). */
    async function poolSeries(): Promise<
      Array<{ worker_id: string; device_index: string; state: string; value: number }>
    > {
      const { values } = await poolBytes.get();
      return values.map((metric) => {
        const labels = metric.labels as Record<string, string | number>;
        return {
          worker_id: String(labels.worker_id),
          device_index: String(labels.device_index),
          state: String(labels.state),
          value: metric.value,
        };
      });
    }

    /** The real instance-state age gauge's current series. */
    async function ageSeries(): Promise<Array<{ state: string; value: number }>> {
      const { values } = await instanceStateAge.get();
      return values.map((metric) => {
        const labels = metric.labels as Record<string, string | number>;
        return { state: String(labels.state), value: metric.value };
      });
    }

    beforeEach(() => {
      poolBytes.reset();
      instanceStateAge.reset();
    });

    afterEach(() => {
      poolBytes.reset();
      instanceStateAge.reset();
    });

    it('sets all four pool states for a device that reports kvCache', async () => {
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        poolBudget('w341', [{ deviceIndex: 0, kvCache: POOL }]),
      ]);
      const setSpy = vi.spyOn(poolBytes, 'set');

      await service.tick();

      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w341', device_index: '0', state: 'total' },
        1000,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w341', device_index: '0', state: 'used' },
        600,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w341', device_index: '0', state: 'prealloc' },
        300,
      );
      expect(setSpy).toHaveBeenCalledWith(
        { worker_id: 'w341', device_index: '0', state: 'free' },
        100,
      );
      expect(await poolSeries()).toHaveLength(4);

      setSpy.mockRestore();
    });

    it('emits no pool series for a device that reports no kvCache', async () => {
      mocks.memoryBudget.getAllBudgets.mockReturnValue([poolBudget('w341', [{ deviceIndex: 0 }])]);
      const setSpy = vi.spyOn(poolBytes, 'set');

      await service.tick();

      expect(setSpy).not.toHaveBeenCalled();
      expect(await poolSeries()).toEqual([]);

      setSpy.mockRestore();
    });

    it('removes all four pool states when a device stops reporting kvCache', async () => {
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        poolBudget('w341', [{ deviceIndex: 0, kvCache: POOL }]),
      ]);
      await service.tick();
      expect(await poolSeries()).toHaveLength(4);

      mocks.memoryBudget.getAllBudgets.mockReturnValue([poolBudget('w341', [{ deviceIndex: 0 }])]);
      const removeSpy = vi.spyOn(poolBytes, 'remove');
      await service.tick();

      for (const state of ['total', 'used', 'prealloc', 'free']) {
        expect(removeSpy).toHaveBeenCalledWith({
          worker_id: 'w341',
          device_index: '0',
          state,
        });
      }
      expect(await poolSeries()).toEqual([]);

      removeSpy.mockRestore();
    });

    it('sets the age of the oldest instance in each state', async () => {
      const now = Date.now();
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'm1',
          instanceId: 'i1',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(now - 900_000).toISOString(),
        }),
        makeModelState({
          modelName: 'm1',
          instanceId: 'i2',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(now - 100_000).toISOString(),
        }),
        makeModelState({
          modelName: 'm2',
          instanceId: 'i3',
          state: ModelLifecycleState.ACTIVE,
          stateChangedAt: new Date(now - 5_000).toISOString(),
        }),
      ]);

      await service.tick();

      const ages = await ageSeries();
      // One series per occupied state, not one per instance.
      expect(ages.map((entry) => entry.state).sort()).toEqual(['ACTIVE', 'STARTING']);
      const starting = ages.find((entry) => entry.state === 'STARTING');
      expect(starting?.value).toBeGreaterThanOrEqual(900);
      expect(starting?.value).toBeLessThan(905);
      const active = ages.find((entry) => entry.state === 'ACTIVE');
      expect(active?.value).toBeGreaterThanOrEqual(5);
      expect(active?.value).toBeLessThan(10);
    });

    it('removes the age series of a state whose last instance leaves', async () => {
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'm1',
          state: ModelLifecycleState.STARTING,
          stateChangedAt: new Date(Date.now() - 1_000).toISOString(),
        }),
      ]);
      await service.tick();
      expect((await ageSeries()).map((entry) => entry.state)).toEqual(['STARTING']);

      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      const removeSpy = vi.spyOn(instanceStateAge, 'remove');
      await service.tick();

      expect(removeSpy).toHaveBeenCalledWith({ state: 'STARTING' });
      expect(await ageSeries()).toEqual([]);

      removeSpy.mockRestore();
    });
  });

  describe('start / stop', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      service.stop();
      vi.useRealTimers();
    });

    it('start creates an interval that fires tick', async () => {
      service.start();
      expect(mocks.workerPool.discoverWorkers).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();
    });

    it('stop clears the interval', async () => {
      service.start();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();

      service.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.workerPool.discoverWorkers).toHaveBeenCalledOnce();
    });

    it('start is idempotent', () => {
      service.start();
      service.start();

      expect(mocks.logger.info).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 5 (#277): shared-pool pressure response. The evaluator is off by
  // default (DEFAULT_CONFIG.poolPressureEnabled: false) and inert without its
  // collaborators — every test here opts in via config + withEviction.
  // -------------------------------------------------------------------------
  describe('tick — pool pressure eviction (#277)', () => {
    /** One worker, one device, kvcached pool 16 GB total. */
    function pressureBudget(
      overrides: {
        usedBytes?: number;
        totalBytes?: number;
        stale?: boolean;
        omitKvCache?: boolean;
        workerId?: string;
        deviceIndex?: number;
      } = {},
    ) {
      const usedBytes = overrides.usedBytes ?? 15_200_000_000;
      const totalBytes = overrides.totalBytes ?? 16_000_000_000;
      return {
        workerId: overrides.workerId ?? 'w1',
        devices: [
          {
            deviceIndex: overrides.deviceIndex ?? 0,
            deviceType: 'CUDA',
            totalBytes: 24_000_000_000,
            usedBytes: 20_000_000_000,
            availableBytes: 4_000_000_000,
            ...(overrides.omitKvCache
              ? {}
              : {
                  kvCache: {
                    totalBytes,
                    usedBytes,
                    preallocBytes: 0,
                    freeBytes: totalBytes - usedBytes,
                  },
                }),
          },
        ],
        lastReportAt: new Date().toISOString(),
        stale: overrides.stale ?? false,
      };
    }

    function enabledConfig(overrides: Partial<ReconciliationConfig> = {}): ReconciliationConfig {
      return { ...DEFAULT_CONFIG, poolPressureEnabled: true, ...overrides };
    }

    function createPressureService(config: ReconciliationConfig) {
      return createService(mocks, {
        config,
        withEviction: true,
        withNotifications: true,
        // The pressure wave reads pinned/memory tables via findAll — the default mock
        // returns [], so pinnedModels/memoryByModel stay empty in these tests.
        withModelRepository: true,
        // The stop-action reap reaches the worker via createWorkerClient (workerClient mock).
        withWorkerClient: true,
        // The teardown clears the instance's Postgres row; wired so V5/V6 can assert it.
        withInstanceRepository: true,
      });
    }

    function victimOf(modelName: string, overrides: Partial<InstanceState> = {}): InstanceState {
      return makeModelState({ modelName, workerId: 'w1', deviceIndices: [0], ...overrides });
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('V1: does nothing when the feature is disabled — with collaborators wired (#277 gate itself)', async () => {
      service = createPressureService(enabledConfig({ poolPressureEnabled: false }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha'), victimOf('beta')]);

      await service.tick();

      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();
      expect(mocks.sleepWake.stopModel).not.toHaveBeenCalled();
    });

    it('V1: fires only after debounceTicks consecutive triggering ticks, then resets', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 3 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        victimOf('alpha', { state: ModelLifecycleState.ACTIVE }),
        victimOf('beta', { state: ModelLifecycleState.SLEEPING }),
      ]);

      // Tick 1 and 2: pressure but below debounce — no action.
      await service.tick();
      await service.tick();
      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();

      // Tick 3: debounce reached — one response wave. The default selectVictims returns no
      // victims, so this test provides both group instances for the teardown assertions.
      const alpha = victimOf('alpha', { state: ModelLifecycleState.ACTIVE });
      const beta = victimOf('beta', { state: ModelLifecycleState.SLEEPING });
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: alpha.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
        {
          instanceId: beta.instanceId,
          modelName: 'beta',
          state: ModelLifecycleState.SLEEPING,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);
      await service.tick();
      expect(mocks.eviction.selectVictims).toHaveBeenCalledOnce();
      expect(mocks.sleepWake.stopModel).toHaveBeenCalledTimes(2);

      // Pressure clears: counters reset, next sustained episode debounces again.
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        pressureBudget({ usedBytes: 1_000_000_000 }),
      ]);
      mocks.eviction.selectVictims.mockClear();
      mocks.sleepWake.stopModel.mockClear();
      await service.tick();
      await service.tick();
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      await service.tick();
      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();
    });

    it('V2: telemetry tolerance — absent kvCache, zero total, and stale budgets never fire', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        pressureBudget({ omitKvCache: true }),
        pressureBudget({ totalBytes: 0 }),
        pressureBudget({ stale: true }),
        // A healthy non-pressured device keeps its counter at zero even beside fired ones.
        pressureBudget({ usedBytes: 1_000, deviceIndex: 1 }),
      ]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha'), victimOf('beta')]);

      await service.tick();
      await service.tick();
      await service.tick();

      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();
      expect(mocks.sleepWake.stopModel).not.toHaveBeenCalled();
    });

    it('V2: a stale window resets the debounce counter — it does not survive telemetry gaps', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 3 }));
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha'), victimOf('beta')]);

      // Two triggering ticks accumulate weight…
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      await service.tick();
      await service.tick();

      // …then telemetry goes stale: the counter must reset to zero, not freeze.
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget({ stale: true })]);
      await service.tick();

      // A single fresh over-threshold report after the gap is NOT enough to fire (debounce 3).
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      await service.tick();
      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();
      expect(mocks.sleepWake.stopModel).not.toHaveBeenCalled();

      // Only the full consecutive run fires.
      await service.tick();
      await service.tick();
      expect(mocks.eviction.selectVictims).toHaveBeenCalledOnce();
    });

    it('V3: victim selection is scoped to the pressure device co-location group', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      const colocatedA = victimOf('alpha', { state: ModelLifecycleState.ACTIVE });
      const colocatedB = victimOf('beta', { state: ModelLifecycleState.SLEEPING });
      const otherDevice = victimOf('gamma', {
        state: ModelLifecycleState.ACTIVE,
        deviceIndices: [1],
      });
      const otherWorker = victimOf('delta', {
        state: ModelLifecycleState.ACTIVE,
        workerId: 'w2',
      });
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        colocatedA,
        colocatedB,
        otherDevice,
        otherWorker,
      ]);
      const victims: EvictionCandidate[] = [
        {
          instanceId: colocatedB.instanceId,
          modelName: 'beta',
          state: ModelLifecycleState.SLEEPING,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ];
      mocks.eviction.selectVictims.mockReturnValue(victims);

      await service.tick();

      expect(mocks.eviction.selectVictims).toHaveBeenCalledOnce();
      const [candidates, , requiredBytes, workerScope] = mocks.eviction.selectVictims.mock
        .calls[0] as unknown as [InstanceState[], Set<string>, number, Set<string>];
      // Only the device-0 group on w1 reaches the engine — the device-1 and w2 residents
      // are never candidates (single derivation via coLocationGroup).
      expect(candidates).toHaveLength(2);
      expect(candidates.map((c) => c.modelName).sort()).toEqual(['alpha', 'beta']);
      expect(workerScope).toEqual(new Set(['w1']));
      // Excess above the release target: 15.2 GB − floor(16 GB × 0.75) = 3.2 GB.
      expect(requiredBytes).toBe(15_200_000_000 - 12_000_000_000);
      expect(mocks.sleepWake.stopModel).toHaveBeenCalledOnce();
      expect(mocks.sleepWake.stopModel).toHaveBeenCalledWith('beta', colocatedB.instanceId, null);
    });

    it('V4: solo-device group — pressure fires but no victims are selected', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha')]);

      await service.tick();
      await service.tick();

      expect(mocks.eviction.selectVictims).not.toHaveBeenCalled();
      expect(mocks.sleepWake.stopModel).not.toHaveBeenCalled();
      expect(mocks.logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: 'w1', deviceIndex: 0 }),
        'Pool pressure on a solo-device group — nothing to evict',
      );
    });

    it('V5: engine budget respected — empty selection and breaker path skip teardown, recordEviction only on success', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha'), victimOf('beta')]);
      // Breaker open / capped / undersized all surface as an empty engine result.
      mocks.eviction.selectVictims.mockReturnValue([]);

      await service.tick();

      expect(mocks.eviction.selectVictims).toHaveBeenCalledOnce();
      expect(mocks.sleepWake.stopModel).not.toHaveBeenCalled();
      expect(mocks.eviction.recordEviction).not.toHaveBeenCalled();

      // Successful teardown records once per victim with the pressure reason.
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: 'inst-alpha',
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);
      await service.tick();
      expect(mocks.eviction.recordEviction).toHaveBeenCalledWith('pressure');
      expect(mocks.instanceRepository.delete).toHaveBeenCalledOnce();
    });

    it('V5: recordEviction per successful teardown — two-victim wave records twice', async () => {
      // Fresh service so the previous tick's fire consumed this device's counter; the
      // two-victim wave pins the per-success semantics (spec V5) and the Postgres row delete.
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([victimOf('alpha'), victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValue(victimOf('alpha'));
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: 'inst-alpha',
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
        {
          instanceId: 'inst-beta',
          modelName: 'beta',
          state: ModelLifecycleState.SLEEPING,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);
      await service.tick();
      expect(mocks.eviction.recordEviction).toHaveBeenCalledTimes(2);
      expect(mocks.instanceRepository.delete).toHaveBeenCalledTimes(2);
    });

    it('V6: stop action order per victim — stopModel, then runner reap (404 tolerated), then record', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      const victim = victimOf('alpha', {
        state: ModelLifecycleState.SLEEPING,
        runnerId: 'runner-1',
      });
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValue(victim);
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.SLEEPING,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      await service.tick();

      // Assert the order directly: vitest's toHaveBeenCalledBefore compares
      // invocationCallOrder across separate vi.fn() instances and misreports here.
      expect(mocks.sleepWake.stopModel.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.workerClient.stopRunner.mock.invocationCallOrder[0],
      );
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-1');
      expect(mocks.lifecycle.removeInstance).toHaveBeenCalledWith(
        'alpha',
        victim.instanceId,
        'runner-stopped',
      );
      expect(mocks.eviction.recordEviction).toHaveBeenCalledWith('pressure');
      expect(mocks.notifications.createNotification).toHaveBeenCalledOnce();
    });

    it('V6: 404 from the worker reap is tolerated; non-404 fails the victim in isolation', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      const victim = victimOf('alpha', { runnerId: 'runner-1' });
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValue(victim);
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      mocks.workerClient.stopRunner.mockRejectedValue(
        new WorkerHttpError('runner already gone', 404),
      );
      await service.tick();
      expect(mocks.eviction.recordEviction).toHaveBeenCalledWith('pressure');

      // A non-404 reap failure fails the victim — but never the step. Fresh service so the
      // debounce starts clean (the previous tick consumed this device's counter).
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.workerClient.stopRunner.mockRejectedValue(new Error('worker unreachable'));
      mocks.eviction.recordEviction.mockClear();
      await service.tick();
      expect(mocks.eviction.recordEviction).not.toHaveBeenCalled();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'alpha' }),
        'Pool-pressure victim teardown failed — isolated, remaining victims continue',
      );
    });

    it('V6: a non-404 reap failure reclassifies the stranded STOPPED record as ERROR', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      // Snapshot time: the victim is ACTIVE (so it is a group member); stopModel then
      // settles STOPPED (holds released) before the reap fails — the reclassify re-read (a
      // later getInstance call) finds the retained record in STOPPED and reclassifies it.
      const victim = victimOf('alpha', { runnerId: 'runner-1' });
      const stranded = { ...victim, state: ModelLifecycleState.STOPPED };
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValueOnce(victim).mockResolvedValue(stranded);
      mocks.workerPool.getWorker.mockReturnValue(
        makeWorker({ workerId: 'w1', status: WorkerStatus.ONLINE }),
      );
      mocks.workerClient.stopRunner.mockRejectedValue(new Error('worker unreachable'));
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      await service.tick();

      expect(mocks.lifecycle.transition).toHaveBeenCalledWith(
        'alpha',
        victim.instanceId,
        ModelLifecycleState.ERROR,
        { errorMessage: 'Pool-pressure teardown could not be confirmed (runner reap failed)' },
      );
      expect(mocks.eviction.recordEviction).not.toHaveBeenCalled();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'alpha' }),
        'Stranded pool-pressure victim reclassified STOPPED → ERROR',
      );
    });

    it('V6: silent reap skips are observable — no runnerId / unknown worker warn', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      // runnerId null (nothing dispatched yet) → the reap block skips with a warn.
      const victim = victimOf('alpha');
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValue(victim);
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      await service.tick();

      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'alpha', instanceId: victim.instanceId }),
        'Pool-pressure reap skipped: no runnerId or worker client (nothing dispatched yet)',
      );
      // The stop itself still completes — the skip is a bookkeeping gap, not a teardown failure.
      expect(mocks.eviction.recordEviction).toHaveBeenCalledWith('pressure');
    });

    it('V6: two fired devices in one tick share ONE maxPerCycle budget (#276-style union bound)', async () => {
      service = createPressureService(
        enabledConfig({ poolPressureDebounceTicks: 1, evictionMaxPerCycle: 2 }),
      );
      mocks.memoryBudget.getAllBudgets.mockReturnValue([
        pressureBudget({ deviceIndex: 0 }),
        pressureBudget({ deviceIndex: 1 }),
      ]);
      const victims = [
        {
          instanceId: 'inst-a0',
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
        {
          instanceId: 'inst-b0',
          modelName: 'beta',
          state: ModelLifecycleState.SLEEPING,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ];
      mocks.eviction.selectVictims.mockReturnValue(victims);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        victimOf('alpha'),
        victimOf('beta'),
        victimOf('gamma', { deviceIndices: [1] }),
        victimOf('delta', { deviceIndices: [1] }),
      ]);

      await service.tick();

      // Both devices fired (two engine calls) but the total stops are sliced to the shared
      // tick budget: device 0 spends it, device 1's wave is capped to zero stops.
      expect(mocks.eviction.selectVictims).toHaveBeenCalledTimes(2);
      expect(mocks.sleepWake.stopModel).toHaveBeenCalledTimes(2);
      expect(mocks.eviction.recordEviction).toHaveBeenCalledTimes(2);
    });

    it('V7: a concurrent user action colliding on the victim is logged and isolated, not thrown', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      const victim = victimOf('alpha');
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      // Instance vanished mid-wave (user stop won the race): the mocked stopModel rejects
      // exactly as the real one does when getInstance returns null (modelNotFound), inside
      // the per-victim try block.
      mocks.lifecycle.getInstance.mockResolvedValue(null);
      mocks.sleepWake.stopModel.mockRejectedValue(
        new ControlPlaneError(404, 'MODEL_NOT_FOUND', 'alpha/inst-alpha'),
      );
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      await expect(service.tick()).resolves.toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ modelName: 'alpha', instanceId: victim.instanceId }),
        'Pool-pressure victim teardown failed — isolated, remaining victims continue',
      );
    });

    it('V8: one EVICTION_TRIGGERED cluster event per victim with the pool-pressure payload', async () => {
      service = createPressureService(enabledConfig({ poolPressureDebounceTicks: 1 }));
      mocks.memoryBudget.getAllBudgets.mockReturnValue([pressureBudget()]);
      const victim = victimOf('alpha');
      mocks.lifecycle.getAllInstances.mockResolvedValue([victim, victimOf('beta')]);
      mocks.lifecycle.getInstance.mockResolvedValue(victim);
      mocks.eviction.selectVictims.mockReturnValue([
        {
          instanceId: victim.instanceId,
          modelName: 'alpha',
          state: ModelLifecycleState.ACTIVE,
          workerId: 'w1',
          memoryBytes: 8_000_000_000,
          lastInferenceAt: null,
          pinned: false,
        },
      ]);

      await service.tick();

      const evictionCalls: [string[], string][] = (
        mocks.redis.publish.mock.calls as unknown as [string[], string][]
      ).filter(([, payload]) => payload.includes(ClusterEventType.EVICTION_TRIGGERED));
      expect(evictionCalls).toHaveLength(1);
      const firstCall = evictionCalls.at(0);
      const event = JSON.parse(firstCall![1]) as ClusterEvent;
      expect(event.modelName).toBe('alpha');
      expect(event.workerId).toBe('w1');
      expect(event.data).toMatchObject({ deviceIndex: 0, trigger: 'pool-pressure' });
      expect(mocks.notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'danger',
          source: { type: 'model', name: 'alpha' },
        }),
      );
    });
  });

  describe('reconcileUnclaimedRunners — reverse sweep (#286)', () => {
    const WORKER_ID = 'w1';
    const MANAGEMENT_URL = 'http://w1:9000';

    function onlineWorker(workerId = WORKER_ID): WorkerRecord {
      return makeWorker({
        workerId,
        status: WorkerStatus.ONLINE,
        managementUrl: workerId === WORKER_ID ? MANAGEMENT_URL : `http://${workerId}:9000`,
      });
    }

    function runner(instanceId: string, runnerId = `runner-${instanceId}`) {
      return {
        runnerId,
        instanceId,
        modelName: `model-${instanceId}`,
        state: 'READY' as const,
        host: 'w1',
        port: 8000,
        enginePort: 8001,
      };
    }

    function buildSweepService() {
      return createService(mocks, { withWorkerClient: true, withNotifications: true });
    }

    it('stops an unclaimed runner only on the second consecutive observation', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-lost', 'runner-lost')]);
      const reapedBefore = await unclaimedCount('reaped');

      await sweep.tick();

      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(0);
      expect(await unclaimedCount('reaped')).toBe(reapedBefore);

      await sweep.tick();

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledOnce();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-lost');
      const events = publishedOrphanEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: ClusterEventType.RUNNER_ORPHANED,
        modelName: 'model-inst-lost',
        workerId: WORKER_ID,
        data: { runnerId: 'runner-lost', instanceId: 'inst-lost', reason: 'unclaimed' },
      });
      expect(mocks.notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Leaked runner stopped',
          variant: 'warning',
          source: { type: 'worker', name: WORKER_ID },
        }),
      );
      expect(await unclaimedCount('reaped')).toBe(reapedBefore + 1);
      expect(mocks.logger.info).toHaveBeenCalledWith(
        { workerId: WORKER_ID, runnerId: 'runner-lost', instanceId: 'inst-lost' },
        'Stopped leaked runner with no control-plane instance record',
      );
    });

    it('never touches a runner claimed by a retained STOPPED or ERROR record', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({
          modelName: 'stopped-model',
          instanceId: 'inst-stopped',
          state: ModelLifecycleState.STOPPED,
        }),
        makeModelState({
          modelName: 'error-model',
          instanceId: 'inst-error',
          state: ModelLifecycleState.ERROR,
        }),
      ]);
      mocks.workerClient.listRunners.mockResolvedValue([
        runner('inst-stopped'),
        runner('inst-error'),
      ]);

      await sweep.tick();
      await sweep.tick();

      expect(mocks.workerClient.listRunners).toHaveBeenCalledTimes(2);
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(0);
    });

    it('re-arms the confirmation window when a runner disappears from the registry', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);

      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-flaky')]);
      await sweep.tick();
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();

      // Gone this tick — the observation does not carry over.
      mocks.workerClient.listRunners.mockResolvedValue([]);
      await sweep.tick();
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();

      // Unclaimed again: the counter restarts, so this is observation 1, not 3.
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-flaky')]);
      await sweep.tick();
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();

      await sweep.tick();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledOnce();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-inst-flaky');
    });

    it('never reaps on a failed enumeration', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      mocks.workerClient.listRunners.mockRejectedValue(new Error('connect ECONNREFUSED'));

      await expect(sweep.tick()).resolves.toBeUndefined();
      await sweep.tick();

      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(0);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        { workerId: WORKER_ID, err: 'connect ECONNREFUSED' },
        'Runner enumeration failed — skipping unclaimed-runner sweep for this worker',
      );
    });

    it('refuses to reap when the control plane holds no instance records at all (mass divergence)', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      mocks.workerClient.listRunners.mockResolvedValue([
        runner('inst-a', 'runner-a'),
        runner('inst-b', 'runner-b'),
      ]);
      const refusedBefore = await unclaimedCount('refused_runner_sweep');

      await sweep.tick();
      await sweep.tick();

      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      const events = publishedOrphanEvents();
      // One event per worker per divergence episode: the second refused tick recounts the refusal
      // but must not repeat the red row.
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: ClusterEventType.RUNNER_ORPHANED,
        workerId: WORKER_ID,
        data: { reason: 'mass-divergence' },
      });
      expect(events[0]?.data).toMatchObject({ runnerIds: ['runner-a', 'runner-b'] });
      expect(await unclaimedCount('refused_runner_sweep')).toBe(refusedBefore + 2);
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: WORKER_ID }),
        expect.stringContaining('#241') as string,
      );

      // The refusal cleared the confirmation counters: a single live record must not turn the
      // next tick into an immediate reap.
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'survivor', instanceId: 'inst-survivor' }),
      ]);
      await sweep.tick();
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
    });

    it('reports the divergence again once it has cleared and returned', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-a', 'runner-a')]);

      // Diverged: one row.
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      await sweep.tick();
      expect(publishedOrphanEvents()).toHaveLength(1);

      // Cleared (the record is back, so nothing is unclaimed): the debounce set empties.
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-inst-a', instanceId: 'inst-a' }),
      ]);
      await sweep.tick();
      expect(publishedOrphanEvents()).toHaveLength(1);

      // A new episode is worth a new row.
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      await sweep.tick();
      expect(publishedOrphanEvents()).toHaveLength(2);
    });

    it('treats a surviving Postgres ledger row as a claim on its runner (#241)', async () => {
      // A live runner whose Redis record is gone but whose durable row survived is being recovered,
      // not leaked: the claimed set is Redis records ∪ Postgres rows.
      const sweep = createService(mocks, {
        withWorkerClient: true,
        withNotifications: true,
        withInstanceRepository: true,
      });
      mocks.instanceRepository.findAll.mockResolvedValue([
        {
          instanceId: 'inst-recovering',
          modelName: 'model-recovering',
          workerId: WORKER_ID,
          deviceIndices: [0],
          createdAt: new Date(),
          updatedAt: new Date(),
        } satisfies InstanceRecord,
      ]);
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-recovering', 'runner-rec')]);

      await sweep.tick();
      await sweep.tick();

      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(0);
    });

    it('does not refuse when only ledger rows exist (the pre-recovery tick)', async () => {
      // Redis holds no records at all, but the ledger does: nothing is unclaimed by construction,
      // so the mass-divergence refusal is not reachable — a truly unclaimed runner is still reaped.
      const sweep = createService(mocks, {
        withWorkerClient: true,
        withNotifications: true,
        withInstanceRepository: true,
      });
      mocks.instanceRepository.findAll.mockResolvedValue([
        {
          instanceId: 'inst-known',
          modelName: 'model-known',
          workerId: WORKER_ID,
          deviceIndices: [0],
          createdAt: new Date(),
          updatedAt: new Date(),
        } satisfies InstanceRecord,
      ]);
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-lost', 'runner-lost')]);

      // Only the sweep's own rows (worker-scoped): the row-side #328 guard publishes its own
      // cluster-wide refusal on the first tick (records are empty), which is a different surface.
      const sweepEvents = () =>
        publishedOrphanEvents().filter((event) => event.workerId !== undefined);

      await sweep.tick();
      expect(sweepEvents()).toHaveLength(0);
      expect(
        publishedOrphanEvents().some((event) => event.data?.reason === 'mass-divergence'),
      ).toBe(true);
      await sweep.tick();

      expect(sweepEvents()).toHaveLength(1);
      expect(sweepEvents()[0]?.data).toMatchObject({ reason: 'unclaimed' });
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-lost');
    });

    it('aborts the sweep without reaping when the instance read is partial', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-lost', 'runner-lost')]);
      // A per-key read failure is inconclusive: the record may exist and simply be unreadable.
      mocks.lifecycle.getAllInstances.mockRejectedValue(
        new Error('Instance-state read failed for one key: LOADING'),
      );

      await expect(sweep.tick()).resolves.toBeUndefined();
      await sweep.tick();

      expect(mocks.lifecycle.getAllInstances).toHaveBeenCalledWith({ strict: true });
      expect(mocks.workerClient.listRunners).not.toHaveBeenCalled();
      expect(mocks.workerClient.stopRunner).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(0);
    });

    it('caps reaps per cycle and drains the remainder on the next cycle', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      // Eight confirmed leaks against a per-cycle budget of five.
      const unclaimed = Array.from({ length: 8 }, (_, i) => runner(`inst-${i}`, `runner-${i}`));
      mocks.workerClient.listRunners.mockResolvedValue(unclaimed);

      await sweep.tick(); // observation 1
      await sweep.tick(); // observation 2: reaps up to the budget, defers the rest

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledTimes(5);
      expect(publishedOrphanEvents()).toHaveLength(5);
      // One summary line per cycle, not one per deferred runner.
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        { deferred: 3, maxPerCycle: 5 },
        'Unclaimed-runner reap budget exhausted — deferring the rest to the next cycle',
      );

      // The deferred runners stayed confirmed, so one more cycle finishes them.
      await sweep.tick();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledTimes(8);
      expect(publishedOrphanEvents()).toHaveLength(8);
    });

    it('keeps the confirmation armed when the stop fails, then reaps on retry', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-lost', 'runner-lost')]);

      await sweep.tick();

      mocks.workerClient.stopRunner.mockRejectedValueOnce(
        new WorkerHttpError('Worker DELETE /runners/runner-lost returned 500: boom', 500),
      );
      await sweep.tick();

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledOnce();
      expect(publishedOrphanEvents()).toHaveLength(0);
      expect(mocks.notifications.createNotification).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workerId: WORKER_ID, runnerId: 'runner-lost' }),
        'Failed to stop unclaimed runner — retrying next tick',
      );

      await sweep.tick();

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledTimes(2);
      expect(publishedOrphanEvents()).toHaveLength(1);
      expect(mocks.notifications.createNotification).toHaveBeenCalledOnce();
    });

    it('treats a 404 from the stop as reaped (runner already gone)', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      mocks.workerClient.listRunners.mockResolvedValue([runner('inst-lost', 'runner-lost')]);
      const reapedBefore = await unclaimedCount('reaped');

      await sweep.tick();
      mocks.workerClient.stopRunner.mockRejectedValueOnce(
        new WorkerHttpError('Worker DELETE /runners/runner-lost returned 404: gone', 404),
      );
      await sweep.tick();

      expect(publishedOrphanEvents()).toHaveLength(1);
      expect(await unclaimedCount('reaped')).toBe(reapedBefore + 1);
    });

    it('isolates a failing worker: another worker still reaps its own unclaimed runner', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker('w1'), onlineWorker('w2')]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'claimed-model', instanceId: 'inst-claimed' }),
      ]);
      // Workers are probed in pool order, one call each per tick: the odd calls are w1 (always
      // failing), the even calls w2 (always answering).
      let call = 0;
      mocks.workerClient.listRunners.mockImplementation(() => {
        call += 1;
        return call % 2 === 1
          ? Promise.reject(new Error('w1 unreachable'))
          : Promise.resolve([runner('inst-lost', 'runner-lost')]);
      });

      await sweep.tick();
      await sweep.tick();

      expect(mocks.workerClient.stopRunner).toHaveBeenCalledOnce();
      expect(mocks.workerClient.stopRunner).toHaveBeenCalledWith('runner-lost');
      expect(publishedOrphanEvents()).toHaveLength(1);
    });

    it('never enumerates when not the leader', async () => {
      const sweep = buildSweepService();
      mocks.workerPool.getAllWorkers.mockReturnValue([onlineWorker()]);
      mocks.leaderElection.isLeader = false;

      await sweep.tick();

      expect(mocks.workerClient.listRunners).not.toHaveBeenCalled();
    });
  });

  describe('tick — instance-table reconciliation mass-divergence guard (#328)', () => {
    function pgRow(instanceId: string, modelName = `model-${instanceId}`): InstanceRecord {
      return {
        instanceId,
        modelName,
        workerId: 'w1',
        deviceIndices: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } satisfies InstanceRecord;
    }

    /** The row-side guard alone: `createWorkerClient` stays unwired, so the sweep never runs and
     * the `refused` delta per tick comes only from `reconcileInstanceTable`. */
    function buildGuardService() {
      return createService(mocks, { withInstanceRepository: true });
    }

    /** A recovery snapshot marking `workerId` reachable and listing exactly these instances. */
    function snapshotListing(workerId: string, listedInstanceIds: string[]): FakeSnapshot {
      return new Map<string, SnapshotEntry>([
        [
          workerId,
          {
            reachable: true,
            runners: listedInstanceIds.map((instanceId) => ({
              runnerId: `runner-${instanceId}`,
              instanceId,
              modelName: `model-${instanceId}`,
              state: RunnerProcessState.READY,
              host: '127.0.0.1',
              port: 8000,
              enginePort: 8001,
            })),
          },
        ],
      ]);
    }

    it('refuses to prune instance rows when Redis holds no instance records at all (#328 mass divergence)', async () => {
      const guard = buildGuardService();
      mocks.instanceRepository.findAll.mockResolvedValue([
        pgRow('inst-a', 'model-a'),
        pgRow('inst-b', 'model-b'),
      ]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      const refusedBefore = await unclaimedCount('refused_row_guard');

      await guard.tick();

      // Nothing deleted: every row looking orphaned at once is divergence, not leakage.
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(await unclaimedCount('refused_row_guard')).toBe(refusedBefore + 1);
      const events = publishedOrphanEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: ClusterEventType.RUNNER_ORPHANED });
      expect(events[0]?.data).toMatchObject({
        reason: 'mass-divergence',
        instanceIds: ['inst-a', 'inst-b'],
        modelNames: ['model-a', 'model-b'],
      });
      // Cluster-wide refusal: no worker to attribute it to.
      expect(events[0]?.workerId).toBeUndefined();
      expect(mocks.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ instanceCount: 2 }),
        expect.stringContaining('#241') as string,
      );

      // Episode semantics: the second refused tick recounts the refusal, not the red row.
      await guard.tick();
      expect(await unclaimedCount('refused_row_guard')).toBe(refusedBefore + 2);
      expect(publishedOrphanEvents()).toHaveLength(1);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
    });

    it('does not trip when both stores are empty (legitimately empty cluster)', async () => {
      const guard = buildGuardService();
      const refusedBefore = await unclaimedCount('refused_row_guard');

      await guard.tick();

      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(await unclaimedCount('refused_row_guard')).toBe(refusedBefore);
      expect(publishedOrphanEvents()).toHaveLength(0);
    });

    it('still prunes a single orphaned row while other instance records exist', async () => {
      // Evidence-based prune (#241): the worker is reachable and its registry does not list the
      // orphaned row's instanceId — positive evidence of absence.
      const guard = createService(mocks, {
        withInstanceRepository: true,
        stateRecovery: { run: vi.fn().mockResolvedValue(snapshotListing('w1', ['inst-live'])) },
      });
      mocks.instanceRepository.findAll.mockResolvedValue([
        pgRow('inst-live', 'model-live'),
        pgRow('inst-lost', 'model-lost'),
      ]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-live', instanceId: 'inst-live' }),
      ]);
      const refusedBefore = await unclaimedCount('refused_row_guard');

      await guard.tick();

      expect(mocks.instanceRepository.delete).toHaveBeenCalledOnce();
      expect(mocks.instanceRepository.delete).toHaveBeenCalledWith('inst-lost');
      expect(mocks.logger.info).toHaveBeenCalledWith(
        { instanceId: 'inst-lost', modelName: 'model-lost' },
        'Pruned orphaned instance row (no matching Redis state)',
      );
      expect(publishedOrphanEvents()).toHaveLength(0);
      expect(await unclaimedCount('refused_row_guard')).toBe(refusedBefore);
    });

    it('prunes nothing when this tick produced no recovery snapshot', async () => {
      // No evidence is not evidence of absence: deleting without a snapshot is exactly the
      // destructive behaviour #241 removes.
      const guard = buildGuardService();
      mocks.instanceRepository.findAll.mockResolvedValue([
        pgRow('inst-live', 'model-live'),
        pgRow('inst-lost', 'model-lost'),
      ]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-live', instanceId: 'inst-live' }),
      ]);

      await guard.tick();

      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ instanceCount: 2 }),
        expect.stringContaining('no recovery snapshot') as string,
      );
    });

    it('keeps a row whose worker could not be probed', async () => {
      const guard = createService(mocks, {
        withInstanceRepository: true,
        stateRecovery: {
          run: vi
            .fn()
            .mockResolvedValue(
              new Map([['w1', { reachable: false, runners: null }]]) satisfies FakeSnapshot,
            ),
        },
      });
      mocks.instanceRepository.findAll.mockResolvedValue([pgRow('inst-lost', 'model-lost')]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-live', instanceId: 'inst-live' }),
      ]);

      await guard.tick();

      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 'inst-lost', reason: 'worker-unreachable' }),
        expect.any(String),
      );
    });

    it('clears the guard when records reappear and re-reports a later divergence', async () => {
      const guard = buildGuardService();
      mocks.instanceRepository.findAll.mockResolvedValue([pgRow('inst-a', 'model-a')]);

      // Diverged: one row.
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      await guard.tick();
      expect(publishedOrphanEvents()).toHaveLength(1);

      // Cleared: the record is back, so the row-side episode ends (and nothing is pruned).
      mocks.lifecycle.getAllInstances.mockResolvedValue([
        makeModelState({ modelName: 'model-a', instanceId: 'inst-a' }),
      ]);
      await guard.tick();
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
      expect(publishedOrphanEvents()).toHaveLength(1);

      // A new episode is worth a new row.
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      await guard.tick();
      expect(publishedOrphanEvents()).toHaveLength(2);
    });

    it("keeps the row-side episode armed across the sweep's workers-empty clear", async () => {
      // Both halves wired, getAllWorkers left at its default `[]`: the post-flush shape, where the
      // in-memory registry empties out during the tick and the sweep takes its workers-empty clear
      // path every cycle. That clear must not un-arm the row-side episode (reserved key preserved).
      const sweep = createService(mocks, {
        withInstanceRepository: true,
        withWorkerClient: true,
      });
      mocks.instanceRepository.findAll.mockResolvedValue([pgRow('inst-a', 'model-a')]);
      mocks.lifecycle.getAllInstances.mockResolvedValue([]);
      const refusedBefore = await unclaimedCount('refused_row_guard');

      await sweep.tick();
      await sweep.tick();

      expect(publishedOrphanEvents()).toHaveLength(1);
      expect(await unclaimedCount('refused_row_guard')).toBe(refusedBefore + 2);
      expect(mocks.instanceRepository.delete).not.toHaveBeenCalled();
    });
  });
});
