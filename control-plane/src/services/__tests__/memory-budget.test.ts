import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock, MockInstance } from 'vitest';

import {
  HOLDS_PROJECTION_TTL_SECS,
  isMeasured,
  MemoryBudgetService,
  parseHoldsProjection,
  PUBLISH_SNAPSHOT_IF_HOLDS_UNCHANGED,
  SET_PROJECTION_AND_SNAPSHOT,
  sumInstanceMeasurementsByInstance,
  runnerScopeBytesOnDevice,
} from '../memory-budget.js';
import type { Redis } from '../../clients/redis.js';

// ---------------------------------------------------------------------------
// Mock Redis helpers
// ---------------------------------------------------------------------------

function makeMockRedis(workerReports: Record<string, string> = {}): {
  redis: Redis;
  get: Mock;
  scan: Mock;
  set: Mock;
  pipeline: Mock;
  pipelineGet: Mock;
  eval: Mock;
} {
  // Build a scan result that lists all known worker memory keys
  const allKeys = Object.keys(workerReports);

  const scan = vi.fn().mockResolvedValue(['0', allKeys]);

  const get = vi.fn().mockImplementation((key: string) => {
    return Promise.resolve(workerReports[key] ?? null);
  });

  // set() is called by writeClusterMemorySnapshot after refreshAll
  const set = vi.fn().mockResolvedValue('OK');

  // Pipeline mock: exec() answers the keys actually queued via get(), so a test can assert
  // which memory keys the service fetched (the pipeline object survives across refreshes).
  const pipelineGet = vi.fn().mockReturnThis();
  let execCursor = 0;
  const exec = vi.fn().mockImplementation(() => {
    const pending = pipelineGet.mock.calls.slice(execCursor);
    execCursor = pipelineGet.mock.calls.length;
    const results = pending.map(
      ([k]) => [null, workerReports[k as string] ?? null] as [null, string | null],
    );
    return Promise.resolve(results);
  });

  const pipeline = vi.fn().mockReturnValue({ get: pipelineGet, exec });

  // Emulates both Lua scripts by delegating each of their SETs to the `set` mock, so a test sees
  // the cluster:memory write whichever script produced it. The scripts' atomicity is exercised
  // against a real Redis in holds-projection.integration.test.ts; this fake has no projection
  // store, so the compare-and-set reports a write.
  const evalFn = vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
    if (script === SET_PROJECTION_AND_SNAPSHOT) {
      const [holdsKey, snapshotKey, holdsJson, holdsTtl, snapshotJson, snapshotTtl] =
        args as string[];
      await set(holdsKey, holdsJson, 'EX', Number(holdsTtl));
      await set(snapshotKey, snapshotJson, 'EX', Number(snapshotTtl));
      return 1;
    }
    return 1;
  });

  const redis = { get, scan, set, pipeline, eval: evalFn } as unknown as Redis;

  return { redis, get, scan, set, pipeline, pipelineGet, eval: evalFn };
}

/**
 * A small stateful fake so two service instances really share one store (#405), including TTL
 * bookkeeping: the holds key and everything else live in `store`, `ttls` records the EX of the
 * last write, and the pipeline mirrors `makeMockRedis`. Worker reports are fixed at construction.
 */
function makeSharedRedis(workerReports: Record<string, string> = {}): {
  redis: Redis;
  store: Map<string, string>;
  ttls: Map<string, number>;
  get: Mock;
  set: Mock;
  eval: Mock;
  scan: Mock;
  pipeline: Mock;
} {
  const store = new Map<string, string>(Object.entries(workerReports));
  const ttls = new Map<string, number>();
  const get = vi.fn((key: string) => Promise.resolve(store.get(key) ?? null));
  const set = vi.fn((key: string, value: string, ...args: unknown[]) => {
    store.set(key, value);
    const at = args.indexOf('EX');
    if (at >= 0) ttls.set(key, Number(args[at + 1]));
    return Promise.resolve('OK');
  });
  const scan = vi.fn(() =>
    Promise.resolve(['0', Object.keys(workerReports)] as [string, string[]]),
  );
  const pipeline = vi.fn(() => {
    const pending: string[] = [];
    return {
      get: (key: string): void => {
        pending.push(key);
      },
      exec: () =>
        Promise.resolve(pending.map((k) => [null, store.get(k) ?? null] as [null, string | null])),
    };
  });
  // Lua is not executed here: this emulates each script faithfully, dispatching on the exported
  // constant. PUBLISH_SNAPSHOT_IF_HOLDS_UNCHANGED is GET KEYS[1], compare against ARGV[1], then
  // SET KEYS[2] … EX ARGV[3] with the production argument order, in one synchronous step, so a
  // unit test can observe the compare-and-set decision; SET_PROJECTION_AND_SNAPSHOT is the two
  // SETs of the atomic pair. The real scripts' atomicity is exercised against a real Redis in
  // holds-projection.integration.test.ts.
  const evalMock = vi.fn(async (script: string, _numKeys: number, ...args: unknown[]) => {
    if (script === SET_PROJECTION_AND_SNAPSHOT) {
      const [holdsKey, snapshotKey, holdsJson, holdsTtl, snapshotJson, snapshotTtl] =
        args as string[];
      await set(holdsKey, holdsJson, 'EX', Number(holdsTtl));
      await set(snapshotKey, snapshotJson, 'EX', Number(snapshotTtl));
      return 1;
    }
    const [holdsKey, snapshotKey, expected, value, ttl, sentinel] = args as string[];
    const current = store.get(holdsKey) ?? null;
    if (expected === sentinel) {
      if (current !== null) return 0;
    } else if (current !== expected) {
      return 0;
    }
    // Delegate the write to the same `set` mock, so call recording matches the script's SET.
    await set(snapshotKey, value, 'EX', Number(ttl));
    return 1;
  });
  const redis = { get, set, scan, pipeline, eval: evalMock } as unknown as Redis;
  return { redis, store, ttls, get, set, eval: evalMock, scan, pipeline };
}

// Doctrine (#163 round 2): a device's memoryUsedBytes IS the NVML-measured figure — there is no
// separate ledger vs. measured split anymore. deviceName/utilizationPercent/temperatureC are new
// optional NVML extras. instances[] entries carry `memoryUsedBytes` (renamed from
// memoryMeasuredUsedBytes).
function workerMemoryReport(
  devices: Array<{
    deviceIndex: number;
    deviceType: string;
    memoryUsedBytes: number;
    memoryTotalBytes: number;
    deviceName?: string;
    utilizationPercent?: number;
    temperatureC?: number;
    kvCache?: { totalBytes: number; usedBytes: number; preallocBytes: number; freeBytes: number };
  }>,
  reportedAt?: string,
  instances?: Array<{
    instanceId: string;
    modelName: string;
    deviceIndex: number;
    memoryUsedBytes: number;
    attribution?: 'runner' | 'device';
  }>,
  source?: unknown,
): string {
  return JSON.stringify({
    devices,
    ...(instances !== undefined ? { instances } : {}),
    ...(source !== undefined ? { source } : {}),
    reportedAt: reportedAt ?? new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

const KEY_PREFIX = 'sardeenz';
const HEARTBEAT_TIMEOUT_SECS = 60;

function makeService(redis: Redis, isLeader: () => boolean = () => true): MemoryBudgetService {
  return new MemoryBudgetService(redis, KEY_PREFIX, HEARTBEAT_TIMEOUT_SECS, isLeader);
}

function workerKey(workerId: string): string {
  return `${KEY_PREFIX}:workers:${workerId}:memory`;
}

const HOLDS_KEY = `${KEY_PREFIX}:memory:holds`;
const SNAPSHOT_KEY = `${KEY_PREFIX}:cluster:memory`;

/**
 * The recorded `cluster:memory` payloads of a fake's `set` mock, in write order — whichever Lua
 * script (atomic pair or compare-and-set) produced the write.
 */
function clusterMemoryWrites(setMock: Mock): string[] {
  return (setMock.mock.calls as Array<[string, string]>)
    .filter(([key]) => key === SNAPSHOT_KEY)
    .map(([, value]) => value);
}

// ---------------------------------------------------------------------------
// Issue #87 / #163 doctrine: internal placement holds survive refreshAll/refreshWorkerBudget
// regardless of what usedBytes the worker reports — they are only ever cleared explicitly via
// releaseInstanceReservations or clearWorkerReservations, never inferred from usage. Holds are
// an internal scheduling detail (#163 round 2): they still shift availableBytes, but are never
// exposed as their own field — so these tests assert through availableBytes only.
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — internal placement holds survive refreshes', () => {
  it('preserves a hold across refreshAll even once the worker report reflects the usage', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const heldBytes = 8_000_000_000; // 8 GB
    const totalBytes = 24_000_000_000;

    const report = workerMemoryReport([
      {
        deviceIndex,
        deviceType: 'CUDA',
        memoryUsedBytes: heldBytes,
        memoryTotalBytes: totalBytes,
      },
    ]);
    const { redis } = makeMockRedis({ [workerKey(workerId)]: report });
    const service = makeService(redis);

    await service.refreshAll();
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    // refreshAll must not infer satisfaction from usedBytes — only explicit release does.
    await service.refreshAll();
    await service.refreshAll();

    const budget = service.getWorkerBudget(workerId);
    expect(budget).not.toBeNull();
    const device = budget?.devices[0];
    // total - used - held = 24GB - 8GB - 8GB = 8GB
    expect(device?.availableBytes).toBe(totalBytes - heldBytes - heldBytes);
  });

  it('preserves a hold across refreshWorkerBudget regardless of reported usage', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const heldBytes = 8_000_000_000;
    const totalBytes = 24_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValueOnce(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      )
      .mockResolvedValueOnce(
        workerMemoryReport([
          {
            deviceIndex,
            deviceType: 'CUDA',
            memoryUsedBytes: heldBytes,
            memoryTotalBytes: totalBytes,
          },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    await service.refreshWorkerBudget(workerId);

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes - heldBytes - heldBytes);
  });

  it('removes the budget but not holds for other workers when one worker disappears', async () => {
    const deadWorker = 'dead';
    const liveWorker = 'live';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const get = vi.fn().mockImplementation((key: string) => {
      if (key.includes(liveWorker)) {
        return Promise.resolve(
          workerMemoryReport([
            { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
          ]),
        );
      }
      return Promise.resolve(null); // dead worker has no key
    });
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(liveWorker);
    service.reserveCapacity(liveWorker, deviceIndex, 'model-a', heldBytes);

    await service.refreshWorkerBudget(deadWorker);

    const liveBudget = service.getWorkerBudget(liveWorker);
    expect(liveBudget?.devices[0]?.availableBytes).toBe(totalBytes - heldBytes);
  });
});

// ---------------------------------------------------------------------------
// Issue #87: vanished worker (refreshAll) clears its holds
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — vanished worker clears holds', () => {
  it('clears holds when a worker key disappears from refreshAll, so a rejoining worker starts clean', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const report = workerMemoryReport([
      { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
    ]);
    const { redis, scan, pipeline, get } = makeMockRedis({ [workerKey(workerId)]: report });
    const service = makeService(redis);

    await service.refreshAll();
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);
    expect(service.getWorkerBudget(workerId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );

    // Worker's memory key vanishes from Redis (no longer scanned).
    scan.mockResolvedValue(['0', []]);
    pipeline.mockReturnValue({
      get: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue([]),
    });

    await service.refreshAll();

    expect(service.getWorkerBudget(workerId)).toBeNull();

    // Worker rejoins and reports the same key — its old hold must not resurface.
    get.mockResolvedValue(report);
    const rejoined = await service.refreshWorkerBudget(workerId);
    expect(rejoined?.devices[0]?.availableBytes).toBe(totalBytes);
  });
});

