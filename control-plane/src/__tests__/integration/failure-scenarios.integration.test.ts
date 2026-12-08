import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClusterEventType,
  DeviceType,
  ModelLifecycleState,
  ModelState,
  Protocol,
  RunnerProcessState,
  RunnerState,
} from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

import {
  canConnect,
  createHarness,
  createReplicaHarness,
  leaderDependency,
  rebuildHarnessGraph,
  type LeaderCell,
  type TestHarness,
} from './helpers/harness.js';
import { createMockRunner, type MockRunnerServer } from './helpers/mock-runner.js';
import { createMockWorker, type MockWorkerServer } from './helpers/mock-worker.js';
import {
  ReconciliationService,
  type ReconciliationConfig,
  type ReconciliationLogger,
} from '../../services/reconciliation.js';
import { StateRecoveryService } from '../../services/state-recovery.js';
import { ClusterEventPublisher } from '../../services/cluster-events.js';
import { CatalogService } from '../../services/catalog-service.js';
import { WorkerClient } from '../../clients/worker.js';
import { RunnerClient } from '../../clients/runner.js';
import { redisKey } from '../../clients/redis.js';
import { registerInternalRoutes } from '../../routes/internal.js';
import { registerModelRoutes } from '../../routes/models.js';
import { ControlPlaneError } from '../../errors.js';
import { registry } from '../../health/metrics.js';
import type { RouteDeps } from '../../routes/deps.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

interface WakeResponse {
  accepted: boolean;
  modelName: string;
  currentState: string;
  message: string;
}

const AVAILABLE = await canConnect();

