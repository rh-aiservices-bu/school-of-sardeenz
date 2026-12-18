import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { MoveInitiationService } from '../../services/move-initiation.js';
import { RebalancingLedger } from '../../services/rebalancing-ledger.js';
import type { Rebalancer } from '../../services/rebalancer.js';
import {
  buildApiApp,
  buildRebalancer,
  canConnect,
  createHarness,
  createReplicaHarness,
} from './helpers/harness.js';
import type { LeaderCell, TestHarness } from './helpers/harness.js';
import { createMockRunner, type MockRunnerServer } from './helpers/mock-runner.js';
import { createMockWorker, type MockWorkerServer } from './helpers/mock-worker.js';

const AVAILABLE = await canConnect();

type Status = ControlPlaneComponents['schemas']['RebalancingStatus'];

const GB = 1_000_000_000;
const SRC = 'w-src';
const TGT = 'w-tgt';
const SMALL = { model: 'small', instanceId: 'inst-small', bytes: 4 * GB };
const BIG = { model: 'big', instanceId: 'inst-big', bytes: 6 * GB };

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

describe.skipIf(!AVAILABLE)(
  'Rebalancer integration (#421: ledger, tick step, apply/dismiss)',
  () => {
    let harness: TestHarness;
    let runners: MockRunnerServer[] = [];
    let workers: MockWorkerServer[] = [];
    let apps: FastifyInstance[] = [];
    let replicas: TestHarness[] = [];
    let src: MockWorkerServer;
    let tgt: MockWorkerServer;
    let moveInitiation: MoveInitiationService;
    let rebalancer: Rebalancer;
    let app: FastifyInstance;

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
      await setMemory(14 * GB);

      moveInitiation = new MoveInitiationService();
      rebalancer = buildRebalancer(harness, {
        moveInitiation,
        config: {
          rebalanceDebounceTicks: 1,
          rebalanceMinActiveSecs: 0,
          rebalanceBreakerThreshold: 3,
        },
      });
      harness.moveOrchestration.addFinishListener((e) => rebalancer.recordMoveFinish(e));
      app = await buildApiApp(harness, {
        moveOrchestration: harness.moveOrchestration,
        moveInitiation,
        rebalancer,
      });
      apps = [app];
    });

    afterEach(async () => {
      for (const a of apps) await a.close();
      for (const r of replicas) await r.teardown();
      for (const w of workers) await w.close();
      for (const r of runners) await r.close();
      apps = [];
      replicas = [];
      await harness?.teardown();
    });

    /** Overwrite the source/target NVML reports and refresh the budgets (the tick does this each pass). */
    async function setMemory(srcUsed: number): Promise<void> {
      const report = (
        used: number,
        instances: Array<{ instanceId: string; model: string; bytes: number }>,
      ) =>
        JSON.stringify({
          devices: [
            {
              deviceIndex: 0,
              deviceType: DeviceType.CUDA,
              memoryUsedBytes: used,
              memoryTotalBytes: 16 * GB,
            },
          ],
          instances: instances.map((i) => ({
            instanceId: i.instanceId,
            modelName: i.model,
            deviceIndex: 0,
            memoryUsedBytes: i.bytes,
            attribution: 'runner',
          })),
          reportedAt: new Date().toISOString(),
          source: 'nvml',
        });
      await harness.redis.set(
        redisKey(harness.keyPrefix, 'workers', SRC, 'memory'),
        report(srcUsed, [SMALL, BIG]),
      );
      await harness.redis.set(
        redisKey(harness.keyPrefix, 'workers', TGT, 'memory'),
        report(1 * GB, []),
      );
      await harness.memoryBudget.refreshAll();
    }

    const ledgerKey = (): string => redisKey(harness.keyPrefix, 'rebalancing', 'state');
    const status = async (a: FastifyInstance): Promise<Status> =>
      (await a.inject({ method: 'GET', url: '/api/v1/rebalancing' })).json<Status>();

    it('mode off (upgrade): evaluate twice writes no ledger key and starts nothing', async () => {
      await rebalancer.evaluate(RebalancingMode.off);
      await rebalancer.evaluate(RebalancingMode.off);
      expect(await harness.redis.get(ledgerKey())).toBeNull();
      expect(tgt.startRequests).toHaveLength(0);
    });

    it('advisory: a sustained pressured shared device yields exactly one PROPOSED record, visible from a follower GET', async () => {
      await rebalancer.evaluate(RebalancingMode.advisory);
      await setMemory(14 * GB);
      await rebalancer.evaluate(RebalancingMode.advisory);

      const follower = await createReplicaHarness(harness, { value: false } satisfies LeaderCell);
      replicas.push(follower);
      const followerApp = await buildApiApp(follower);
      apps.push(followerApp);
      const body = await status(followerApp);
      expect(body.recommendations).toHaveLength(1);
      expect(body.recommendations[0]).toMatchObject({
        status: 'PROPOSED',
        modelName: 'small',
        target: { workerId: TGT, deviceIndices: [0] },
      });
      expect(body.pressuredDevices).toHaveLength(1);
      expect(body.pressuredDevices[0]).toMatchObject({
        workerId: SRC,
        deviceIndex: 0,
        remedy: 'recommended',
      });
      expect(tgt.startRequests).toHaveLength(0);

      // A follower cannot apply (leader gate first).
      const followerApply = await followerApp.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${body.recommendations[0].id}/apply`,
      });
      expect(followerApply.statusCode).toBe(503);
    });

    it('advisory: apply moves the model through the ordinary transaction and settles APPLIED', async () => {
      await rebalancer.evaluate(RebalancingMode.advisory);
      const proposed = (await status(app)).recommendations[0];

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${proposed.id}/apply`,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({
        id: proposed.id,
        status: 'APPLYING',
        initiatedBy: 'service',
      });

      await until(
        'the move to finish',
        async () => (await harness.lifecycle.getMoveOperation('small')) === null,
      );
      await setMemory(14 * GB);
      await rebalancer.evaluate(RebalancingMode.advisory);

      const settled = (await status(app)).recommendations.find((r) => r.id === proposed.id);
      expect(settled?.status).toBe('APPLIED');
      const replacement = await harness.lifecycle.getInstance(
        'small',
        settled!.replacementInstanceId!,
      );
      expect(replacement?.state).toBe(ModelLifecycleState.ACTIVE);
      expect(replacement?.workerId).toBe(TGT);
      expect(tgt.startRequests).toHaveLength(1);
    });

    it('advisory: dismiss suppresses new proposals until the episode closes, and stays terminal', async () => {
      await rebalancer.evaluate(RebalancingMode.advisory);
      const proposed = (await status(app)).recommendations[0];
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${proposed.id}/dismiss`,
      });
      expect(res.statusCode).toBe(200);

      await rebalancer.evaluate(RebalancingMode.advisory);
      await rebalancer.evaluate(RebalancingMode.advisory);
      let body = await status(app);
      expect(body.recommendations).toHaveLength(1);
      expect(body.recommendations[0]?.status).toBe('DISMISSED');
      // The route was posted with no actor header, so the ActorHeader default reaches the record.
      expect(body.recommendations[0]).toMatchObject({ dismissedBy: 'service' });
      expect(body.pressuredDevices[0]?.remedy).toBe('dismissed');

      await setMemory(8 * GB); // 50%: released, so the episode closes and the suppression ends
      await rebalancer.evaluate(RebalancingMode.advisory);
      body = await status(app);
      expect(body.pressuredDevices).toHaveLength(0);
      // A dismissal is terminal: the episode closing neither rewrites it to EXPIRED nor counts it
      // as an expiry.
      expect(body.recommendations.find((r) => r.id === proposed.id)?.status).toBe('DISMISSED');
      expect(body.recommendations.filter((r) => (r.status as string) === 'EXPIRED')).toHaveLength(
        0,
      );

      await setMemory(14 * GB); // a new episode: the old dismissal no longer suppresses it
      await rebalancer.evaluate(RebalancingMode.advisory);
      body = await status(app);
      expect(body.recommendations).toHaveLength(2);
      expect(body.recommendations.find((r) => r.id === proposed.id)?.status).toBe('DISMISSED');
      const fresh = body.recommendations.filter((r) => (r.status as string) === 'PROPOSED');
      expect(fresh).toHaveLength(1);
      expect(fresh[0]?.id).not.toBe(proposed.id);
      expect(body.recommendations.filter((r) => (r.status as string) === 'EXPIRED')).toHaveLength(
        0,
      );
    });

    it('a named asserted actor reaches the record sanitised, through the route and the GET view', async () => {
      await rebalancer.evaluate(RebalancingMode.advisory);
      const proposed = (await status(app)).recommendations[0];
      // The header is honoured only behind the service token (the token hook is what reads it), so
      // this app carries one; it shares the harness, the ledger and the rebalancer with `app` (the
      // move service is bound per app, and only the dismiss route is exercised here).
      const tokenApp = await buildApiApp(
        harness,
        {
          moveOrchestration: harness.moveOrchestration,
          moveInitiation: new MoveInitiationService(),
          rebalancer,
        },
        { apiToken: 'secret' },
      );
      apps.push(tokenApp);
      const res = await tokenApp.inject({
        method: 'POST',
        url: `/api/v1/rebalancing/recommendations/${proposed.id}/dismiss`,
        // Space-padded on the wire: the stored value must be the sanitised (trimmed) actor. A
        // fullwidth/zero-width value cannot traverse a real HTTP header (latin1), so the NFKC and
        // control-character branches are the route unit tests' and `audit-log` tests' business.
        headers: { authorization: 'Bearer secret', 'x-sardeenz-actor': ' alice ' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ dismissedBy?: string }>().dismissedBy).toBe('alice');

      // Read through the token-less app: the GET view is the value the shared ledger stores, not an
      // echo of the writing request's state.
      const body = await status(app);
      expect(body.recommendations.find((r) => r.id === proposed.id)).toMatchObject({
        status: 'DISMISSED',
        dismissedBy: 'alice',
      });
    });

    it('automatic: one move with actor system:rebalancer, never two in flight, settles APPLIED', async () => {
      const infoSpy = vi.spyOn(app.log, 'info');
      tgt.setHangStart(true);
      await rebalancer.evaluate(RebalancingMode.automatic);

      const audit = infoSpy.mock.calls
        .map((c) => c[0] as Record<string, unknown>)
        .filter((l) => l['audit'] === true);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor: 'system:rebalancer', action: 'moveModelInstance' });

      const rec = (await status(app)).recommendations[0];
      expect(rec).toMatchObject({
        status: 'APPLYING',
        initiatedBy: 'system:rebalancer',
        modelName: 'small',
      });

      await until(
        'the replacement start to reach the target',
        () => tgt.startRequests.length === 1,
      );
      await setMemory(14 * GB);
      await rebalancer.evaluate(RebalancingMode.automatic);
      expect(tgt.startRequests).toHaveLength(1);
      expect(
        (await status(app)).recommendations.filter((r) => (r.status as string) === 'APPLYING'),
      ).toHaveLength(1);

      tgt.releaseStart();
      await until(
        'the move to finish',
        async () => (await harness.lifecycle.getMoveOperation('small')) === null,
      );
      await setMemory(14 * GB);
      await rebalancer.evaluate(RebalancingMode.automatic);
      expect((await status(app)).recommendations.find((r) => r.id === rec.id)?.status).toBe(
        'APPLIED',
      );
      expect(tgt.startRequests).toHaveLength(1);
    });

    it('ledger CAS (real Lua): a stale writer is fenced', async () => {
      const logger = { warn: () => undefined, error: () => undefined };
      const cfg = {
        rebalanceModelCooldownSecs: 900,
        rebalanceFailureCooldownSecs: 1800,
        rebalanceBreakerThreshold: 3,
        rebalanceBreakerWindowSecs: 1800,
      };
      const a = new RebalancingLedger(harness.redis, harness.keyPrefix, () => true, cfg, logger);
      const b = new RebalancingLedger(harness.redis, harness.keyPrefix, () => true, cfg, logger);
      const episode = (deviceIndex: number) => ({
        workerId: 'w',
        deviceIndex,
        signal: 'device-memory' as never,
        usedBytes: 9,
        totalBytes: 10,
        since: new Date().toISOString(),
        remedy: 'pending' as const,
        noTargetNotified: false,
      });
      const now = new Date();
      await b.mutate(() => undefined, now); // B loads the empty ledger
      await a.mutate((d) => void d.episodes.push(episode(0)), now); // A writes rev 1
      await expect(b.mutate((d) => void d.episodes.push(episode(1)), now)).rejects.toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
      });
      const stored = JSON.parse((await harness.redis.get(ledgerKey())) as string) as {
        rev: number;
        episodes: unknown[];
      };
      expect(stored.rev).toBe(1);
      expect(stored.episodes).toHaveLength(1);
      await b.mutate((d) => void d.episodes.push(episode(2)), now);
      const after = JSON.parse((await harness.redis.get(ledgerKey())) as string) as {
        rev: number;
        episodes: unknown[];
      };
      expect(after.rev).toBe(2);
      expect(after.episodes).toHaveLength(2);
    });
  },
);