// ---------------------------------------------------------------------------
// Placement-hold mechanics (reserveCapacity/releaseInstanceReservations/clearWorkerReservations)
// — the mechanics are unchanged (#163 round 2); only the field name they used to surface
// (reservedBytes) is gone. Assert through availableBytes instead.
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — placement hold mechanics', () => {
  it('reserveCapacity reduces availableBytes immediately', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 6_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes - heldBytes);
  });

  it('reserveCapacity is idempotent for the same model — repeated calls do not accumulate', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 6_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes - heldBytes);
  });

  it('co-located models on the same device sum their holds for availableBytes', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const modelABytes = 4_000_000_000;
    const modelBBytes = 3_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', modelABytes);
    service.reserveCapacity(workerId, deviceIndex, 'model-b', modelBBytes);

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes - modelABytes - modelBBytes);
  });

  it('releaseInstanceReservations restores availableBytes for the released model only', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const modelABytes = 6_000_000_000;
    const modelBBytes = 3_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', modelABytes);
    service.reserveCapacity(workerId, deviceIndex, 'model-b', modelBBytes);

    service.releaseInstanceReservations('model-a');

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes - modelBBytes);
  });

  it('releaseInstanceReservations removes the model from every device it held on', async () => {
    const workerId = 'w1';
    const totalBytes = 16_000_000_000;
    const bytesPerDevice = 4_000_000_000;

    const get = vi.fn().mockResolvedValue(
      workerMemoryReport([
        { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        { deviceIndex: 1, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, 0, 'model-a', bytesPerDevice);
    service.reserveCapacity(workerId, 1, 'model-a', bytesPerDevice);

    service.releaseInstanceReservations('model-a');

    const budget = service.getWorkerBudget(workerId);
    expect(budget?.devices[0]?.availableBytes).toBe(totalBytes);
    expect(budget?.devices[1]?.availableBytes).toBe(totalBytes);
  });

  it('releaseInstanceReservations is idempotent — releasing twice is a no-op', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 6_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    service.releaseInstanceReservations('model-a');
    service.releaseInstanceReservations('model-a'); // double release — should not throw or misbehave

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    expect(device?.availableBytes).toBe(totalBytes);
  });

  it('clearWorkerReservations removes all holds for a worker across devices', async () => {
    const workerId = 'w1';
    const totalBytes = 16_000_000_000;
    const bytesPerDevice = 4_000_000_000;

    const get = vi.fn().mockResolvedValue(
      workerMemoryReport([
        { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        { deviceIndex: 1, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, 0, 'model-a', bytesPerDevice);
    service.reserveCapacity(workerId, 1, 'model-b', bytesPerDevice);

    service.clearWorkerReservations(workerId);

    const budget = service.getWorkerBudget(workerId);
    expect(budget?.devices[0]?.availableBytes).toBe(totalBytes);
    expect(budget?.devices[1]?.availableBytes).toBe(totalBytes);
  });

  it('clearWorkerReservations matches the exact worker id, not a colon-extended sibling', async () => {
    const plainId = 'rack';
    const colonId = 'rack:gpu:0';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis } = makeMockRedis({
      [workerKey(plainId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
      [workerKey(colonId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(plainId, deviceIndex, 'model-plain', heldBytes);
    service.reserveCapacity(colonId, deviceIndex, 'model-colon', heldBytes);

    // Worker ids may contain colons: clearing `rack` must not take `rack:gpu:0`'s hold.
    service.clearWorkerReservations(plainId);

    expect(service.getReservationHolders(plainId, deviceIndex).size).toBe(0);
    expect(service.getReservationHolders(colonId, deviceIndex).size).toBe(1);
    expect(service.getWorkerBudget(plainId)?.devices[0]?.availableBytes).toBe(totalBytes);
    expect(service.getWorkerBudget(colonId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );
  });

  it('clearWorkerReservations for a colon-bearing id leaves a shorter id alone', async () => {
    const plainId = 'rack';
    const colonId = 'rack:gpu:0';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis } = makeMockRedis({
      [workerKey(plainId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
      [workerKey(colonId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(plainId, deviceIndex, 'model-plain', heldBytes);
    service.reserveCapacity(colonId, deviceIndex, 'model-colon', heldBytes);

    // Symmetric: clearing the colon-bearing id must not touch `rack`'s hold either.
    service.clearWorkerReservations(colonId);

    expect(service.getReservationHolders(colonId, deviceIndex).size).toBe(0);
    expect(service.getReservationHolders(plainId, deviceIndex).size).toBe(1);
    expect(service.getWorkerBudget(colonId)?.devices[0]?.availableBytes).toBe(totalBytes);
    expect(service.getWorkerBudget(plainId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );
  });

  it('refreshAll(restrictToWorkerIds) keeps only the listed workers, dropping a lingering report and its holds', async () => {
    const liveId = 'w1';
    const ghostId = 'ghost';
    const deviceIndex = 0;
    const liveTotalBytes = 16_000_000_000;
    const ghostTotalBytes = 8_000_000_000;

    const { redis, set } = makeMockRedis({
      [workerKey(liveId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: liveTotalBytes },
      ]),
      [workerKey(ghostId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: ghostTotalBytes },
      ]),
    });
    const service = makeService(redis);

    // No restriction — both reporting workers are visible, exactly as before.
    await service.refreshAll();
    expect(service.getWorkerBudget(liveId)).not.toBeNull();
    expect(service.getWorkerBudget(ghostId)).not.toBeNull();
    service.reserveCapacity(ghostId, deviceIndex, 'model-ghost', 4_000_000_000);
    expect(service.getReservationHolders(ghostId, deviceIndex).size).toBe(1);

    // The follower's pool lists only `liveId`, though the ghost's report key lingers.
    await service.refreshAll(new Set([liveId]));

    expect(service.getWorkerBudget(ghostId)).toBeNull();
    expect(service.getReservationHolders(ghostId, deviceIndex).size).toBe(0);
    expect(service.getWorkerBudget(liveId)).not.toBeNull();
    expect(service.getClusterSummary().totalBytes).toBe(liveTotalBytes);

    // The BFF fallback snapshot is written from the surviving budgets only. Read the last
    // cluster:memory write, not the last SET — a mutation also publishes the hold projection.
    const snapshot = JSON.parse(
      set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY).at(-1)![1] as string,
    ) as { workers: Array<{ workerId: string }> };
    expect(snapshot.workers.map((w) => w.workerId)).toEqual([liveId]);
  });

  it('refreshAll(restrictToWorkerIds) with an empty set clears every budget and the snapshot', async () => {
    const deviceIndex = 0;

    const { redis, set } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 16_000_000_000 },
      ]),
      [workerKey('w2')]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 8_000_000_000 },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll();
    expect(service.getAllBudgets()).toHaveLength(2);
    service.reserveCapacity('w1', deviceIndex, 'model-a', 4_000_000_000);
    service.reserveCapacity('w2', deviceIndex, 'model-b', 4_000_000_000);

    // A replica with no workers must show no memory, whatever keys linger in Redis.
    await service.refreshAll(new Set());

    expect(service.getAllBudgets()).toEqual([]);
    expect(service.getWorkerBudget('w1')).toBeNull();
    expect(service.getWorkerBudget('w2')).toBeNull();
    expect(service.getReservationHolders('w1', deviceIndex).size).toBe(0);
    expect(service.getReservationHolders('w2', deviceIndex).size).toBe(0);
    expect(service.getClusterSummary().totalBytes).toBe(0);
    const snapshot = JSON.parse(
      set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY).at(-1)![1] as string,
    ) as { workers: Array<{ workerId: string }> };
    expect(snapshot.workers).toEqual([]);
  });

  it('refreshAll() with no restriction refreshes every reporting worker after a restricted refresh', async () => {
    const deviceIndex = 0;
    const w1TotalBytes = 16_000_000_000;
    const w2TotalBytes = 8_000_000_000;

    const { redis } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: w1TotalBytes },
      ]),
      [workerKey('w2')]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: w2TotalBytes },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll(new Set(['w1']));
    expect(service.getWorkerBudget('w1')).not.toBeNull();
    expect(service.getWorkerBudget('w2')).toBeNull();

    // The leader path (no argument) restores every reporting worker.
    await service.refreshAll();

    expect(service.getWorkerBudget('w1')).not.toBeNull();
    expect(service.getWorkerBudget('w2')).not.toBeNull();
    expect(service.getClusterSummary().totalBytes).toBe(w1TotalBytes + w2TotalBytes);
  });

  it('refreshAll(restrictToWorkerIds) never fetches an excluded worker report', async () => {
    const liveId = 'w1';
    const ghostId = 'ghost';
    const deviceIndex = 0;
    const liveTotalBytes = 16_000_000_000;

    const { redis, pipelineGet } = makeMockRedis({
      [workerKey(liveId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: liveTotalBytes },
      ]),
      [workerKey(ghostId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 8_000_000_000 },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll(new Set([liveId]));

    // The excluded worker's lingering report key is filtered out before the pipeline GETs.
    expect(pipelineGet.mock.calls.map(([key]) => String(key))).toEqual([workerKey(liveId)]);
    expect(service.getWorkerBudget(liveId)?.devices[0]?.totalBytes).toBe(liveTotalBytes);
    expect(service.getWorkerBudget(ghostId)).toBeNull();
    expect(service.getClusterSummary().totalBytes).toBe(liveTotalBytes);
  });

  it('an empty restricted scan replaces the fallback snapshot; the leader no-arg path writes none', async () => {
    const { redis, scan, set } = makeMockRedis();
    scan.mockResolvedValue(['0', []]);
    const service = makeService(redis);

    // The leader's historical behavior on an empty scan: clear in-memory state, no SET.
    await service.refreshAll();
    expect(set).not.toHaveBeenCalled();

    // A follower with an empty pool must overwrite the last snapshot, or the BFF serves a
    // removed worker until its TTL expires.
    await service.refreshAll(new Set());
    const snapshots = clusterMemoryWrites(set);
    expect(snapshots).toHaveLength(1);
    const payload = snapshots[0];
    expect(JSON.parse(payload) as unknown).toEqual({
      workers: [],
      summary: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
    });
  });

  it('refreshAll(restrictToWorkerIds) drops a reservation whose worker has no budget', async () => {
    const liveId = 'w1';
    const orphanId = 'orphan';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis } = makeMockRedis({
      [workerKey(liveId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);

    // State recovery can adopt a runner state and hold capacity before the worker's budget is
    // refreshed, so a reservation can exist with no budget entry.
    service.reserveCapacity(orphanId, deviceIndex, 'model-orphan', heldBytes);
    service.reserveCapacity(liveId, deviceIndex, 'model-live', heldBytes);
    expect(service.getReservationHolders(orphanId, deviceIndex).size).toBe(1);

    await service.refreshAll(new Set([liveId]));

    expect(service.getReservationHolders(orphanId, deviceIndex).size).toBe(0);
    expect(service.getWorkerBudget(liveId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );
    expect(service.getReservationHolders(liveId, deviceIndex).size).toBe(1);
  });

  it('refreshAll(restrictToWorkerIds) keeps an included worker hold when the scan is empty', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis, scan } = makeMockRedis({
      [workerKey(workerId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    // The pool still lists w1, but no report key is available this tick.
    scan.mockResolvedValue(['0', []]);
    await service.refreshAll(new Set([workerId]));

    // No current budget, but the included worker's hold is not cancelled by the empty scan.
    expect(service.getWorkerBudget(workerId)).toBeNull();
    expect(service.getReservationHolders(workerId, deviceIndex).size).toBe(1);
  });

  it('refreshAll(restrictToWorkerIds) keeps an included hold when only another worker reports', async () => {
    const holderId = 'w1';
    const reporterId = 'w2';
    const deviceIndex = 0;
    const holderTotalBytes = 16_000_000_000;
    const reporterTotalBytes = 8_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis, scan } = makeMockRedis({
      [workerKey(holderId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: holderTotalBytes },
      ]),
      [workerKey(reporterId)]: workerMemoryReport([
        {
          deviceIndex,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: reporterTotalBytes,
        },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(holderId, deviceIndex, 'model-a', heldBytes);

    // w1 is still in the pool but its report key vanished; w2 still reports.
    scan.mockResolvedValue(['0', [workerKey(reporterId)]]);
    await service.refreshAll(new Set([holderId, reporterId]));

    // The report-less included worker loses its budget, not its hold; the reporter refreshes.
    expect(service.getWorkerBudget(holderId)).toBeNull();
    expect(service.getReservationHolders(holderId, deviceIndex).size).toBe(1);
    expect(service.getWorkerBudget(reporterId)?.devices[0]?.totalBytes).toBe(reporterTotalBytes);
    expect(service.getClusterSummary().totalBytes).toBe(reporterTotalBytes);
  });

  it('refreshAll(restrictToWorkerIds) does not clear an included hold via a prefix-named excluded worker', async () => {
    const excludedId = 'rack';
    const includedId = 'rack:gpu';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis } = makeMockRedis({
      [workerKey(excludedId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 8_000_000_000 },
      ]),
      [workerKey(includedId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(excludedId, deviceIndex, 'model-excluded', 1_000_000_000);
    service.reserveCapacity(includedId, deviceIndex, 'model-included', heldBytes);

    // Worker ids may contain colons: dropping excluded `rack` must not take `rack:gpu`'s hold.
    await service.refreshAll(new Set([includedId]));

    expect(service.getWorkerBudget(excludedId)).toBeNull();
    expect(service.getReservationHolders(excludedId, deviceIndex).size).toBe(0);
    expect(service.getReservationHolders(includedId, deviceIndex).size).toBe(1);
    expect(service.getWorkerBudget(includedId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );
  });

  it('refreshAll(restrictToWorkerIds) re-sweeps an excluded budget reinserted mid-refresh without touching a colon sibling', async () => {
    const excludedId = 'rack';
    const includedId = 'rack:gpu:0';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const { redis, scan } = makeMockRedis({
      [workerKey(excludedId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 8_000_000_000 },
      ]),
      [workerKey(includedId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(excludedId, deviceIndex, 'model-excluded', 1_000_000_000);
    service.reserveCapacity(includedId, deviceIndex, 'model-included', heldBytes);

    // A model request admitted while this replica was leader starts a no-argument refresh,
    // which reinserts the excluded worker's budget after the restricted pre-scan sweep — inside
    // the scan/fetch awaits. The post-scan sweep must remove that budget again, and the exact
    // id match must keep the included colon sibling's hold. The get() continuation queued here
    // settles before the scan's own continuation, so the budget is present at the post-scan sweep.
    scan.mockImplementationOnce(() => {
      void service.refreshWorkerBudget(excludedId);
      return ['0', [workerKey(includedId)]];
    });

    await service.refreshAll(new Set([includedId]));

    expect(service.getWorkerBudget(excludedId)).toBeNull();
    expect(service.getReservationHolders(excludedId, deviceIndex).size).toBe(0);
    expect(service.getReservationHolders(includedId, deviceIndex).size).toBe(1);
    expect(service.getWorkerBudget(includedId)?.devices[0]?.availableBytes).toBe(
      totalBytes - heldBytes,
    );
  });

  it('refreshAll() with no restriction still clears holds on an empty scan', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const heldBytes = 4_000_000_000;

    const { redis, scan, set } = makeMockRedis({
      [workerKey(workerId)]: workerMemoryReport([
        { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 16_000_000_000 },
      ]),
    });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);
    const snapshotsBefore = set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY).length;

    scan.mockResolvedValue(['0', []]);
    await service.refreshAll();

    // The leader's no-argument empty-scan path is unchanged: state cleared, no snapshot write.
    // (A mutation publishes the hold projection, so count the cluster:memory writes only.)
    expect(service.getWorkerBudget(workerId)).toBeNull();
    expect(service.getReservationHolders(workerId, deviceIndex).size).toBe(0);
    expect(set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)).toHaveLength(snapshotsBefore);
  });

  it("getClusterSummary's availableBytes nets out internal placement holds (holds are not a separate field)", async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const heldBytes = 4_000_000_000;

    const get = vi
      .fn()
      .mockResolvedValue(
        workerMemoryReport([
          { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: totalBytes },
        ]),
      );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    const summary = service.getClusterSummary();
    expect(summary.availableBytes).toBe(totalBytes - heldBytes);
    expect('reservedBytes' in summary).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// availableBytes formula: total - used - held (not max(used, held))
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — availableBytes formula', () => {
  it('subtracts both used and held bytes rather than taking the max', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 24_000_000_000;
    const usedBytes = 10_000_000_000;
    const heldBytes = 5_000_000_000;

    const report = workerMemoryReport([
      { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: usedBytes, memoryTotalBytes: totalBytes },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    const budget = service.getWorkerBudget(workerId);
    const device = budget?.devices[0];
    // Old (buggy) formula: total - max(used, held) = 24 - 10 = 14GB
    // New formula: total - used - held = 24 - 10 - 5 = 9GB
    expect(device?.availableBytes).toBe(totalBytes - usedBytes - heldBytes);
  });

  it('clamps availableBytes to zero when used + held exceeds total', async () => {
    const workerId = 'w1';
    const deviceIndex = 0;
    const totalBytes = 16_000_000_000;
    const usedBytes = 10_000_000_000;
    const heldBytes = 10_000_000_000;

    const report = workerMemoryReport([
      { deviceIndex, deviceType: 'CUDA', memoryUsedBytes: usedBytes, memoryTotalBytes: totalBytes },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);
    service.reserveCapacity(workerId, deviceIndex, 'model-a', heldBytes);

    const budget = service.getWorkerBudget(workerId);
    expect(budget?.devices[0]?.availableBytes).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Issue #83: parseReport field-level validation at the Redis boundary (core ledger fields —
// these are still hard-rejected on malformed input; unaffected by the #163 doctrine change).
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — parseReport validation', () => {
  let warnSpy: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('accepts a valid report', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport([
      { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 16_000_000_000 },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.devices).toHaveLength(1);
  });

  it('rejects a report with non-array devices', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(JSON.stringify({ devices: 'not-an-array' }));
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('devices'));
  });

  it('rejects a report missing memoryUsedBytes (not treated as NaN)', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [{ deviceIndex: 0, deviceType: 'CUDA', memoryTotalBytes: 16_000_000_000 }],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('memoryUsedBytes'));
  });

  it('rejects a report with a string byte count', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: '0',
            memoryTotalBytes: 16_000_000_000,
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('memoryUsedBytes'));
  });

  it('rejects a report with a negative byte count', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: -1,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('memoryUsedBytes'));
  });

  it('rejects a report with an invalid deviceType', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'BOGUS',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('deviceType'));
  });

  it('uses reportedAt when present, else falls back to the current time', async () => {
    const workerId = 'w1';
    const reportedAt = '2020-01-01T00:00:00.000Z';
    const report = workerMemoryReport(
      [
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ],
      reportedAt,
    );
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget?.lastReportAt).toBe(reportedAt);
  });
});

// ---------------------------------------------------------------------------
// Issue #163 (round 2): optional NVML device extras (deviceName/utilizationPercent/temperatureC)
// — telemetry-tolerant, like the ledger fields' malformed-drop policy but never rejecting the
// whole device/report.
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — optional NVML device fields', () => {
  let warnSpy: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('carries valid deviceName/utilizationPercent/temperatureC through to the device budget', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport([
      {
        deviceIndex: 0,
        deviceType: 'CUDA',
        memoryUsedBytes: 8_000_000_000,
        memoryTotalBytes: 16_000_000_000,
        deviceName: 'NVIDIA GeForce RTX 4070 Ti',
        utilizationPercent: 42,
        temperatureC: 61,
      },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget?.devices[0]?.deviceName).toBe('NVIDIA GeForce RTX 4070 Ti');
    expect(budget?.devices[0]?.utilizationPercent).toBe(42);
    expect(budget?.devices[0]?.temperatureC).toBe(61);
  });

  it('leaves them absent when the device omits them', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport([
      { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 16_000_000_000 },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget?.devices[0]?.deviceName).toBeUndefined();
    expect(budget?.devices[0]?.utilizationPercent).toBeUndefined();
    expect(budget?.devices[0]?.temperatureC).toBeUndefined();
  });

  it('drops a malformed deviceName (empty string) but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            deviceName: '',
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.devices[0]?.deviceName).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('deviceName'));
  });

  it('drops a malformed utilizationPercent (out of range) but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            utilizationPercent: 142,
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.devices[0]?.utilizationPercent).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('utilizationPercent'));
  });

  it('drops a malformed temperatureC (non-number) but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            temperatureC: '61',
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.devices[0]?.temperatureC).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('temperatureC'));
  });
});

