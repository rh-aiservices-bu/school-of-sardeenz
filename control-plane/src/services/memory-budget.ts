import type { WorkerAgentComponents } from '@sardeenz/types';
import {
  DeviceType,
  InstanceMemoryMeasurementAttribution,
  WorkerMemoryReportSource,
} from '@sardeenz/types';
import type { Redis } from '../clients/redis.js';
import { redisKey } from '../clients/redis.js';

// Doctrine (#163 measured-only round): measured device memory IS usedBytes — there is no
// separate ledger figure and no user-facing "reserved" number. In-flight placement holds (an
// instance that has been placed but hasn't reported usage yet) are an INTERNAL scheduling detail:
// they shift `availableBytes` down so placement doesn't double-book a device, but they are never
// exposed as a field on DeviceBudget, ClusterSummary, or anywhere downstream. The `reservations`
// map and reserveCapacity/releaseInstanceReservations/clearWorkerReservations below still exist
// and behave exactly as before — only their visibility changed, not their mechanics. Since #405
// the served `availableBytes` nets holds out of a replica-shared projection
// (`{prefix}:memory:holds`): the leader writes it from this ledger, every other replica loads it,
// so the same figure is served whichever pod answers. The ledger stays the leader's write
// authority.
export interface DeviceBudget {
  deviceIndex: number;
  deviceType: string;
  totalBytes: number;
  /** Measured device memory in use, in bytes (NVML `memoryUsedBytes`, stub-simulated without
   *  NVML). Includes memory consumed by processes outside Sardeenz's control. */
  usedBytes: number;
  /** max(0, totalBytes - usedBytes - internal placement holds). Holds are not exposed as a
   *  separate field — see the doctrine note above. */
  availableBytes: number;
  /** Device product name from NVML (e.g. "NVIDIA GeForce RTX 4070 Ti"). Absent when unavailable. */
  deviceName?: string;
  /** GPU utilization percentage at report time. Absent when unavailable. */
  utilizationPercent?: number;
  /** GPU temperature in degrees Celsius at report time. Absent when unavailable. */
  temperatureC?: number;
  /** Measured kvcached pool state for this device (prealloc/used/free partition). Absent when no
   *  kvcached pool is reported for the device; absent means absent, not zero. Telemetry for the
   *  dashboard — and, since Phase 5 (#276), the placement pipeline's elastic co-location branch
   *  reads `freeBytes`/`preallocBytes` as bounded headroom (applied in `placement.ts`, never
   *  here): `availableBytes` parsing in this file stays placement-free. */
  kvCache?: {
    totalBytes: number;
    usedBytes: number;
    preallocBytes: number;
    freeBytes: number;
  };
}

/** Measured bytes attributed to one instance on one device (NVML process-list attribution).
 * `attribution` is the row's scope per ADR-027: `runner` rows are safe to sum, `device` rows are
 * whole-device observations, and an absent value is unknown — treated conservatively like
 * `device` everywhere the scope rule is applied (issue #278). */
export interface InstanceMeasurement {
  instanceId: string;
  modelName: string;
  deviceIndex: number;
  measuredUsedBytes: number;
  attribution?: 'runner' | 'device';
}

export interface WorkerBudget {
  workerId: string;
  devices: DeviceBudget[];
  lastReportAt: string;
  stale: boolean;
  /** Per-instance measured bytes from this worker's last report. Telemetry only. */
  instanceMeasurements?: InstanceMeasurement[];
  /** Where this worker's last report's device/instance figures came from (worker-agent
   *  `WorkerMemoryReport.source`): `nvml` measured, `simulated` ledger fallback. Absent = unknown
   *  (an older worker, or an unrecognised value). Telemetry metadata only — never read by budget
   *  math; consumers decide "measured" through `isMeasured()` alone (ADR-045 Decision 1). */
  measurementSource?: 'nvml' | 'simulated';
}

interface ClusterSummary {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

/** Shape of the JSON object workers push to Redis. */
type WorkerMemoryReport = WorkerAgentComponents['schemas']['WorkerMemoryReport'];
type WorkerDeviceMemory = WorkerAgentComponents['schemas']['WorkerDeviceMemory'];
type InstanceMemoryMeasurement = WorkerAgentComponents['schemas']['InstanceMemoryMeasurement'];

const WORKER_MEMORY_SUBKEY = 'memory';

/**
 * TTL of the replicated hold projection (#405): 3 × the default reconciliation interval (30 s,
 * `config.ts`). Long enough that one slow or failed tick can never let a live leader's holds lapse
 * (which would briefly overstate availableBytes and admit a double booking), short enough that a
 * dead leader's holds stop being served inside the lease expiry + one follower tick. Production
 * passes `3 * config.reconciliationIntervalSecs`; this default matches the default interval.
 */
export const HOLDS_PROJECTION_TTL_SECS = 90;

/** TTL of the BFF's `{prefix}:cluster:memory` fallback snapshot: 5 minutes of stale data. */
const SNAPSHOT_TTL_SECS = 300;

/**
 * The shared holds view `availableBytes` is computed from (#405): workerId → deviceIndex → the
 * device's total held bytes. A per-device total is enough for `availableBytes`; per-instance ids
 * stay in the leader's ledger (co-location, wake accounting, `getReservationHolders`).
 */
export type HoldsProjection = Map<string, Map<number, number>>;

/**
 * What one refresh call's figures are computed from (#405 AC4): `null` for the write authority,
 * whose figures come from its own ledger (reprojected at write time), or the shared projection a
 * follower loaded at the start of the refresh together with the raw value it was read from — the
 * value its compare-and-set pins, so the snapshot is only published while that view still stands.
 */
type HoldsProvenance = { raw: string | null; view: HoldsProjection } | null;

function workerMemoryKey(prefix: string, workerId: string): string {
  return redisKey(prefix, 'workers', workerId, WORKER_MEMORY_SUBKEY);
}

function serializeHoldsProjection(
  projection: HoldsProjection,
): Record<string, Record<string, number>> {
  // Null-prototype outer object: a worker id is an arbitrary string (the dev-worker config and
  // worker-pool validation accept any), so a literal `__proto__` key would set this object's
  // prototype instead of an own property and `JSON.stringify` would silently drop that worker's
  // holds — understating the shared value and admitting a double booking. The inner per-device
  // objects only ever get canonical digit keys (`CANONICAL_DEVICE_KEY`), so `{}` is safe there.
  const out = Object.create(null) as Record<string, Record<string, number>>;
  for (const [workerId, devices] of projection) {
    const perDevice: Record<string, number> = {};
    for (const [deviceIndex, bytes] of devices) perDevice[String(deviceIndex)] = bytes;
    out[workerId] = perDevice;
  }
  return out;
}

/** Canonical non-negative decimal integer, as JSON object keys must round-trip. */
const CANONICAL_DEVICE_KEY = /^(0|[1-9][0-9]*)$/;

/**
 * Strict parse of the replicated hold projection. Returns null (after one warning naming the
 * reason) when the value cannot be trusted: invalid JSON, a non-object, a non-object per-worker
 * value, a device key that is not a canonical non-negative integer, or a byte count that is not a
 * finite non-negative number. A zero total is valid and means "no hold" (dropped).
 *
 * A device total is a byte COUNT, not an integer: placement reserves
 * `requiredMemory / tensorParallel` per device (`routes/models.ts:535`, `:718`), so an
 * uneven tensor-parallel split (e.g. `9_000_000_001 / 2`) legitimately produces a fractional
 * hold. Rejecting it would make every follower's refresh throw on the whole projection and stop
 * refreshing budgets for as long as that hold lives — the leader serves it fine, so the two
 * replicas would disagree, which is exactly what this shared view exists to prevent.
 *
 * Unlike `parseReport`, this is NOT telemetry-tolerant: holds are ledger data — a dropped hold
 * admits a double booking — so an unreadable projection fails the read instead of degrading.
 */
export function parseHoldsProjection(raw: string): HoldsProjection | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[memory-budget] hold projection — invalid JSON');
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn('[memory-budget] hold projection — must be an object');
    return null;
  }

  const projection: HoldsProjection = new Map();
  for (const [workerId, devices] of Object.entries(parsed as Record<string, unknown>)) {
    if (devices === null || typeof devices !== 'object' || Array.isArray(devices)) {
      console.warn(`[memory-budget] hold projection — worker ${workerId} must map to an object`);
      return null;
    }
    const perDevice = new Map<number, number>();
    for (const [deviceKey, bytes] of Object.entries(devices as Record<string, unknown>)) {
      if (!CANONICAL_DEVICE_KEY.test(deviceKey)) {
        console.warn(
          `[memory-budget] hold projection — worker ${workerId} device key ${deviceKey} is not a non-negative integer`,
        );
        return null;
      }
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
        console.warn(
          `[memory-budget] hold projection — worker ${workerId} device ${deviceKey} bytes must be a finite number >= 0`,
        );
        return null;
      }
      // A zero total is "no hold": keeping it would be a no-op subtraction anyway.
      if (bytes > 0) perDevice.set(Number(deviceKey), bytes);
    }
    if (perDevice.size > 0) projection.set(workerId, perDevice);
  }
  return projection;
}

