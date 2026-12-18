import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  DeviceType,
  ModelLifecycleState,
  Protocol,
  RebalancingMode,
  RunnerState,
} from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

import { redisKey } from '../../clients/redis.js';
import { WorkerClient } from '../../clients/worker.js';
import { registry } from '../../health/metrics.js';
import type { RouteDeps } from '../../routes/deps.js';
import { MoveInitiationService } from '../../services/move-initiation.js';
import type { Rebalancer } from '../../services/rebalancer.js';
import { RebalancingSettingsService } from '../../services/rebalancing-settings.js';
import {
  ReconciliationService,
  type ReconciliationConfig,
  type ReconciliationLogger,
} from '../../services/reconciliation.js';
import { SettingsRepository } from '../../services/settings-repository.js';
import {
  buildApiApp,
  buildRebalancer,
  canConnect,
  createHarness,
  createReplicaHarness,
  leaderDependency,
} from './helpers/harness.js';
import type { LeaderCell, TestHarness } from './helpers/harness.js';
import { createMockRunner, type MockRunnerServer } from './helpers/mock-runner.js';
import { createMockWorker, type MockWorkerServer } from './helpers/mock-worker.js';

const AVAILABLE = await canConnect();

type RebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];

const GB = 1_000_000_000;
const SRC = 'w-src';
const TGT = 'w-tgt';
const SMALL = { model: 'small', instanceId: 'inst-small', bytes: 4 * GB };
const BIG = { model: 'big', instanceId: 'inst-big', bytes: 6 * GB };

// The reconciliation exemplar's config (failure-scenarios.integration.test.ts), with a 30 s deploy
// timeout so a deliberately parked replacement start is never reaped as a stuck instance.
const TICK_CONFIG: ReconciliationConfig = {
  reconciliationIntervalSecs: 30,
  deployTimeoutSecs: 30,
  sleepTimeoutSecs: 300,
  missingRunnerProbeGraceSecs: 600,
  poolPressureEnabled: false,
  poolPressureThresholdPercent: 90,
  poolPressureReleaseTargetPercent: 75,
  poolPressureDebounceTicks: 3,
  evictionMaxPerCycle: 3,
  workerVanishedAfterTicks: 3,
};
const REBALANCE_CONFIG = { rebalanceDebounceTicks: 1, rebalanceMinActiveSecs: 0 };
const SILENT: ReconciliationLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface Row {
  instanceId: string;
  model: string;
  bytes: number;
}
interface KvBlock {
  totalBytes: number;
  usedBytes: number;
  preallocBytes: number;
  freeBytes: number;
}
interface Stack {
  h: TestHarness;
  cell: LeaderCell;
  rebalancer: Rebalancer;
  app: FastifyInstance;
  tick(): Promise<void>;
}