// ---------------------------------------------------------------------------
// Issue #165: per-device kvcached pool block (kvCache) — telemetry-tolerant like the NVML
// extras above: relayed verbatim when valid, dropped (with a warning) when malformed, never
// rejecting the device/report, and absent (never zeroed) when not reported.
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — kvcached pool block (issue #165)', () => {
  let warnSpy: MockInstance<(...args: unknown[]) => void>;

  const validKV = {
    totalBytes: 16_000_000_000,
    usedBytes: 6_000_000_000,
    preallocBytes: 2_000_000_000,
    freeBytes: 8_000_000_000,
  };

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('carries a valid kvCache block through to the device budget', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport([
      {
        deviceIndex: 0,
        deviceType: 'CUDA',
        memoryUsedBytes: 8_000_000_000,
        memoryTotalBytes: 16_000_000_000,
        kvCache: validKV,
      },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget?.devices[0]?.kvCache).toEqual(validKV);
    // Parse-level invariant: the kvCache block must not shift usedBytes/availableBytes here —
    // since #276 the only consumer is the placement pipeline's elastic co-location branch,
    // which applies the headroom in placement.ts, never in this parse.
    expect(budget?.devices[0]?.usedBytes).toBe(8_000_000_000);
    expect(budget?.devices[0]?.availableBytes).toBe(8_000_000_000);
  });

  it('leaves kvCache absent when the device omits it', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport([
      { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: 16_000_000_000 },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect('kvCache' in (budget?.devices[0] ?? {})).toBe(false);
  });

  it('drops a malformed kvCache block (negative value) but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            kvCache: { totalBytes: -1, usedBytes: 0, preallocBytes: 0, freeBytes: 0 },
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.devices[0]?.usedBytes).toBe(0);
    expect('kvCache' in (budget?.devices[0] ?? {})).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('kvCache'));
  });

  it('drops a kvCache block missing a field but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            kvCache: { totalBytes: 100, usedBytes: 10, preallocBytes: 5 },
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect('kvCache' in (budget?.devices[0] ?? {})).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('freeBytes'));
  });

  it('drops a non-object kvCache value but keeps the core device report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
            kvCache: 'nope',
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect('kvCache' in (budget?.devices[0] ?? {})).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('kvCache'));
  });
});

