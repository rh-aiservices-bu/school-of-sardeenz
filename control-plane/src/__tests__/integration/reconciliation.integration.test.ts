import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClusterEventType,
  DeviceType,
  ModelLifecycleState,
  RunnerProcessState,
} from '@sardeenz/types';

import { canConnect, createHarness, type TestHarness } from './helpers/harness.js';
import { createMockRunner, type MockRunnerServer } from './helpers/mock-runner.js';
import { createMockWorker, type MockWorkerServer } from './helpers/mock-worker.js';
import { ReconciliationService, type ReconciliationConfig } from '../../services/reconciliation.js';
import { StateRecoveryService } from '../../services/state-recovery.js';
import { ClusterEventPublisher } from '../../services/cluster-events.js';
import { CatalogService } from '../../services/catalog-service.js';
import { WorkerClient } from '../../clients/worker.js';
import { RunnerClient } from '../../clients/runner.js';
import { redisKey } from '../../clients/redis.js';
import type { ControlPlaneComponents } from '@sardeenz/types';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

const AVAILABLE = await canConnect();

const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** Repo-root `runners.yaml` — the real catalog the recovery resolves protocols from. */
function runnersYamlPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'runners.yaml');
}

// Mirrors the unit-test DEFAULT_CONFIG: the reverse sweep is always on, so nothing here is opt-in
// beyond test duration and the delegate interval.
const CONFIG: ReconciliationConfig = {
  reconciliationIntervalSecs: 30,
  deployTimeoutSecs: 600,
  sleepTimeoutSecs: 300,
  missingRunnerProbeGraceSecs: 600,
  poolPressureEnabled: false,
  poolPressureThresholdPercent: 90,
  poolPressureReleaseTargetPercent: 75,
  poolPressureDebounceTicks: 3,
  evictionMaxPerCycle: 3,
  workerVanishedAfterTicks: 3,
};

/**
 * #286 end-to-end: a worker hosts a runner whose instance record the control plane lost. The
 * reverse sweep must see it through the real `GET /runners` contract and stop it — over real HTTP,
 * against real Redis/Postgres — only after a second consecutive observation.
 */