/**
 * Stands in for "the hold projection key did not exist when this follower loaded it". JSON text
 * always starts with `{`, `[`, `"`, a digit, `-`, `t`, `f` or `n`, so no projection value can
 * equal this string.
 */
const HOLDS_MISSING_SENTINEL = '__MISSING__';

/**
 * Compare-and-set for the BFF fallback snapshot (#405 AC4): write `KEYS[2]` only when `KEYS[1]`
 * still holds the projection the follower's figures were computed from, so a refresh that loaded
 * an older hold view can never overwrite a newer, hold-adjusted snapshot. A Lua script makes the
 * compare and the write one atomic step — a separate GET and SET would leave a round-trip in
 * which the leader's publish could slip between them.
 *
 * ARGV: [1] expected raw projection value, [2] snapshot JSON, [3] snapshot TTL in seconds,
 * [4] the missing sentinel. Returns 1 when written, 0 when the hold view moved.
 */
export const PUBLISH_SNAPSHOT_IF_HOLDS_UNCHANGED = `
local current = redis.call('GET', KEYS[1])
local expected = ARGV[1]
if expected == ARGV[4] then
  if current then return 0 end
elseif current ~= expected then
  return 0
end
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
return 1
`;

/**
 * Atomic SET of the hold projection and the BFF fallback snapshot (#405 AC4). The write authority
 * freezes one hold view and the figures derived from it, then writes both keys in one Lua step, so
 * the published pair can never disagree: a follower that loads the projection afterwards computes
 * from exactly the view the snapshot was built from, and its compare-and-set pins that value.
 *
 * KEYS: [1] projection, [2] snapshot. ARGV: [1] projection JSON, [2] projection TTL in seconds,
 * [3] snapshot JSON, [4] snapshot TTL in seconds.
 */
export const SET_PROJECTION_AND_SNAPSHOT = `
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
return 1
`;

/** Recover the worker id from a `<prefix>:workers:<workerId>:memory` key. */
function workerIdFromMemoryKey(prefix: string, key: string): string {
  const prefixSegment = redisKey(prefix, 'workers') + ':';
  const suffixSegment = ':' + WORKER_MEMORY_SUBKEY;
  const inner = key.startsWith(prefixSegment) ? key.slice(prefixSegment.length) : key;
  return inner.endsWith(suffixSegment)
    ? inner.slice(0, inner.length - suffixSegment.length)
    : inner;
}

/** One non-negative-integer field of a kvCache block. */
function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Validate a worker-reported kvCache block (issue #165). Returns the block, or undefined when
 * it is malformed (dropped, with a warning via the caller's prefix) — telemetry-tolerant policy:
 * a bad kvcached reading never rejects the surrounding device/report.
 */
function validateKVCacheBlock(
  raw: unknown,
  warnPrefix: string,
): { totalBytes: number; usedBytes: number; preallocBytes: number; freeBytes: number } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`${warnPrefix} — must be an object, core report kept`);
    return undefined;
  }
  const kv = raw as Record<string, unknown>;
  const totalBytes = kv.totalBytes;
  const usedBytes = kv.usedBytes;
  const preallocBytes = kv.preallocBytes;
  const freeBytes = kv.freeBytes;
  if (!nonNegativeInt(totalBytes)) {
    console.warn(`${warnPrefix}.totalBytes — must be an integer >= 0, core report kept`);
    return undefined;
  }
  if (!nonNegativeInt(usedBytes)) {
    console.warn(`${warnPrefix}.usedBytes — must be an integer >= 0, core report kept`);
    return undefined;
  }
  if (!nonNegativeInt(preallocBytes)) {
    console.warn(`${warnPrefix}.preallocBytes — must be an integer >= 0, core report kept`);
    return undefined;
  }
  if (!nonNegativeInt(freeBytes)) {
    console.warn(`${warnPrefix}.freeBytes — must be an integer >= 0, core report kept`);
    return undefined;
  }
  return { totalBytes, usedBytes, preallocBytes, freeBytes };
}

function isEnumValue<T extends string>(v: unknown, enumObj: Record<string, T>): v is T {
  const values: string[] = Object.values(enumObj);
  return typeof v === 'string' && values.includes(v);
}

/** One per-instance reservation entry: the held bytes plus whether the reservation was placed
 *  under the elastic co-location policy (an annotation, never a second ledger — `bytes` remains
 *  the only accounting figure). Exposed read-only via getReservationHolders (#276). */
export interface ReservationEntry {
  bytes: number;
  coLocated: boolean;
}

/**
 * Sum instance measurements into per-instance figures under the attribution scope rule
 * (ADR-027 Decision 4, enforced as of Phase 5 — issue #278): `runner`-scope rows always sum; a
 * `device`- or unknown-scope row is kept only when it is the ONLY row with measuredUsedBytes > 0
 * for its deviceIndex in the input set — otherwise it is dropped, because summing it alongside
 * any co-resident row would double-count the whole device. Rows for different devices never
 * interact. Input must be one worker's report (device grouping is worker-scoped).
 *
 * The keep-condition for a lone device-scope row is the worker's sole-residency rule
 * (getLedgerInstanceShares), but evaluated over the rows the worker emitted — row-based, not
 * record-based: a co-tenant whose record claims the device blocks the worker's promotion at
 * report-build time, while a co-tenant that reports 0 bytes does not block here (its row is
 * filtered out before grouping). A stale promoted row still self-heals: once a co-resident's
 * >0-byte row appears in a later report, the device has two rows and the device-scope row is
 * dropped here.
 */