// ---------------------------------------------------------------------------
// Issue #163: instances[] measured attribution — telemetry-tolerant, never rejects the core
// report. Source field is `memoryUsedBytes` (renamed from memoryMeasuredUsedBytes in round 2).
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — instances[] measured attribution', () => {
  let warnSpy: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('carries valid instances[] measurements through to instanceMeasurements', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport(
      [
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ],
      undefined,
      [
        {
          instanceId: 'inst-a',
          modelName: 'model-a',
          deviceIndex: 0,
          memoryUsedBytes: 5e9,
          attribution: 'runner',
        },
        {
          instanceId: 'inst-b',
          modelName: 'model-b',
          deviceIndex: 0,
          memoryUsedBytes: 10e9,
          attribution: 'device',
        },
      ],
    );
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget?.instanceMeasurements).toEqual([
      {
        instanceId: 'inst-a',
        modelName: 'model-a',
        deviceIndex: 0,
        measuredUsedBytes: 5e9,
        attribution: 'runner',
      },
      {
        instanceId: 'inst-b',
        modelName: 'model-b',
        deviceIndex: 0,
        measuredUsedBytes: 10e9,
        attribution: 'device',
      },
    ]);
  });

  it('drops a malformed attribution but keeps the row (#278)', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        instances: [
          {
            instanceId: 'inst-a',
            modelName: 'model-a',
            deviceIndex: 0,
            memoryUsedBytes: 5e9,
            attribution: 5,
          },
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.instanceMeasurements).toEqual([
      { instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, measuredUsedBytes: 5e9 },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('instances[0].attribution'));
  });

  it('drops a malformed instances entry but keeps the core report and any valid siblings', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        instances: [
          { instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, memoryUsedBytes: 5e9 },
          { instanceId: 'inst-b', modelName: 'model-b', deviceIndex: 0 }, // missing measurement
        ],
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.instanceMeasurements).toEqual([
      { instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, measuredUsedBytes: 5e9 },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('instances[1]'));
  });

  it('drops a non-array instances field but keeps the core report', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      JSON.stringify({
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        instances: 'not-an-array',
      }),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    const budget = await service.refreshWorkerBudget(workerId);

    expect(budget).not.toBeNull();
    expect(budget?.instanceMeasurements).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Issue #163 (round 2 doctrine): getClusterSummary is measured-only — {totalBytes, usedBytes,
// availableBytes}, nothing else. No reserved/measured split.
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — getClusterSummary (measured-only)', () => {
  it('sums totalBytes/usedBytes/availableBytes across non-stale workers/devices', async () => {
    const { redis } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 3_000_000_000,
          memoryTotalBytes: 16_000_000_000,
        },
      ]),
      [workerKey('w2')]: workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 2_000_000_000,
          memoryTotalBytes: 16_000_000_000,
        },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll();

    const summary = service.getClusterSummary();
    expect(summary).toEqual({
      totalBytes: 32_000_000_000,
      usedBytes: 5_000_000_000,
      availableBytes: 27_000_000_000,
    });
  });

  it('excludes stale workers from the summary', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport(
      [
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 3_000_000_000,
          memoryTotalBytes: 16_000_000_000,
        },
      ],
      '2000-01-01T00:00:00.000Z', // long stale
    );
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = new MemoryBudgetService(redis, KEY_PREFIX, 1, () => true); // 1s heartbeat timeout

    await service.refreshWorkerBudget(workerId);

    expect(service.getClusterSummary()).toEqual({ totalBytes: 0, usedBytes: 0, availableBytes: 0 });
  });

  it('never includes a reservedBytes or measuredUsedBytes key', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ]),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);

    const summary = service.getClusterSummary();
    expect(Object.keys(summary).sort()).toEqual(['availableBytes', 'totalBytes', 'usedBytes']);
  });
});

describe('sumInstanceMeasurementsByInstance (attribution scope rule, ADR-027 / issue #278)', () => {
  const m = (
    instanceId: string,
    deviceIndex: number,
    measuredUsedBytes: number,
    attribution?: 'runner' | 'device',
  ) => ({
    instanceId,
    modelName: `model-${instanceId}`,
    deviceIndex,
    measuredUsedBytes,
    attribution,
  });

  it('sums runner-scope rows across devices per instance', () => {
    const byInstance = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 4e9, 'runner'),
      m('inst-a', 1, 4e9, 'runner'),
      m('inst-b', 0, 2e9, 'runner'),
    ]);
    expect(byInstance.get('inst-a')).toBe(8e9);
    expect(byInstance.get('inst-b')).toBe(2e9);
  });

  it('keeps a device-scope row that is the only >0-byte row for its device (sole residency)', () => {
    const byInstance = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 10e9, 'device'),
      m('inst-a', 1, 2e9, 'runner'),
    ]);
    // device 0: sole >0-byte row → promoted; device 1: runner row → summed.
    expect(byInstance.get('inst-a')).toBe(12e9);
  });

  it('drops two device-scope rows sharing a device (the #244 double-count)', () => {
    const byInstance = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 10e9, 'device'),
      m('inst-b', 0, 10e9, 'device'),
    ]);
    expect(byInstance.size).toBe(0);
  });

  it('drops a device-scope row when a runner-scope row exists for the same device, keeping the runner rows', () => {
    const byInstance = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 4e9, 'runner'),
      m('inst-b', 0, 10e9, 'device'),
      m('inst-b', 1, 3e9, 'runner'),
    ]);
    // device 0: mixed → device row dropped, runner row kept; device 1: runner row kept.
    expect(byInstance.get('inst-a')).toBe(4e9);
    expect(byInstance.get('inst-b')).toBe(3e9);
  });

  it('treats an absent attribution like device-scope (fail-closed)', () => {
    // Sole resident: promoted (same as device scope).
    expect(sumInstanceMeasurementsByInstance([m('inst-a', 0, 10e9)]).get('inst-a')).toBe(10e9);
    // Co-resident: dropped.
    expect(
      sumInstanceMeasurementsByInstance([m('inst-a', 0, 10e9), m('inst-b', 0, 10e9)]).size,
    ).toBe(0);
    // Mixed with a runner row: dropped, runner row kept.
    const mixed = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 4e9, 'runner'),
      m('inst-b', 0, 10e9),
    ]);
    expect(mixed.get('inst-a')).toBe(4e9);
    expect(mixed.has('inst-b')).toBe(false);
  });

  it('ignores zero-byte rows when deciding residency and never lets devices interact', () => {
    const byInstance = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 10e9, 'device'),
      m('inst-b', 0, 0), // sleeping co-tenant: 0 bytes, device 0 — must NOT block promotion
      m('inst-c', 1, 6e9, 'device'), // different device, no interaction with device 0
    ]);
    expect(byInstance.get('inst-a')).toBe(10e9);
    expect(byInstance.get('inst-c')).toBe(6e9);
    expect(byInstance.has('inst-b')).toBe(false);
  });

  it('device grouping never crosses workers (the caller splits per budget)', () => {
    // Same deviceIndex reported by two workers: each call sees only its own worker's rows,
    // so each worker's sole device-scope row is promoted independently.
    const worker1 = sumInstanceMeasurementsByInstance([m('inst-a', 0, 10e9, 'device')]);
    const worker2 = sumInstanceMeasurementsByInstance([m('inst-b', 0, 5e9, 'device')]);
    expect(worker1.get('inst-a')).toBe(10e9);
    expect(worker2.get('inst-b')).toBe(5e9);
    // A single flat input mixing both workers' rows WOULD drop both — which is why
    // getMeasuredByInstance calls the helper once per budget.
    const flat = sumInstanceMeasurementsByInstance([
      m('inst-a', 0, 10e9, 'device'),
      m('inst-b', 0, 5e9, 'device'),
    ]);
    expect(flat.size).toBe(0);
  });
});

describe('MemoryBudgetService — getMeasuredByInstance', () => {
  it('aggregates one instance measured across two devices on the same worker', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport(
      [
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
        {
          deviceIndex: 1,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ],
      undefined,
      [
        { instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, memoryUsedBytes: 4e9 },
        { instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 1, memoryUsedBytes: 4e9 },
      ],
    );
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);

    const byInstance = service.getMeasuredByInstance();
    expect(byInstance.get('inst-a')).toBe(8e9);
  });

  it('aggregates the same instanceId across two workers', async () => {
    const { redis } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport(
        [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        undefined,
        [{ instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, memoryUsedBytes: 3e9 }],
      ),
      [workerKey('w2')]: workerMemoryReport(
        [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        undefined,
        [{ instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, memoryUsedBytes: 2e9 }],
      ),
    });
    const service = makeService(redis);

    await service.refreshAll();

    expect(service.getMeasuredByInstance().get('inst-a')).toBe(5e9);
  });

  it('excludes stale workers from getMeasuredByInstance (mirrors getClusterSummary staleness handling)', async () => {
    const workerId = 'w1';
    const report = workerMemoryReport(
      [
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ],
      '2000-01-01T00:00:00.000Z', // long stale
      [{ instanceId: 'inst-a', modelName: 'model-a', deviceIndex: 0, memoryUsedBytes: 4e9 }],
    );
    const get = vi.fn().mockResolvedValue(report);
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = new MemoryBudgetService(redis, KEY_PREFIX, 1, () => true); // 1s heartbeat timeout

    await service.refreshWorkerBudget(workerId);

    expect(service.getMeasuredByInstance().has('inst-a')).toBe(false);
    expect(service.getMeasuredByInstance().size).toBe(0);
  });

  it('applies the scope rule: a co-located device-scope row is dropped, the runner row kept (#278)', async () => {
    const { redis } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport(
        [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryUsedBytes: 0,
            memoryTotalBytes: 16_000_000_000,
          },
        ],
        undefined,
        [
          {
            instanceId: 'inst-a',
            modelName: 'model-a',
            deviceIndex: 0,
            memoryUsedBytes: 4e9,
            attribution: 'runner',
          },
          {
            instanceId: 'inst-b',
            modelName: 'model-b',
            deviceIndex: 0,
            memoryUsedBytes: 10e9,
            attribution: 'device',
          },
        ],
      ),
    });
    const service = makeService(redis);

    await service.refreshAll();

    const byInstance = service.getMeasuredByInstance();
    expect(byInstance.get('inst-a')).toBe(4e9);
    expect(byInstance.has('inst-b')).toBe(false);
  });

  it('returns an empty map when no worker reported instance measurements', async () => {
    const workerId = 'w1';
    const get = vi.fn().mockResolvedValue(
      workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ]),
    );
    const redis = { get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
    const service = makeService(redis);

    await service.refreshWorkerBudget(workerId);

    expect(service.getMeasuredByInstance().size).toBe(0);
  });
});

