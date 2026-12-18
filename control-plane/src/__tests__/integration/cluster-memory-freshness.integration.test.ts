// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DeviceType, ModelLifecycleState } from '@sardeenz/types';
import { redisKey } from '../../clients/redis.js';
import { buildApiApp, canConnect, createHarness, createReplicaHarness, type TestHarness } from './helpers/harness.js';

const AVAILABLE = await canConnect();
const TOTAL = 24_000_000_000;
const WORKER_ID = 'w-fresh';

describe.skipIf(!AVAILABLE)('Cluster memory freshness — follower GET not gated on tick (#448)', () => {
  let harness: TestHarness;
  let replica: TestHarness;
  let leaderApp: FastifyInstance;
  let followerApp: FastifyInstance;

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    replica = await createReplicaHarness(harness, { value: false });
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: 'http://worker-fresh:8080',
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: TOTAL }],
    });
    await replica.workerPool.discoverWorkers();
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    leaderApp = await buildApiApp(harness);
    followerApp = await buildApiApp(replica);
  });

  afterEach(async () => {
    await followerApp.close().catch(() => {});
    await leaderApp.close().catch(() => {});
    await replica.teardown();
    await harness.teardown();
  });

  it('follower GET returns fresh per-instance attribution even with 30s reconciliation interval', async () => {
    const newUsed = 9_000_000_000;
    const freshBytes = 4_000_000_000;
    const memoryKey = redisKey(harness.keyPrefix, 'workers', WORKER_ID, 'memory');
    // Create a running instance so cluster.ts's models attribution path has an instance to attribute.
    const modelName = 'fresh-model';
    await harness.modelRepository.create({
      name: modelName,
      runnerType: 'vllm',
      modelPath: '/models/weights',
      requiredMemory: 0,
    });
    await harness.lifecycle.createInstance(modelName, 'inst-1', WORKER_ID);
    await harness.lifecycle.transition(modelName, 'inst-1', ModelLifecycleState.STARTING);
    await harness.lifecycle.transition(modelName, 'inst-1', ModelLifecycleState.ACTIVE);
    await harness.redis.set(
      memoryKey,
      JSON.stringify({
        devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryUsedBytes: newUsed, memoryTotalBytes: TOTAL }],
        reportedAt: new Date().toISOString(),
        source: 'nvml',
        instances: [{ instanceId: 'inst-1', modelName, deviceIndex: 0, memoryUsedBytes: freshBytes, attribution: 'runner' }],
      }),
    );

    const res = await followerApp.inject({ method: 'GET', url: '/api/v1/cluster/memory' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      workers: Array<{
        workerId: string;
        devices: Array<{ memoryUsedBytes: number }>;
        models: Array<{ instanceId: string; memoryUsedBytes?: number }>;
      }>;
      summary: { usedBytes: number };
    }>();
    expect(body.workers.find((w) => w.workerId === WORKER_ID)?.devices[0]?.memoryUsedBytes).toBe(newUsed);
    expect(body.summary.usedBytes).toBe(newUsed);
    // Per-instance attribution must come through from the fresh Redis pipeline read.
    const freshModels = body.workers.find((w) => w.workerId === WORKER_ID)?.models ?? [];
    expect(freshModels.find((m) => m.instanceId === 'inst-1')?.memoryUsedBytes).toBe(freshBytes);
  });

  it('transient miss still serves stale figure without reservation loss', async () => {
    // Seed a budget via leader path, add a hold, then delete the backing key to simulate transient miss.
    const initialUsed = 2_000_000_000;
    await harness.memoryBudget.refreshAll(new Set([WORKER_ID]));
    // ensure replica has budget before miss
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    harness.memoryBudget.reserveCapacity(WORKER_ID, 0, 'inst-hold', 1_000_000_000);
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    const memoryKey = redisKey(harness.keyPrefix, 'workers', WORKER_ID, 'memory');
    // update to known value then delete
    await harness.redis.set(
      memoryKey,
      JSON.stringify({
        devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryUsedBytes: initialUsed, memoryTotalBytes: TOTAL }],
        reportedAt: new Date().toISOString(),
      }),
    );
    await harness.memoryBudget.refreshAll(new Set([WORKER_ID]));
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    const beforeHolders = harness.memoryBudget.getReservationHolders(WORKER_ID, 0).size;
    expect(beforeHolders).toBe(1);
    await harness.redis.del(memoryKey);
    const res = await followerApp.inject({ method: 'GET', url: '/api/v1/cluster/memory' });
    expect(res.statusCode).toBe(200);
    // Should still have a worker entry (fallback to served budget), not empty.
    const json = res.json<{ workers: Array<{ workerId: string }> }>();
    expect(json.workers.some((w) => w.workerId === WORKER_ID)).toBe(true);
    expect(harness.memoryBudget.getReservationHolders(WORKER_ID, 0).size).toBe(1);
  });
});