async function until(
  what: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The route leader gate reads the cell on every request, like production's live election object. */
function routeLeader(cell: LeaderCell): RouteDeps['leaderElection'] {
  return {
    get isLeader() {
      return cell.value;
    },
    consecutiveLeaseFailures: 0,
  } as unknown as RouteDeps['leaderElection'];
}

/**
 * Metrics live on one process-global registry and are never reset between tests, so every
 * assertion is a delta from a baseline captured inside the test.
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

describe.skipIf(!AVAILABLE)('Rebalancing failover gate (#424: two replica graphs, ADR-045)', () => {
  let harness: TestHarness;
  let runners: MockRunnerServer[] = [];
  let workers: MockWorkerServer[] = [];
  let apps: FastifyInstance[] = [];
  let replicas: TestHarness[] = [];
  let src: MockWorkerServer;
  let tgt: MockWorkerServer;

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    const [ra, rb, rc] = await Promise.all([
      createMockRunner(),
      createMockRunner(),
      createMockRunner(),
    ]);
    runners = [ra, rb, rc];
    for (const r of runners) r.setHealthState(RunnerState.READY);
    src = await createMockWorker([ra, rb]);
    tgt = await createMockWorker(rc);
    workers = [src, tgt];
    for (const [workerId, url] of [
      [SRC, src.url],
      [TGT, tgt.url],
    ] as const) {
      await harness.registerWorker({
        workerId,
        managementUrl: url,
        devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16 * GB }],
      });
    }
    for (const m of [SMALL, BIG]) {
      await harness.modelRepository.create({
        name: m.model,
        runnerType: 'vllm',
        modelPath: `/models/${m.model}`,
        requiredMemory: m.bytes,
        deviceType: 'CUDA',
      });
      await harness.lifecycle.createInstance(m.model, m.instanceId, SRC);
      // deviceIndices must be set: the co-location group is derived from them.
      await harness.lifecycle.transition(m.model, m.instanceId, ModelLifecycleState.STARTING, {
        workerId: SRC,
        deviceIndices: [0],
      });
      await harness.deployOrchestration.deployModel({
        protocol: Protocol.openai,
        modelName: m.model,
        instanceId: m.instanceId,
        workerId: SRC,
        runnerType: 'vllm',
        modelPath: `/models/${m.model}`,
        requiredMemory: m.bytes,
        tensorParallel: 1,
        devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
      });
    }
    await setReports({ srcUsed: 14 * GB });
  });

  afterEach(async () => {
    // A failed test must never leave a held start request that blocks close().
    tgt?.releaseStart();
    for (const a of apps) await a.close();
    for (const r of replicas) await r.teardown();
    for (const w of workers) await w.close();
    for (const r of runners) await r.close();
    apps = [];
    replicas = [];
    await harness?.teardown();
  });

  /**
   * Write both workers' NVML reports (source 'nvml', fresh reportedAt) and refresh the harness
   * budget. Each tick re-reads these keys itself, on every graph.
   */
  async function setReports(opts: {
    srcUsed: number;
    srcRows?: Row[];
    srcKv?: KvBlock;
    tgtUsed?: number;
  }): Promise<void> {
    const srcRows =
      opts.srcRows ??
      [SMALL, BIG].map((m) => ({ instanceId: m.instanceId, model: m.model, bytes: m.bytes }));
    const report = (used: number, rows: Row[], kv?: KvBlock) =>
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: DeviceType.CUDA,
            memoryUsedBytes: used,
            memoryTotalBytes: 16 * GB,
            ...(kv ? { kvCache: kv } : {}),
          },
        ],
        instances: rows.map((r) => ({
          instanceId: r.instanceId,
          modelName: r.model,
          deviceIndex: 0,
          memoryUsedBytes: r.bytes,
          attribution: 'runner',
        })),
        reportedAt: new Date().toISOString(),
        source: 'nvml',
      });
    await harness.redis.set(
      redisKey(harness.keyPrefix, 'workers', SRC, 'memory'),
      report(opts.srcUsed, srcRows, opts.srcKv),
    );
    await harness.redis.set(
      redisKey(harness.keyPrefix, 'workers', TGT, 'memory'),
      report(opts.tgtUsed ?? 1 * GB, []),
    );
    await harness.memoryBudget.refreshAll();
  }

  /** Pressure gone on the source after the small model left: 7 of 16 GB, the target holds it. */
  const setRelieved = (): Promise<void> =>
    setReports({ srcUsed: 7 * GB, srcRows: [BIG], tgtUsed: 5 * GB });

  async function buildStack(
    h: TestHarness,
    cell: LeaderCell,
    tick: Partial<ReconciliationConfig> = {},
  ): Promise<Stack> {
    const moveInitiation = new MoveInitiationService();
    const rebalancer = buildRebalancer(h, {
      moveInitiation,
      leader: cell,
      config: REBALANCE_CONFIG,
    });
    h.moveOrchestration.addFinishListener((e) => rebalancer.recordMoveFinish(e));
    const settings = new RebalancingSettingsService(
      new SettingsRepository(h.db),
      RebalancingMode.off,
      { warn: () => undefined, error: () => undefined },
    );
    const app = await buildApiApp(h, {
      moveOrchestration: h.moveOrchestration,
      moveInitiation,
      rebalancer,
      rebalancingSettings: settings,
      leaderElection: routeLeader(cell),
    });
    apps.push(app);
    // One ReconciliationService per stack, reused across ticks: the leadership edge detection
    // and the detector state live on the instance.
    const reconciliation = new ReconciliationService(
      h.lifecycle,
      h.workerPool,
      h.memoryBudget,
      h.routingMap,
      leaderDependency(cell),
      { ...TICK_CONFIG, ...tick },
      SILENT,
      h.redis,
      h.keyPrefix,
      undefined, // notifications
      h.instanceRepository,
      h.modelRepository,
      (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
      h.moveOrchestration,
      undefined, // startupLogCapture
      h.eviction,
      h.sleepWake,
      undefined, // stateRecovery (not the subject here)
      undefined, // weightsPlacement
      undefined, // modelImport
      moveInitiation,
      settings,
      rebalancer,
    );
    return { h, cell, rebalancer, app, tick: () => reconciliation.tick() };
  }

  /** A is the leader (the harness's own cell); B is a replica graph over the same stores. */
  async function buildStacks(
    tick: Partial<ReconciliationConfig> = {},
  ): Promise<{ a: Stack; b: Stack }> {
    const a = await buildStack(harness, harness.leader, tick);
    const cellB: LeaderCell = { value: false };
    const replica = await createReplicaHarness(harness, cellB);
    replicas.push(replica);
    const b = await buildStack(replica, cellB, tick);
    return { a, b };
  }

  /** Hand the Lease from A to B (or back): both graphs read their cell on every access. */
  function flip(a: Stack, b: Stack, to: 'a' | 'b'): void {
    a.cell.value = to === 'a';
    b.cell.value = to === 'b';
  }

  const ledgerKey = (): string => redisKey(harness.keyPrefix, 'rebalancing', 'state');
  async function ledgerRev(): Promise<number | null> {
    const raw = await harness.redis.get(ledgerKey());
    return raw === null ? null : (JSON.parse(raw) as { rev: number }).rev;
  }
  const status = async (app: FastifyInstance): Promise<RebalancingStatus> =>
    (await app.inject({ method: 'GET', url: '/api/v1/rebalancing' })).json<RebalancingStatus>();
  async function putMode(app: FastifyInstance, mode: RebalancingMode): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/rebalancing/mode',
      payload: { mode },
    });
    expect(res.statusCode).toBe(200);
  }
  const byStatus = (s: RebalancingStatus, wanted: string) =>
    s.recommendations.filter((r) => (r.status as string) === wanted);
  async function modeGauge(mode: string): Promise<number> {
    return counterTotal('sardeenz_control_plane_rebalance_mode', { mode });
  }
  const moveGone = (model: string) => async () =>
    (await harness.lifecycle.getMoveOperation(model)) === null;

  it(
    'automatic move survives a leader change: the standby resumes the durable move and settles the record APPLIED',
    { timeout: 20_000 },
    async () => {
      const { a, b } = await buildStacks();
      await putMode(a.app, RebalancingMode.automatic);
      tgt.setHangStart(true);

      // Leader A opens the episode and starts the move; the replacement launch is parked.
      await a.tick();
      await until(
        'the replacement start to reach the target',
        () => tgt.startRequests.length === 1,
      );
      const started = await status(a.app);
      expect(started.recommendations).toHaveLength(1);
      const rec = started.recommendations[0];
      expect(rec).toMatchObject({
        status: 'APPLYING',
        initiatedBy: 'system:rebalancer',
        modelName: 'small',
      });
      const replacementId = rec.replacementInstanceId!;
      const op = await harness.lifecycle.getMoveOperation('small');
      expect(op?.phase).toBe('REPLACEMENT_STARTING');
      expect(op?.replacementInstanceId).toBe(replacementId);

      // Lease handover mid-transaction. The demoted graph writes nothing.
      flip(a, b, 'b');
      const rev = await ledgerRev();
      await a.tick();
      expect(await ledgerRev()).toBe(rev);

      // B's promotion tick resumes the durable operation without re-launching.
      await b.tick();
      expect(tgt.startRequests).toHaveLength(1);
      const during = await status(b.app);
      expect(during.recommendations).toHaveLength(1);
      expect(during.recommendations[0]).toMatchObject({ id: rec.id, status: 'APPLYING' });
      expect(await harness.lifecycle.getMoveOperation('small')).not.toBeNull();

      // Release the held launch; the new leader adopts the runner and finishes the move.
      tgt.releaseStart();
      await until('the held launch reply', () => tgt.startReplies === 1);
      await b.tick();
      await until('the move operation to be released', moveGone('small'));

      // The source is relieved; B's next tick settles the record.
      await setRelieved();
      await b.tick();

      const settled = await status(a.app); // the follower's view of the shared ledger
      expect(settled.recommendations.find((r) => r.id === rec.id)?.status).toBe('APPLIED');
      expect(byStatus(settled, 'APPLYING')).toHaveLength(0);
      expect(await ledgerRev()).toBeGreaterThan(rev!);

      const live = await harness.lifecycle.getInstancesForModel('small');
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        instanceId: replacementId,
        state: ModelLifecycleState.ACTIVE,
        workerId: TGT,
      });
      expect(await harness.lifecycle.getInstance('small', SMALL.instanceId)).toBeNull();
      expect(src.stopRequests).toHaveLength(1);
      expect(tgt.startRequests).toHaveLength(1);

      // The routing map after cutover: exactly one endpoint for `small`, and it is the target's
      // runner. This catches a leftover source endpoint (a weight-0 or unremoved source) or a wrong
      // port; a double add of the same target cannot show up because addEndpoint dedupes on
      // host+port.
      const route = await harness.routingMap.getEntry('small');
      expect(route?.endpoints).toHaveLength(1);
      expect(route?.endpoints[0]).toMatchObject({ port: runners[2].port });
    },
  );

  it(
    'dismissal survives a leader change and outlives its episode: still DISMISSED, never EXPIRED',
    { timeout: 20_000 },
    async () => {
      const { a, b } = await buildStacks();
      await putMode(a.app, RebalancingMode.advisory);
      await a.tick();
      const proposed = await status(a.app);
      expect(byStatus(proposed, 'PROPOSED')).toHaveLength(1);
      const id = proposed.recommendations[0].id;
      const since = proposed.pressuredDevices[0].since;
      const expiredMetrics = (): Promise<number> =>
        counterTotal('sardeenz_control_plane_rebalance_recommendations_total', {
          signal: 'device-memory',
          outcome: 'expired',
        });
      const expiredBefore = await expiredMetrics();

      const dismissed = await a.app.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${id}/dismiss`,
      });
      expect(dismissed.statusCode).toBe(200);
      expect(dismissed.json<{ status: string }>().status).toBe('DISMISSED');

      flip(a, b, 'b');
      for (let i = 0; i < 3; i++) {
        await setReports({ srcUsed: 14 * GB });
        await b.tick();
        await a.tick(); // the demoted follower
      }
      const held = await status(b.app);
      expect(held.recommendations).toHaveLength(1);
      expect(held.recommendations[0]).toMatchObject({ id, status: 'DISMISSED' });
      expect(held.pressuredDevices[0]?.remedy).toBe('dismissed');
      // The episode was seeded from the ledger: it kept its original `since` (decision 6), and the
      // dismissal marker survived the promotion with it.
      expect(held.pressuredDevices[0]?.since).toBe(since);
      expect(tgt.startRequests).toHaveLength(0);
      // No internal episode field reaches a client while the episode is live either: the served
      // device is an explicit projection, never a spread of the stored episode.
      const heldPayload = JSON.stringify(held);
      expect(heldPayload).not.toContain('dismissedRecordId');
      expect(heldPayload).not.toContain('refusalBackoff');
      expect(heldPayload).not.toContain('refusalNotified');
      expect(heldPayload).not.toContain('noTargetNotified');

      // The episode closes (50% is below the 70% release target): closing it ends the suppression,
      // but the record keeps its terminal status and is never counted as expired.
      await setReports({ srcUsed: 8 * GB });
      await b.tick();
      const closed = await status(b.app);
      expect(closed.pressuredDevices).toEqual([]);
      expect(closed.recommendations.find((r) => r.id === id)?.status).toBe('DISMISSED');
      expect(await expiredMetrics()).toBe(expiredBefore);

      // No internal episode field reaches a client, and the dismissed record carries only its public
      // fields (`dismissedBy` included).
      const payload = JSON.stringify(closed);
      expect(payload).not.toContain('dismissedRecordId');
      expect(payload).not.toContain('refusalBackoff');
      expect(payload).not.toContain('refusalNotified');
      expect(payload).not.toContain('noTargetNotified');
      expect(Object.keys(closed.recommendations.find((r) => r.id === id) ?? {}).sort()).toEqual([
        'createdAt',
        'dismissedBy',
        'footprintBytes',
        'id',
        'mode',
        'modelName',
        'sourceInstanceId',
        'status',
        'sufficient',
        'target',
        'trigger',
        'updatedAt',
      ]);

      // A fresh episode is proposed anew, by the live leader.
      await setReports({ srcUsed: 14 * GB });
      await b.tick();
      const again = await status(b.app);
      const fresh = byStatus(again, 'PROPOSED');
      expect(fresh).toHaveLength(1);
      expect(fresh[0].id).not.toBe(id);
    },
  );

  it(
    'off after a dismissal keeps it terminal and lifts its suppression: back to advisory proposes again',
    { timeout: 20_000 },
    async () => {
      const { a } = await buildStacks();
      await putMode(a.app, RebalancingMode.advisory);
      await a.tick();
      const id = byStatus(await status(a.app), 'PROPOSED')[0].id;
      const expiredBefore = await counterTotal(
        'sardeenz_control_plane_rebalance_recommendations_total',
        { signal: 'device-memory', outcome: 'expired' },
      );
      await a.app.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${id}/dismiss`,
      });

      await putMode(a.app, RebalancingMode.off);
      await a.tick();
      const off = await status(a.app);
      expect(off.pressuredDevices).toEqual([]);
      expect(off.recommendations.find((r) => r.id === id)?.status).toBe('DISMISSED');
      expect(
        await counterTotal('sardeenz_control_plane_rebalance_recommendations_total', {
          signal: 'device-memory',
          outcome: 'expired',
        }),
      ).toBe(expiredBefore);

      // The episodes (and their markers) are gone: a new episode may propose again.
      await putMode(a.app, RebalancingMode.advisory);
      await setReports({ srcUsed: 14 * GB });
      await a.tick();
      const fresh = byStatus(await status(a.app), 'PROPOSED');
      expect(fresh).toHaveLength(1);
      expect(fresh[0].id).not.toBe(id);
      expect(tgt.startRequests).toHaveLength(0);
    },
  );

  it(
    "mode is replica-consistent: a PUT on the follower is obeyed by the leader's next tick",
    { timeout: 20_000 },
    async () => {
      const { a, b } = await buildStacks();
      await a.tick();
      expect(await ledgerRev()).toBeNull();

      // advisory, written through the follower.
      await putMode(b.app, RebalancingMode.advisory);
      await a.tick();
      const advisory = await status(b.app);
      expect(advisory.settings).toMatchObject({ mode: 'advisory', source: 'stored' });
      expect(byStatus(advisory, 'PROPOSED')).toHaveLength(1);
      expect(await modeGauge('advisory')).toBe(1);

      // off: the one allowed write expires the proposal.
      await putMode(b.app, RebalancingMode.off);
      await a.tick();
      const off = await status(b.app);
      expect(off.pressuredDevices).toEqual([]);
      expect(byStatus(off, 'PROPOSED')).toHaveLength(0);
      expect(off.recommendations[0]?.status).toBe('EXPIRED');

      // automatic: the leader moves the model without anyone applying anything.
      await putMode(b.app, RebalancingMode.automatic);
      await a.tick();
      const auto = await status(b.app);
      const live = auto.recommendations.find((r) => (r.status as string) === 'APPLYING');
      expect(live).toMatchObject({ initiatedBy: 'system:rebalancer', modelName: 'small' });
      await until('the move to finish', moveGone('small'));
      await setRelieved();
      await a.tick();
      const done = await status(b.app);
      expect(done.recommendations.find((r) => r.id === live!.id)?.status).toBe('APPLIED');
      expect(tgt.startRequests).toHaveLength(1);
    },
  );

  it(
    'off means inert: neither graph writes the ledger or starts a move across leader ticks on both sides',
    { timeout: 20_000 },
    async () => {
      const { a, b } = await buildStacks();
      await putMode(b.app, RebalancingMode.off); // a stored `off`, not the default

      const assertInert = async (): Promise<void> => {
        expect(await harness.redis.get(ledgerKey())).toBeNull();
        expect(await harness.redis.keys(`${harness.keyPrefix}:rebalancing*`)).toEqual([]);
        expect(await harness.lifecycle.getAllMoveOperations()).toEqual([]);
        expect(tgt.startRequests).toHaveLength(0);
      };

      for (let i = 0; i < 3; i++) {
        await setReports({ srcUsed: 14 * GB });
        await a.tick();
        await b.tick();
        await assertInert();
      }
      flip(a, b, 'b');
      for (let i = 0; i < 3; i++) {
        await setReports({ srcUsed: 14 * GB });
        await b.tick();
        await a.tick();
        await assertInert();
      }

      for (const app of [a.app, b.app]) {
        const s = await status(app);
        expect(s.recommendations).toEqual([]);
        expect(s.pressuredDevices).toEqual([]);
        expect(s.settings).toMatchObject({ mode: 'off', source: 'stored' });
      }
      expect(await modeGauge('off')).toBe(1);
    },
  );

  it(
    'balancer vs pool-pressure stop in one tick: the balancer starts first and the record settles, never hangs',
    { timeout: 30_000 },
    async () => {
      // LRU picks `small` deterministically as the pool-pressure victim.
      await harness.redis.set(
        redisKey(harness.keyPrefix, 'inference', 'last', 'small'),
        '2026-01-01T00:00:00.000Z',
      );
      await harness.redis.set(
        redisKey(harness.keyPrefix, 'inference', 'last', 'big'),
        new Date().toISOString(),
      );
      const { a, b } = await buildStacks({
        poolPressureEnabled: true,
        poolPressureThresholdPercent: 90,
        poolPressureReleaseTargetPercent: 75,
        poolPressureDebounceTicks: 1,
      });
      await putMode(a.app, RebalancingMode.automatic);
      tgt.setHangStart(true);

      // NVML 87.5% >= 80 (the balancer) and the pool at 95% >= 90 (the ADR-029 stop), one device.
      await setReports({
        srcUsed: 14 * GB,
        srcKv: {
          totalBytes: 10 * GB,
          usedBytes: 9.5 * GB,
          preallocBytes: 0,
          freeBytes: 0.5 * GB,
        },
      });
      const evictionsBefore = await counterTotal('sardeenz_control_plane_evictions_total', {
        reason: 'pressure',
      });
      await a.tick();
      await until(
        'the replacement start to reach the target',
        () => tgt.startRequests.length === 1,
      );

      // The balancer ran first (its move exists), then the stop took the move's source away.
      const mid = await status(a.app);
      expect(mid.recommendations).toHaveLength(1);
      expect(mid.recommendations[0]).toMatchObject({ status: 'APPLYING', modelName: 'small' });
      expect(
        (await counterTotal('sardeenz_control_plane_evictions_total', { reason: 'pressure' })) -
          evictionsBefore,
      ).toBe(1);
      expect(await harness.lifecycle.getInstance('small', SMALL.instanceId)).toBeNull();
      expect(await harness.lifecycle.getMoveOperation('small')).not.toBeNull();

      // Let the launch finish and keep ticking: the move must settle, not hang.
      tgt.releaseStart();
      await setReports({
        srcUsed: 7 * GB,
        srcRows: [BIG],
        srcKv: { totalBytes: 10 * GB, usedBytes: 5 * GB, preallocBytes: 0, freeBytes: 5 * GB },
      });
      for (let i = 0; i < 20; i++) {
        await a.tick();
        if ((await harness.lifecycle.getMoveOperation('small')) === null) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(
        await harness.lifecycle.getMoveOperation('small'),
        'the move operation is still present after 20 ticks (hang)',
      ).toBeNull();
      await a.tick(); // settle the ledger record
      await b.tick(); // follower refresh

      const settled = await status(b.app);
      expect(settled.recommendations).toHaveLength(1);
      const rec = settled.recommendations[0];
      expect(['APPLIED', 'FAILED']).toContain(rec.status);
      expect(byStatus(settled, 'APPLYING')).toHaveLength(0);
      expect(await harness.lifecycle.getAllMoveOperations()).toEqual([]);

      const live = await harness.lifecycle.getInstancesForModel('small');
      if ((rec.status as string) === 'APPLIED') {
        expect(live).toHaveLength(1);
        expect(live[0]).toMatchObject({
          instanceId: rec.replacementInstanceId,
          state: ModelLifecycleState.ACTIVE,
          workerId: TGT,
        });
      } else {
        expect((rec as { failureReason?: string }).failureReason).toBeTruthy();
        expect(
          live.filter((i) => i.workerId === TGT && i.state !== ModelLifecycleState.ERROR),
        ).toEqual([]);
      }
      expect((await harness.lifecycle.getInstance('big', BIG.instanceId))?.state).toBe(
        ModelLifecycleState.ACTIVE,
      );
    },
  );
});