describe('MemoryBudgetService — writeClusterMemorySnapshot content (measured-only)', () => {
  it('includes per-device deviceName/utilizationPercent/temperatureC when present, and a measured-only summary', async () => {
    const { redis, set } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 6_000_000_000,
          memoryTotalBytes: 16_000_000_000,
          deviceName: 'NVIDIA GeForce RTX 4070 Ti',
          utilizationPercent: 55,
          temperatureC: 64,
          kvCache: {
            totalBytes: 12_000_000_000,
            usedBytes: 5_000_000_000,
            preallocBytes: 1_000_000_000,
            freeBytes: 6_000_000_000,
          },
        },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll();

    const snapshots = clusterMemoryWrites(set);
    expect(snapshots).toHaveLength(1);
    const payload = snapshots[0];
    const snapshot = JSON.parse(payload) as {
      workers: Array<{
        devices: Array<Record<string, unknown>>;
      }>;
      summary: Record<string, unknown>;
    };
    const device = snapshot.workers[0]?.devices[0];
    expect(device?.deviceName).toBe('NVIDIA GeForce RTX 4070 Ti');
    expect(device?.utilizationPercent).toBe(55);
    expect(device?.temperatureC).toBe(64);
    expect(device?.kvCache).toEqual({
      totalBytes: 12_000_000_000,
      usedBytes: 5_000_000_000,
      preallocBytes: 1_000_000_000,
      freeBytes: 6_000_000_000,
    });
    expect('memoryReservedBytes' in (device ?? {})).toBe(false);
    expect('memoryMeasuredUsedBytes' in (device ?? {})).toBe(false);
    expect(snapshot.summary).toEqual({
      totalBytes: 16_000_000_000,
      usedBytes: 6_000_000_000,
      availableBytes: 10_000_000_000,
    });
  });

  it('omits deviceName/utilizationPercent/temperatureC per-device when the worker did not report them', async () => {
    const { redis, set } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport([
        {
          deviceIndex: 0,
          deviceType: 'CUDA',
          memoryUsedBytes: 0,
          memoryTotalBytes: 16_000_000_000,
        },
      ]),
    });
    const service = makeService(redis);

    await service.refreshAll();

    const payload = clusterMemoryWrites(set)[0];
    const snapshot = JSON.parse(payload) as {
      workers: Array<{ devices: Array<Record<string, unknown>> }>;
    };
    const device = snapshot.workers[0]?.devices[0] ?? {};
    expect('deviceName' in device).toBe(false);
    expect('utilizationPercent' in device).toBe(false);
    expect('temperatureC' in device).toBe(false);
    expect('kvCache' in device).toBe(false);
  });
});

describe('MemoryBudgetService — reservation holders accessor (#276)', () => {
  function makeServiceWithDevice(): MemoryBudgetService {
    const report = workerMemoryReport([
      {
        deviceIndex: 0,
        deviceType: 'CUDA',
        memoryUsedBytes: 0,
        memoryTotalBytes: 16_000_000_000,
      },
    ]);
    const get = vi.fn().mockResolvedValue(report);
    return makeService({ get, set: vi.fn().mockResolvedValue('OK') } as unknown as Redis);
  }

  it('returns per-instance entries with the coLocated flag', async () => {
    const service = makeServiceWithDevice();
    await service.refreshWorkerBudget('w1');

    service.reserveCapacity('w1', 0, 'inst-a', 1000);
    service.reserveCapacity('w1', 0, 'inst-b', 2000, { coLocated: true });

    const holders = service.getReservationHolders('w1', 0);
    expect(holders.get('inst-a')).toEqual({ bytes: 1000, coLocated: false });
    expect(holders.get('inst-b')).toEqual({ bytes: 2000, coLocated: true });

    // Read-only copy: mutating it must not touch the internal ledger.
    holders.delete('inst-a');
    expect(service.getReservationHolders('w1', 0).get('inst-a')).toEqual({
      bytes: 1000,
      coLocated: false,
    });
  });

  it('updates after a release and returns empty for an unknown device', async () => {
    const service = makeServiceWithDevice();
    await service.refreshWorkerBudget('w1');

    service.reserveCapacity('w1', 0, 'inst-a', 1000);
    service.releaseInstanceReservations('inst-a');
    expect(service.getReservationHolders('w1', 0).size).toBe(0);
    expect(service.getReservationHolders('w1', 9).size).toBe(0);
  });

  it('reserveCapacity keeps idempotent-set semantics with the annotation', async () => {
    const service = makeServiceWithDevice();
    await service.refreshWorkerBudget('w1');

    service.reserveCapacity('w1', 0, 'inst-a', 1000, { coLocated: true });
    service.reserveCapacity('w1', 0, 'inst-a', 1000, { coLocated: true });
    const holders = service.getReservationHolders('w1', 0);
    expect(holders.size).toBe(1);
    expect(holders.get('inst-a')).toEqual({ bytes: 1000, coLocated: true });
  });
});

// ---------------------------------------------------------------------------
// #405: the placement-hold ledger is a shared read model. `{prefix}:memory:holds` carries
// workerId -> deviceIndex -> held bytes; the leader writes it from its ledger (at every mutation
// and every tick), and every other replica loads it before computing budgets. `availableBytes`
// keeps its documented meaning (measured capacity net of in-flight holds).
// ---------------------------------------------------------------------------

