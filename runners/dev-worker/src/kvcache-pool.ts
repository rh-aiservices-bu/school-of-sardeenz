/**
 * kvcached pool figures, from per-runner blocks to the device block the worker reports.
 *
 * A kvcached pool belongs to one engine instance: each runner has its own shared-memory segment
 * and reports only its own pool (`scope: "runner"`). Two steps turn those into a device figure:
 *
 *  1. `aggregateRunnerPools` sums the runners' blocks on a device. `usedBytes`/`preallocBytes`
 *     are physical pages and add up exactly. `totalBytes`/`freeBytes` at this stage are still
 *     pool *limits* — virtual capacity each engine sized against the whole device, so their sum
 *     routinely exceeds the device.
 *  2. `clampPoolToDevice` replaces that virtual free with what the device can actually back,
 *     using the device's measured memory. The result is the block the worker publishes: every
 *     figure in it is physical memory, and `usedBytes / totalBytes` reaches 100% exactly when
 *     kvcached can map no further page.
 */

/** Device-level pool block (worker-agent contract `MemoryReport.devices[].kvCache`). */
export interface KVCacheDeviceStats {
  totalBytes: number;
  usedBytes: number;
  preallocBytes: number;
  freeBytes: number;
}

/** One runner's pool block from its /memory-report (engine-runner contract `KVCachePoolStats`). */
export interface RunnerKVCacheStats extends KVCacheDeviceStats {
  /** `runner`: the reporting runner's own pool(s) only, summable across co-located runners.
   * Absent on runner images that predate per-runner segments, where every runner on a device
   * read one shared segment — those blocks describe the same file and must not be summed. */
  scope?: 'runner';
}

/**
 * Share of a device's total memory kvcached never maps KV pages into. Its allocator treats
 * `free - (1 - KVCACHED_GPU_UTILIZATION) × total` as the mappable memory, and Sardeenz launches
 * engines with kvcached's default utilization of 0.95.
 */
export const KVCACHED_PHYSICAL_RESERVE_FRACTION = 0.05;

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Sum the pool blocks the runners on one device reported. Runner-scope blocks add up. Blocks
 * without a scope come from older runner images sharing one segment per device, or from a runner
 * whose KVCACHED_IPC_NAME the operator pinned (which may also be shared): they all describe that
 * one file, so only the first is counted. Returns undefined for no blocks.
 */
export function aggregateRunnerPools(
  blocks: readonly RunnerKVCacheStats[],
): KVCacheDeviceStats | undefined {
  const scoped = blocks.filter((b) => b.scope === 'runner');
  const legacy = blocks.find((b) => b.scope !== 'runner');
  const counted = legacy ? [...scoped, legacy] : scoped;
  if (counted.length === 0) return undefined;
  const sum = (field: keyof KVCacheDeviceStats): number =>
    counted.reduce((acc, b) => acc + nonNegative(b[field]), 0);
  return {
    totalBytes: sum('totalBytes'),
    usedBytes: sum('usedBytes'),
    preallocBytes: sum('preallocBytes'),
    freeBytes: sum('freeBytes'),
  };
}

/**
 * Bound a device's summed pool by the device's memory. `freeBytes` becomes the KV memory the
 * pools can still grow into: the smaller of their remaining limit and the device's free memory
 * net of kvcached's reserve. `totalBytes` becomes `used + prealloc + free`, the capacity the
 * pools can reach. Used and preallocated pages are measured and pass through unchanged.
 */
export function clampPoolToDevice(
  pool: KVCacheDeviceStats,
  deviceTotalBytes: number,
  deviceUsedBytes: number,
): KVCacheDeviceStats {
  const usedBytes = nonNegative(pool.usedBytes);
  const preallocBytes = nonNegative(pool.preallocBytes);
  const deviceTotal = nonNegative(deviceTotalBytes);
  const deviceFree = Math.max(0, deviceTotal - nonNegative(deviceUsedBytes));
  const reserve = Math.ceil(deviceTotal * KVCACHED_PHYSICAL_RESERVE_FRACTION);
  const growable = Math.max(0, deviceFree - reserve);
  const freeBytes = Math.min(nonNegative(pool.freeBytes), growable);
  return {
    totalBytes: usedBytes + preallocBytes + freeBytes,
    usedBytes,
    preallocBytes,
    freeBytes,
  };
}