export function sumInstanceMeasurementsByInstance(
  measurements: InstanceMeasurement[],
): Map<string, number> {
  // deviceIndex -> the >0-byte rows reporting that device.
  const rowsByDevice = new Map<number, InstanceMeasurement[]>();
  for (const m of measurements) {
    if (m.measuredUsedBytes <= 0) continue;
    const rows = rowsByDevice.get(m.deviceIndex);
    if (rows) rows.push(m);
    else rowsByDevice.set(m.deviceIndex, [m]);
  }

  const byInstance = new Map<string, number>();
  const add = (instanceId: string, bytes: number): void => {
    byInstance.set(instanceId, (byInstance.get(instanceId) ?? 0) + bytes);
  };

  for (const rows of rowsByDevice.values()) {
    // Unknown scope (absent attribution) is treated exactly like `device` — fail-closed.
    const runnerRows = rows.filter((m) => m.attribution === 'runner');
    const deviceRows = rows.filter((m) => m.attribution !== 'runner');
    if (deviceRows.length === 0) {
      // Every >0-byte row is runner-scope: honest per-instance deltas, sum freely.
      for (const m of runnerRows) add(m.instanceId, m.measuredUsedBytes);
    } else if (rows.length === 1) {
      // Sole resident: the single device-scope row is the device's only measured usage —
      // attribute it to its instance (the sole-residency promotion, mirrored from the worker).
      add(rows[0].instanceId, rows[0].measuredUsedBytes);
    } else {
      // Device-scope rows coexist with other rows on this device — drop every
      // device/unknown-scope row (their bytes surface in the dashboard's Other bucket) and keep
      // only the runner-scope ones. Never a mix, never two device rows per (worker, device).
      for (const m of runnerRows) add(m.instanceId, m.measuredUsedBytes);
    }
  }
  return byInstance;
}

/**
 * Runner-scope measured bytes of ONE instance on ONE device (ADR-045 D3, M29 decision 2): the sum of
 * that instance's `attribution: 'runner'` rows with measuredUsedBytes > 0 for `deviceIndex`.
 * `undefined` when there is no such row. Device- and unknown-scope rows are never used - not even the
 * sole-resident promotion `sumInstanceMeasurementsByInstance` applies - because a whole-device
 * observation is not a footprint (ADR-027 double-count trap). Input must be one worker's report.
 */
export function runnerScopeBytesOnDevice(
  measurements: readonly InstanceMeasurement[] | undefined,
  instanceId: string,
  deviceIndex: number,
): number | undefined {
  let sum = 0;
  let found = false;
  for (const m of measurements ?? []) {
    if (
      m.instanceId === instanceId &&
      m.deviceIndex === deviceIndex &&
      m.attribution === 'runner' &&
      m.measuredUsedBytes > 0
    ) {
      sum += m.measuredUsedBytes;
      found = true;
    }
  }
  return found ? sum : undefined;
}

/**
 * The single "is this worker's telemetry a real measurement?" decision (ADR-045 Decision 1,
 * #419). True only for an NVML-sourced report; `simulated`, unknown (absent) and a missing
 * budget are all "not measured". Every consumer (#420 policy, #421 rebalancer, status route)
 * must call this instead of comparing `measurementSource` itself. Freshness is NOT part of
 * this check: consumers must also require the budget not be `stale` before trusting it.
 */
export function isMeasured(
  budget: Pick<WorkerBudget, 'measurementSource'> | null | undefined,
): boolean {
  return budget?.measurementSource === 'nvml';
}

/**
 * Tracks per-worker, per-device VRAM budgets.
 *
 * Workers push JSON memory reports to Redis; this service reads those reports
 * into an in-memory Map, applies in-flight reservations on top, and exposes
 * placement helpers to the control plane.
 */
export class MemoryBudgetService {
  /** keyed by workerId */
  private readonly budgets: Map<string, WorkerBudget> = new Map();

  /**
   * per-device reservations, keyed as `${workerId}:${deviceIndex}` -> (instanceId ->
   * ReservationEntry). Reservations are held per-instance (#120) so that co-located instances —
   * including two replicas of the same model on the same device — do not clobber each other's
   * reservation, and so one instance's reservation can be released explicitly (on
   * stop/evict/worker loss) without affecting other instances on that device.
   */
  private readonly reservations: Map<string, Map<string, ReservationEntry>> = new Map();

  /**
   * The write authority's served holds view (#405): its own ledger mirrored for the mutation
   * paths (`recomputeDeviceBudget`'s default) and the value it publishes. Only a replica that is
   * the leader at write time may assign it — a rebuild from its ledger, a per-device mirror on a
   * reserve/release, or the freeze of a publish. A follower never assigns it: its view is per
   * call (see `refreshAll`), so a load that resolves after a promotion can never shape another
   * call's figures. The budgets of a refresh are parsed against that call's own view, never this
   * field; only the caller-less `refreshWorkerBudget` falls back to it.
   */
  private replicatedHolds: HoldsProjection = new Map();