describe('MemoryBudgetService — shared hold projection (#405)', () => {
  const TOTAL = 16_000_000_000;
  const HELD = 8_000_000_000;

  const report = (): string =>
    workerMemoryReport([
      { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 0, memoryTotalBytes: TOTAL },
    ]);

  const holds = (store: Map<string, string>): unknown =>
    store.has(HOLDS_KEY) ? (JSON.parse(store.get(HOLDS_KEY)!) as unknown) : undefined;

  const deviceAvailable = (service: MemoryBudgetService, workerId = 'w1'): number | undefined =>
    service.getWorkerBudget(workerId)?.devices[0]?.availableBytes;

  const snapshotAvailable = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(raw) as {
      workers: Array<{ devices: Array<{ memoryAvailableBytes: number }> }>;
    };
    return parsed.workers[0]?.devices[0]?.memoryAvailableBytes;
  };

  let warnSpy: MockInstance;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('the leader publishes worker→device→bytes on reserve with the projection TTL', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis);
    await service.refreshAll();

    service.reserveCapacity('w1', 0, 'inst-a', HELD);

    // No explicit publishHolds(): the reserve path must write through on its own.
    await vi.waitFor(() => expect(shared.store.has(HOLDS_KEY)).toBe(true));
    expect(holds(shared.store)).toEqual({ w1: { '0': HELD } });
    // The literal pins the constant's value (3 × the 30 s default reconciliation interval) and
    // the SET arguments pin that the write carries it as EX.
    expect(HOLDS_PROJECTION_TTL_SECS).toBe(90);
    expect(shared.ttls.get(HOLDS_KEY)).toBe(90);
    expect(shared.set.mock.calls.find(([key]) => key === HOLDS_KEY)?.slice(2)).toEqual(['EX', 90]);
  });

  it('a release on the leader publishes without an explicit publishHolds', async () => {
    const shared = makeSharedRedis();
    const service = makeService(shared.redis);

    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    await vi.waitFor(() => expect(holds(shared.store)).toEqual({ w1: { '0': HELD } }));

    service.releaseInstanceReservations('inst-a');

    // No explicit publishHolds(): dropping the release path's write-through fails here.
    await vi.waitFor(() => expect(holds(shared.store)).toEqual({}));
  });

  it('clearWorkerReservations on the leader publishes without an explicit publishHolds', async () => {
    const shared = makeSharedRedis();
    const service = makeService(shared.redis);

    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    await vi.waitFor(() => expect(holds(shared.store)).toEqual({ w1: { '0': HELD } }));

    service.clearWorkerReservations('w1');

    // No explicit publishHolds(): dropping the clear path's write-through fails here.
    await vi.waitFor(() => expect(holds(shared.store)).toEqual({}));
  });

  it('the projection write uses the TTL the service was constructed with', async () => {
    const shared = makeSharedRedis();
    const service = new MemoryBudgetService(
      shared.redis,
      KEY_PREFIX,
      HEARTBEAT_TIMEOUT_SECS,
      () => true,
      5,
    );

    service.reserveCapacity('w1', 0, 'inst-a', HELD);

    await vi.waitFor(() => expect(shared.ttls.get(HOLDS_KEY)).toBe(5));
    expect(shared.set.mock.calls.find(([key]) => key === HOLDS_KEY)?.slice(2)).toEqual(['EX', 5]);
  });

  it('accumulates per-device totals and a release removes only the released bytes', async () => {
    const shared = makeSharedRedis();
    const service = makeService(shared.redis);

    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    service.reserveCapacity('w1', 0, 'inst-a', HELD); // idempotent: same instance, same bytes
    service.reserveCapacity('w1', 0, 'inst-b', 4_000_000_000);
    await service.publishHolds();
    expect(holds(shared.store)).toEqual({ w1: { '0': HELD + 4_000_000_000 } });

    service.releaseInstanceReservations('inst-b');
    await service.publishHolds();
    expect(holds(shared.store)).toEqual({ w1: { '0': HELD } });

    service.releaseInstanceReservations('inst-a');
    await service.publishHolds();
    expect(holds(shared.store)).toEqual({});
  });

  it('a follower refresh applies the leader hold and serves the same summary', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);
    expect(deviceAvailable(leader)).toBe(TOTAL - HELD);
    expect(follower.getClusterSummary()).toEqual(leader.getClusterSummary());
  });

  it('a co-located (state-recovery shaped) reserve reaches the follower', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    // The exact call shape state recovery makes for an adopted instance.
    leader.reserveCapacity('w1', 0, 'inst-adopted', HELD, { coLocated: true });
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);
    expect(follower.getClusterSummary()).toEqual(leader.getClusterSummary());
  });

  it('a release on the leader clears the follower figure', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);

    leader.releaseInstanceReservations('inst-a');
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(leader)).toBe(TOTAL);
    expect(deviceAvailable(follower)).toBe(TOTAL);
    expect(holds(shared.store)).toEqual({});
  });

  it('a projection that expired (key deleted) drops a dead leader holds', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);

    // The in-process stand-in for the 90 s TTL firing with no surviving leader.
    shared.store.delete(HOLDS_KEY);
    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(follower)).toBe(TOTAL);
  });

  it('promotion overwrites the projection from the local ledger', async () => {
    const cell = { value: false };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    // The previous leader's hold is in the shared key, but this replica's ledger is empty.
    shared.store.set(HOLDS_KEY, JSON.stringify({ w1: { '0': HELD } }));
    const service = makeService(shared.redis, () => cell.value);

    await service.refreshAll(new Set(['w1']));
    expect(deviceAvailable(service)).toBe(TOTAL - HELD); // as a follower it serves the shared hold

    cell.value = true; // promotion
    await service.publishHolds();
    await service.refreshAll();

    expect(deviceAvailable(service)).toBe(TOTAL); // no hold leaks from the previous leader
    expect(holds(shared.store)).toEqual({});
  });

  it('a follower never writes the projection', async () => {
    const cell = { value: true };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis, () => cell.value);

    await service.refreshAll();
    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    await service.publishHolds();
    shared.set.mockClear();

    cell.value = false; // demotion: mutations and sweeps must stop writing
    service.clearWorkerReservations('w1');
    service.releaseInstanceReservations('inst-a');
    service.reserveCapacity('w1', 0, 'inst-b', HELD);
    await service.refreshAll(new Set(['w1']));

    expect(shared.set.mock.calls.filter(([key]) => key === HOLDS_KEY)).toHaveLength(0);
  });

  it('the projection round-trips a colon-bearing worker id', async () => {
    const workerId = 'rack:gpu:0';
    const shared = makeSharedRedis({ [workerKey(workerId)]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity(workerId, 0, 'inst-a', HELD);
    await leader.publishHolds();
    expect(holds(shared.store)).toEqual({ [workerId]: { '0': HELD } });

    await follower.refreshAll(new Set([workerId]));
    expect(deviceAvailable(follower, workerId)).toBe(TOTAL - HELD);
  });

  it('the projection round-trips a worker id that collides with an Object prototype property', async () => {
    const workerId = '__proto__';
    const shared = makeSharedRedis({ [workerKey(workerId)]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity(workerId, 0, 'inst-a', HELD);
    await leader.publishHolds();
    // A plain `{}` accumulator makes this assignment set the object's prototype, so
    // JSON.stringify silently drops the worker and the follower would serve no hold at all.
    expect(holds(shared.store)).toEqual({ [workerId]: { '0': HELD } });

    await follower.refreshAll(new Set([workerId]));
    expect(deviceAvailable(follower, workerId)).toBe(TOTAL - HELD);
    expect(deviceAvailable(leader, workerId)).toBe(TOTAL - HELD);
    expect(follower.getClusterSummary()).toEqual(leader.getClusterSummary());
  });

  it('a fractional hold from an uneven tensor-parallel split reaches the follower', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    // The exact call shape routes/models.ts uses on deploy and on capacity reclamation.
    const perDevice = 9_000_000_001 / 2;
    leader.reserveCapacity('w1', 0, 'inst-a', perDevice);
    await leader.publishHolds();
    expect(holds(shared.store)).toEqual({ w1: { '0': perDevice } });

    // The integer-only parser threw here, failing the follower's entire refresh for as long as
    // the hold lived — the exact split this shared view exists to prevent.
    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(follower)).toBe(TOTAL - perDevice);
    expect(deviceAvailable(leader)).toBe(TOTAL - perDevice);
    expect(follower.getClusterSummary()).toEqual(leader.getClusterSummary());
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a missing projection means no holds, with no warning', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const follower = makeService(shared.redis, () => false);

    await follower.refreshAll(new Set(['w1']));

    expect(deviceAvailable(follower)).toBe(TOTAL);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('placement admission and the ledger accessor are unchanged', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);
    await leader.refreshAll();

    leader.reserveCapacity('w1', 0, 'inst-a', 6_000_000_000, { coLocated: true });
    leader.reserveCapacity('w1', 0, 'inst-b', 2_000_000_000);
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));

    // Per-instance entries (ids, sizes, the co-location annotation) stay leader-side.
    const holders = leader.getReservationHolders('w1', 0);
    expect(holders.size).toBe(2);
    expect(holders.get('inst-a')).toEqual({ bytes: 6_000_000_000, coLocated: true });
    expect(holders.get('inst-b')).toEqual({ bytes: 2_000_000_000, coLocated: false });

    // A reservation is still never refused, and the device figure still clamps at zero.
    leader.reserveCapacity('w1', 0, 'inst-c', 20_000_000_000);
    expect(leader.getReservationHolders('w1', 0).size).toBe(3);
    expect(deviceAvailable(leader)).toBe(0);
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);
  });

  it('an unreadable projection fails the refresh and keeps the last good view', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);
    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await follower.refreshAll(new Set(['w1']));
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);

    shared.store.set(HOLDS_KEY, '{not json');
    await expect(follower.refreshAll(new Set(['w1']))).rejects.toThrow(/unreadable/);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('invalid JSON'));
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD); // previous view kept

    shared.store.set(HOLDS_KEY, '{"w1":{"0":-1}}');
    await expect(follower.refreshAll(new Set(['w1']))).rejects.toThrow(/unreadable/);
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);
  });

  it('a Redis read error on the projection fails the refresh and keeps the view', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const follower = makeService(shared.redis, () => false);
    await follower.refreshAll(new Set(['w1']));
    expect(deviceAvailable(follower)).toBe(TOTAL);

    shared.get.mockRejectedValueOnce(new Error('redis down'));
    await expect(follower.refreshAll(new Set(['w1']))).rejects.toThrow('redis down');

    expect(deviceAvailable(follower)).toBe(TOTAL);
  });

  it('both replicas write an identical cluster:memory snapshot', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);
    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();

    await leader.refreshAll();
    const leaderSnapshot = shared.store.get(SNAPSHOT_KEY);
    await follower.refreshAll(new Set(['w1']));
    const followerSnapshot = shared.store.get(SNAPSHOT_KEY);

    expect(JSON.parse(followerSnapshot!)).toEqual(JSON.parse(leaderSnapshot!));
    const parsed = JSON.parse(followerSnapshot!) as {
      workers: Array<{ devices: Array<{ memoryAvailableBytes: number }> }>;
    };
    expect(parsed.workers[0]?.devices[0]?.memoryAvailableBytes).toBe(TOTAL - HELD);
  });

  it('a follower never publishes a fallback snapshot from a superseded hold view', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    // Both replicas start from the empty projection.
    await leader.refreshAll();
    await follower.refreshAll(new Set(['w1']));

    // The leader takes a hold: it republishes the projection and its hold-adjusted snapshot.
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await leader.refreshAll();
    const leaderSnapshot = shared.store.get(SNAPSHOT_KEY);
    expect(snapshotAvailable(leaderSnapshot)).toBe(TOTAL - HELD);

    // The follower's refresh loaded before that publish: the load is served the pre-hold value (no
    // key) while the store already holds the new projection. Modeled, not timed — the guard
    // compares values, so this is exactly the state a slow refresh sees.
    const readStore = shared.get.getMockImplementation()!;
    shared.get.mockImplementationOnce((key: string) =>
      Promise.resolve(key === HOLDS_KEY ? null : readStore(key)),
    );
    shared.set.mockClear();
    shared.eval.mockClear();
    await follower.refreshAll(new Set(['w1']));

    // The atomic compare-and-set refused: the key still carries the leader's hold-adjusted string.
    expect(shared.set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)).toHaveLength(0);
    expect(shared.store.get(SNAPSHOT_KEY)).toBe(leaderSnapshot);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toMatch(/hold view changed/);

    // One eval: the hold and snapshot keys, the loaded raw (the missing sentinel), the refused
    // snapshot JSON, the 300 s TTL and the sentinel.
    expect(shared.eval).toHaveBeenCalledTimes(1);
    const [script, numKeys, holdsKey, snapshotKey, expected, json, ttl, sentinel] = shared.eval.mock
      .calls[0] as [string, number, ...string[]];
    expect(script).toContain("redis.call('GET', KEYS[1])");
    expect(numKeys).toBe(2);
    expect(holdsKey).toBe(HOLDS_KEY);
    expect(snapshotKey).toBe(SNAPSHOT_KEY);
    expect(expected).toBe(sentinel);
    expect(sentinel).toBe('__MISSING__');
    expect(ttl).toBe('300');
    expect(snapshotAvailable(json)).toBe(TOTAL); // the superseded figure that never landed

    // The next tick loads the new projection and publishes from it — the staleness is one tick.
    await follower.refreshAll(new Set(['w1']));
    expect(snapshotAvailable(shared.store.get(SNAPSHOT_KEY))).toBe(TOTAL - HELD);
  });

  it('a follower writes the fallback snapshot when the hold view is unchanged', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();

    shared.eval.mockClear();
    await follower.refreshAll(new Set(['w1']));

    expect(shared.eval).toHaveBeenCalledTimes(1);
    expect(shared.ttls.get(SNAPSHOT_KEY)).toBe(300);
    expect(snapshotAvailable(shared.store.get(SNAPSHOT_KEY))).toBe(TOTAL - HELD);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('the leader publishes the projection and the snapshot as one atomic pair', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    await leader.refreshAll();
    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();

    shared.get.mockClear();
    shared.eval.mockClear();
    await leader.refreshAll();

    // One Lua step, one frozen view: the hold projection and the figures it produced.
    expect(shared.eval).toHaveBeenCalledTimes(1);
    const [script, numKeys, holdsKey, snapshotKey, holdsJson, holdsTtl, snapshotJson, snapshotTtl] =
      shared.eval.mock.calls[0] as [string, number, ...string[]];
    expect(script).toBe(SET_PROJECTION_AND_SNAPSHOT);
    expect(numKeys).toBe(2);
    expect(holdsKey).toBe(HOLDS_KEY);
    expect(snapshotKey).toBe(SNAPSHOT_KEY);
    expect(JSON.parse(holdsJson)).toEqual({ w1: { '0': HELD } });
    expect(holdsTtl).toBe(String(HOLDS_PROJECTION_TTL_SECS));
    expect(snapshotTtl).toBe('300');
    expect(snapshotAvailable(snapshotJson)).toBe(TOTAL - HELD);
    expect(shared.ttls.get(HOLDS_KEY)).toBe(HOLDS_PROJECTION_TTL_SECS);
    expect(shared.ttls.get(SNAPSHOT_KEY)).toBe(300);
    // The leader never reads the projection it owns.
    expect(shared.get.mock.calls.filter(([key]) => key === HOLDS_KEY)).toHaveLength(0);
  });

  it('a hold landing while the leader write is in flight cannot mismatch the frozen pair', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    leader.reserveCapacity('w1', 0, 'inst-a', 4_000_000_000);
    await leader.publishHolds();

    // Gate the atomic pair write: it stays in flight while a second hold lands.
    // (`Promise.withResolvers` is ES2024; this workspace targets ES2022.)
    const writePair = shared.eval.getMockImplementation()! as (
      ...callArgs: unknown[]
    ) => Promise<unknown>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    shared.eval.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return writePair(...args);
    });

    const refreshing = leader.refreshAll();
    await vi.waitFor(() => expect(shared.eval).toHaveBeenCalledTimes(1));
    leader.reserveCapacity('w1', 0, 'inst-b', 4_000_000_000);
    await leader.publishHolds(); // the mutation's own publish carries the 8 GB view
    release();
    await refreshing;

    // Both keys are written from the hold view the refresh froze — the published pair can never
    // disagree, whichever mutation lands during the round trip.
    const [, , , , holdsJson, , snapshotJson] = shared.eval.mock.calls[0] as [
      string,
      number,
      ...string[],
    ];
    expect(JSON.parse(holdsJson)).toEqual({ w1: { '0': 4_000_000_000 } });
    expect(snapshotAvailable(snapshotJson)).toBe(TOTAL - 4_000_000_000);
    expect(holds(shared.store)).toEqual({ w1: { '0': 4_000_000_000 } });
    expect(snapshotAvailable(shared.store.get(SNAPSHOT_KEY))).toBe(TOTAL - 4_000_000_000);
    // The in-flight mutation's own publish then moved the projection to the newer total.
    expect(
      shared.set.mock.calls
        .filter(([key]) => key === HOLDS_KEY)
        .map(([, value]) => JSON.parse(String(value)) as unknown),
    ).toContainEqual({ w1: { '0': 8_000_000_000 } });
  });

  it('a leader refresh demoted mid-flight is discarded without applying budgets or a snapshot', async () => {
    const cell = { value: true };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis, () => cell.value);

    // The tick starts as the leader (empty ledger, absent projection key); the demotion lands
    // after the start and before any budget or snapshot is applied.
    const scan = shared.scan;
    scan.mockImplementationOnce(() => {
      cell.value = false;
      return Promise.resolve(['0', [workerKey('w1')]] as [string, string[]]);
    });
    shared.set.mockClear();

    await service.refreshAll();

    // Discarded on the role flip: nothing parsed under the wrong role reaches the read model, and
    // no ledger view is published by a replica that no longer owns it.
    expect(service.getWorkerBudget('w1')).toBeNull();
    expect(shared.eval).not.toHaveBeenCalled();
    expect(shared.set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a follower refresh promoted mid-load is discarded, leaving the leader snapshot alone', async () => {
    const cell = { value: false };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const service = makeService(shared.redis, () => cell.value);

    await leader.refreshAll();
    await service.refreshAll(new Set(['w1']));
    expect(deviceAvailable(service)).toBe(TOTAL); // no holds yet

    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await leader.refreshAll();
    const leaderSnapshot = shared.store.get(SNAPSHOT_KEY);
    expect(snapshotAvailable(leaderSnapshot)).toBe(TOTAL - HELD);

    // The refresh starts as a follower, so it loads the pre-hold projection (the exact state a
    // slow refresh sees), and is promoted before it can apply anything.
    const readStore = shared.get.getMockImplementation()! as (
      key: string,
    ) => Promise<string | null>;
    shared.get.mockImplementationOnce((key: string) => {
      if (key === HOLDS_KEY) {
        cell.value = true; // promotion, after the load of a superseded view
        return Promise.resolve(null);
      }
      return readStore(key);
    });
    shared.set.mockClear();
    shared.eval.mockClear();

    await service.refreshAll(new Set(['w1']));

    // Discarded on the role flip: its superseded view reaches neither the budgets nor the
    // snapshot, so the leader's hold-adjusted figures stand until the next tick.
    expect(deviceAvailable(service)).toBe(TOTAL);
    expect(shared.set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)).toHaveLength(0);
    expect(shared.eval).not.toHaveBeenCalled();
    expect(shared.store.get(SNAPSHOT_KEY)).toBe(leaderSnapshot);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('a follower refresh whose gated GET resolves after its promotion is discarded, never shaping the leader budget', async () => {
    const cell = { value: true };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis, () => cell.value);

    // The replica is the leader long enough to own an 8 GB ledger hold.
    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    await service.publishHolds();
    await service.refreshAll();
    expect(deviceAvailable(service)).toBe(TOTAL - HELD);

    // It becomes a follower of a leader whose projection holds only 4 GB — the view its pending
    // GET replies with.
    cell.value = false;
    shared.store.set(HOLDS_KEY, JSON.stringify({ w1: { '0': 4_000_000_000 } }));

    // The follower refresh issues its GET now (capturing that value) but the reply is delayed.
    const readStore = shared.get.getMockImplementation()! as (
      key: string,
    ) => Promise<string | null>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    shared.get.mockImplementationOnce((key: string) => {
      const value = readStore(key); // the reply's value, read before the promotion
      return gate.then(() => value);
    });

    const followerRefresh = service.refreshAll(new Set(['w1']));
    await vi.waitFor(() =>
      expect(shared.get.mock.calls.filter(([key]) => key === HOLDS_KEY)).toHaveLength(1),
    );

    // Promoted meanwhile: a leader refresh rebuilds the served view from its ledger and completes
    // while the follower's GET is still in flight.
    cell.value = true;
    await service.refreshAll();
    const leaderSnapshot = shared.store.get(SNAPSHOT_KEY);
    expect(snapshotAvailable(leaderSnapshot)).toBe(TOTAL - HELD);
    shared.set.mockClear();
    shared.eval.mockClear();

    release();
    await followerRefresh;

    // The follower-started refresh was discarded on the role flip: it applied no budget and wrote
    // no snapshot, so the leader's ledger-derived figures stand. Had its stale 4 GB view shaped
    // the parse, the live budget would read TOTAL - 4 GB — more than the leader's policy admits.
    expect(deviceAvailable(service)).toBe(TOTAL - HELD);
    expect(deviceAvailable(service)).not.toBe(TOTAL - 4_000_000_000);
    expect(shared.set.mock.calls.filter(([key]) => key === SNAPSHOT_KEY)).toHaveLength(0);
    expect(shared.eval).not.toHaveBeenCalled();
    expect(shared.store.get(SNAPSHOT_KEY)).toBe(leaderSnapshot);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("the leader's live budgets and snapshot both come from its own ledger view, not a field a load replaced", async () => {
    const cell = { value: true };
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis, () => cell.value);

    service.reserveCapacity('w1', 0, 'inst-a', HELD); // own ledger: 8 GB
    await service.publishHolds();
    // A projection left by another leader, holding only half this replica's policy.
    shared.store.set(HOLDS_KEY, JSON.stringify({ w1: { '0': 4_000_000_000 } }));

    const pipeline = shared.pipeline;
    pipeline.mockImplementationOnce(() => {
      const pending: string[] = [];
      return {
        get: (key: string): void => {
          pending.push(key);
        },
        exec: async () => {
          // While the reports are being fetched the replica loses and regains leadership, so a
          // follower refresh loads the interim leader's 4 GB projection.
          cell.value = false;
          await service.refreshAll(new Set(['w1']));
          cell.value = true;
          return pending.map((k) => [null, shared.store.get(k) ?? null] as [null, string | null]);
        },
      };
    });

    await service.refreshAll();

    // The pair is built from this replica's own ledger, not from a field the interim load
    // replaced.
    expect(holds(shared.store)).toEqual({ w1: { '0': HELD } });
    expect(snapshotAvailable(shared.store.get(SNAPSHOT_KEY))).toBe(TOTAL - HELD);
    const written = JSON.parse(shared.store.get(SNAPSHOT_KEY)!) as {
      summary: { availableBytes: number };
    };
    expect(written.summary.availableBytes).toBe(TOTAL - HELD);
    // The live budget too: the interim leader's smaller hold would have admitted 4 GB more than
    // this replica's own ledger allows — the dangerous direction.
    expect(service.getWorkerBudget('w1')?.devices[0]?.availableBytes).toBe(TOTAL - HELD);
    expect(service.getWorkerBudget('w1')?.devices[0]?.availableBytes).not.toBe(
      TOTAL - 4_000_000_000,
    );
  });

  it('a leader refresh parses against the ledger re-read after the report pipeline, not a snapshot taken at its start', async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const service = makeService(shared.redis, () => true);
    await service.refreshAll();
    expect(deviceAvailable(service)).toBe(TOTAL);

    // Gate the report pipeline; a hold lands on this replica while it is in flight.
    // (`Promise.withResolvers` is ES2024; this workspace targets ES2022.)
    let started!: () => void;
    const execStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    shared.pipeline.mockImplementationOnce(() => {
      const pending: string[] = [];
      return {
        get: (key: string): void => {
          pending.push(key);
        },
        exec: async () => {
          started();
          await gate;
          return pending.map((k) => [null, shared.store.get(k) ?? null] as [null, string | null]);
        },
      };
    });

    const refreshing = service.refreshAll();
    await execStarted;
    service.reserveCapacity('w1', 0, 'inst-a', HELD);
    release();
    await refreshing;

    // The budgets were parsed from the ledger as it stood at parse time, so the hold that landed
    // while the reports were being fetched is honoured.
    expect(deviceAvailable(service)).toBe(TOTAL - HELD);
  });

  it("a follower's parse and guarded snapshot both use the view it loaded, not its own ledger", async () => {
    const shared = makeSharedRedis({ [workerKey('w1')]: report() });
    const leader = makeService(shared.redis, () => true);
    const follower = makeService(shared.redis, () => false);

    leader.reserveCapacity('w1', 0, 'inst-a', HELD);
    await leader.publishHolds();
    await leader.refreshAll();
    const loaded = JSON.stringify({ w1: { '0': HELD } });
    expect(shared.store.get(HOLDS_KEY)).toBe(loaded);

    shared.eval.mockClear();
    await follower.refreshAll(new Set(['w1']));

    // The parse subtracts the loaded view's hold even though the follower's ledger is empty, so
    // both replicas serve one figure.
    expect(deviceAvailable(follower)).toBe(TOTAL - HELD);
    expect(deviceAvailable(leader)).toBe(TOTAL - HELD);
    expect(follower.getReservationHolders('w1', 0).size).toBe(0);

    // The guarded write pins the raw value it loaded and carries figures from the same view.
    const cas = shared.eval.mock.calls.find(
      ([script]) => script === PUBLISH_SNAPSHOT_IF_HOLDS_UNCHANGED,
    )!;
    const [, , , , expectedRaw, snapshotJson] = cas as [string, number, ...string[]];
    expect(expectedRaw).toBe(loaded);
    expect(snapshotAvailable(snapshotJson)).toBe(TOTAL - HELD);
  });

  it('parseHoldsProjection rejects every non-canonical shape and accepts zeros and fractions', () => {
    const cases: Array<[string, unknown]> = [
      ['[]', null],
      ['null', null],
      ['"x"', null],
      ['{"w1":[]}', null],
      ['{"w1":{"01":1}}', null],
      ['{"w1":{"1e3":1}}', null],
      ['{"w1":{"0":null}}', null], // JSON's only encoding for a non-number hole
      ['{"w1":{"0":"1"}}', null],
      ['{"w1":{"0":true}}', null],
      ['{"w1":{"0":1e400}}', null], // JSON.parse reads an overflowing literal as Infinity
      ['{"w1":{"0":-1e400}}', null],
      ['{"w1":{"0":-1}}', null],
      ['{not json', null],
      ['{}', new Map()],
      ['{"w1":{"0":0}}', new Map()], // a zero total is "no hold"
      ['{"w1":{"0":1}}', new Map([['w1', new Map([[0, 1]])]])],
      // A device total is a byte COUNT, not an integer: placement reserves
      // requiredMemory / tensorParallel per device, so an uneven split holds a fraction.
      ['{"w1":{"0":1.5}}', new Map([['w1', new Map([[0, 1.5]])]])],
      ['{"w1":{"0":4500000000.5}}', new Map([['w1', new Map([[0, 4_500_000_000.5]])]])],
    ];
    for (const [raw, expected] of cases) {
      expect(parseHoldsProjection(raw), raw).toEqual(expected);
    }
  });
});

