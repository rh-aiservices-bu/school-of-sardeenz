// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { DeviceType } from '@sardeenz/types';

import { redisKey } from '../../clients/redis.js';
import {
  buildApiApp,
  canConnect,
  createHarness,
  createReplicaHarness,
  type TestHarness,
} from './helpers/harness.js';

const AVAILABLE = await canConnect();

const WORKER_ID = 'w-holds';
const MANAGEMENT_URL = 'http://worker-holds:8080';
const TOTAL = 16_000_000_000;
const HELD = 8_000_000_000;

interface DeviceBody {
  deviceIndex: number;
  memoryAvailableBytes: number;
}

interface ClusterMemoryBody {
  workers: Array<{ workerId: string; devices: DeviceBody[] }>;
  summary: { totalBytes: number; usedBytes: number; availableBytes: number };
}

interface ClusterStatusBody {
  memory: { totalBytes: number; usedBytes: number; availableBytes: number };
}

interface WorkerDetailBody {
  devices: DeviceBody[];
  models: Array<{ modelName: string; instanceId: string; state: string }>;
}

/**
 * #405: the placement-hold ledger is one shared Redis value. Two live replicas over one Redis
 * (the #329 standby shape: independent connections, one key prefix) must serve the same
 * `availableBytes` while a hold is live, after a recovery-shaped reserve, and after a handover.
 * The leader writes `{prefix}:memory:holds`; the follower loads it before computing budgets.
 */