  /** Serializes projection writes so an older snapshot can never land after a newer one. */
  private publishChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string,
    // Staleness horizon for memory reports — not worker liveness. Sized to tolerate legitimate
    // in-memory ageing between reconciliation refreshes on top of the worker's report cadence
    // (see the construction site in index.ts); worker ONLINE/OFFLINE keeps the strict timeout.
    private readonly staleAfterSecs: number,
    /**
     * Write-authority predicate — `() => leaderElection.isLeader`, read live on every call so a
     * demotion stops writes immediately. Only the leader may publish the projection or mirror its
     * ledger into `replicatedHolds`; every other replica computes from a per-call loaded
     * projection and never assigns the field.
     */
    private readonly isLeader: () => boolean,
    /** TTL of the projection; production passes 3 × the reconciliation interval. */
    private readonly holdsTtlSecs: number = HOLDS_PROJECTION_TTL_SECS,
  ) {}

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private reservationKey(workerId: string, deviceIndex: number): string {
    return `${workerId}:${deviceIndex}`;
  }

  /** Split a `<workerId>:<deviceIndex>` reservation key — the worker id itself may contain colons. */
  private splitReservationKey(rk: string): { workerId: string; deviceIndex: number } {
    const sepIndex = rk.lastIndexOf(':');
    return { workerId: rk.slice(0, sepIndex), deviceIndex: Number(rk.slice(sepIndex + 1)) };
  }

  private getReservation(workerId: string, deviceIndex: number): number {
    const perModel = this.reservations.get(this.reservationKey(workerId, deviceIndex));
    if (!perModel) return 0;
    let total = 0;
    for (const entry of perModel.values()) {
      total += entry.bytes;
    }
    return total;
  }

  /** Ledger → projection: per-device totals, zero/empty entries omitted. */
  private projectHolds(): HoldsProjection {
    const projection: HoldsProjection = new Map();
    for (const rk of this.reservations.keys()) {
      const { workerId, deviceIndex } = this.splitReservationKey(rk);
      const held = this.getReservation(workerId, deviceIndex);
      if (held <= 0) continue;
      let devices = projection.get(workerId);
      if (!devices) {
        devices = new Map();
        projection.set(workerId, devices);
      }
      devices.set(deviceIndex, held);
    }
    return projection;
  }

  /** Mirror one device's ledger total into the served view. No-op unless this replica writes. */
  private syncReplicatedHold(workerId: string, deviceIndex: number): void {
    if (!this.isLeader()) return;
    const held = this.getReservation(workerId, deviceIndex);
    let devices = this.replicatedHolds.get(workerId);
    if (held > 0) {
      if (!devices) {
        devices = new Map();
        this.replicatedHolds.set(workerId, devices);
      }
      devices.set(deviceIndex, held);
    } else if (devices) {
      devices.delete(deviceIndex);
      if (devices.size === 0) this.replicatedHolds.delete(workerId);
    }
  }

  /**
   * GET + strict parse of the shared projection (a follower's view source), returned as this
   * refresh call's provenance: `{ raw, view }` — `raw` is `null` when the key did not exist.
   * It never assigns `replicatedHolds`: the field belongs to the write authority, and a load
   * that resolves after a promotion must not overwrite a leader's served view. Throws on a Redis
   * error or an unreadable value — a shared-state read failure must fail loudly, never read as
   * "no holds", because degrading to no holds would overstate `availableBytes` on every replica
   * at once. A missing key is a legitimate empty view (no leader has published yet).
   */
  private async loadReplicatedHolds(): Promise<{ raw: string | null; view: HoldsProjection }> {
    const raw = await this.redis.get(redisKey(this.keyPrefix, 'memory', 'holds'));
    if (raw === null) return { raw: null, view: new Map() };
    const parsed = parseHoldsProjection(raw);
    if (!parsed) {
      throw new Error(
        'the replicated hold projection is unreadable — keeping the previous holds view',
      );
    }
    return { raw, view: parsed };
  }

  /**
   * Recompute from the ledger at write time and SET … EX (one atomic value per write), so a
   * queued older snapshot can never land a stale figure.
   */
  private async writeReplicatedHolds(): Promise<void> {
    this.replicatedHolds = this.projectHolds();
    await this.redis.set(
      redisKey(this.keyPrefix, 'memory', 'holds'),
      JSON.stringify(serializeHoldsProjection(this.replicatedHolds)),
      'EX',
      this.holdsTtlSecs,
    );
  }

  private enqueueHoldsPublish(): Promise<void> {
    const run = this.publishChain.then(() => this.writeReplicatedHolds());
    this.publishChain = run.then(
      () => undefined,
      () => undefined,
    ); // the chain survives a failed write
    return run;
  }

  /** Fire-and-forget write-through for mutation paths; leader only. */
  private scheduleHoldsPublish(): void {
    if (!this.isLeader()) return;
    void this.enqueueHoldsPublish().catch((err: unknown) => {
      console.warn(
        '[memory-budget] failed to publish the hold projection — the next tick retries:',
        err instanceof Error ? err.message : err,
      );
    });
  }

  /**
   * Publish the projection now: rebuild the served view from this replica's ledger and SET it
   * with the TTL. Called by the leader at boot and at the start and after the budget refresh of
   * every leader tick. A no-op when this replica is not the leader at call time; a write already
   * enqueued before a demotion can still land one SET afterwards (no fencing token) — accepted,
   * because the new leader's next tick overwrites the whole value. Resolves only when the write
   * has completed, so callers (and tests) can use it as the sync point.
   *
   * A re-promoted replica keeps stale holds in its ledger for instances whose releases went to
   * the intervening leader; this rebuild would republish them. Accepted for #405 — today's
   * behaviour already serves those holds from that same process, so the fix does not worsen it
   * (a follow-up could reconcile the ledger against the instance table on promotion).
   */
  async publishHolds(): Promise<void> {
    if (!this.isLeader()) return;
    await this.enqueueHoldsPublish();
  }

  private isStale(lastReportAt: string): boolean {
    const reportedMs = new Date(lastReportAt).getTime();
    const nowMs = Date.now();
    return nowMs - reportedMs > this.staleAfterSecs * 1000;
  }

  private validateDevice(raw: unknown, workerId: string, index: number): WorkerDeviceMemory | null {
    const field = `devices[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: ${field} — must be an object`,
      );
      return null;
    }
    const d = raw as Record<string, unknown>;

    if (!(
      typeof d.deviceIndex === 'number' &&
      Number.isInteger(d.deviceIndex) &&
      d.deviceIndex >= 0
    )) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: ${field}.deviceIndex — must be an integer >= 0`,
      );
      return null;
    }
    if (!isEnumValue(d.deviceType, DeviceType)) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: ${field}.deviceType — must be a valid DeviceType value`,
      );
      return null;
    }
    if (!(
      typeof d.memoryUsedBytes === 'number' &&
      Number.isInteger(d.memoryUsedBytes) &&
      d.memoryUsedBytes >= 0
    )) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: ${field}.memoryUsedBytes — must be an integer >= 0`,
      );
      return null;
    }
    if (!(
      typeof d.memoryTotalBytes === 'number' &&
      Number.isInteger(d.memoryTotalBytes) &&
      d.memoryTotalBytes >= 0
    )) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: ${field}.memoryTotalBytes — must be an integer >= 0`,
      );
      return null;
    }

    // Telemetry-tolerant: deviceName/utilizationPercent/temperatureC are optional NVML extras
    // and, unlike the ledger fields above, a malformed value is dropped (with a warning) rather
    // than rejecting the whole device/report — a bad NVML reading must never take down
    // placement/eviction math.
    let deviceName: string | undefined;
    if (d.deviceName !== undefined) {
      if (typeof d.deviceName === 'string' && d.deviceName.length > 0) {
        deviceName = d.deviceName;
      } else {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.deviceName — must be a non-empty string, core report kept`,
        );
      }
    }

    let utilizationPercent: number | undefined;
    if (d.utilizationPercent !== undefined) {
      if (
        typeof d.utilizationPercent === 'number' &&
        Number.isInteger(d.utilizationPercent) &&
        d.utilizationPercent >= 0 &&
        d.utilizationPercent <= 100
      ) {
        utilizationPercent = d.utilizationPercent;
      } else {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.utilizationPercent — must be an integer in [0, 100], core report kept`,
        );
      }
    }

    let temperatureC: number | undefined;
    if (d.temperatureC !== undefined) {
      if (typeof d.temperatureC === 'number' && Number.isInteger(d.temperatureC)) {
        temperatureC = d.temperatureC;
      } else {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.temperatureC — must be an integer, core report kept`,
        );
      }
    }

    // Telemetry-tolerant, like the NVML extras above: a malformed kvCache block (issue #165) is
    // dropped (with a warning) rather than rejecting the device — kvcached pool telemetry must
    // never take down placement/eviction math.
    const kvCache =
      d.kvCache === undefined
        ? undefined
        : validateKVCacheBlock(
            d.kvCache,
            `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.kvCache`,
          );

    return {
      deviceIndex: d.deviceIndex,
      deviceType: d.deviceType,
      memoryUsedBytes: d.memoryUsedBytes,
      memoryTotalBytes: d.memoryTotalBytes,
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(utilizationPercent !== undefined ? { utilizationPercent } : {}),
      ...(temperatureC !== undefined ? { temperatureC } : {}),
      ...(kvCache !== undefined ? { kvCache } : {}),
    };
  }

  /**
   * Validate a single `instances[]` measurement entry. Telemetry-tolerant like the optional
   * device fields above: a malformed entry is dropped (with a warning) rather than rejecting the
   * whole report.
   */
  private validateInstanceMeasurement(
    raw: unknown,
    workerId: string,
    index: number,
  ): InstanceMemoryMeasurement | null {
    const field = `instances[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      console.warn(
        `[memory-budget] parseReport dropped workerId=${workerId}: ${field} — must be an object`,
      );
      return null;
    }
    const m = raw as Record<string, unknown>;

    if (typeof m.instanceId !== 'string' || m.instanceId.length === 0) {
      console.warn(
        `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.instanceId — must be a non-empty string`,
      );
      return null;
    }
    if (typeof m.modelName !== 'string' || m.modelName.length === 0) {
      console.warn(
        `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.modelName — must be a non-empty string`,
      );
      return null;
    }
    if (!(
      typeof m.deviceIndex === 'number' &&
      Number.isInteger(m.deviceIndex) &&
      m.deviceIndex >= 0
    )) {
      console.warn(
        `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.deviceIndex — must be an integer >= 0`,
      );
      return null;
    }
    if (!(
      typeof m.memoryUsedBytes === 'number' &&
      Number.isInteger(m.memoryUsedBytes) &&
      m.memoryUsedBytes >= 0
    )) {
      console.warn(
        `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.memoryUsedBytes — must be an integer >= 0`,
      );
      return null;
    }

    // Telemetry-tolerant optional extra, like the device fields above: a malformed attribution
    // drops the FIELD (with a warning) and keeps the row — which then behaves as unknown scope,
    // i.e. conservatively device-like under the summation rule (issue #278).
    let attribution: InstanceMemoryMeasurementAttribution | undefined;
    if (m.attribution !== undefined) {
      if (isEnumValue(m.attribution, InstanceMemoryMeasurementAttribution)) {
        attribution = m.attribution;
      } else {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: ${field}.attribution — must be 'runner' or 'device', row kept without it`,
        );
      }
    }

    return {
      instanceId: m.instanceId,
      modelName: m.modelName,
      deviceIndex: m.deviceIndex,
      memoryUsedBytes: m.memoryUsedBytes,
      ...(attribution !== undefined ? { attribution } : {}),
    };
  }

  private parseReport(raw: string, workerId: string, view: HoldsProjection): WorkerBudget | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: payload — invalid JSON`,
      );
      return null;
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: payload — must be an object`,
      );
      return null;
    }
    const report = parsed as Record<string, unknown> & Partial<WorkerMemoryReport>;

    if (!Array.isArray(report.devices)) {
      console.warn(
        `[memory-budget] parseReport rejected workerId=${workerId}: devices — must be an array`,
      );
      return null;
    }

    const validatedDevices: WorkerDeviceMemory[] = [];
    for (let i = 0; i < report.devices.length; i++) {
      const device = this.validateDevice(report.devices[i], workerId, i);
      if (!device) return null;
      validatedDevices.push(device);
    }

    // Telemetry-tolerant, like the optional device fields: `instances` as a whole is optional,
    // and a malformed `instances` (wrong type, or individual bad entries) is dropped without
    // rejecting the core report — the ledger fields above have already been validated by this
    // point.
    let instanceMeasurements: InstanceMemoryMeasurement[] | undefined;
    if (report.instances !== undefined) {
      if (!Array.isArray(report.instances)) {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: instances — must be an array, core report kept`,
        );
      } else {
        const validated: InstanceMemoryMeasurement[] = [];
        for (let i = 0; i < report.instances.length; i++) {
          const measurement = this.validateInstanceMeasurement(report.instances[i], workerId, i);
          if (measurement) validated.push(measurement);
        }
        instanceMeasurements = validated;
      }
    }

    const lastReportAt =
      typeof report.reportedAt === 'string' ? report.reportedAt : new Date().toISOString();

    // Telemetry-tolerant provenance marker (#419): absent → unknown; an unrecognised value drops
    // the FIELD with a warning and keeps the report (worker-agent contract: unknown = not measured).
    let measurementSource: WorkerMemoryReportSource | undefined;
    if (report.source !== undefined) {
      if (isEnumValue(report.source, WorkerMemoryReportSource)) {
        measurementSource = report.source;
      } else {
        console.warn(
          `[memory-budget] parseReport dropped workerId=${workerId}: source — must be 'nvml' or 'simulated', core report kept`,
        );
      }
    }

    const devices: DeviceBudget[] = validatedDevices.map((d) => {
      // "reservedBytes" here is the internal placement hold (see the doctrine note at the top of
      // the file) — it shifts availableBytes but is never exposed as a field. #405: the hold is
      // read from `view`, the hold view of the refresh call doing this parse (the write
      // authority's ledger, or the projection a follower loaded) — never the shared
      // `replicatedHolds` field, which a concurrent call or a late load could replace between
      // this call's awaits.
      const heldBytes = view.get(workerId)?.get(d.deviceIndex) ?? 0;
      const availableBytes = d.memoryTotalBytes - d.memoryUsedBytes - heldBytes;
      return {
        deviceIndex: d.deviceIndex,
        deviceType: d.deviceType,
        totalBytes: d.memoryTotalBytes,
        usedBytes: d.memoryUsedBytes,
        availableBytes: Math.max(0, availableBytes),
        ...(d.deviceName !== undefined ? { deviceName: d.deviceName } : {}),
        ...(d.utilizationPercent !== undefined ? { utilizationPercent: d.utilizationPercent } : {}),
        ...(d.temperatureC !== undefined ? { temperatureC: d.temperatureC } : {}),
        ...(d.kvCache !== undefined ? { kvCache: d.kvCache } : {}),
      };
    });

    return {
      workerId,
      devices,
      lastReportAt,
      stale: false, // freshly read from Redis — not stale
      ...(instanceMeasurements !== undefined
        ? {
            instanceMeasurements: instanceMeasurements.map((m) => ({
              instanceId: m.instanceId,
              modelName: m.modelName,
              deviceIndex: m.deviceIndex,
              measuredUsedBytes: m.memoryUsedBytes,
              ...(m.attribution !== undefined ? { attribution: m.attribution } : {}),
            })),
          }
        : {}),
      ...(measurementSource !== undefined ? { measurementSource } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Read the memory report for a single worker from Redis and update the local
   * budget. Reservations are preserved across refreshes — they are only cleared
   * explicitly via releaseModelReservations or clearWorkerReservations.
   * Returns the refreshed WorkerBudget, or null if no report exists.
   *
   * #405: neither loads nor publishes the shared holds projection — no production caller. It
   * parses against `replicatedHolds`, the write authority's served view; a real caller must
   * obtain its own view (via `refreshAll`, or `loadReplicatedHolds`) and parse against that.
   */
  async refreshWorkerBudget(workerId: string): Promise<WorkerBudget | null> {
    const key = workerMemoryKey(this.keyPrefix, workerId);
    const raw = await this.redis.get(key);
    if (!raw) {
      this.budgets.delete(workerId);
      this.clearWorkerReservations(workerId);
      return null;
    }

    const budget = this.parseReport(raw, workerId, this.replicatedHolds);
    if (!budget) {
      this.budgets.delete(workerId);
      return null;
    }

    this.budgets.set(workerId, budget);
    return budget;
  }

  /**
   * Scan Redis for all worker memory keys and refresh every worker in one
   * pipeline round-trip. Reservations are preserved across refreshes — they are
   * only cleared explicitly via releaseModelReservations or clearWorkerReservations.
   *
   * `restrictToWorkerIds` is the caller's read-model parity set — a read replica passes the
   * worker ids it currently lists (its pool), so no budget can outlive the pool record: every
   * budget outside the set is dropped and its holds released (holds of included workers are
   * kept, even when their report is momentarily missing), and excluded report keys are filtered
   * out before the scan's results are fetched, so an excluded worker is never read.
   * Restricting to the pool, rather than excluding only the workers pruned this tick, also
   * covers the next tick, when a dead worker's `info` key is already gone (so there is nothing
   * to prune) while its `workers:<id>:memory` key lingers. An empty set therefore clears every
   * budget and writes the empty snapshot. Omit the argument (leader) to refresh every reporting
   * worker.
   *
   * After refreshing, writes a per-device memory snapshot to
   * `{prefix}:cluster:memory` so the dashboard BFF can serve stale data
   * when the control plane is unreachable. Both replicas write the same hold-adjusted figures
   * (#405), each from its own call-local hold view: the leader writes the projection and the
   * snapshot as one atomic pair, a follower's write is a compare-and-set against the hold view it
   * loaded, so a snapshot computed from superseded holds never lands — see
   * `writeClusterMemorySnapshot`.
   */
  async refreshAll(restrictToWorkerIds?: ReadonlySet<string>): Promise<void> {
    // #405: the budgets this call applies are computed from ONE hold view — the write authority's
    // ledger, or the shared projection a follower loaded — and never from the shared
    // `replicatedHolds` field, which a concurrent call, or a load that resolves late, may have
    // replaced. A refresh whose role flips mid-flight applies nothing: its view and its role no
    // longer match, so the next tick redoes it under the correct role.
    const startedAsLeader = this.isLeader();

    // The write authority mirrors its ledger into the served field (the mutation paths' default
    // view) and keeps `null` provenance; its budgets are parsed from a view re-read after the
    // report pipeline. Every other replica loads the shared projection and keeps the raw value it
    // read, which its compare-and-set pins — and never assigns the field. A Redis error or an
    // unreadable projection throws — the tick's safeStep records it and both replicas keep
    // serving the previous, still-consistent tick rather than silently degrading to "no holds".
    let holdsProvenance: HoldsProvenance = null;
    if (startedAsLeader) {
      this.replicatedHolds = this.projectHolds();
    } else {
      holdsProvenance = await this.loadReplicatedHolds();
      if (this.isLeader() !== startedAsLeader) return;
    }

    if (restrictToWorkerIds) {
      // Drop every budget outside the restriction. Holds are dropped by their own key below,
      // matched on the exact worker id: ids may contain colons, so a prefix match would also
      // delete the holds of an included worker that merely starts with an excluded one (`rack`
      // must not clear `rack:gpu:0`). Kept inline rather than delegated to
      // clearWorkerReservations because excluded budgets are already gone here, so releasing
      // their holds needs no device recompute.
      for (const workerId of this.budgets.keys()) {
        if (restrictToWorkerIds.has(workerId)) continue;
        this.budgets.delete(workerId);
      }
      // A hold can outlive its budget (state recovery can adopt runner state before the worker
      // reports again), so drop reservations by their own key too, not only via the budget map.
      for (const rk of this.reservations.keys()) {
        const holder = this.splitReservationKey(rk);
        if (restrictToWorkerIds.has(holder.workerId)) continue;
        this.reservations.delete(rk);
        this.syncReplicatedHold(holder.workerId, holder.deviceIndex);
      }
    }

    const pattern = redisKey(this.keyPrefix, 'workers', '*', WORKER_MEMORY_SUBKEY);
    const scannedKeys = await this.scanKeys(pattern);
    // Nothing below this line may run under a role the refresh did not start with.
    if (this.isLeader() !== startedAsLeader) return;
    // Filter before fetching: a follower must not read (or transfer) a lingering report for a
    // worker outside its pool.
    const keys = restrictToWorkerIds
      ? scannedKeys.filter((key) =>
          restrictToWorkerIds.has(workerIdFromMemoryKey(this.keyPrefix, key)),
        )
      : scannedKeys;
    if (keys.length === 0) {
      this.budgets.clear();
      if (restrictToWorkerIds) {
        // Only the excluded workers' holds go: an included worker with no report key is still in
        // this replica's pool, and its hold can outlive a momentarily missing budget.
        for (const rk of this.reservations.keys()) {
          const holder = this.splitReservationKey(rk);
          if (restrictToWorkerIds.has(holder.workerId)) continue;
          this.reservations.delete(rk);
          this.syncReplicatedHold(holder.workerId, holder.deviceIndex);
        }
        // A restricted refresh owns the fallback snapshot: an empty pool must replace the last
        // one, or the BFF keeps serving a removed worker until its TTL expires. The leader's
        // no-argument refresh keeps its historical write-free behavior on an empty scan.
        await this.writeClusterMemorySnapshot(holdsProvenance);
      } else {
        this.reservations.clear();
        // No publish here: the leader's empty-scan refresh stays write-free, and the next tick's
        // publish carries the cleared ledger.
        if (this.isLeader()) this.replicatedHolds.clear();
      }
      return;
    }

    const pipeline = this.redis.pipeline();
    for (const key of keys) {
      pipeline.get(key);
    }
    const results = await pipeline.exec();
    if (this.isLeader() !== startedAsLeader) return;
    if (!results) return;

    // The hold view these budgets are parsed from: a follower's loaded projection, or the write
    // authority's ledger re-read HERE — after the scan and the report pipeline, so a reserve or
    // release that landed while they were pending is honoured (pre-#405 parsed the live ledger).
    // Never the shared field: a stale load resolving mid-refresh could otherwise bake its view.
    const parseView = holdsProvenance ? holdsProvenance.view : this.projectHolds();
    if (!holdsProvenance) this.replicatedHolds = parseView;

    const seenWorkers = new Set<string>();

    for (let i = 0; i < results.length; i++) {
      const [err, raw] = results[i];
      if (err || typeof raw !== 'string') continue;

      const workerId = workerIdFromMemoryKey(this.keyPrefix, keys[i]);

      const budget = this.parseReport(raw, workerId, parseView);
      if (budget) {
        this.budgets.set(workerId, budget);
        seenWorkers.add(workerId);
      }
    }

    // Remove budgets for workers no longer present in Redis, and clear their reservations —
    // a vanished worker can no longer report usage that would ever satisfy them. Under a
    // restriction, an included worker whose report is momentarily missing is still alive, so
    // its holds survive the budget going away. This sweep also re-removes an excluded budget a
    // concurrent no-argument refresh may have reinserted between the pre-scan sweep and here
    // (the scan/fetch awaits are not serialized); clearing matches the exact id, so an included
    // colon sibling (`rack:gpu:0` beside `rack`) keeps its holds either way.
    for (const workerId of this.budgets.keys()) {
      if (seenWorkers.has(workerId)) continue;
      this.budgets.delete(workerId);
      if (!restrictToWorkerIds || !restrictToWorkerIds.has(workerId)) {
        // No publish: writeClusterMemorySnapshot must stay the last SET of a refresh; the tick's
        // post-refresh publish carries these dropped holds within the same tick.
        this.dropWorkerReservations(workerId);
      }
    }

    // Persist a per-device memory snapshot for BFF fallback reads.
    await this.writeClusterMemorySnapshot(holdsProvenance);
  }

  /**
   * Write a per-device memory breakdown to Redis for dashboard BFF fallback.
   * Key: `{prefix}:cluster:memory`
   * TTL: 300 seconds (gives BFF up to 5 minutes of stale data).
   *
   * #405 AC4: the figures and the hold projection they were computed from are published as ONE
   * pair, built from ONE hold view. The write mode comes from the provenance captured at the
   * start of `refreshAll`, not from the live leader verdict — though `refreshAll` discards a
   * refresh whose role flipped, so a pair is only ever written by the role that started the
   * refresh:
   *
   * - Ledger provenance (`provenance === null`): these figures are the write authority's own
   *   ledger, so they may only be published while it still is the authority. It freezes
   *   `projectHolds()` and the snapshot built from that same view in one synchronous section and
   *   writes both keys with the atomic SET-pair script — no await sits between the freeze and the
   *   eval, so a hold landing during the eval's round trip cannot make the published pair
   *   disagree (its mutation schedules its own publish, and the key moves to the newer pair on
   *   that write).
   * - Follower provenance: the figures are only as fresh as the projection loaded at the start of
   *   this refresh, so the write is a compare-and-set against that exact raw value; when the
   *   shared projection no longer holds it, the leader's or the next tick's snapshot stands. A
   *   restricted follower refresh still owns the key (an empty pool must replace a removed
   *   worker's snapshot).
   *
   * Residual limitation, inherent to the fallback key: total/used come from the last completed
   * report parse by any concurrent refresh call, so a snapshot can be one measurement behind —
   * pre-existing cross-tick lag, not a holds mismatch (AC4 is about holds vs raw figures).
   */
  private async writeClusterMemorySnapshot(provenance: HoldsProvenance): Promise<void> {
    const holdsKey = redisKey(this.keyPrefix, 'memory', 'holds');
    const key = redisKey(this.keyPrefix, 'cluster', 'memory');

    if (provenance === null) {
      // Invariant: a ledger-derived view belongs to the write authority, and `refreshAll`
      // discards a refresh whose role flipped before it reaches this write. The new leader's
      // tick owns both keys if this replica is no longer the leader.
      if (!this.isLeader()) {
        console.warn(
          '[memory-budget] this replica stopped being the leader during its refresh — skipping the cluster:memory write so the new leader publishes it',
        );
        return;
      }
      // One synchronous freeze, then one atomic write: the projection and the snapshot it fed
      // cannot disagree, whatever lands during the eval's round trip.
      const view = this.projectHolds();
      this.replicatedHolds = view;
      const holdsJson = JSON.stringify(serializeHoldsProjection(view));
      const snapshotJson = this.buildClusterMemorySnapshot(view);
      await this.redis.eval(
        SET_PROJECTION_AND_SNAPSHOT,
        2,
        holdsKey,
        key,
        holdsJson,
        String(this.holdsTtlSecs),
        snapshotJson,
        String(SNAPSHOT_TTL_SECS),
      );
      return;
    }

    // The eval's own Redis error propagates (the tick's safeStep records it), matching the load's
    // loud policy: a fallback that cannot be verified must not be silently written.
    const result = await this.redis.eval(
      PUBLISH_SNAPSHOT_IF_HOLDS_UNCHANGED,
      2,
      holdsKey,
      key,
      provenance.raw ?? HOLDS_MISSING_SENTINEL,
      this.buildClusterMemorySnapshot(provenance.view),
      String(SNAPSHOT_TTL_SECS),
      HOLDS_MISSING_SENTINEL,
    );
    if (Number(result) === 0) {
      console.warn(
        '[memory-budget] the shared hold view changed during this refresh — skipping the cluster:memory write so the newer snapshot stands',
      );
    }
  }

  /**
   * The BFF fallback snapshot's JSON, derived from ONE hold view (#405 AC4). Each device's
   * `memoryAvailableBytes` is recomputed as `total - used - view hold` rather than reusing
   * `d.availableBytes`, which was baked by whichever refresh last parsed that budget and may
   * belong to another call's view. The summary applies `getClusterSummary`'s rule (stale budgets
   * excluded) to the same formula. The API's served figures still come from `d.availableBytes`
   * (the shared read model); only the fallback snapshot is view-derived. Total/used keep coming
   * from the last completed report parse — measurement lag across ticks is pre-existing.
   */
  private buildClusterMemorySnapshot(view: HoldsProjection): string {
    let totalBytes = 0;
    let usedBytes = 0;
    let availableBytes = 0;
    const workers = this.getAllBudgets().map((b) => ({
      workerId: b.workerId,
      devices: b.devices.map((d) => {
        const available = Math.max(
          0,
          d.totalBytes - d.usedBytes - (view.get(b.workerId)?.get(d.deviceIndex) ?? 0),
        );
        if (!b.stale) {
          totalBytes += d.totalBytes;
          usedBytes += d.usedBytes;
          availableBytes += available;
        }
        return {
          deviceIndex: d.deviceIndex,
          deviceType: d.deviceType,
          memoryTotalBytes: d.totalBytes,
          memoryUsedBytes: d.usedBytes,
          memoryAvailableBytes: available,
          ...(d.deviceName !== undefined ? { deviceName: d.deviceName } : {}),
          ...(d.utilizationPercent !== undefined
            ? { utilizationPercent: d.utilizationPercent }
            : {}),
          ...(d.temperatureC !== undefined ? { temperatureC: d.temperatureC } : {}),
          ...(d.kvCache !== undefined ? { kvCache: d.kvCache } : {}),
        };
      }),
      ...(b.measurementSource !== undefined ? { memorySource: b.measurementSource } : {}),
    }));
    return JSON.stringify({ workers, summary: { totalBytes, usedBytes, availableBytes } });
  }

  /**
   * Fresh budgets for GET /cluster/memory (#448): one pipeline GET per worker in the
   * caller's worker set, parsed against a call-local holds view, with staleness applied.
   * Holds provenance mirrors refreshAll: leader uses projectHolds(), follower loads the
   * replicated projection. On a follower availableBytes is computed from the loaded
   * projection, which may lag the leader's ledger — attribution and usedBytes (what
   * the panel draws) are exact; availableBytes may briefly overstate spare capacity.
   * A missing or unparseable report keeps the currently served budget for that worker
   * in this response — no budget delete, no reservation clear, no snapshot write, no
   * replicatedHolds assignment, no hold mutation. Call-local composition only.
   */
  async getFreshBudgetsForResponse(
    allWorkerIds: ReadonlySet<string>,
  ): Promise<{ budgets: Map<string, WorkerBudget>; summary: ClusterSummary }> {
    // Holds fallback for GET vs tick fail-loud (acceptance gap 4a): a follower's
    // loadReplicatedHolds() can throw on a corrupt Redis value while a usable
    // snapshot still exists. Failing the whole GET to 500 would regress a
    // previously-cacheable read; the tick (refreshAll) still throws and is
    // retried on its own schedule. So degrade to an empty holds view here with
    // a warning and continue to serve fresh budgets.
    let holdsView: HoldsProjection;
    if (this.isLeader()) {
      holdsView = this.projectHolds();
    } else {
      try {
        holdsView = (await this.loadReplicatedHolds()).view;
      } catch (err) {
        console.warn(
          `[memory-budget] getFreshBudgetsForResponse: loadReplicatedHolds failed, using empty holds view: ${err instanceof Error ? err.message : String(err)}`,
        );
        holdsView = new Map();
      }
    }

    const workerIds = [...allWorkerIds];
    const rawByWorker = new Map<string, string | null>();

    if (workerIds.length > 0) {
      const pipeline = this.redis.pipeline();
      for (const workerId of workerIds) {
        pipeline.get(workerMemoryKey(this.keyPrefix, workerId));
      }
      const results = await pipeline.exec();
      if (results) {
        for (let i = 0; i < results.length; i++) {
          const [err, raw] = results[i] as [unknown, string | null];
          if (err) {
            rawByWorker.set(workerIds[i], null);
            continue;
          }
          rawByWorker.set(workerIds[i], typeof raw === 'string' ? raw : null);
        }
      }
    }

    const budgets = new Map<string, WorkerBudget>();
    for (const workerId of workerIds) {
      const raw = rawByWorker.get(workerId) ?? null;
      if (typeof raw === 'string') {
        const parsed = this.parseReport(raw, workerId, holdsView);
        if (parsed) {
          budgets.set(workerId, { ...parsed, stale: this.isStale(parsed.lastReportAt) });
          continue;
        }
      }
      // Missing or unparseable report — keep the served budget for this response only.
      const served = this.getWorkerBudget(workerId);
      if (served) budgets.set(workerId, served);
    }

    const summary = this.summarizeBudgets(budgets.values());
    return { budgets, summary };
  }

  private summarizeBudgets(budgets: Iterable<WorkerBudget>): ClusterSummary {
    let totalBytes = 0;
    let usedBytes = 0;
    let availableBytes = 0;
    for (const budget of budgets) {
      if (budget.stale) continue;
      for (const device of budget.devices) {
        totalBytes += device.totalBytes;
        usedBytes += device.usedBytes;
        availableBytes += device.availableBytes;
      }
    }
    return { totalBytes, usedBytes, availableBytes };
  }

  /** Return the current in-memory budget for a worker, with staleness flag applied. */
  getWorkerBudget(workerId: string): WorkerBudget | null {
    const budget = this.budgets.get(workerId);
    if (!budget) return null;
    return { ...budget, stale: this.isStale(budget.lastReportAt) };
  }

  /**
   * Per-instance reservation entries on one device (read-only copy), keyed by instanceId.
   * Empty when no holds exist. The one sanctioned reader of the internal hold ledger (see the
   * doctrine note at the top of this file): wake accounting must exclude the waker's own hold
   * (#276), and the co-location group helper needs the retained-hold set. Never surfaced on
   * DeviceBudget or any HTTP payload.
   */
  getReservationHolders(workerId: string, deviceIndex: number): Map<string, ReservationEntry> {
    const perInstance = this.reservations.get(this.reservationKey(workerId, deviceIndex));
    if (!perInstance) return new Map();
    return new Map(Array.from(perInstance, ([id, entry]) => [id, { ...entry }]));
  }

  /** Return all in-memory budgets with staleness flags applied. */
  getAllBudgets(): WorkerBudget[] {
    return Array.from(this.budgets.values()).map((b) => ({
      ...b,
      stale: this.isStale(b.lastReportAt),
    }));
  }

  /**
   * Reserve capacity on a specific device for a specific instance. Idempotent: calling
   * this again for the same (workerId, deviceIndex, instanceId) sets the reservation
   * to `bytes` rather than accumulating it.
   *
   * The reservation is held in-memory and applied on top of the Redis-reported
   * usedBytes so that subsequent placement decisions account for in-flight
   * allocations before the worker has had a chance to report updated usage.
   */
  reserveCapacity(
    workerId: string,
    deviceIndex: number,
    instanceId: string,
    bytes: number,
    opts?: { coLocated?: boolean },
  ): void {
    const rk = this.reservationKey(workerId, deviceIndex);
    let perInstance = this.reservations.get(rk);
    if (!perInstance) {
      perInstance = new Map();
      this.reservations.set(rk, perInstance);
    }
    perInstance.set(instanceId, { bytes, coLocated: opts?.coLocated ?? false });

    // #405: mirror the new device total into the served view and write the shared projection
    // through, then recompute so callers see the updated availableBytes without waiting for the
    // next refreshWorkerBudget.
    this.syncReplicatedHold(workerId, deviceIndex);
    this.recomputeDeviceBudget(workerId, deviceIndex);
    this.scheduleHoldsPublish();
  }

  /**
   * Release all reservations held by an instance, across every device on every worker.
   * Called on terminal lifecycle transitions (stop, evict) so an instance's reserved
   * capacity is never leaked once it is no longer running or about to run.
   */
  releaseInstanceReservations(instanceId: string): void {
    let released = false;
    for (const [rk, perInstance] of this.reservations) {
      if (!perInstance.has(instanceId)) continue;
      perInstance.delete(instanceId);
      if (perInstance.size === 0) {
        this.reservations.delete(rk);
      }

      const { workerId, deviceIndex } = this.splitReservationKey(rk);
      this.syncReplicatedHold(workerId, deviceIndex);
      this.recomputeDeviceBudget(workerId, deviceIndex);
      released = true;
    }
    if (released) this.scheduleHoldsPublish();
  }

  /**
   * Aggregate memory figures across every non-stale worker and device. `usedBytes` is measured
   * (NVML), `availableBytes` already nets out internal placement holds — neither holds nor a
   * separate "measured" figure are exposed here (see the doctrine note at the top of the file).
   */
  getClusterSummary(): ClusterSummary {
    return this.summarizeBudgets(this.getAllBudgets());
  }

  /**
   * Aggregate measured bytes by instanceId across every non-stale worker/device. Telemetry only
   * — used by the models routes to populate `currentMemory`, never by placement/eviction.
   *
   * Applies the attribution scope rule (ADR-027 Decision 4, issue #278) per worker budget via
   * sumInstanceMeasurementsByInstance: runner-scope rows sum; a device- or unknown-scope row is
   * kept only while it is its device's sole >0-byte row, and dropped once anything co-resident
   * reports — so per-model display figures can never double-count a whole-device observation.
   * Device grouping must not cross workers; an instance's rows live in exactly one worker's
   * budget, so merging the per-budget maps is safe.
   */
  getMeasuredByInstance(): Map<string, number> {
    const byInstance = new Map<string, number>();
    for (const budget of this.getAllBudgets()) {
      if (budget.stale) continue;
      for (const [instanceId, bytes] of sumInstanceMeasurementsByInstance(
        budget.instanceMeasurements ?? [],
      )) {
        byInstance.set(instanceId, (byInstance.get(instanceId) ?? 0) + bytes);
      }
    }
    return byInstance;
  }

  // ---------------------------------------------------------------------------
  // Private mutators
  // ---------------------------------------------------------------------------

  private async scanKeys(pattern: string): Promise<string[]> {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      keys.push(...batch);
    } while (cursor !== '0');
    return keys;
  }

  /**
   * Clear every reservation held on any device for the given worker. Called when a
   * worker is removed (heartbeat lost, report vanished) so its reservations don't
   * linger and block placement forever.
   *
   * Matches the exact worker id, never a prefix. Reservation keys are
   * `<workerId>:<deviceIndex>` and a worker id may itself contain colons
   * (`rack:gpu:0`), so prefix matching would also clear a colon-extended sibling's holds
   * (`rack` must not clear `rack:gpu:0`). The device index is always the numeric suffix, so
   * splitting at the last colon recovers the full id to compare.
   */
  clearWorkerReservations(workerId: string): void {
    if (this.dropWorkerReservations(workerId)) this.scheduleHoldsPublish();
  }

  /** The ledger side of {@link clearWorkerReservations}, without the projection write. Returns
   * whether anything was dropped. `refreshAll`'s sweep uses this directly so a refresh never
   * publishes before its budget snapshot. */
  private dropWorkerReservations(workerId: string): boolean {
    let dropped = false;
    for (const key of this.reservations.keys()) {
      const holder = this.splitReservationKey(key);
      if (holder.workerId !== workerId) continue;
      this.reservations.delete(key);
      this.syncReplicatedHold(workerId, holder.deviceIndex);
      this.recomputeDeviceBudget(workerId, holder.deviceIndex);
      dropped = true;
    }
    return dropped;
  }

  private recomputeDeviceBudget(workerId: string, deviceIndex: number): void {
    const budget = this.budgets.get(workerId);
    if (!budget) return;

    const device = budget.devices.find((d) => d.deviceIndex === deviceIndex);
    if (!device) return;

    // Internal placement hold only — not stored as a field on DeviceBudget (doctrine note above).
    // #405: computed from the shared projection view so all replicas subtract the same holds.
    const heldBytes = this.replicatedHolds.get(workerId)?.get(deviceIndex) ?? 0;
    device.availableBytes = Math.max(0, device.totalBytes - device.usedBytes - heldBytes);
  }
}