describe('MemoryBudgetService — memory report source (#419)', () => {
  let warnSpy: MockInstance<(...args: unknown[]) => void>;
  const dev = [
    { deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: 1e9, memoryTotalBytes: 16e9 },
  ];

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  async function budgetFor(raw: string) {
    const { redis } = makeMockRedis({ [workerKey('w1')]: raw });
    return makeService(redis).refreshWorkerBudget('w1');
  }

  it('parses source "nvml" into measurementSource', async () => {
    const budget = await budgetFor(workerMemoryReport(dev, undefined, undefined, 'nvml'));
    expect(budget?.measurementSource).toBe('nvml');
  });

  it('parses source "simulated"', async () => {
    const budget = await budgetFor(workerMemoryReport(dev, undefined, undefined, 'simulated'));
    expect(budget?.measurementSource).toBe('simulated');
  });

  it('leaves measurementSource absent for an older worker report without source', async () => {
    const budget = await budgetFor(workerMemoryReport(dev));
    expect(budget).not.toBeNull();
    expect('measurementSource' in budget!).toBe(false);
    expect(warnSpy.mock.calls.some(([m]) => String(m).includes('source'))).toBe(false);
  });

  it('drops an unrecognised source value but keeps the report', async () => {
    const budget = await budgetFor(workerMemoryReport(dev, undefined, undefined, 'gpu'));
    expect(budget).not.toBeNull();
    expect(budget!.devices).toHaveLength(1);
    expect(budget!.measurementSource).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("source — must be 'nvml' or 'simulated'"),
    );
  });

  it('drops a non-string source (42 / null) but keeps the report', async () => {
    for (const bogus of [42, null]) {
      const budget = await budgetFor(
        JSON.stringify({ devices: dev, reportedAt: new Date().toISOString(), source: bogus }),
      );
      expect(budget).not.toBeNull();
      expect(budget!.devices).toHaveLength(1);
      expect(budget!.measurementSource).toBeUndefined();
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("source — must be 'nvml' or 'simulated'"),
    );
  });

  it('getAllBudgets carries measurementSource', async () => {
    const { redis } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport(dev, undefined, undefined, 'nvml'),
    });
    const service = makeService(redis);
    await service.refreshAll();
    expect(service.getAllBudgets()[0].measurementSource).toBe('nvml');
  });

  it('writes memorySource into the BFF fallback snapshot when known, omits it when unknown', async () => {
    const { redis, set } = makeMockRedis({
      [workerKey('w1')]: workerMemoryReport(dev, undefined, undefined, 'simulated'),
      [workerKey('w2')]: workerMemoryReport(dev),
    });
    const service = makeService(redis);
    await service.refreshAll(new Set(['w1', 'w2']));
    const snapshot = JSON.parse(clusterMemoryWrites(set).at(-1)!) as {
      workers: Array<{ workerId: string }>;
    };
    const w1 = snapshot.workers.find((w) => w.workerId === 'w1')!;
    const w2 = snapshot.workers.find((w) => w.workerId === 'w2')!;
    expect((w1 as Record<string, unknown>).memorySource).toBe('simulated');
    expect('memorySource' in w2).toBe(false);
  });
});