// The reconciliation exemplar's config, with a 1 s deploy timeout so a stranded STARTING instance
// is recoverable within a scenario instead of after ten minutes. The runner-probe grace stays long
// so scenarios that deliberately strand a STARTING instance are never reaped by that path.
const CONFIG: ReconciliationConfig = {
  reconciliationIntervalSecs: 30,
  deployTimeoutSecs: 1,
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
 * Scripted failure scenarios (#340). Nothing else in the suite kills a dependency while the
 * platform is working, so the M21 fixes had no test proving them: this file flushes Redis
 * (scenario 1, the #328 guard), strands a wake across a control-plane rebuild (scenario 2), kills
 * a worker mid-launch (scenario 3) and races two wake triggers (scenario 4a, #303). #329 adds two
 * standby-failover scenarios over two live graphs: a follower's refusal followed by the leader's
 * single wake, and a durable move transaction resumed by the standby after a mid-flight handover.
 *
 * Failure injection follows D10 — in-process only: Redis loss is a `FLUSHDB` of this harness's
 * DB-1 keyspace (never `SHUTDOWN`, which would kill the CI service container), control-plane loss
 * is `rebuildHarnessGraph` over the same stores, worker/runner loss is `close()` of the mock
 * servers. Every assertion reads state (Postgres rows, Redis records, routing entries, metric
 * deltas, cluster events), never just an HTTP status, and every wait is bounded.
 */
describe.skipIf(!AVAILABLE)('Failure scenarios — control-plane integration (#340)', () => {
  const WORKER_ID = 'w-340';
  const MEM = 8_000_000_000;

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
    runner.setHangWake(false);
    runner.setActiveRequests(0);
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  interface CapturedLine {
    fields: Record<string, unknown>;
    msg: string;
  }

  /** A reconciliation logger that records every line, so log-surface assertions are real. */
  function capturingLogger(): {
    logger: ReconciliationLogger;
    captured: {
      debugs: CapturedLine[];
      infos: CapturedLine[];
      warns: CapturedLine[];
      errors: CapturedLine[];
    };
  } {
    const captured = {
      debugs: [] as CapturedLine[],
      infos: [] as CapturedLine[],
      warns: [] as CapturedLine[],
      errors: [] as CapturedLine[],
    };
    return {
      captured,
      logger: {
        debug: (fields, msg) => captured.debugs.push({ fields, msg }),
        info: (fields, msg) => captured.infos.push({ fields, msg }),
        warn: (fields, msg) => captured.warns.push({ fields, msg }),
        error: (fields, msg) => captured.errors.push({ fields, msg }),
      },
    };
  }

  /** Repo-root `runners.yaml` — the real catalog the recovery resolves protocols from. */
  function runnersYamlPath(): string {
    return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'runners.yaml');
  }

  const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

  interface ServiceOptions {
    /**
     * Wire the #241 recovery step (default true). `false` models the pre-#241 posture, where
     * nothing re-adopts and the #328 guard is the only protection — the #340 guard scenario's
     * subject is the guard itself.
     */
    stateRecovery?: boolean;
    stalledAfterTicks?: number;
    /** Override the strict catalog resolution (the deferral scenario). */
    resolveProtocol?: (runnerType: string) => Promise<Protocol | null>;
    /**
     * Leader verdict for this reconciliation graph (default `{ isLeader: true }`). #329 flips it
     * mid-test so the standby graph runs the tick the old leader must not.
     */
    leader?: { readonly isLeader: boolean };
    /**
     * Config overrides on top of {@link CONFIG}. #329 parks a replacement start for as long as the
     * handover takes, which the 1 s deploy timeout that strands STARTING instances elsewhere in
     * this file would otherwise reap as stuck.
     */
    config?: Partial<ReconciliationConfig>;
  }

  function buildService(
    h: TestHarness,
    logger: ReconciliationLogger,
    options: ServiceOptions = {},
  ): ReconciliationService {
    const stateRecovery =
      options.stateRecovery === false
        ? undefined
        : new StateRecoveryService({
            instanceRepository: h.instanceRepository,
            modelRepository: h.modelRepository,
            lifecycle: h.lifecycle,
            workerPool: h.workerPool,
            routingMap: h.routingMap,
            memoryBudget: h.memoryBudget,
            resolveProtocol:
              options.resolveProtocol ??
              ((runnerType: string) =>
                new CatalogService(
                  h.redis,
                  h.keyPrefix,
                  runnersYamlPath(),
                  silentLogger,
                ).resolveProtocolStrict(runnerType)),
            createWorkerClient: (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
            createRunnerClient: (host: string, port: number) =>
              new RunnerClient({ host, port, timeoutMs: 5000 }),
            events: new ClusterEventPublisher(h.redis, h.keyPrefix),
            logger,
            stalledAfterTicks: options.stalledAfterTicks ?? 10,
          });

    return new ReconciliationService(
      h.lifecycle,
      h.workerPool,
      h.memoryBudget,
      h.routingMap,
      options.leader ?? { isLeader: true },
      { ...CONFIG, ...options.config },
      logger,
      h.redis,
      h.keyPrefix,
      undefined,
      h.instanceRepository,
      h.modelRepository,
      (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
      h.moveOrchestration,
      undefined,
      undefined,
      undefined,
      stateRecovery,
    );
  }

  /**
   * Current value of one counter series. Metrics live on a single process-global registry
   * (`health/metrics.ts`) and are never reset between tests, so every assertion is a **delta**
   * from a baseline captured inside the test.
   */
  async function counterTotal(name: string, labels?: Record<string, string>): Promise<number> {
    const metric = registry.getSingleMetric(name);
    if (!metric) throw new Error(`metric ${name} is not registered`);
    const snapshot = await metric.get();
    let total = 0;
    for (const series of snapshot.values) {
      if (labels && !Object.entries(labels).every(([k, v]) => series.labels[k] === v)) continue;
      total += series.value;
    }
    return total;
  }

  /** Bounded poll (50 ms) — no unbounded waits, so every scenario stays well under 30 s. */
  async function until(
    what: string,
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 5000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await predicate()) return;
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function registerWorker(managementUrl: string): Promise<void> {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });
  }

  /** Deploy one instance straight through the orchestration service (the sleep-wake exemplar). */
  async function deployModel(
    h: TestHarness,
    targetRunner: MockRunnerServer,
    targetWorker: MockWorkerServer,
    modelName: string,
    instanceId: string,
  ): Promise<void> {
    await h.registerWorker({
      workerId: WORKER_ID,
      managementUrl: targetWorker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    await h.modelRepository.create({
      name: modelName,
      runnerType: 'vllm',
      modelPath: `/models/${modelName}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });

    await h.lifecycle.createInstance(modelName, instanceId, WORKER_ID);
    await h.lifecycle.transition(modelName, instanceId, ModelLifecycleState.STARTING);

    targetRunner.setHealthState(RunnerState.READY);

    await h.deployOrchestration.deployModel({
      protocol: Protocol.openai,
      modelName,
      instanceId,
      workerId: WORKER_ID,
      runnerType: 'vllm',
      modelPath: `/models/${modelName}`,
      requiredMemory: MEM,
      tensorParallel: 1,
      devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    });
  }

  /** A Fastify app over the harness graph with the internal wake routes mounted. */
  async function buildInternalApp(
    h: TestHarness,
    leader: { readonly isLeader: boolean } = { isLeader: true },
  ): Promise<FastifyInstance> {
    const deps = {
      config: {},
      modelRepository: h.modelRepository,
      instanceRepository: h.instanceRepository,
      lifecycle: h.lifecycle,
      memoryBudget: h.memoryBudget,
      workerPool: h.workerPool,
      routingMap: h.routingMap,
      placement: h.placement,
      eviction: h.eviction,
      sleepWake: h.sleepWake,
      deployOrchestration: h.deployOrchestration,
      leaderElection: leader,
      notifications: { createNotification: () => Promise.resolve() },
      createRunnerClient: (host: string, port: number) =>
        new RunnerClient({ host, port, timeoutMs: 5000 }),
    } as unknown as RouteDeps;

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

  /**
   * A Fastify app over the harness graph with the model routes mounted. `POST
   * /api/v1/models/:name/instances` runs the real launch path (catalog lookup, placement,
   * capacity reservation, background deploy), which is what scenario 3 kills mid-flight.
   */
  async function buildModelsApp(
    h: TestHarness,
    leader: { readonly isLeader: boolean } = { isLeader: true },
  ): Promise<FastifyInstance> {
    const runnersYamlPath = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'runners.yaml',
    );
    const deps = {
      config: { weightsDir: '/models' },
      modelRepository: h.modelRepository,
      instanceRepository: h.instanceRepository,
      lifecycle: h.lifecycle,
      memoryBudget: h.memoryBudget,
      workerPool: h.workerPool,
      routingMap: h.routingMap,
      placement: h.placement,
      eviction: h.eviction,
      sleepWake: h.sleepWake,
      deployOrchestration: h.deployOrchestration,
      moveOrchestration: h.moveOrchestration,
      leaderElection: leader,
      notifications: { createNotification: () => Promise.resolve() },
      catalogService: new CatalogService(h.redis, h.keyPrefix, runnersYamlPath, {
        info: () => {},
        warn: () => {},
        error: () => {},
      }),
      createRunnerClient: (host: string, port: number) =>
        new RunnerClient({ host, port, timeoutMs: 5000 }),
      createWorkerClient: (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
    } as unknown as RouteDeps;

    const app = Fastify({ logger: false });
    app.setErrorHandler((error: Error & { statusCode?: number; code?: string }, _req, reply) => {
      return reply.code(error.statusCode ?? 500).send({ error: error.message, code: error.code });
    });
    registerModelRoutes(app, deps);
    await app.ready();
    return app;
  }

  function deviceAvailableBytes(h: TestHarness): number {
    const budget = h.memoryBudget.getAllBudgets().find((b) => b.workerId === WORKER_ID);
    const device = budget?.devices.find((d) => d.deviceIndex === 0);
    if (!device) throw new Error(`no memory budget for ${WORKER_ID}/0`);
    return device.availableBytes;
  }

  it('redis loss: flushed keyspace leaves Postgres rows intact and the guard visible', async () => {
    const MODEL = 'redis-loss-model';
    const INSTANCE_ID = 'inst-redis-loss';

    await registerWorker(worker.url);
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });
    await harness.lifecycle.createInstance(MODEL, INSTANCE_ID, WORKER_ID);
    await harness.instanceRepository.create({
      instanceId: INSTANCE_ID,
      modelName: MODEL,
      workerId: WORKER_ID,
      deviceIndices: [0],
    });

    // Redis loss (D10): the harness's own DB-1 keyspace goes away; the durable ledger does not.
    await harness.redis.flushdb();

    // Workers re-announce after Redis loss — the mock's runner registry lives in its own process,
    // so only the worker keys need recreating. This also arms the runner sweep, so the guard is
    // exercised on both of its surfaces at once.
    await registerWorker(worker.url);
    worker.setListedRunners([
      {
        runnerId: 'runner-redis-loss',
        instanceId: INSTANCE_ID,
        modelName: MODEL,
        state: RunnerProcessState.READY,
        host: runner.host,
        port: runner.port,
        enginePort: runner.port + 1,
      },
    ]);

    const refusedBaseline = await counterTotal(
      'sardeenz_control_plane_reconciliation_unclaimed_runners_total',
      { action: 'refused_row_guard' },
    );

    const events: ClusterEvent[] = [];
    const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
    try {
      const { logger, captured } = capturingLogger();
      // The recovery step stays unwired on purpose: this scenario is the #328 guard's own
      // coverage (#241's wired behaviour is the 'Redis-loss recovery' describe below).
      const service = buildService(harness, logger, { stateRecovery: false });
      await service.tick();
      await service.tick();

      // #328's acceptance criterion: rows the pre-guard code pruned wholesale are still there.
      const rows = await harness.instanceRepository.findAll();
      expect(rows.map((r) => r.instanceId)).toEqual([INSTANCE_ID]);

      // Nothing is reaped on either surface: no runner stopped, no record dropped.
      expect(worker.stopRequests).toEqual([]);
      expect(await harness.lifecycle.getInstance(MODEL, INSTANCE_ID)).toBeNull();

      // Guard surface 1 — one RUNNER_ORPHANED row for the whole instance-table episode (no
      // workerId: it is the ledger-side guard, not a per-worker observation).
      await until('the instance-table mass-divergence event', () =>
        events.some((e) => e.type === ClusterEventType.RUNNER_ORPHANED && e.workerId === undefined),
      );
      const tableEvents = events.filter(
        (e) => e.type === ClusterEventType.RUNNER_ORPHANED && e.workerId === undefined,
      );
      expect(tableEvents).toHaveLength(1);
      expect(tableEvents[0]?.data).toMatchObject({
        reason: 'mass-divergence',
        instanceIds: [INSTANCE_ID],
        modelNames: [MODEL],
      });

      // Guard surface 2 — the row-guard refusal counter. Asserted as a delta ≥ 1, never an exact
      // total: the guard counts per tick, and with the recovery step unwired nothing adopts, so
      // two ticks both refuse.
      const refusedAfter = await counterTotal(
        'sardeenz_control_plane_reconciliation_unclaimed_runners_total',
        { action: 'refused_row_guard' },
      );
      expect(refusedAfter - refusedBaseline).toBeGreaterThanOrEqual(1);

      // Guard surface 3 — the log line (prose: assert the notion, not the wording).
      expect(captured.errors.some((line) => /mass divergence/i.test(line.msg))).toBe(true);
    } finally {
      await unsubscribe();
    }
  });

  it('control-plane loss mid-wake: rebuild over the same stores recovers to terminal ERROR', async () => {
    const MODEL_A = 'cp-loss-active';
    const INSTANCE_A = 'inst-cp-loss-active';
    const MODEL_B = 'cp-loss-waking';
    const INSTANCE_B = 'inst-cp-loss-waking';

    await deployModel(harness, runner, worker, MODEL_A, INSTANCE_A);
    await deployModel(harness, runner, worker, MODEL_B, INSTANCE_B);

    // Sleep B so the wake below is the one a restart strands.
    runner.setActiveRequests(0);
    await harness.sleepWake.sleepModel(
      MODEL_B,
      INSTANCE_B,
      new RunnerClient({ host: runner.host, port: runner.port }),
    );
    expect((await harness.lifecycle.getInstance(MODEL_B, INSTANCE_B))?.state).toBe(
      ModelLifecycleState.SLEEPING,
    );

    // The accepted wake trigger, exactly as routes/internal.ts performs it: the route claims
    // SLEEPING → STARTING and then runs the wake in the background (`claimed: true` — since #323 a
    // direct call against a STARTING instance without the flag is a counted no-op).
    runner.setHangWake(true);
    await harness.lifecycle.transition(MODEL_B, INSTANCE_B, ModelLifecycleState.STARTING);
    const abandoned = harness.sleepWake.wakeModel(
      MODEL_B,
      INSTANCE_B,
      new RunnerClient({ host: runner.host, port: runner.port, timeoutMs: 60_000 }),
      { claimed: true },
    );
    // Its rejection only arrives when the hang is released (runner close after the file's tests);
    // `transitionToError` swallows the post-teardown transition failure.
    abandoned.catch(() => {});

    // "Crash": a fresh graph over the same Redis/Postgres, so the abandoned task is stranded on its
    // runner socket while reconciliation runs on state it never touched.
    const rebuilt = rebuildHarnessGraph(harness);
    expect(rebuilt.redis).toBe(harness.redis);
    expect(rebuilt.keyPrefix).toBe(harness.keyPrefix);

    // During the recovery window — new graph, stranded wake still hung, no tick yet — the ACTIVE
    // sibling still advertises its endpoint, so a request routed through the proxy would still be
    // served. This is the store-level stand-in for "kept serving throughout" (live inference
    // traffic is the proxy half of #340); the post-tick assertion below covers the far end.
    expect((await rebuilt.routingMap.getEntry(MODEL_A))?.endpoints.length).toBe(1);

    // `recoverStuckInstances` only flips instances past `deployTimeoutSecs` (1 s here).
    await new Promise<void>((resolve) => setTimeout(resolve, 1200));

    // Still routable at the far end of the window, immediately before the recovery tick.
    expect((await harness.routingMap.getEntry(MODEL_A))?.endpoints.length).toBe(1);

    const stuckBaseline = await counterTotal(
      'sardeenz_control_plane_reconciliation_stuck_models_total',
    );
    const { logger, captured } = capturingLogger();
    await buildService(rebuilt, logger).tick();

    // Store-level outcome: the stranded instance reached a terminal, reported state…
    const stranded = await harness.lifecycle.getInstance(MODEL_B, INSTANCE_B);
    expect(stranded?.state).toBe(ModelLifecycleState.ERROR);
    expect(stranded?.errorMessage).toBeTruthy();
    expect(stranded?.errorMessage).toContain('Stuck in STARTING');

    // …nothing anywhere is left transitional…
    const transient = [
      ModelLifecycleState.PENDING,
      ModelLifecycleState.STARTING,
      ModelLifecycleState.STOPPING,
      ModelLifecycleState.DRAINING,
    ];
    for (const instance of await harness.lifecycle.getAllInstances()) {
      expect(transient).not.toContain(instance.state);
    }

    // …and after recovery the sibling is still ACTIVE and still routable, untouched by the tick
    // (this is what the mock worker's liveness probe exists for: without it
    // `reconcileMissingRunners` reaps A on a harness gap)…
    expect((await harness.lifecycle.getInstance(MODEL_A, INSTANCE_A))?.state).toBe(
      ModelLifecycleState.ACTIVE,
    );
    expect((await harness.routingMap.getEntry(MODEL_A))?.endpoints.length).toBe(1);

    // …B no longer advertises an endpoint, and the recovery is reported, not swallowed (#303).
    expect((await harness.routingMap.getEntry(MODEL_B))?.endpoints.length ?? 0).toBe(0);
    const stuckAfter = await counterTotal(
      'sardeenz_control_plane_reconciliation_stuck_models_total',
    );
    expect(stuckAfter - stuckBaseline).toBeGreaterThanOrEqual(1);
    expect(captured.warns.some((line) => line.msg.includes('Recovered stuck instance'))).toBe(true);
  });

  it(
    'worker/runner loss mid-launch: terminal ERROR, capacity released, retry succeeds',
    { timeout: 15_000 },
    async () => {
      const MODEL = 'mid-launch-model';
      // A runner that never reports READY keeps the launch in its health-poll phase.
      const launchRunner = await createMockRunner();
      const launchWorker = await createMockWorker(launchRunner);

      await registerWorker(launchWorker.url);
      await harness.modelRepository.create({
        name: MODEL,
        runnerType: 'vllm',
        modelPath: `/models/${MODEL}`,
        requiredMemory: MEM,
        deviceType: 'CUDA',
      });

      const app = await buildModelsApp(harness);
      try {
        const preAvailable = deviceAvailableBytes(harness);

        const launched = await app.inject({
          method: 'POST',
          url: `/api/v1/models/${MODEL}/instances`,
        });
        expect(launched.statusCode).toBe(202);
        const instanceId = launched.json<{ instanceId: string }>().instanceId;

        // Mid-launch: the start was dispatched **and acknowledged**, then the worker and its runner
        // die. The reply matters: `startRequests` is pushed before Fastify serializes the response
        // (mock-worker.ts), so polling it alone could observe the dispatch while the control plane
        // is still awaiting the reply — `runnerPort` is persisted only after the reply lands
        // (deploy-orchestration.ts), which makes "the failure is unambiguous" an asserted premise
        // rather than one resting on the later shutdown flushing the response.
        await until(
          'the runner start to be dispatched and acknowledged',
          async () =>
            launchWorker.startRequests.length === 1 &&
            (await harness.lifecycle.getInstance(MODEL, instanceId))?.runnerPort != null,
        );
        await launchWorker.close();
        await launchRunner.close();

        await until(
          `instance ${instanceId} to reach ERROR`,
          async () =>
            (await harness.lifecycle.getInstance(MODEL, instanceId))?.state ===
            ModelLifecycleState.ERROR,
        );
        const failed = await harness.lifecycle.getInstance(MODEL, instanceId);
        expect(failed?.errorMessage).toBeTruthy();

        // Capacity is released (internal accounting only — never a user-facing "reserved" figure).
        expect(deviceAvailableBytes(harness)).toBe(preAvailable);
        // …the routing map has no endpoint for the dead launch…
        expect((await harness.routingMap.getEntry(MODEL))?.endpoints.length ?? 0).toBe(0);

        // …and a retry succeeds once a worker is back. Same worker id on purpose: the dead
        // worker's Redis keys are overwritten, so placement sees exactly one worker.
        const retryRunner = await createMockRunner();
        retryRunner.setHealthState(RunnerState.READY);
        const retryWorker = await createMockWorker(retryRunner);
        try {
          await registerWorker(retryWorker.url);

          const retried = await app.inject({
            method: 'POST',
            url: `/api/v1/models/${MODEL}/instances`,
          });
          expect(retried.statusCode).toBe(202);
          const retryInstanceId = retried.json<{ instanceId: string }>().instanceId;
          await until(
            `instance ${retryInstanceId} to become ACTIVE`,
            async () =>
              (await harness.lifecycle.getInstance(MODEL, retryInstanceId))?.state ===
              ModelLifecycleState.ACTIVE,
          );
          const entry = await harness.routingMap.getEntry(MODEL);
          expect(entry?.endpoints.length).toBe(1);
        } finally {
          await retryWorker.close();
          await retryRunner.close();
        }
      } finally {
        // The happy path already closed these mid-test (that is the injection); Fastify's close()
        // resolves immediately on an already-closed instance, so repeating it here is what frees
        // the listeners when an assertion above the mid-test close fails.
        await launchWorker.close();
        await launchRunner.close();
        await app.close();
      }
    },
  );

  it('two concurrent wake triggers: exactly one wake, both 2xx', async () => {
    const MODEL = 'concurrent-wake-model';
    const INSTANCE_ID = 'inst-concurrent-wake';

    await deployModel(harness, runner, worker, MODEL, INSTANCE_ID);
    runner.setActiveRequests(0);
    await harness.sleepWake.sleepModel(
      MODEL,
      INSTANCE_ID,
      new RunnerClient({ host: runner.host, port: runner.port }),
    );
    expect((await harness.lifecycle.getInstance(MODEL, INSTANCE_ID))?.state).toBe(
      ModelLifecycleState.SLEEPING,
    );

    // A sleeping instance with a runner still at SLEEPING health: the wake below must be the only
    // one, and it cannot reach ACTIVE before the assertions that pin "exactly one".
    const app = await buildInternalApp(harness);
    try {
      const wakeBaseline = await counterTotal('sardeenz_control_plane_wake_triggers_total');
      const runnerWakeBaseline = runner.wakeRequests;

      const payload = { modelName: MODEL };
      const [a, b] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/v1/wake', payload }),
        app.inject({ method: 'POST', url: '/api/v1/wake', payload }),
      ]);

      // Post-#303 both triggers are 2xx: the CAS loser answers the benign "already waking up" 202.
      // Pre-#303 the loser's uncaught INVALID_TRANSITION surfaced as 409.
      expect([200, 202]).toContain(a.statusCode);
      expect([200, 202]).toContain(b.statusCode);
      const initiating = [a, b].filter(
        (res) => res.json<WakeResponse>().message === 'Wake initiated',
      );
      expect(initiating).toHaveLength(1);

      // Let the single wake finish, then assert the store-level outcome. Wait for the runner to
      // have received `/wake` first — its handler flips health back to STARTING, so flipping READY
      // before that would be overwritten and the wake would time out.
      await until(
        'the runner to receive the wake',
        () => runner.wakeRequests - runnerWakeBaseline >= 1,
      );
      runner.setHealthState(RunnerState.READY);
      await until(
        `instance ${INSTANCE_ID} to become ACTIVE`,
        async () =>
          (await harness.lifecycle.getInstance(MODEL, INSTANCE_ID))?.state ===
          ModelLifecycleState.ACTIVE,
      );
      expect((await harness.routingMap.getEntry(MODEL))?.endpoints.length).toBe(1);

      // Exactly one wake executed — the real runner-side HTTP count and the control-plane metric
      // agree (checked after completion, so a second wake would have landed by now).
      expect(runner.wakeRequests - runnerWakeBaseline).toBe(1);
      const wakeAfter = await counterTotal('sardeenz_control_plane_wake_triggers_total');
      expect(wakeAfter - wakeBaseline).toBe(1);
    } finally {
      await app.close();
    }
  });

  // ---------------------------------------------------------------------------
  // #241 — Redis-loss recovery (automatic re-adoption, evidence-based prune/reap)
  // ---------------------------------------------------------------------------

  /** Current value of the recovery stall gauge. */
  async function stallGauge(): Promise<number> {
    const metric = registry.getSingleMetric('sardeenz_control_plane_recovery_stalled');
    if (!metric) throw new Error('recovery stall gauge is not registered');
    const snapshot = await metric.get();
    return snapshot.values[0]?.value ?? 0;
  }

  /** Seed one deployed instance: worker registered, model row, ACTIVE record, ledger row. */
  async function seedInstance(
    h: TestHarness,
    opts: {
      workerId: string;
      workerUrl: string;
      modelName: string;
      instanceId: string;
      runnerType?: string;
    },
  ): Promise<void> {
    await h.registerWorker({
      workerId: opts.workerId,
      managementUrl: opts.workerUrl,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });
    await h.modelRepository.create({
      name: opts.modelName,
      runnerType: opts.runnerType ?? 'vllm',
      modelPath: `/models/${opts.modelName}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });
    await h.lifecycle.createInstance(
      opts.modelName,
      opts.instanceId,
      opts.workerId,
      Protocol.openai,
    );
    await h.lifecycle.transition(opts.modelName, opts.instanceId, ModelLifecycleState.STARTING);
    await h.lifecycle.transition(opts.modelName, opts.instanceId, ModelLifecycleState.ACTIVE, {
      runnerId: `runner-${opts.instanceId}`,
      runnerHost: '127.0.0.1',
      runnerPort: 1,
      runnerEnginePort: 2,
    });
    await h.instanceRepository.create({
      instanceId: opts.instanceId,
      modelName: opts.modelName,
      workerId: opts.workerId,
      deviceIndices: [0],
    });
  }

  /** What a mock worker's `GET /runners` answers with (its in-process registry). */
  function listRunner(
    targetWorker: MockWorkerServer,
    targetRunner: MockRunnerServer,
    opts: { instanceId: string; modelName: string; state?: RunnerProcessState },
  ): void {
    targetWorker.setListedRunners([
      {
        runnerId: `runner-${opts.instanceId}`,
        instanceId: opts.instanceId,
        modelName: opts.modelName,
        state: opts.state ?? RunnerProcessState.READY,
        host: targetRunner.host,
        port: targetRunner.port,
        enginePort: targetRunner.port,
      },
    ]);
  }

  describe('Redis-loss recovery (#241)', () => {
    it('re-adopts a returning worker while a late worker keeps its ledger rows', async () => {
      const MODEL_A = 'recovery-late-a';
      const MODEL_B = 'recovery-late-b';
      const INSTANCE_A = 'inst-recovery-late-a';
      const INSTANCE_B = 'inst-recovery-late-b';
      const runnerB = await createMockRunner();
      const workerB = await createMockWorker(runnerB);
      try {
        await seedInstance(harness, {
          workerId: 'w-late-a',
          workerUrl: worker.url,
          modelName: MODEL_A,
          instanceId: INSTANCE_A,
        });
        await seedInstance(harness, {
          workerId: 'w-late-b',
          workerUrl: workerB.url,
          modelName: MODEL_B,
          instanceId: INSTANCE_B,
        });

        const stalledBaseline = await counterTotal(
          'sardeenz_control_plane_recovery_verdicts_total',
          {
            verdict: 'worker_unreachable',
          },
        );
        const events: ClusterEvent[] = [];
        const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
        try {
          // Redis loss (D10): instance records, routing entries and worker heartbeats vanish.
          await harness.redis.flushdb();
          // Worker A re-announces itself (heartbeat/discovery self-heal) and still hosts its runner.
          await harness.registerWorker({
            workerId: 'w-late-a',
            managementUrl: worker.url,
            devices: [
              { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
            ],
          });
          listRunner(worker, runner, { instanceId: INSTANCE_A, modelName: MODEL_A });

          const { logger, captured } = capturingLogger();
          const service = buildService(harness, logger);
          await service.tick();
          await service.tick();

          // B's row survives both ticks; nothing is reaped on either worker.
          const rows = await harness.instanceRepository.findAll();
          expect(rows.map((r) => r.instanceId).sort()).toEqual([INSTANCE_A, INSTANCE_B]);
          expect(worker.stopRequests).toEqual([]);
          expect(workerB.stopRequests).toEqual([]);
          expect(await stallGauge()).toBe(0);

          // A is recovered: record present and ACTIVE, endpoint rebuilt on the engine port.
          const adopted = await harness.lifecycle.getInstance(MODEL_A, INSTANCE_A);
          expect(adopted?.state).toBe(ModelLifecycleState.ACTIVE);
          expect(adopted?.runnerId).toBe(`runner-${INSTANCE_A}`);
          expect(adopted?.runnerEnginePort).toBe(runner.port);
          expect((await harness.routingMap.getEntry(MODEL_A))?.endpoints.length).toBe(1);
          // B is not fabricated into a record.
          expect(await harness.lifecycle.getInstance(MODEL_B, INSTANCE_B)).toBeNull();
          expect(
            (await counterTotal('sardeenz_control_plane_recovery_verdicts_total', {
              verdict: 'worker_unreachable',
            })) - stalledBaseline,
          ).toBeGreaterThanOrEqual(2);
          expect(captured.warns.some((line) => /no positive evidence/i.test(line.msg))).toBe(true);

          // Worker B returns: the surviving row drives the same adoption — exactly one record.
          await harness.registerWorker({
            workerId: 'w-late-b',
            managementUrl: workerB.url,
            devices: [
              { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
            ],
          });
          listRunner(workerB, runnerB, { instanceId: INSTANCE_B, modelName: MODEL_B });
          await service.tick();

          const recoveredB = await harness.lifecycle.getInstance(MODEL_B, INSTANCE_B);
          expect(recoveredB?.state).toBe(ModelLifecycleState.ACTIVE);
          const recordsB = (await harness.lifecycle.getAllInstances()).filter(
            (instance) => instance.instanceId === INSTANCE_B,
          );
          expect(recordsB).toHaveLength(1);
          expect((await harness.routingMap.getEntry(MODEL_B))?.endpoints.length).toBe(1);
          // No stall event ever fired: B was late, not missing.
          expect(events.filter((e) => e.type === ClusterEventType.RECOVERY_STALLED)).toHaveLength(
            0,
          );

          // The tick after the episode is stable: rows and records unchanged, nothing reaped.
          await service.tick();
          expect(
            (await harness.instanceRepository.findAll()).map((r) => r.instanceId).sort(),
          ).toEqual([INSTANCE_A, INSTANCE_B]);
          expect(worker.stopRequests).toEqual([]);
          expect(workerB.stopRequests).toEqual([]);
          expect(await stallGauge()).toBe(0);
        } finally {
          await unsubscribe();
        }
      } finally {
        await workerB.close();
        await runnerB.close();
      }
    });

    it('keeps a never-returning worker’s rows, reports one stall event, and clears on operator delete', async () => {
      const MODEL_A = 'recovery-gone-a';
      const MODEL_B = 'recovery-gone-b';
      const INSTANCE_A = 'inst-recovery-gone-a';
      const INSTANCE_B = 'inst-recovery-gone-b';
      const runnerB = await createMockRunner();
      const workerB = await createMockWorker(runnerB);
      try {
        await seedInstance(harness, {
          workerId: 'w-gone-a',
          workerUrl: worker.url,
          modelName: MODEL_A,
          instanceId: INSTANCE_A,
        });
        await seedInstance(harness, {
          workerId: 'w-gone-b',
          workerUrl: workerB.url,
          modelName: MODEL_B,
          instanceId: INSTANCE_B,
        });
        await harness.redis.flushdb();
        await harness.registerWorker({
          workerId: 'w-gone-a',
          managementUrl: worker.url,
          devices: [
            { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
          ],
        });
        listRunner(worker, runner, { instanceId: INSTANCE_A, modelName: MODEL_A });

        const events: ClusterEvent[] = [];
        const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
        try {
          const { logger } = capturingLogger();
          const service = buildService(harness, logger, { stalledAfterTicks: 2 });

          for (let tick = 0; tick < 3; tick++) {
            await service.tick();
            const rows = await harness.instanceRepository.findAll();
            expect(rows.map((r) => r.instanceId).sort()).toEqual([INSTANCE_A, INSTANCE_B]);
          }

          expect(await stallGauge()).toBe(1);
          await until('the RECOVERY_STALLED event', () =>
            events.some((e) => e.type === ClusterEventType.RECOVERY_STALLED),
          );
          const stallEvents = events.filter((e) => {
            if (e.type !== ClusterEventType.RECOVERY_STALLED) return false;
            const instanceIds = e.data?.instanceIds;
            return Array.isArray(instanceIds) && instanceIds.includes(INSTANCE_B);
          });
          // One event per instance per episode, however many ticks the stall lasts.
          expect(stallEvents).toHaveLength(1);
          expect(stallEvents[0]?.data).toMatchObject({
            reason: 'recovery-stalled',
            modelNames: [MODEL_B],
          });
          expect(workerB.stopRequests).toEqual([]);
          expect(await harness.lifecycle.getInstance(MODEL_B, INSTANCE_B)).toBeNull();

          // The operator remedy: retire the model through the existing leader-gated delete API,
          // whose FK cascade removes the row.
          const app = await buildModelsApp(harness);
          try {
            const deleted = await app.inject({
              method: 'DELETE',
              url: `/api/v1/models/${MODEL_B}`,
            });
            expect(deleted.statusCode).toBe(202);
            expect((await harness.instanceRepository.findAll()).map((r) => r.instanceId)).toEqual([
              INSTANCE_A,
            ]);
            await service.tick();
            expect(await stallGauge()).toBe(0);
          } finally {
            await app.close();
          }
        } finally {
          await unsubscribe();
        }
      } finally {
        await workerB.close();
        await runnerB.close();
      }
    });

    it('re-adopts a sleeping runner as SLEEPING without an endpoint', async () => {
      const MODEL = 'recovery-sleeping';
      const INSTANCE = 'inst-recovery-sleeping';

      await seedInstance(harness, {
        workerId: 'w-sleeping',
        workerUrl: worker.url,
        modelName: MODEL,
        instanceId: INSTANCE,
      });
      await harness.redis.flushdb();
      await harness.registerWorker({
        workerId: 'w-sleeping',
        managementUrl: worker.url,
        devices: [
          { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
        ],
      });
      runner.setSleeping(true);
      listRunner(worker, runner, { instanceId: INSTANCE, modelName: MODEL });

      try {
        const { logger } = capturingLogger();
        const service = buildService(harness, logger);
        await service.tick();

        const record = await harness.lifecycle.getInstance(MODEL, INSTANCE);
        expect(record?.state).toBe(ModelLifecycleState.SLEEPING);
        expect(record?.runnerHost).toBe(runner.host);
        expect(record?.runnerPort).toBe(runner.port);
        expect(record?.runnerEnginePort).toBe(runner.port);

        const entry = await harness.routingMap.getEntry(MODEL);
        expect(entry?.state).toBe(ModelState.SLEEPING);
        // Nothing added an endpoint for a sleeping runner: the entry exists solely because
        // refreshModelRoutingState published the model-level state.
        expect(entry?.endpoints).toEqual([]);
        expect(
          (await counterTotal('sardeenz_control_plane_recovery_verdicts_total', {
            verdict: 'adopt_sleeping',
          })) ?? 0,
        ).toBeGreaterThanOrEqual(1);
      } finally {
        runner.setSleeping(false);
      }
    });

    it('re-adopts an OIP model with its protocol, and defers when the catalog cannot resolve it', async () => {
      const MODEL_OIP = 'recovery-oip';
      const INSTANCE_OIP = 'inst-recovery-oip';
      const MODEL_DEFERRED = 'recovery-deferred';
      const INSTANCE_DEFERRED = 'inst-recovery-deferred';

      await seedInstance(harness, {
        workerId: 'w-oip',
        workerUrl: worker.url,
        modelName: MODEL_OIP,
        instanceId: INSTANCE_OIP,
        runnerType: 'mlserver',
      });
      await harness.redis.flushdb();
      await harness.registerWorker({
        workerId: 'w-oip',
        managementUrl: worker.url,
        devices: [
          { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
        ],
      });
      listRunner(worker, runner, { instanceId: INSTANCE_OIP, modelName: MODEL_OIP });

      const { logger } = capturingLogger();
      const service = buildService(harness, logger);
      await service.tick();

      // Protocol comes from models.runner_type via the real catalog (mlserver → oip), both on the
      // rebuilt record and on the routing entry.
      const oip = await harness.lifecycle.getInstance(MODEL_OIP, INSTANCE_OIP);
      expect(oip?.protocol).toBe(Protocol.oip);
      expect((await harness.routingMap.getEntry(MODEL_OIP))?.protocol).toBe(Protocol.oip);

      // Now the deferral half: a ledger row whose model's protocol cannot be resolved writes no
      // record, and its listed runner stays alive because the row claims it.
      await harness.modelRepository.create({
        name: MODEL_DEFERRED,
        runnerType: 'mlserver',
        modelPath: `/models/${MODEL_DEFERRED}`,
        requiredMemory: MEM,
        deviceType: 'CUDA',
      });
      await harness.instanceRepository.create({
        instanceId: INSTANCE_DEFERRED,
        modelName: MODEL_DEFERRED,
        workerId: 'w-oip',
        deviceIndices: [0],
      });
      worker.setListedRunners([
        {
          runnerId: `runner-${INSTANCE_OIP}`,
          instanceId: INSTANCE_OIP,
          modelName: MODEL_OIP,
          state: RunnerProcessState.READY,
          host: runner.host,
          port: runner.port,
          enginePort: runner.port,
        },
        {
          runnerId: `runner-${INSTANCE_DEFERRED}`,
          instanceId: INSTANCE_DEFERRED,
          modelName: MODEL_DEFERRED,
          state: RunnerProcessState.READY,
          host: runner.host,
          port: runner.port,
          enginePort: runner.port,
        },
      ]);
      // Drop the OIP record again so both rows are candidates under the deferring resolver.
      await harness.redis.del(redisKey(harness.keyPrefix, 'models', MODEL_OIP, INSTANCE_OIP));
      const deferring = buildService(harness, logger, {
        resolveProtocol: () => Promise.resolve(null),
      });
      const deferredBaseline = await counterTotal(
        'sardeenz_control_plane_recovery_verdicts_total',
        { verdict: 'deferred_catalog' },
      );
      await deferring.tick();
      await deferring.tick();
      await deferring.tick();

      expect(await harness.lifecycle.getInstance(MODEL_DEFERRED, INSTANCE_DEFERRED)).toBeNull();
      expect((await harness.instanceRepository.findAll()).map((r) => r.instanceId).sort()).toEqual([
        INSTANCE_DEFERRED,
        INSTANCE_OIP,
      ]);
      expect(
        (await counterTotal('sardeenz_control_plane_recovery_verdicts_total', {
          verdict: 'deferred_catalog',
        })) - deferredBaseline,
      ).toBeGreaterThanOrEqual(2);
      expect(worker.stopRequests).toEqual([]);
    });

    it('survives a second flush mid-recovery without deleting or duplicating anything', async () => {
      const MODEL = 'recovery-second-flush';
      const INSTANCE = 'inst-recovery-second-flush';

      await seedInstance(harness, {
        workerId: 'w-second-flush',
        workerUrl: worker.url,
        modelName: MODEL,
        instanceId: INSTANCE,
      });
      await harness.redis.flushdb();
      await harness.registerWorker({
        workerId: 'w-second-flush',
        managementUrl: worker.url,
        devices: [
          { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
        ],
      });
      listRunner(worker, runner, { instanceId: INSTANCE, modelName: MODEL });

      const events: ClusterEvent[] = [];
      const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
      try {
        const { logger } = capturingLogger();
        const service = buildService(harness, logger);
        await service.tick();
        const first = await harness.lifecycle.getInstance(MODEL, INSTANCE);
        expect(first?.state).toBe(ModelLifecycleState.ACTIVE);

        // Redis is flushed again while the recovery is still in flight.
        await harness.redis.flushdb();
        await harness.registerWorker({
          workerId: 'w-second-flush',
          managementUrl: worker.url,
          devices: [
            { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
          ],
        });
        listRunner(worker, runner, { instanceId: INSTANCE, modelName: MODEL });
        await service.tick();

        const rows = await harness.instanceRepository.findAll();
        expect(rows.map((r) => r.instanceId)).toEqual([INSTANCE]);
        const again = await harness.lifecycle.getInstance(MODEL, INSTANCE);
        expect(again).toMatchObject({
          state: ModelLifecycleState.ACTIVE,
          runnerId: first?.runnerId,
          runnerHost: first?.runnerHost,
          runnerPort: first?.runnerPort,
          runnerEnginePort: first?.runnerEnginePort,
        });
        expect(
          (await harness.lifecycle.getAllInstances()).filter((i) => i.instanceId === INSTANCE),
        ).toHaveLength(1);
        expect(worker.stopRequests).toEqual([]);
        expect(events.filter((e) => e.type === ClusterEventType.RECOVERY_STALLED)).toHaveLength(0);
        expect(events.filter((e) => e.type === ClusterEventType.RUNNER_ORPHANED)).toHaveLength(0);
      } finally {
        await unsubscribe();
      }
    });

    it('still prunes a genuinely absent runner’s row and reaps a truly unclaimed runner', async () => {
      const MODEL_LIVE = 'recovery-absent-live';
      const INSTANCE_LIVE = 'inst-recovery-absent-live';
      const MODEL_GONE = 'recovery-absent-gone';
      const INSTANCE_GONE = 'inst-recovery-absent-gone';
      const LEAKED = 'inst-recovery-leaked';

      await seedInstance(harness, {
        workerId: 'w-absent',
        workerUrl: worker.url,
        modelName: MODEL_LIVE,
        instanceId: INSTANCE_LIVE,
      });
      // A ledger row whose record is gone and whose runner is genuinely not on the worker.
      await harness.modelRepository.create({
        name: MODEL_GONE,
        runnerType: 'vllm',
        modelPath: `/models/${MODEL_GONE}`,
        requiredMemory: MEM,
        deviceType: 'CUDA',
      });
      await harness.instanceRepository.create({
        instanceId: INSTANCE_GONE,
        modelName: MODEL_GONE,
        workerId: 'w-absent',
        deviceIndices: [0],
      });
      // The live instance's runner is still listed (so its record survives the missing-runner
      // probe and the zero-records guard never trips); the orphan row's runner is genuinely not on
      // the worker; and one runner nobody claims is a real leak.
      worker.setListedRunners([
        {
          runnerId: `runner-${INSTANCE_LIVE}`,
          instanceId: INSTANCE_LIVE,
          modelName: MODEL_LIVE,
          state: RunnerProcessState.READY,
          host: runner.host,
          port: runner.port,
          enginePort: runner.port,
        },
        {
          runnerId: `runner-${LEAKED}`,
          instanceId: LEAKED,
          modelName: MODEL_GONE,
          state: RunnerProcessState.READY,
          host: runner.host,
          port: runner.port,
          enginePort: runner.port,
        },
      ]);

      const { logger } = capturingLogger();
      const service = buildService(harness, logger);
      const enumerationsBefore = worker.listRunnersRequests;
      await service.tick();

      // One registry enumeration for the tick: the sweep reused the recovery probe's answer.
      expect(worker.listRunnersRequests - enumerationsBefore).toBe(1);
      expect((await harness.instanceRepository.findAll()).map((r) => r.instanceId)).toEqual([
        INSTANCE_LIVE,
      ]);

      await service.tick();
      // Two consecutive observations, then the leaked runner is stopped — through the snapshot
      // path, so no second enumeration happened (still one `GET /runners` per tick).
      expect(worker.listRunnersRequests - enumerationsBefore).toBe(2);
      expect(worker.stopRequests).toEqual([`runner-${LEAKED}`]);
    });
  });

  // ---------------------------------------------------------------------------
  // #329 — two Ready replicas: the follower refuses before work, the leader serves,
  // and a durable move transaction survives the handover
  // ---------------------------------------------------------------------------

  describe('Standby failover (#329)', () => {
    it(
      'follower refuses the wake before doing any work, the leader runs it once',
      { timeout: 15_000 },
      async () => {
        const MODEL = 'failover-wake-model';
        const INSTANCE_ID = 'inst-failover-wake';

        await deployModel(harness, runner, worker, MODEL, INSTANCE_ID);
        runner.setActiveRequests(0);
        await harness.sleepWake.sleepModel(
          MODEL,
          INSTANCE_ID,
          new RunnerClient({ host: runner.host, port: runner.port }),
        );
        expect((await harness.lifecycle.getInstance(MODEL, INSTANCE_ID))?.state).toBe(
          ModelLifecycleState.SLEEPING,
        );

        const leadB: LeaderCell = { value: false };
        const replica = await createReplicaHarness(harness, leadB);
        const replicaApp = await buildInternalApp(replica, leaderDependency(leadB));
        try {
          const startsBefore = worker.startRequests.length;
          const wakesBefore = runner.wakeRequests;

          // The follower answers 503 NOT_LEADER — thrown as the handler's first statement, so
          // nothing is claimed, launched or woken.
          const refused = await replicaApp.inject({
            method: 'POST',
            url: '/api/v1/wake',
            payload: { modelName: MODEL },
          });
          expect(refused.statusCode).toBe(503);
          expect(refused.json<{ code: string }>().code).toBe('NOT_LEADER');

          expect((await harness.lifecycle.getInstance(MODEL, INSTANCE_ID))?.state).toBe(
            ModelLifecycleState.SLEEPING,
          );
          expect(runner.wakeRequests).toBe(wakesBefore);
          expect(worker.startRequests.length).toBe(startsBefore);
          expect((await harness.routingMap.getEntry(MODEL))?.endpoints.length ?? 0).toBe(0);

          // Handover: the primary pod's election object steps down, the standby's takes over.
          harness.leader.value = false;
          leadB.value = true;

          // The retry lands on the new leader and the wake executes exactly once — the refused
          // attempt consumed nothing, so the retried trigger is the only one.
          const wakeBaseline = await counterTotal('sardeenz_control_plane_wake_triggers_total');
          const accepted = await replicaApp.inject({
            method: 'POST',
            url: '/api/v1/wake',
            payload: { modelName: MODEL },
          });
          expect(accepted.statusCode).toBe(202);
          expect(accepted.json<WakeResponse>().message).toBe('Wake initiated');

          // Flip the runner to READY only after it has received `/wake` — its handler sets
          // STARTING first, so an earlier flip would be overwritten and the wait would time out.
          await until(
            'the runner to receive the wake',
            () => runner.wakeRequests - wakesBefore >= 1,
          );
          runner.setHealthState(RunnerState.READY);
          await until(
            `instance ${INSTANCE_ID} to become ACTIVE`,
            async () =>
              (await harness.lifecycle.getInstance(MODEL, INSTANCE_ID))?.state ===
              ModelLifecycleState.ACTIVE,
          );
          expect((await harness.routingMap.getEntry(MODEL))?.endpoints.length).toBe(1);

          expect(runner.wakeRequests - wakesBefore).toBe(1);
          expect(worker.startRequests.length).toBe(startsBefore);
          const wakeAfter = await counterTotal('sardeenz_control_plane_wake_triggers_total');
          expect(wakeAfter - wakeBaseline).toBe(1);
        } finally {
          await replicaApp.close();
          await replica.teardown();
        }
      },
    );

    it(
      'leader loss mid-move: the standby resumes the durable transaction, once',
      { timeout: 20_000 },
      async () => {
        const MODEL = 'failover-move-model';
        const SOURCE_ID = 'inst-failover-move-src';
        const SOURCE_WORKER = 'w-move-a';
        const TARGET_WORKER = 'w-move-b';

        const sourceRunner = await createMockRunner();
        sourceRunner.setHealthState(RunnerState.READY);
        const sourceWorker = await createMockWorker(sourceRunner);
        // The target worker holds its `POST /runners` reply so the move parks in
        // REPLACEMENT_STARTING *while its launch is genuinely in flight*.
        const targetRunner = await createMockRunner();
        targetRunner.setHealthState(RunnerState.READY);
        const targetWorker = await createMockWorker(targetRunner);
        targetWorker.setHangStart(true);

        try {
          for (const [workerId, workerUrl] of [
            [SOURCE_WORKER, sourceWorker.url],
            [TARGET_WORKER, targetWorker.url],
          ] as const) {
            await harness.registerWorker({
              workerId,
              managementUrl: workerUrl,
              devices: [
                { deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 },
              ],
            });
          }

          await harness.modelRepository.create({
            name: MODEL,
            runnerType: 'vllm',
            modelPath: `/models/${MODEL}`,
            requiredMemory: MEM,
            deviceType: 'CUDA',
          });
          await harness.lifecycle.createInstance(MODEL, SOURCE_ID, SOURCE_WORKER);
          await harness.lifecycle.transition(MODEL, SOURCE_ID, ModelLifecycleState.STARTING);
          await harness.deployOrchestration.deployModel({
            protocol: Protocol.openai,
            modelName: MODEL,
            instanceId: SOURCE_ID,
            workerId: SOURCE_WORKER,
            runnerType: 'vllm',
            modelPath: `/models/${MODEL}`,
            requiredMemory: MEM,
            tensorParallel: 1,
            devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
          });
          expect((await harness.lifecycle.getInstance(MODEL, SOURCE_ID))?.state).toBe(
            ModelLifecycleState.ACTIVE,
          );

          const leadB: LeaderCell = { value: false };
          const replica = await createReplicaHarness(harness, leadB);
          const app = await buildModelsApp(harness, leaderDependency(harness.leader));
          try {
            const moved = await app.inject({
              method: 'POST',
              url: `/api/v1/models/${MODEL}/instances/${SOURCE_ID}/move`,
              payload: { targetWorkerId: TARGET_WORKER, targetDeviceIndices: [0] },
            });
            expect(moved.statusCode).toBe(202);
            const replacementId = moved.json<{ replacementInstanceId: string }>()
              .replacementInstanceId;

            await until(
              'the replacement start to reach the target worker',
              () => targetWorker.startRequests.length === 1,
            );
            expect((await harness.lifecycle.getMoveOperation(MODEL))?.phase).toBe(
              'REPLACEMENT_STARTING',
            );

            // Handover while the launch is still held on the target worker: the pod that took
            // the move request loses the Lease, the standby wins it.
            harness.leader.value = false;
            leadB.value = true;

            // The old leader's graph touches nothing: the durable operation stays where it was
            // and the target worker is not even probed.
            const probesBefore = targetWorker.byInstanceProbes;
            await harness.moveOrchestration.resume(MODEL);
            expect(targetWorker.byInstanceProbes).toBe(probesBefore);
            expect((await harness.lifecycle.getMoveOperation(MODEL))?.phase).toBe(
              'REPLACEMENT_STARTING',
            );

            // The standby's first tick picks the durable operation up (resumeAll → resume → the
            // instance-indexed probe) and does not re-launch while that start is in flight.
            const { logger } = capturingLogger();
            const tickOptions: ServiceOptions = {
              leader: leaderDependency(leadB),
              // The start is deliberately parked across the handover; a 1 s stuck-instance
              // timeout would fail the move instead of resuming it.
              config: { deployTimeoutSecs: 30 },
              // #241's ledger recovery is not this scenario's subject.
              stateRecovery: false,
            };
            await buildService(replica, logger, tickOptions).tick();
            expect(targetWorker.byInstanceProbes).toBeGreaterThan(probesBefore);
            expect(targetWorker.startRequests).toHaveLength(1);
            expect((await harness.lifecycle.getMoveOperation(MODEL))?.phase).toBe(
              'REPLACEMENT_STARTING',
            );

            // Release the held launch: the worker registers the runner and answers. The old
            // leader's deployment re-checks ownership immediately after the reply and abandons
            // the record by design ("a new leader owns cleanup/recovery now"), so the replacement
            // does not reach ACTIVE on its own.
            targetWorker.releaseStart();
            await until(
              'the held launch reply to be delivered',
              () => targetWorker.startReplies === 1,
            );
            expect(targetWorker.startRequests).toHaveLength(1);

            // The standby resumes again: the worker now reports the replacement runner, so
            // `recoverReplacementStart` adopts it (endpoint + ACTIVE) and the transaction runs to
            // completion — without a second launch.
            await buildService(replica, logger, tickOptions).tick();
            await until(
              'the move operation to be released',
              async () => (await harness.lifecycle.getMoveOperation(MODEL)) === null,
            );

            const target = await harness.lifecycle.getInstance(MODEL, replacementId);
            expect(target?.state).toBe(ModelLifecycleState.ACTIVE);
            const entry = await harness.routingMap.getEntry(MODEL);
            expect(entry?.endpoints).toHaveLength(1);
            expect(entry?.endpoints[0]?.port).not.toBe(sourceRunner.port);

            // Source torn down, once: no record and no endpoint.
            expect(await harness.lifecycle.getInstance(MODEL, SOURCE_ID)).toBeNull();
            expect(sourceWorker.stopRequests).toHaveLength(1);
            // Exactly one replacement launch reached the target worker — the handover neither
            // dropped the transaction nor duplicated the replacement.
            expect(targetWorker.startRequests).toHaveLength(1);
          } finally {
            await app.close();
            await replica.teardown();
          }
        } finally {
          await sourceWorker.close();
          await sourceRunner.close();
          await targetWorker.close();
          await targetRunner.close();
        }
      },
    );
  });
});
