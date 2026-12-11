# Implementation Blueprint — #420 Rebalancing policy (pure logic)

Worktree: `/home/user/school-of-sardeenz/.claude/worktrees/issue-420` (base `d38c6a2`, contains #415–#419 and ADR-045).
All paths below are relative to that worktree. Scope: control plane only. **Route-free, tick-free, I/O-free.**

Authority order: decisions.md > ADR-045 > issue #420. Resolutions this blueprint makes (none conflict with the ADR):

- R1 (decision 3): exclusions arrive as `excludedModels` (model-wide: durable MoveOperation, APPLIED cooldown) **plus** `excludedTargets: Map<modelName, Set<deviceKey>>` (FAILED (model,target) cooldown) **plus** an `isBusy(modelName)` callback (decision 4).
- R2 (decision 2): footprint = new `runnerScopeBytesOnDevice` helper in `memory-budget.ts` (runner-scope rows only; device/unknown rows never used, **including** the sole-resident promotion that `sumInstanceMeasurementsByInstance` performs).
- R3 (decision 6): the detector is stateful **only** in debounce counters. Open episodes are an _input_ every tick (the ledger, #421, is their owner). Seeding after failover is therefore simply passing the ledger's open episodes; `since` is preserved because the detector never rewrites it. Devices without an open episode re-earn debounce because counters start empty. Dismissal suppression stays in #421's ledger (the detector has no notion of it).
- R4: an open episode whose device drops below 2 group members is closed with reason `ineligible` (ADR-045 D1: a signal is acted on only with ≥ 2 members; keeping it open would block the device as a target and spam no-target forever). Not in the issue text — reported here, not a contract change (close reasons are internal; the event only carries `episode-closed`).
- R5: `.env.example`, `deployment/**`, `docs/usage/*`, component `AGENTS.md` are **#423's** (plan.md wave 5; #417 set the same precedent — neither `SARDEENZ_POOL_PRESSURE_*` nor `SARDEENZ_REBALANCE_DEFAULT_MODE` is in `.env.example`). #420 touches only CHANGELOG among docs.
- R6: `DEFAULT_REBALANCE_THRESHOLDS` in `routes/rebalancing.ts` stays (decision 11; #421 switches GET to config).

---

## 1. File-by-file change list

### 1.1 MODIFY `control-plane/src/config.ts`

**Interface `Config`** — in the existing rebalance block (lines 43–47), after `rebalanceDefaultMode`, add (and change the block comment's "#420/#421 add the policy thresholds…" to "#420 adds the policy thresholds below; #421 adds cooldowns and breaker"):

```ts
/** `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`: device-memory move threshold, integer 1–100 (default 80). */
readonly rebalanceMemoryThresholdPercent: number;
/** `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT`: integer 1–100, < memory threshold (default 70). */
readonly rebalanceMemoryReleaseTargetPercent: number;
/** `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`: kvcached-pool move threshold, integer 1–100 (default 80);
 *  below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT while the pool-pressure stop is enabled. */
readonly rebalancePoolThresholdPercent: number;
/** `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT`: integer 1–100, < pool threshold (default 70). */
readonly rebalancePoolReleaseTargetPercent: number;
/** `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`: consecutive triggering leader ticks that open an episode, 1–60 (default 3). */
readonly rebalanceDebounceTicks: number;
/** `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`: minimum ACTIVE age of a move candidate, integer ≥ 0 (default 300). */
readonly rebalanceMinActiveSecs: number;
/** `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`: dev only — lets a non-NVML (simulated/unknown) report
 *  count as observable. Default false; never set in deployment/**. */
readonly rebalanceAllowSimulatedTelemetry: boolean;
```

**New private helper** (place directly after `poolPressureDebounceTicksEnv`, ~line 278; do NOT refactor the existing readers):

```ts
/**
 * ADR-045 (#420) policy knobs: strict integer syntax (parseInt would truncate '0.5'), bounded domain,
 * fail loudly at boot — the posture of the SARDEENZ_POOL_PRESSURE_* readers above.
 */
function boundedIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
  domain: string,
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
    throw new Error(`Environment variable ${name} must be ${domain}, got: ${raw}`);
  }
  return parsed;
}
```

Domains (exact strings, tests assert them):

| Var                                                | fallback | min | max                       | `domain`                                   |
| -------------------------------------------------- | -------- | --- | ------------------------- | ------------------------------------------ |
| `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`      | 80       | 1   | 100                       | `an integer percent between 1 and 100`     |
| `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT` | 70       | 1   | 100                       | same                                       |
| `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`        | 80       | 1   | 100                       | same                                       |
| `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT`   | 70       | 1   | 100                       | same                                       |
| `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`                | 3        | 1   | 60                        | `an integer between 1 and 60`              |
| `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`               | 300      | 0   | `Number.MAX_SAFE_INTEGER` | `a non-negative integer number of seconds` |

`SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` → existing `boolEnv(name, false)`.

**`loadConfig()`** — after the existing pool-pressure cross-check (lines 432–438), resolve all values to defaults first, then three cross-checks (all after defaulting, same reason as the #277 comment):

```ts
// ADR-045 (#420): resolve to defaults BEFORE cross-checking (a lone THRESHOLD=65 must meet the default target 70).
const poolPressureEnabled = boolEnv('SARDEENZ_POOL_PRESSURE_ENABLED', false);
const rebalanceMemoryThresholdPercent = boundedIntEnv(...);
const rebalanceMemoryReleaseTargetPercent = boundedIntEnv(...);
const rebalancePoolThresholdPercent = boundedIntEnv(...);
const rebalancePoolReleaseTargetPercent = boundedIntEnv(...);
if (rebalanceMemoryReleaseTargetPercent >= rebalanceMemoryThresholdPercent) throw new Error(
  `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT (${r}) must be below SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT (${t})`);
if (rebalancePoolReleaseTargetPercent >= rebalancePoolThresholdPercent) throw new Error(
  `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT (${r}) must be below SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT (${t})`);
// A move must get its chance before ADR-029's drain-free stop fires (ADR-045 D2/D6).
if (poolPressureEnabled && rebalancePoolThresholdPercent >= poolPressureThresholdPercent) throw new Error(
  `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT (${p}) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (${s}) while SARDEENZ_POOL_PRESSURE_ENABLED is on`);
```

In the returned object: replace `poolPressureEnabled: boolEnv('SARDEENZ_POOL_PRESSURE_ENABLED', false),` with `poolPressureEnabled,` (keep its comment), and after `rebalanceDefaultMode` add the seven fields (`rebalanceDebounceTicks`, `rebalanceMinActiveSecs` via `boundedIntEnv` inline or locals; `rebalanceAllowSimulatedTelemetry: boolEnv('SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY', false)` with a `// dev only — never in deployment/**` comment).

### 1.2 MODIFY the seven `Config` literals (typecheck; add the same seven fields after `rebalanceDefaultMode: RebalancingMode.off,`)

```ts
rebalanceMemoryThresholdPercent: 80,
rebalanceMemoryReleaseTargetPercent: 70,
rebalancePoolThresholdPercent: 80,
rebalancePoolReleaseTargetPercent: 70,
rebalanceDebounceTicks: 3,
rebalanceMinActiveSecs: 300,
rebalanceAllowSimulatedTelemetry: false,
```

Files (line = existing `rebalanceDefaultMode` line): `src/__tests__/audit-log.test.ts:41`, `server.test.ts:30`, `admin-listener.test.ts:32`, `auth-hook.test.ts:30`, `wake-request-id.test.ts:42`, `tls-listener.test.ts:43`, `src/__tests__/integration/helpers/harness.ts:501`. No other change in them.

### 1.3 MODIFY `control-plane/src/services/memory-budget.ts` (decision 2)

Add directly after `sumInstanceMeasurementsByInstance` (ends line 358), before `isMeasured`:

```ts
/**
 * Runner-scope measured bytes of ONE instance on ONE device (ADR-045 D3, M29 decision 2): the sum of
 * that instance's `attribution: 'runner'` rows with measuredUsedBytes > 0 for `deviceIndex`.
 * `undefined` when there is no such row. Device- and unknown-scope rows are never used — not even the
 * sole-resident promotion `sumInstanceMeasurementsByInstance` applies — because a whole-device
 * observation is not a footprint (ADR-027 double-count trap). Input must be one worker's report.
 */
export function runnerScopeBytesOnDevice(
  measurements: readonly InstanceMeasurement[] | undefined,
  instanceId: string,
  deviceIndex: number,
): number | undefined;
```

Implementation: loop; match `instanceId`, `deviceIndex`, `attribution === 'runner'`, `measuredUsedBytes > 0`; accumulate; return `found ? sum : undefined`. No other change to the file.

### 1.4 MODIFY `control-plane/src/services/placement.ts` — optional device filter

Add after `PlacementResult` (line 32):

```ts
/** Optional, per-call narrowing of the devices `place` may consider (ADR-045 D4: the balancer adds
 *  target rules on top of the pipeline's own filters). A rejected device is treated exactly like one
 *  that fails the capacity predicate. Absent ⇒ behaviour unchanged. */
export interface PlacementOptions {
  deviceFilter?: (workerId: string, device: DeviceBudget) => boolean;
}
```

- `place(request, workers, budgets, context?, options?: PlacementOptions)` (line 113) — pass `options` to `filterByCapacity` (line 130).
- `filterByCapacity(request, candidates, budgets, context?, options?: PlacementOptions)` (line 260): in the `eligibleDevices` predicate (line 272) add `&& (options?.deviceFilter?.(worker.workerId, d) ?? true)`. Nothing else: `selectedDevices` in `place` derives from `selected.devices`, which is already filtered.
- `placeFixed` and `eligibleWorkerIds`: unchanged (non-goal).

### 1.5 CREATE `control-plane/src/services/rebalance-policy.ts`

Imports (only these; **no** Redis/pg/Fastify/clients/repositories at runtime):

```ts
import {
  ModelLifecycleState,
  RebalanceSignal,
  RebalancingStatusPolicy,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import type { Config } from '../config.js';
import { isMeasured, runnerScopeBytesOnDevice } from './memory-budget.js';
import type { DeviceBudget, WorkerBudget } from './memory-budget.js';
import type { InstanceState } from './model-lifecycle.js';
import type { ModelRecord } from './model-repository.js';
import { coLocationGroup, PlacementPipeline } from './placement.js';
import type { WorkerRecord } from './worker-pool.js';
```

**Exported types**

```ts
export type RebalanceTrigger = ControlPlaneComponents['schemas']['RebalanceTrigger'];
export type RebalanceTarget =
  ControlPlaneComponents['schemas']['RebalanceRecommendation']['target'];

/** Pass `config` itself (#421): every field is a boot-validated Config field. */
export type RebalancePolicyConfig = Pick<
  Config,
  | 'rebalanceMemoryThresholdPercent'
  | 'rebalanceMemoryReleaseTargetPercent'
  | 'rebalancePoolThresholdPercent'
  | 'rebalancePoolReleaseTargetPercent'
  | 'rebalanceDebounceTicks'
  | 'rebalanceMinActiveSecs'
  | 'rebalanceAllowSimulatedTelemetry'
>;

/** One open pressure episode; shape = contract PressuredDevice minus remedy/recommendationId. */
export interface PressureEpisode {
  workerId: string;
  deviceIndex: number;
  signal: RebalanceSignal;
  /** Latest used/total bytes of the episode's signal (device or pool). */
  usedBytes: number;
  totalBytes: number;
  /** ISO-8601, when the episode opened. Never rewritten by the detector. */
  since: string;
}
export type EpisodeCloseReason = 'released' | 'telemetry-lost' | 'ineligible';
export interface ClosedEpisode {
  episode: PressureEpisode;
  reason: EpisodeCloseReason;
}

export interface DetectorInput {
  budgets: WorkerBudget[];
  /** One getAllInstances() snapshot, every state (coLocationGroup filters). */
  instances: InstanceState[];
  /** deviceKey → instanceIds retaining a reservation hold there (MemoryBudgetService.getReservationHolders);
   *  same shape as CoLocationContext.holdsByDevice. Missing key = no holders. */
  holdsByDevice: ReadonlyMap<string, ReadonlySet<string>>;
  /** Episodes currently open (the ledger's, #421). After a failover this IS the seed (decision 6). */
  openEpisodes: readonly PressureEpisode[];
  now: Date;
}
export interface DetectorResult {
  opened: PressureEpisode[];
  closed: ClosedEpisode[];
  /** Still-open input episodes (figures refreshed, `since` kept) followed by `opened`. */
  open: PressureEpisode[];
}

export interface PolicySnapshot {
  workers: WorkerRecord[];
  budgets: Map<string, WorkerBudget>; // workerId → budget (PlacementPipeline's shape)
  instances: InstanceState[]; // lastInferenceAt enriched by the caller (as reconciliation.ts:619–627 does)
  holdsByDevice: ReadonlyMap<string, ReadonlySet<string>>;
  models: ReadonlyMap<string, ModelRecord>; // name → record (ModelRepository.findAll)
  /** Every open episode (DetectorResult.open): their devices are never targets. */
  openEpisodes: readonly PressureEpisode[];
  /** Model-wide exclusions: durable MoveOperation, APPLIED-move cooldown (#421). */
  excludedModels: ReadonlySet<string>;
  /** Decision 3: FAILED-move (model, target) cooldown — modelName → deviceKeys never to target. */
  excludedTargets: ReadonlyMap<string, ReadonlySet<string>>;
  /** Decision 4: MoveInitiationService.isBusy (in-flight claims). Not caught here. */
  isBusy: (modelName: string) => boolean;
  now: Date;
}

export interface RebalanceDecision {
  kind: 'move';
  modelName: string;
  sourceInstanceId: string;
  footprintBytes: number;
  sufficient: boolean;
  target: RebalanceTarget;
  trigger: RebalanceTrigger;
}
export interface NoTarget {
  kind: 'no-target';
  /** `no-candidate`: nobody passed the candidate filters; `no-placeable-candidate`: candidates exist, none has a target. */
  reason: 'no-candidate' | 'no-placeable-candidate';
  candidateCount: number;
  trigger: RebalanceTrigger;
}

/** ADR-045 D2: named so later operator-selectable policies are additions. */
export interface RebalancePolicy {
  readonly name: RebalancingStatusPolicy;
  decide(episode: PressureEpisode, snapshot: PolicySnapshot): RebalanceDecision | NoTarget;
}
```

**Exported functions**

```ts
export function deviceKey(workerId: string, deviceIndex: number): string; // `${workerId}:${deviceIndex}`
/** Fresh AND (NVML-measured OR dev opt-in). isMeasured ignores staleness, so both checks are required. */
export function isObservable(
  budget: WorkerBudget | undefined,
  allowSimulatedTelemetry: boolean,
): boolean;
// !!budget && !budget.stale && (isMeasured(budget) || allowSimulatedTelemetry)
```

Private helpers (integer math, no float edge errors — `bytes ≤ ~1e12`, ×100 stays < 2^53):

- `atOrAbove(used, total, pct)` = `total > 0 && used * 100 >= pct * total`
- `atOrBelow(used, total, pct)` = `total > 0 && used * 100 <= pct * total`
- `signalFigures(device, signal)` → `{usedBytes,totalBytes} | undefined`: device-memory → `{device.usedBytes, device.totalBytes}` when `totalBytes > 0`; kv-pool → `device.kvCache` figures when present and `kvCache.totalBytes > 0` (absent means absent, not zero).
- `lruCompare(a, b)` on `lastInferenceAt`: both null → 0; null first; else `localeCompare` (copy of `LruEvictionStrategy`, eviction.ts:22–27).

**`class PressureDetector`** (model: `evaluatePoolPressure`, reconciliation.ts:518–589)

```ts
constructor(private readonly config: RebalancePolicyConfig)
private readonly ticks = new Map<string, number>();  // deviceKey → consecutive triggering ticks
evaluate(input: DetectorInput): DetectorResult
/** Drop every counter (#421 calls it on leadership loss/gain). Open episodes are not state here. */
reset(): void
```

`evaluate` algorithm:

1. `budgetByWorker = new Map(input.budgets.map(b => [b.workerId, b]))`. `openByKey`: first episode per deviceKey from `input.openEpisodes` (duplicates ignored).
2. `eligible(workerId, idx)` = `coLocationGroup(workerId, idx, input.instances, input.holdsByDevice.get(key)).length >= 2`.
3. **Open episodes** (input order): budget = `budgetByWorker.get(ep.workerId)`, device = its `devices.find(idx)`.
   - `!isObservable(budget, allow)` or device absent → close `telemetry-lost`.
   - else `!eligible` → close `ineligible` (R4).
   - else `fig = signalFigures(device, ep.signal)`; undefined → close `telemetry-lost`.
   - else `atOrBelow(fig, releaseTarget(ep.signal))` → close `released` (with refreshed figures in the closed episode).
   - else stays open: push `{...ep, usedBytes: fig.used, totalBytes: fig.total}` (since unchanged) to `open`.
   - In every branch `ticks.delete(key)`; a device with an input open episode never counts toward debounce on this tick (closing re-earns debounce from the next tick).
4. **Sweep** every budget/device not handled in 3: `observed.add(key)` only for observable budgets; unobservable budget → delete keys of all its devices, continue. Ineligible device → `ticks.delete(key)`, continue. Compute `mem = signalFigures(d, device-memory)` triggering = `atOrAbove(mem, memThreshold)`; `pool` similarly with pool threshold. `triggering = memTrig || poolTrig`. Not triggering → delete key. Triggering → `n = (ticks.get(key) ?? 0) + 1`; if `n >= debounceTicks`: open episode `{signal: memTrig ? device-memory : kv-pool, figures of that signal, since: now.toISOString()}`, push to `opened`, `ticks.delete(key)`; else `ticks.set(key, n)`.
5. Prune: delete every `ticks` key not in `observed`.
6. Return `{ opened, closed, open: [...stillOpen, ...opened] }`.

Thresholds by signal: device-memory → `rebalanceMemoryThresholdPercent` / `rebalanceMemoryReleaseTargetPercent`; kv-pool → `rebalancePool*`.

**`class PressureReliefPolicy implements RebalancePolicy`**

```ts
readonly name = RebalancingStatusPolicy.pressure_relief;
constructor(private readonly config: RebalancePolicyConfig,
            private readonly placement: PlacementPipeline = new PlacementPipeline())
decide(episode: PressureEpisode, snapshot: PolicySnapshot): RebalanceDecision | NoTarget
```

#421 passes the shared `placement` instance from `index.ts:115` (default `MostAvailableCapacityStrategy`; its headroom option is inert without a context).

`trigger` (both outcomes) = `{ signal, workerId, deviceIndex, usedBytes, totalBytes }` from the episode + `thresholdPercent`/`releaseTargetPercent` of the episode's signal.

Candidates — `group = coLocationGroup(ep.workerId, ep.deviceIndex, snapshot.instances, snapshot.holdsByDevice.get(key))`; `budget = snapshot.budgets.get(ep.workerId)`; `sourceWorker = snapshot.workers.find(id)`. Keep member `m` iff all:

1. `m.state === ModelLifecycleState.ACTIVE` (sleeping members counted by the detector, never candidates);
2. `model = snapshot.models.get(m.modelName)` exists and `model.allowAutoMove === true` (`pinned` ignored — pinned models ARE candidates);
3. `model.requiredMemory !== null && model.requiredMemory > 0` (the move path refuses otherwise, models.ts:580);
4. `!snapshot.excludedModels.has(name) && !snapshot.isBusy(name)` — evaluate `excludedModels` first so `isBusy` is called only for otherwise-eligible models;
5. ACTIVE age: `t = Date.parse(m.stateChangedAt)`; `Number.isFinite(t) && now - t >= minActiveSecs * 1000` (unparseable → skip, fail closed);
6. `footprint = runnerScopeBytesOnDevice(budget?.instanceMeasurements, m.instanceId, ep.deviceIndex)` is defined (never estimated from `requiredMemory`);
7. kv-pool episodes only: `sourceWorker?.capabilities.find(c => c.runnerType === model.runnerType)?.kvCacheElasticSharing === true` (same lookup as `guardedHeadroom`, placement.ts:368–370).

Zero survivors → `{kind:'no-target', reason:'no-candidate', candidateCount: 0, trigger}`.

Ordering (deterministic final tie-break: `instanceId` ascending):

- **device-memory**: `excess = ep.usedBytes − Math.floor(ep.totalBytes * memRelease / 100)`; `sufficient = footprint >= excess`. If any sufficient: `smallest = min footprint of sufficient`; tie group = sufficient with `footprint * 10 <= smallest * 11` sorted by `lruCompare`, then footprint asc; then remaining sufficient by footprint asc, then LRU; then insufficient by footprint **desc**, then LRU. If none sufficient: all by footprint desc, then LRU.
- **kv-pool**: `lruCompare`, then footprint asc; `sufficient = false` for all.

Walk the ordered list; first candidate with a target wins → `RebalanceDecision`. None → `{kind:'no-target', reason:'no-placeable-candidate', candidateCount, trigger}`.

Target for a candidate (`m`, `model`, `footprint`):

```ts
const openKeys = new Set(snapshot.openEpisodes.map((e) => deviceKey(e.workerId, e.deviceIndex)));
const excluded = snapshot.excludedTargets.get(model.name);
const deviceFilter = (workerId: string, d: DeviceBudget): boolean => {
  const key = deviceKey(workerId, d.deviceIndex);
  if (workerId === m.workerId && (m.deviceIndices ?? []).includes(d.deviceIndex)) return false; // source devices
  if (!isObservable(snapshot.budgets.get(workerId), allow)) return false; // fresh, real telemetry
  if (openKeys.has(key) || key === deviceKey(ep.workerId, ep.deviceIndex)) return false; // pressured devices
  if (excluded?.has(key)) return false; // decision 3
  return d.totalBytes > 0 && (d.usedBytes + footprint) * 100 <= memRelease * d.totalBytes; // projection, per device
};
const result = this.placement.place(
  {
    modelName: model.name,
    runnerType: model.runnerType,
    requiredMemory: model.requiredMemory,
    deviceType: model.deviceType ?? undefined,
    tensorParallel: model.tensorParallel,
  },
  snapshot.workers,
  snapshot.budgets,
  undefined,
  { deviceFilter },
);
```

No `allowCoLocation`, no `CoLocationContext` (plain byte-fit; never elastic headroom). The projection always uses the **memory** release target, also on kv-pool episodes (ADR-045 D4). For TP the same per-device check applies, with `footprint` = the candidate's per-device share measured on the episode device. `target = { workerId: result.workerId, deviceIndices: result.devices.map(d => d.deviceIndex) }`.

Module JSDoc must state: pure (all inputs are arguments), single derivations imported (`coLocationGroup`, `PlacementPipeline`, `isMeasured`, `runnerScopeBytesOnDevice`), never stops/sleeps/evicts (ADR-045 D6 trap), `PlacementPipeline.place` observes the `placementDuration` histogram (in-process metric, not I/O).

### 1.6 MODIFY `CHANGELOG.md` — `[Unreleased]` → `### Added`, new top bullet

```
- **Rebalancing policy: pressure detection and move selection (M29, #420).** New pure module
  `control-plane/src/services/rebalance-policy.ts` (ADR-045 Decisions 1–4): `PressureDetector`
  opens a device episode after `SARDEENZ_REBALANCE_DEBOUNCE_TICKS` consecutive ticks at or above
  the device-memory or kvcached-pool threshold on a fresh, NVML-measured device shared by at least
  two instances, and closes it at the release target, on lost telemetry, or when the device no
  longer has two tenants; `PressureReliefPolicy` picks the smallest sufficient candidate (ties within
  10% → least recently used), sized by its runner-scope measured bytes only, and its target through
  `PlacementPipeline` by plain byte-fit plus a new optional device filter (source devices, pressured
  devices, non-measured or stale workers, and devices that would exceed the release target are
  excluded). New boot-validated variables: `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT` (80),
  `_MEMORY_RELEASE_TARGET_PERCENT` (70), `_POOL_THRESHOLD_PERCENT` (80, below
  `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT` when the pool-pressure stop is enabled),
  `_POOL_RELEASE_TARGET_PERCENT` (70), `_DEBOUNCE_TICKS` (3), `_MIN_ACTIVE_SECS` (300) and the dev-only
  `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` (false). Nothing calls it yet (#421).
```

---

## 2. Exemplar anchors

| New thing                                  | Copy the shape of                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `boundedIntEnv` + cross-checks             | `config.ts:227–237` (`poolPressureThresholdPercentEnv`), `config.ts:432–438`                                                        |
| Config test cases                          | `src/__tests__/config.test.ts:190–260` (#277 block)                                                                                 |
| `runnerScopeBytesOnDevice`                 | `memory-budget.ts:322–358` (`sumInstanceMeasurementsByInstance`)                                                                    |
| its tests                                  | `memory-budget.test.ts:1671–1685` (`m(...)` row builder)                                                                            |
| `PressureDetector` counters/prune/stale    | `reconciliation.ts:164`, `518–589`                                                                                                  |
| LRU comparator                             | `eviction.ts:22–27`                                                                                                                 |
| elastic capability lookup                  | `placement.ts:368–370`                                                                                                              |
| test builders (`makeWorker`, `makeBudget`) | `placement.test.ts:16–67` (extend `makeBudget` with `measurementSource` default `'nvml'`, optional `stale`, `instanceMeasurements`) |
| deviceFilter tests                         | `placement.test.ts:70–100`                                                                                                          |

---

## 3. Contracts and principles

- **ADR-005:** no spec change. Reuses generated `RebalanceSignal`, `RebalancingStatusPolicy`, `RebalanceTrigger`, `RebalanceRecommendation['target']` from `@sardeenz/types` (no duplicated definitions). No codegen; no Rust mirror (proxy/src/generated has none of these types; nothing to verify-change).
- **Control plane owns VRAM/lifecycle; proxy stateless:** untouched.
- **Measured-only VRAM (#163) / ADR-027:** footprint is runner-scope measurement only; `requiredMemory` is a placement input only (passed to `place`), never a footprint.
- **ADR-045 traps:** `coLocationGroup` and `PlacementPipeline` are imported, never re-derived; no stop/sleep/evict anywhere.
- **Freshness:** `isMeasured` ignores staleness → `isObservable` requires `!stale` too.
- **Configurable values (all boot env, §1.1):** both thresholds, both release targets, debounce, min-active, simulated-telemetry flag. The 10% tie band is an ADR constant (not configurable).

---

## 4. Test plan

Run under `control-plane/src/**/__tests__/` (vitest). New file `control-plane/src/services/__tests__/rebalance-policy.test.ts`; table-driven (`it.each`) where the issue lists variants. Fixed `NOW = new Date('2026-12-11T12:00:00Z')`; instances default `stateChangedAt` = NOW − 3600 s, `state` ACTIVE. Budgets default `measurementSource: 'nvml'`, `stale: false`. Config fixture = §1.2 values (`rebalanceMinActiveSecs: 300`, debounce 3).

**`describe('PressureDetector')`**

- `threshold edge: exactly 80% triggers` (used 80, total 100, debounce 1 → opened); `79.99…% does not` (used 7999, total 10000).
- `debounce: opens on the Nth consecutive tick, not before` (3 ticks).
- `debounce reset: a non-triggering tick resets the counter` (T,T,F,T,T → no open; third T after → open).
- `hysteresis band: an open episode at 75% stays open with refreshed figures and the same since`.
- `closes released at exactly the release target (70%)`.
- `stale budget: never opens, resets its counter` (T,T,stale,T,T → none).
- `simulated source: unobservable without the dev flag` / `observable with rebalanceAllowSimulatedTelemetry` / `absent source: unobservable without the flag`.
- `solo-tenant device never opens` (one member).
- `sleeping member counts toward the group` (ACTIVE + SLEEPING → opens).
- `ERROR member with a hold counts; without a hold it does not` (holdsByDevice).
- `pool-only trigger opens a kv-pool episode` (device 50%, pool 85%).
- `kvCache absent never triggers the pool signal`; `kvCache.totalBytes 0 is absent`.
- `both signals: device-memory wins`.
- `device disappearing prunes its counter` (T,T, device gone, back T → needs 3 more).
- `telemetry lost on an open episode closes it (stale / simulated / worker gone / device gone)` (it.each).
- `kv-pool episode whose pool block disappears closes telemetry-lost`.
- `open episode on a device that drops to one tenant closes ineligible`.
- `seeding (decision 6): supplied open episodes are kept with their since; other devices re-earn debounce` (fresh detector, one open + one triggering device → first stays, second needs N ticks).
- `a device with an open episode never accumulates ticks; after close it re-earns debounce`.
- `reset() clears counters`.

**`describe('PressureReliefPolicy')`** (device 0 of `w1`, 100 GiB, used 90 → excess 20 GiB unless stated; targets on `w2`/`w3`)

- `smallest sufficient: picks 25 over 40 and 60 when excess is 20` (sufficient true).
- `10% tie broken by LRU, a never-used model first` (26 vs 25 → never-used 26 wins; 28 vs 25 → 25 wins).
- `no sufficient candidate → largest placeable` (10, 15, excess 20 → 15, sufficient false).
- `allowAutoMove false skipped`; `pinned model included`.
- `device-scope / unknown-scope measurement skipped` (only device-scope row → no-candidate).
- `sole-resident device-scope promotion is NOT used as a footprint` (runnerScopeBytesOnDevice semantics).
- `excludedModels / isBusy / below min-active age / SLEEPING / null requiredMemory → skipped` (it.each).
- `isBusy is not called for an already excluded model` (vi.fn).
- `excludedTargets: the failed (model,target) device is avoided, another target chosen; other models may still use it`.
- `first candidate without target falls through to the second` (smallest needs a big target none has).
- `nobody placeable → NoTarget no-placeable-candidate with candidateCount`; `no candidate → NoTarget no-candidate`.
- `target excludes source devices` (only free device is the source worker's own episode device → other device on w1 chosen or none).
- `target excludes pressured devices` (openEpisodes on w2:0).
- `target excludes stale and simulated workers` (+ `simulated allowed with the dev flag`).
- `target excludes a device that would exceed the release target` (used 60 + footprint 15 > 70 of 100).
- `most free memory wins` (w2 vs w3, both pass → larger availableBytes).
- `tensor-parallel candidate: per-device share projected on each target device` (TP2 source on w1:[0,1], target w2 with two devices, one would exceed → w3).
- `mixed fleet: vLLM/kvcached and MLServer models on one device, device-memory episode considers both`.
- `kv-pool episode restricted to elastic runners, LRU first then smallest, sufficient false`.
- `never uses elastic headroom` (target that fits only with kvCache headroom → not chosen).
- `trigger carries the episode signal figures and that signal's threshold/release`.
- `name is pressure-relief`.

**`placement.test.ts`** new `describe('PlacementPipeline deviceFilter (#420)')`: `filter rejects the best device → next worker`; `filter rejecting all → null`; `filter receives (workerId, device)`; `absent filter = unchanged` (one assertion).

**`memory-budget.test.ts`** new `describe('runnerScopeBytesOnDevice (#420, decision 2)')` (put before `isMeasured (#419)`, line 2918): sums runner rows of the instance on the device; ignores other devices/instances; ignores device and unknown rows (also when sole resident); ignores 0-byte rows; undefined input / no row → undefined.

**`config.test.ts`**: add the seven env names to `envKeys`; cases: defaults 80/70/80/70/3/300/false; reads all from env; `it.each(['0','101','0.5','fifty',''])` for each percent var (4 vars × message); debounce `['0','61','-1']`; min-active `['-1','0.5','x']` rejected and `'0'` accepted; release ≥ threshold for memory and for pool (equal and above); lone THRESHOLD=65 vs default target 70 rejected; pool cross-check: `POOL_PRESSURE_ENABLED=true` + pool-pressure threshold 80 + rebalance pool 80 → throws; same values with pool pressure disabled → boots; enabled with 90 vs 80 → boots; allow-simulated `true` → true.
**Modify existing** `reads the pool-pressure knobs from env (#277)` (line 198): it sets enabled + threshold 80, which now collides with the default rebalance pool threshold 80 — add `process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '70'` and `..._POOL_RELEASE_TARGET_PERCENT = '60'` (assertions unchanged).

No integration test (pure logic; #421 owns the tick).

---

## 5. Non-goals (must NOT change)

- `reconciliation.ts`, `index.ts` (no wiring), `routes/**` incl. `routes/rebalancing.ts` and `DEFAULT_REBALANCE_THRESHOLDS` (decision 11), `move-initiation.ts`, `routes/models.ts`, `eviction.ts`.
- `PlacementPipeline.placeFixed`, `eligibleWorkerIds`, `MostAvailableCapacityStrategy`, `coLocationGroup`, `sumInstanceMeasurementsByInstance`, `isMeasured` — behaviour unchanged.
- Existing `SARDEENZ_POOL_PRESSURE_*` readers and the pool-pressure evaluator.
- `packages/contracts/**`, `packages/types/**`, `proxy/**`, `dashboard/**` (#422 is in another worktree), `deployment/**`, `.env.example`, `docs/**`, `AGENTS.md` files (#423), migrations (none).
- No ledger, cooldown/breaker vars, metrics, events, notifications, Redis keys (#421).

---

## 6. Self-check (heavy commands under the shared CPU lock)

Every heavy command: `flock -w 1800 -v /workspace/logs/cpu.lock nice -n 15 <command>` (absolute path; a worktree has no shared `logs/`).

| Command (from worktree root)                                                                                                                                                          | Covers                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `cd control-plane && npx vitest run src/services/__tests__/rebalance-policy.test.ts`                                                                                                  | every detector/policy rule has a named test                                |
| `cd control-plane && npx vitest run src/services/__tests__/placement.test.ts src/services/__tests__/memory-budget.test.ts src/__tests__/config.test.ts`                               | device filter, helper, boot validation + both cross-checks                 |
| `grep -nE "from '(ioredis\|pg\|fastify)\|clients/\|repository\.js'" control-plane/src/services/rebalance-policy.ts` → only `import type { ModelRecord } from './model-repository.js'` | "no Redis/Postgres/Fastify/client import"                                  |
| `grep -n "coLocationGroup\|PlacementPipeline\|runnerScopeBytesOnDevice\|isMeasured" control-plane/src/services/rebalance-policy.ts`                                                   | imported, not re-implemented                                               |
| `make typecheck`                                                                                                                                                                      | seven Config literals updated; `place` signature                           |
| `make lint`                                                                                                                                                                           | ESLint/prettier (+ spec lint, unchanged)                                   |
| `make test`                                                                                                                                                                           | full suite green (existing placement/reconciliation/move suites untouched) |
| `git diff --stat` shows only §1 files                                                                                                                                                 | non-goals respected; CHANGELOG updated                                     |
