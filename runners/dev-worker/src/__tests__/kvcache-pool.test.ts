import { describe, it, expect } from 'vitest';
import {
  KVCACHED_PHYSICAL_RESERVE_FRACTION,
  aggregateRunnerPools,
  clampPoolToDevice,
  type RunnerKVCacheStats,
} from '../kvcache-pool.js';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function runnerPool(used: number, prealloc: number, total: number): RunnerKVCacheStats {
  return {
    totalBytes: total,
    usedBytes: used,
    preallocBytes: prealloc,
    freeBytes: total - used - prealloc,
    scope: 'runner',
  };
}

describe('aggregateRunnerPools', () => {
  it('returns undefined when no runner reported a pool', () => {
    expect(aggregateRunnerPools([])).toBeUndefined();
  });

  it('sums runner-scope blocks: each runner owns its pool', () => {
    expect(aggregateRunnerPools([runnerPool(300, 100, 1_000), runnerPool(500, 0, 2_000)])).toEqual({
      totalBytes: 3_000,
      usedBytes: 800,
      preallocBytes: 100,
      freeBytes: 2_100,
    });
  });

  it('counts unscoped blocks once: older images all read one shared segment', () => {
    const shared = { totalBytes: 1_000, usedBytes: 300, preallocBytes: 100, freeBytes: 600 };
    expect(aggregateRunnerPools([shared, { ...shared }])).toEqual(shared);
  });

  it('adds one legacy block to the runner-scope sum on a mixed device', () => {
    const shared = { totalBytes: 1_000, usedBytes: 300, preallocBytes: 100, freeBytes: 600 };
    expect(aggregateRunnerPools([shared, runnerPool(50, 10, 500), { ...shared }])).toEqual({
      totalBytes: 1_500,
      usedBytes: 350,
      preallocBytes: 110,
      freeBytes: 1_040,
    });
  });

  it('treats malformed figures as zero rather than poisoning the sum', () => {
    const bad = { ...runnerPool(10, 0, 100), usedBytes: Number.NaN, preallocBytes: -5 };
    expect(aggregateRunnerPools([bad])?.usedBytes).toBe(0);
    expect(aggregateRunnerPools([bad])?.preallocBytes).toBe(0);
  });
});

describe('clampPoolToDevice', () => {
  it('replaces virtual free with what the device can back (two 1B models on a T4)', () => {
    // Each engine sized its pool at ~10.6 GiB against the whole 15 GiB card; 9.5 GiB is in use.
    const deviceTotal = 15 * GIB;
    const deviceUsed = 9.5 * GIB;
    const summed = aggregateRunnerPools([
      runnerPool(600 * MIB, 20 * MIB, 10.6 * GIB),
      runnerPool(500 * MIB, 20 * MIB, 10.6 * GIB),
    ])!;
    expect(summed.totalBytes).toBeGreaterThan(deviceTotal); // limits exceed the device

    const pool = clampPoolToDevice(summed, deviceTotal, deviceUsed);
    const growable = deviceTotal - deviceUsed - Math.ceil(deviceTotal * 0.05);
    expect(pool.usedBytes).toBe(1_100 * MIB);
    expect(pool.preallocBytes).toBe(40 * MIB);
    expect(pool.freeBytes).toBe(growable); // 4.75 GiB, not ~20 GiB
    expect(pool.totalBytes).toBe(pool.usedBytes + pool.preallocBytes + pool.freeBytes);
    expect(pool.totalBytes).toBeLessThan(deviceTotal);
  });

  it('keeps the remaining limit when it is smaller than the free device memory', () => {
    const pool = clampPoolToDevice(
      { totalBytes: 1_000, usedBytes: 400, preallocBytes: 100, freeBytes: 500 },
      24 * GIB,
      1 * GIB,
    );
    expect(pool).toEqual({ totalBytes: 1_000, usedBytes: 400, preallocBytes: 100, freeBytes: 500 });
  });

  it('reports a full pool once free device memory is inside the kvcached reserve', () => {
    const deviceTotal = 16 * GIB;
    const deviceUsed = deviceTotal - Math.floor(deviceTotal * KVCACHED_PHYSICAL_RESERVE_FRACTION);
    const pool = clampPoolToDevice(
      { totalBytes: 10 * GIB, usedBytes: 6 * GIB, preallocBytes: 0, freeBytes: 4 * GIB },
      deviceTotal,
      deviceUsed,
    );
    expect(pool.freeBytes).toBe(0);
    expect(pool.usedBytes / pool.totalBytes).toBe(1);
  });

  it('never goes negative when the device reports more used than total', () => {
    const pool = clampPoolToDevice(
      { totalBytes: 100, usedBytes: 40, preallocBytes: 10, freeBytes: 50 },
      1_000,
      5_000,
    );
    expect(pool).toEqual({ totalBytes: 50, usedBytes: 40, preallocBytes: 10, freeBytes: 0 });
  });
});