describe.skipIf(!AVAILABLE)('Reconciliation — unclaimed runner sweep integration (#286)', () => {
  const WORKER_ID = 'w-sweep';
  const MODEL = 'sweep-model';
  const LIVE_INSTANCE = 'inst-sweep-live';
  const LEAKED_INSTANCE = 'inst-sweep-leaked';

  let harness: TestHarness;
  let runner: MockRunnerServer;
  let worker: MockWorkerServer;

  beforeAll(async () => {
    runner = await createMockRunner();
    worker = await createMockWorker(runner);
  });

  afterAll(async () => {
    await worker.close();
    await runner.close();
  });

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    worker.stopRequests.length = 0;
    worker.setListedRunners([]);
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  /** Seed one model row plus the given instance records on the mock worker. */
  async function seedInstances(instanceIds: string[]): Promise<void> {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: '/models/sweep',
      requiredMemory: 1_000_000_000,
      deviceType: 'CUDA',
    });
    for (const instanceId of instanceIds) {
      await harness.lifecycle.createInstance(MODEL, instanceId, WORKER_ID);
    }
  }

  function buildService(): ReconciliationService {
    // #241: the recovery step produces the evidence snapshot the prune consumes; without it the
    // prune deletes nothing (and the #328 'still prunes' case could not pass).
    const stateRecovery = new StateRecoveryService({
      instanceRepository: harness.instanceRepository,
      modelRepository: harness.modelRepository,
      lifecycle: harness.lifecycle,
      workerPool: harness.workerPool,
      routingMap: harness.routingMap,
      memoryBudget: harness.memoryBudget,
      resolveProtocol: (runnerType: string) =>
        new CatalogService(
          harness.redis,
          harness.keyPrefix,
          runnersYamlPath(),
          silentLogger,
        ).resolveProtocolStrict(runnerType),
      createWorkerClient: (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
      createRunnerClient: (host: string, port: number) =>
        new RunnerClient({ host, port, timeoutMs: 5000 }),
      events: new ClusterEventPublisher(harness.redis, harness.keyPrefix),
      logger: silentLogger,
      stalledAfterTicks: 10,
    });

    return new ReconciliationService(
      harness.lifecycle,
      harness.workerPool,
      harness.memoryBudget,
      harness.routingMap,
      { isLeader: true },
      CONFIG,
      silentLogger,
      harness.redis,
      harness.keyPrefix,
      undefined,
      harness.instanceRepository,
      harness.modelRepository,
      (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
      undefined,
      undefined,
      undefined,
      undefined,
      stateRecovery,
    );
  }

  it('stops a runner whose instance record was deleted behind the control plane, on the second tick', async () => {
    await seedInstances([LIVE_INSTANCE]);
    worker.setListedRunners([
      {
        runnerId: 'runner-live',
        instanceId: LIVE_INSTANCE,
        modelName: MODEL,
        state: RunnerProcessState.READY,
        host: '127.0.0.1',
        port: 8000,
        enginePort: 8001,
      },
      {
        runnerId: 'runner-leaked',
        instanceId: LEAKED_INSTANCE,
        modelName: MODEL,
        state: RunnerProcessState.READY,
        host: '127.0.0.1',
        port: 8002,
        enginePort: 8003,
      },
    ]);

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      const service = buildService();

      await service.tick();
      expect(worker.stopRequests).toEqual([]);

      await service.tick();
      // Only the runner without a record is stopped; the claimed one keeps serving.
      expect(worker.stopRequests).toEqual(['runner-leaked']);

      const orphanEvents = events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED);
      expect(orphanEvents).toHaveLength(1);
      expect(orphanEvents[0]).toMatchObject({
        workerId: WORKER_ID,
        modelName: MODEL,
        data: { runnerId: 'runner-leaked', instanceId: LEAKED_INSTANCE, reason: 'unclaimed' },
      });
    } finally {
      await unsubscribe();
    }

    // The sweep only ever touches the runner process — the surviving record is intact.
    expect(await harness.lifecycle.getInstance(MODEL, LIVE_INSTANCE)).not.toBeNull();
  });

  it('refuses to reap anything when the control plane holds no instance records at all', async () => {
    // The #241 signature: Redis state is gone (simulated by dropping the instance keys).
    await seedInstances([LIVE_INSTANCE]);
    await harness.redis.del(redisKey(harness.keyPrefix, 'models', MODEL, LIVE_INSTANCE));
    worker.setListedRunners([
      {
        runnerId: 'runner-a',
        instanceId: 'inst-a',
        modelName: MODEL,
        state: RunnerProcessState.READY,
        host: '127.0.0.1',
        port: 8000,
        enginePort: 8001,
      },
      {
        runnerId: 'runner-b',
        instanceId: 'inst-b',
        modelName: MODEL,
        state: RunnerProcessState.READY,
        host: '127.0.0.1',
        port: 8002,
        enginePort: 8003,
      },
    ]);

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      const service = buildService();

      await service.tick();
      await service.tick();

      expect(worker.stopRequests).toEqual([]);
      const orphanEvents = events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED);
      // One refusal per worker per divergence episode, not per tick: the second refused tick
      // recounts `action: 'refused_runner_sweep'` but must not repeat the red row.
      expect(orphanEvents).toHaveLength(1);
      for (const event of orphanEvents) {
        expect(event.data).toMatchObject({ reason: 'mass-divergence' });
      }
    } finally {
      await unsubscribe();
    }
  });

  it('publishes the record-dropped event for a forced teardown, over the harness publisher', async () => {
    await seedInstances([LIVE_INSTANCE]);

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      // A forced stop drops a record that still claims a worker: the dashboard's Recent events
      // must show it, which only holds if the harness wires the same publisher production does.
      await harness.lifecycle.removeInstance(MODEL, LIVE_INSTANCE, 'operator-forced');

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED)).toHaveLength(1);
      });
      const [event] = events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED);
      expect(event).toMatchObject({
        type: ClusterEventType.RUNNER_ORPHANED,
        modelName: MODEL,
        workerId: WORKER_ID,
        data: {
          instanceId: LIVE_INSTANCE,
          disposition: 'operator-forced',
          reason: 'record-dropped',
        },
      });
      expect(await harness.lifecycle.getInstance(MODEL, LIVE_INSTANCE)).toBeNull();
    } finally {
      await unsubscribe();
    }
  });

  it('retains instance rows when Redis holds no instance records at all (#328)', async () => {
    // The #241 signature at full strength: Redis state is gone while the durable ledger still
    // holds the instance row whose runner keeps holding VRAM.
    await seedInstances([LIVE_INSTANCE]);
    await harness.instanceRepository.create({
      instanceId: LIVE_INSTANCE,
      modelName: MODEL,
      workerId: WORKER_ID,
      deviceIndices: [0],
    });

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      // Whole-flush on this harness's own test-DB connection: the instance records *and* the
      // worker's registration keys vanish, so the same tick that sees every row as orphaned also
      // empties the worker pool out from under the sweep.
      await harness.redis.flushdb();

      const service = buildService();
      await service.tick();
      await service.tick();

      // Acceptance criterion 1: the rows survived the tick that would have pruned them all.
      const rows = await harness.instanceRepository.findAll();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.instanceId).toBe(LIVE_INSTANCE);

      // Guard-tripped state is visible as one cluster event for the whole episode — the second
      // tick recounts the refusal but must not repeat the red row.
      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED)).toHaveLength(1);
      });
      const [event] = events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED);
      expect(event?.data).toMatchObject({
        reason: 'mass-divergence',
        instanceIds: [LIVE_INSTANCE],
        modelNames: [MODEL],
      });
      expect(event?.workerId).toBeUndefined();

      // No worker is reachable after the flush, so the sweep half made no stops either.
      expect(worker.stopRequests).toEqual([]);
    } finally {
      await unsubscribe();
    }
  });

  it('still prunes a single orphaned instance row over real stores (#328)', async () => {
    const ORPHAN_INSTANCE = 'inst-328-orphan';
    await seedInstances([LIVE_INSTANCE, ORPHAN_INSTANCE]);
    for (const instanceId of [LIVE_INSTANCE, ORPHAN_INSTANCE]) {
      await harness.instanceRepository.create({
        instanceId,
        modelName: MODEL,
        workerId: WORKER_ID,
        deviceIndices: [0],
      });
    }
    // Only the orphan's Redis record disappears: the live record keeps the guard from tripping, so
    // the per-row prune still heals this genuine leak (acceptance criterion 2).
    await harness.redis.del(redisKey(harness.keyPrefix, 'models', MODEL, ORPHAN_INSTANCE));

    const service = buildService();
    await service.tick();

    const rows = await harness.instanceRepository.findAll();
    expect(rows.map((r) => r.instanceId)).toEqual([LIVE_INSTANCE]);
  });

  it('reaps the instances of a worker that vanished before discovery (#403)', async () => {
    // The #403 shape: a worker whose registration keys are gone while a control plane was down.
    // Its instances are ACTIVE, so every pool-gated step skips them forever; the live worker's
    // identical instance must survive untouched.
    const GONE_WORKER = 'w-gone';
    const GONE_INSTANCE = 'inst-vanished-gone';

    await seedInstances([LIVE_INSTANCE]);
    for (const [instanceId, workerId] of [
      [LIVE_INSTANCE, WORKER_ID],
      [GONE_INSTANCE, GONE_WORKER],
    ] as const) {
      if (instanceId === GONE_INSTANCE) {
        await harness.lifecycle.createInstance(MODEL, instanceId, workerId);
      }
      await harness.lifecycle.transition(MODEL, instanceId, ModelLifecycleState.STARTING);
      await harness.lifecycle.transition(MODEL, instanceId, ModelLifecycleState.ACTIVE);
      await harness.instanceRepository.create({
        instanceId,
        modelName: MODEL,
        workerId,
        deviceIndices: [0],
      });
    }

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      const service = buildService();

      // The knob is 3: two completed scans arm the window, the third reaps.
      await service.tick();
      await service.tick();
      expect(await harness.lifecycle.getInstance(MODEL, GONE_INSTANCE)).not.toBeNull();

      await service.tick();

      expect(await harness.lifecycle.getInstance(MODEL, GONE_INSTANCE)).toBeNull();
      expect(await harness.lifecycle.getInstance(MODEL, LIVE_INSTANCE)).not.toBeNull();

      const rows = (await harness.instanceRepository.findAll()).map((r) => r.instanceId);
      expect(rows).toContain(LIVE_INSTANCE);
      expect(rows).not.toContain(GONE_INSTANCE);

      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      });
      const left = events.find((e) => e.type === ClusterEventType.WORKER_LEFT)!;
      expect(left.workerId).toBe(GONE_WORKER);
      expect(left.message).toBe(`Worker ${GONE_WORKER} is no longer registered`);

      // A vanished worker's rows are retired deliberately — this is never the mass-divergence
      // refusal (the live worker's record and row keep the cluster from looking empty).
      const massDivergence = events.filter(
        (e) => e.type === ClusterEventType.RUNNER_ORPHANED && e.data?.reason === 'mass-divergence',
      );
      expect(massDivergence).toHaveLength(0);
    } finally {
      await unsubscribe();
    }
  });
});