describe.skipIf(!AVAILABLE)('Shared hold projection — two replicas over one Redis (#405)', () => {
  let harness: TestHarness;
  /** The second replica: its own connections, its own leader cell, the same key prefix. */
  let replica: TestHarness;
  let leaderApp: FastifyInstance;
  let followerApp: FastifyInstance;

  const holdsKey = (): string => redisKey(harness.keyPrefix, 'memory', 'holds');
  const snapshotKey = (): string => redisKey(harness.keyPrefix, 'cluster', 'memory');

  const snapshotAvailable = (raw: string | null): number | undefined =>
    raw === null
      ? undefined
      : (JSON.parse(raw) as ClusterMemoryBody).workers[0]?.devices[0]?.memoryAvailableBytes;

  const clusterMemory = async (app: FastifyInstance): Promise<ClusterMemoryBody> => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/cluster/memory' });
    expect(res.statusCode).toBe(200);
    return res.json<ClusterMemoryBody>();
  };

  const workerDetail = async (app: FastifyInstance): Promise<WorkerDetailBody> => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/workers/${WORKER_ID}` });
    expect(res.statusCode).toBe(200);
    return res.json<WorkerDetailBody>();
  };

  const clusterStatus = async (app: FastifyInstance): Promise<ClusterStatusBody> => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/cluster/status' });
    expect(res.statusCode).toBe(200);
    return res.json<ClusterStatusBody>();
  };

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    replica = await createReplicaHarness(harness, { value: false });
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: MANAGEMENT_URL,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: TOTAL }],
    });
    // The follower's read model joins the worker and loads the (still absent) projection.
    await replica.workerPool.discoverWorkers();
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    leaderApp = await buildApiApp(harness);
    followerApp = await buildApiApp(replica);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await followerApp.close();
    await leaderApp.close();
    await replica.teardown();
    await harness.teardown();
  });

  /** The leader reserves a hold and publishes it; the follower loads the new view. */
  const raiseHold = async (opts: { coLocated?: boolean } = {}): Promise<void> => {
    harness.memoryBudget.reserveCapacity(WORKER_ID, 0, 'inst-cold', HELD, opts);
    await harness.memoryBudget.publishHolds();
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
  };

  it('both replicas serve the same figures while a cold-start hold is live (AC1)', async () => {
    await raiseHold();

    const [leaderMemory, followerMemory] = await Promise.all([
      clusterMemory(leaderApp),
      clusterMemory(followerApp),
    ]);
    // The hold is in the leader's body, so an "both empty" false pass is impossible.
    expect(leaderMemory.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL - HELD);
    expect(followerMemory).toEqual(leaderMemory);

    const [leaderDetail, followerDetail] = await Promise.all([
      workerDetail(leaderApp),
      workerDetail(followerApp),
    ]);
    expect(leaderDetail.devices[0]?.memoryAvailableBytes).toBe(TOTAL - HELD);
    // `joinedAt` is per-process pool bookkeeping (each replica stamps when it first saw the
    // worker); the served memory and model figures are what must agree.
    expect(followerDetail.devices).toEqual(leaderDetail.devices);
    expect(followerDetail.models).toEqual(leaderDetail.models);

    const [leaderStatus, followerStatus] = await Promise.all([
      clusterStatus(leaderApp),
      clusterStatus(followerApp),
    ]);
    // Only the memory block: `isLeader` differs by design between the two replicas.
    expect(followerStatus.memory).toEqual(leaderStatus.memory);
  });

  it('a recovery-adoption shaped hold is served identically (AC2)', async () => {
    await raiseHold({ coLocated: true });

    const [leaderMemory, followerMemory] = await Promise.all([
      clusterMemory(leaderApp),
      clusterMemory(followerApp),
    ]);

    expect(leaderMemory.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL - HELD);
    expect(followerMemory).toEqual(leaderMemory);
  });

  it('a handover clears the old leader holds on both replicas (AC3, AC4)', async () => {
    await raiseHold();
    expect((await clusterMemory(followerApp)).summary.availableBytes).toBe(TOTAL - HELD);

    // Handover: the old leader stops writing, the new leader publishes from its (empty) ledger.
    harness.leader.value = false;
    replica.leader.value = true;
    await replica.memoryBudget.publishHolds();
    await harness.memoryBudget.refreshAll();
    const afterOldLeader = await harness.redis.get(snapshotKey());
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    const afterNewLeader = await replica.redis.get(snapshotKey());

    // AC4: the BFF fallback snapshot either replica wrote carries the same figures.
    expect(JSON.parse(afterNewLeader!)).toEqual(JSON.parse(afterOldLeader!));

    const [oldLeaderMemory, newLeaderMemory] = await Promise.all([
      clusterMemory(leaderApp),
      clusterMemory(followerApp),
    ]);
    expect(newLeaderMemory).toEqual(oldLeaderMemory);
    expect(newLeaderMemory.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL);
  });

  it('a vanished projection drops the hold from the follower view (AC3 backstop)', async () => {
    await raiseHold();
    expect((await clusterMemory(followerApp)).summary.availableBytes).toBe(TOTAL - HELD);

    // The in-process stand-in for the 90 s TTL firing with no surviving leader.
    await harness.redis.del(holdsKey());
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));

    const followerMemory = await clusterMemory(followerApp);
    expect(followerMemory.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL);

    // The holder is still alive here, so its next publish re-establishes the same hold for both
    // replicas: the projection is a read model, not the ledger.
    await harness.memoryBudget.publishHolds();
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    const [leaderMemory, followerAfter] = await Promise.all([
      clusterMemory(leaderApp),
      clusterMemory(followerApp),
    ]);
    expect(followerAfter).toEqual(leaderMemory);
    expect(leaderMemory.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL - HELD);
  });

  it('the leader publishes the projection and the snapshot as one atomic pair (AC4)', async () => {
    await raiseHold();
    // A mutation's own publish may still be queued; a leader refresh writes the pair itself.
    await harness.memoryBudget.refreshAll();

    const [holdsRaw, snapshotRaw] = await Promise.all([
      harness.redis.get(holdsKey()),
      harness.redis.get(snapshotKey()),
    ]);
    const projection = JSON.parse(holdsRaw!) as Record<string, Record<string, number>>;
    // Both keys carry the same hold total: the snapshot's figure is the one the projection it
    // was written with describes.
    expect(projection[WORKER_ID]?.['0']).toBe(HELD);
    expect(snapshotAvailable(snapshotRaw)).toBe(TOTAL - HELD);
  });

  it('a follower refuses a fallback snapshot built from superseded holds (AC4)', async () => {
    // Both replicas start from the empty projection.
    await harness.memoryBudget.refreshAll();
    expect(await harness.redis.get(snapshotKey())).not.toBeNull();

    // Real interleaving, not a value stand-in: the follower's refresh loads the projection, and
    // the leader publishes a hold from inside that refresh's worker-key scan — after the load,
    // before the report fetch and the guarded snapshot write. The follower's loaded view is
    // therefore provably superseded when its compare-and-set runs.
    const redis = replica.redis;
    const realScan = redis.scan.bind(redis);
    let leaderSnapshot: string | null = null;
    vi.spyOn(redis, 'scan').mockImplementationOnce((async (...args: unknown[]) => {
      harness.memoryBudget.reserveCapacity(WORKER_ID, 0, 'inst-cold', HELD);
      await harness.memoryBudget.publishHolds();
      await harness.memoryBudget.refreshAll();
      leaderSnapshot = await harness.redis.get(snapshotKey());
      return (realScan as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));

    expect(snapshotAvailable(leaderSnapshot)).toBe(TOTAL - HELD);
    // The real Lua compare-and-set refused the stale write: the leader's snapshot is untouched.
    expect(await harness.redis.get(snapshotKey())).toBe(leaderSnapshot);
    expect(warn.mock.calls.filter(([msg]) => /hold view changed/.test(String(msg)))).toHaveLength(
      1,
    );

    // With an unchanged hold view the guarded write lands: the follower still owns the key.
    await harness.redis.del(snapshotKey());
    await replica.memoryBudget.refreshAll(new Set([WORKER_ID]));
    expect(snapshotAvailable(await harness.redis.get(snapshotKey()))).toBe(TOTAL - HELD);
  });
});