describe('runnerScopeBytesOnDevice (#420, decision 2)', () => {
  const m = (
    instanceId: string,
    deviceIndex: number,
    measuredUsedBytes: number,
    attribution?: 'runner' | 'device',
  ) => ({
    instanceId,
    modelName: `model-${instanceId}`,
    deviceIndex,
    measuredUsedBytes,
    attribution,
  });

  it('sums the runner rows of the instance on the device', () => {
    expect(
      runnerScopeBytesOnDevice([m('a', 0, 4e9, 'runner'), m('a', 0, 1e9, 'runner')], 'a', 0),
    ).toBe(5e9);
  });

  it('ignores other devices and other instances', () => {
    expect(
      runnerScopeBytesOnDevice(
        [m('a', 1, 9e9, 'runner'), m('b', 0, 7e9, 'runner'), m('a', 0, 2e9, 'runner')],
        'a',
        0,
      ),
    ).toBe(2e9);
  });

  it('ignores device-scope and unknown-scope rows, also as sole resident', () => {
    expect(runnerScopeBytesOnDevice([m('a', 0, 4e9, 'device')], 'a', 0)).toBeUndefined();
    expect(runnerScopeBytesOnDevice([m('a', 0, 4e9)], 'a', 0)).toBeUndefined();
    expect(
      runnerScopeBytesOnDevice([m('a', 0, 4e9, 'device'), m('a', 0, 1e9, 'runner')], 'a', 0),
    ).toBe(1e9);
  });

  it('ignores 0-byte rows', () => {
    expect(runnerScopeBytesOnDevice([m('a', 0, 0, 'runner')], 'a', 0)).toBeUndefined();
  });

  it('returns undefined for undefined input or no matching row', () => {
    expect(runnerScopeBytesOnDevice(undefined, 'a', 0)).toBeUndefined();
    expect(runnerScopeBytesOnDevice([], 'a', 0)).toBeUndefined();
  });
});

describe('isMeasured (#419)', () => {
  it.each([
    [{ measurementSource: 'nvml' as const }, true],
    [{ measurementSource: 'simulated' as const }, false],
    [{}, false],
    [null, false],
    [undefined, false],
  ])('isMeasured(%j) is %s', (budget, expected) => {
    expect(isMeasured(budget)).toBe(expected);
  });
});

describe('MemoryBudgetService.getFreshBudgetsForResponse (#448)', () => {
  // allow sync test helpers that return promises without await

  const freshWorker = (usedBytes: number, reportedAt?: string, totalBytes = 24_000_000_000) =>
    workerMemoryReport([{ deviceIndex: 0, deviceType: 'CUDA', memoryUsedBytes: usedBytes, memoryTotalBytes: totalBytes }], reportedAt);

  it('leader path parses against projectHolds view', async () => {
    const workerId = 'w1';
    const key = workerKey(workerId);
    const freshUsed = 9_000_000_000;
    const projectedHold = 2_000_000_000;
    const { redis } = makeMockRedis({ [key]: freshWorker(freshUsed) });
    // stub pipeline to return that key content
    const service = makeService(redis, () => true);
    service.reserveCapacity(workerId, 0, 'inst-hold', projectedHold);
    // budget needed for stale calculation; seed by refreshing once then override store for fresh read
    const budgets = await service.getFreshBudgetsForResponse(new Set([workerId]));
    const budget = budgets.budgets.get(workerId);
    expect(budget).toBeDefined();
    expect(budget!.devices[0].usedBytes).toBe(freshUsed);
    // availableBytes includes the hold
    expect(budget!.devices[0].availableBytes).toBe(24_000_000_000 - freshUsed - projectedHold);
    expect(budgets.summary.usedBytes).toBe(freshUsed);
  });

  it('follower path parses against loadReplicatedHolds', async () => {
    const workerId = 'w1';
    const freshUsed = 7_000_000_000;
    const held = 3_000_000_000;
    const holdsRaw = JSON.stringify({ [workerId]: { '0': held } });
    const holdsKey = HOLDS_KEY;
    const get = vi.fn((k: string) => {
      if (k === holdsKey) return Promise.resolve(holdsRaw);
      if (k === `${KEY_PREFIX}:workers:${workerId}:memory`) return Promise.resolve(freshWorker(freshUsed));
      return Promise.resolve(null);
    });
    let pending: string[] = [];
    const pipeline = vi.fn(() => ({
      get: (k: string) => { pending.push(k); return { exec: undefined } as unknown as never; },
      exec: async () => {
        await Promise.resolve();
        const results = pending.map((k) => [null, k === `${KEY_PREFIX}:workers:${workerId}:memory` ? freshWorker(freshUsed) : null] as [null, string | null]);
        pending = [];
        return results;
      },
    }));
    const redis = { get, scan: vi.fn().mockResolvedValue(['0', []]), pipeline, set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as unknown as Redis;
    const service = makeService(redis, () => false);
    const { budgets, summary } = await service.getFreshBudgetsForResponse(new Set([workerId]));
    expect(budgets.get(workerId)?.devices[0].availableBytes).toBe(24_000_000_000 - freshUsed - held);
    expect(summary.usedBytes).toBe(freshUsed);
  });

  it('missing Redis key keeps the served budget and does not delete or clear reservations', async () => {
    const workerId = 'w1';
    const key = workerKey(workerId);
    const seeded = freshWorker(2_000_000_000);
    const { redis } = makeMockRedis({ [key]: seeded });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(workerId, 0, 'inst-a', 1_000_000_000);
    const beforeHolders = service.getReservationHolders(workerId, 0);
    expect(beforeHolders.size).toBe(1);
    // now switch backing to miss
    const missingRedis = {
      get: vi.fn().mockResolvedValue(null),
      pipeline: () => ({
        get: vi.fn().mockReturnThis(),

        exec: vi.fn().mockResolvedValue([[null, null]]),
      }),
      scan: vi.fn().mockResolvedValue(['0', []]),
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;
    // reuse same service but swap redis — easier: construct new service with budgets pre-seeded via internal API
    const second = makeService(redis);
    await second.refreshAll();
    second.reserveCapacity(workerId, 0, 'inst-a', 1_000_000_000);
    // Replace its redis backing for the fresh call
    (second as unknown as { redis: Redis }).redis = missingRedis;
    const { budgets } = await second.getFreshBudgetsForResponse(new Set([workerId]));
    expect(budgets.get(workerId)).toBeDefined();
    // Budgets map still present (served figure kept), reservations not cleared
    expect(budgets.get(workerId)!.devices[0].usedBytes).toBe(2_000_000_000);
    expect(second.getReservationHolders(workerId, 0).size).toBe(1);
    expect(second.getWorkerBudget(workerId)).not.toBeNull();
  });

  it('unparseable report keeps the served budget', async () => {
    const workerId = 'w1';
    const seeded = freshWorker(4_000_000_000);
    const { redis } = makeMockRedis({ [workerKey(workerId)]: seeded });
    const service = makeService(redis);
    await service.refreshAll();
    service.reserveCapacity(workerId, 0, 'inst-hold', 1_000_000_000);
    const badRedis = {
      get: vi.fn().mockResolvedValue('not json'),
      pipeline: () => ({
        get: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue([[null, 'not json']]),
      }),
      scan: vi.fn().mockResolvedValue(['0', []]),
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;
    (service as unknown as { redis: Redis }).redis = badRedis;
    const { budgets } = await service.getFreshBudgetsForResponse(new Set([workerId]));
    expect(budgets.get(workerId)).toBeDefined();
    expect(budgets.get(workerId)!.devices[0].usedBytes).toBe(4_000_000_000);
    expect(service.getWorkerBudget(workerId)).not.toBeNull();
    expect(service.getReservationHolders(workerId, 0).size).toBe(1);
  });

  it('never assigns this.replicatedHolds on follower path', async () => {
    const workerId = 'w1';
    const holdsRaw = JSON.stringify({ [workerId]: { '0': 5_000_000_000 } });
    const holdsKey = HOLDS_KEY;
    const get = vi.fn((k: string) => Promise.resolve(k === holdsKey ? holdsRaw : freshWorker(1_000_000_000)));
    let pending: string[] = [];
    const pipeline = vi.fn(() => ({
      get: (k: string) => { pending.push(k); return { exec: undefined } as unknown as never; },
      exec: async () => {
        await Promise.resolve();
        const results: Array<[null, string | null]> = pending.map(() => [null, freshWorker(1_000_000_000)]);
        pending = [];
        return results;
      },
    }));
    const redis = { get, scan: vi.fn().mockResolvedValue(['0', []]), pipeline, set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as unknown as Redis;
    const service = makeService(redis, () => false);
    const before = (service as unknown as { replicatedHolds: Map<string, Map<number, number>> }).replicatedHolds.size;
    await service.getFreshBudgetsForResponse(new Set([workerId]));
    const after = (service as unknown as { replicatedHolds: Map<string, Map<number, number>> }).replicatedHolds.size;
    expect(after).toBe(before);
  });

  it('summary excludes stale budgets', async () => {
    const workerId = 'w-stale';
    const staleAt = new Date(Date.now() - 120_000).toISOString();
    const report = freshWorker(6_000_000_000, staleAt);
    const get = vi.fn(() => Promise.resolve(report));
    let pending: string[] = [];
    const pipeline = vi.fn(() => ({
      get: (k: string) => { pending.push(k); return { exec: undefined } as unknown as never; },
      exec: async () => {
        await Promise.resolve();
        const results: Array<[null, string | null]> = pending.map(() => [null, report] as [null, string | null]);
        pending = [];
        return results;
      },
    }));
    const redis = { get, scan: vi.fn().mockResolvedValue(['0', []]), pipeline, set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as unknown as Redis;
    const service = new MemoryBudgetService(redis, KEY_PREFIX, 1, () => true);
    const { budgets, summary } = await service.getFreshBudgetsForResponse(new Set([workerId]));
    expect(budgets.get(workerId)?.stale).toBe(true);
    expect(summary.totalBytes).toBe(0);
    expect(summary.usedBytes).toBe(0);
    expect(summary.availableBytes).toBe(0);
  });
});