describe.skipIf(!AVAILABLE)('Reconciliation — dead worker key cleanup integration (#240)', () => {
  const WORKER_ID = 'w-240';

  let harness: TestHarness;

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  function buildService(): ReconciliationService {
    return new ReconciliationService(
      harness.lifecycle,
      harness.workerPool,
      harness.memoryBudget,
      harness.routingMap,
      { isLeader: true },
      CONFIG,
      { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      harness.redis,
      harness.keyPrefix,
      undefined,
      harness.instanceRepository,
      harness.modelRepository,
      (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
    );
  }

  it('a dead worker is reaped once and its Redis keys are deleted (#240)', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: 'http://w-240:9100',
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });
    const infoKey = redisKey(harness.keyPrefix, 'workers', WORKER_ID, 'info');
    const heartbeatKey = redisKey(harness.keyPrefix, 'workers', WORKER_ID, 'heartbeat');
    const memoryKey = redisKey(harness.keyPrefix, 'workers', WORKER_ID, 'memory');

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      const service = buildService();

      await service.tick(); // fresh heartbeat → ONLINE, no events
      expect(events.filter((e) => e.type === ClusterEventType.WORKER_LEFT)).toHaveLength(0);
      expect(await harness.redis.exists(infoKey, heartbeatKey, memoryKey)).toBe(3);

      await harness.redis.del(heartbeatKey); // the crash signature

      await service.tick();
      // The publish returns before the subscriber's socket delivers the message, so settle on the
      // event rather than assuming it landed by the time tick() resolves.
      await vi.waitFor(() => {
        expect(events.filter((e) => e.type === ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      });
      expect(await harness.redis.exists(infoKey, heartbeatKey, memoryKey)).toBe(0);

      await service.tick();
      expect(events.filter((e) => e.type === ClusterEventType.WORKER_LEFT)).toHaveLength(1);
      expect(events.filter((e) => e.type === ClusterEventType.WORKER_JOINED)).toHaveLength(0);
    } finally {
      await unsubscribe();
    }
  });
});
