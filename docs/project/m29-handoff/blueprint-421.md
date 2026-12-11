# Implementation Blueprint — #421 Rebalancer: ledger, tick step, advisory/automatic execution, apply/dismiss, breaker

Worktree: `/home/user/school-of-sardeenz/.claude/worktrees/issue-421` (branch `feat/421-rebalancer`, base `5cab1d7`).
All paths below are relative to that worktree unless absolute.

Authority order: decisions.md (1–14, O1, O2, overnight rules) > ADR-045 (amended) > issue-421.md. No
choice below contradicts an Accepted ADR, weakens security posture, or breaks a published contract.

## O-candidates (orchestrator: record these as O<n>)

- **O-candidate A (ledger CAS):** "Compare-and-set against the stored record" works in two layers.
  (1) In the leader process, every ledger mutation runs under one async lock: the tick step and the
  apply and dismiss routes. Each mutation reads, checks status, and writes inside that lock, so a
  route and the tick cannot both win. (2) The shared value carries an integer `rev`. Each write is a
  Lua compare-and-set (`SET` only if the stored `rev` equals the last `rev` this process loaded or
  wrote), which fences any other writer, such as a stale leader. A `rev` mismatch discards the
  mutation and invalidates the local copy, so the next use reloads. The route then answers `500
INTERNAL_ERROR`, or `503 NOT_LEADER` if the live verdict is now follower. An absent key is
  writable: after a Redis loss the leader's local copy is rewritten.
- **O-candidate B (persist failure):** A Redis error (not a `rev` mismatch) while persisting keeps the
  committed local copy authoritative, marks it `dirty` and logs a warning. The next mutation or tick
  re-persists it. Routes still answer success (the move was started). This is the posture of
  weights-placement `persistOrWarn`.
- **O-candidate C (no TTL):** The ledger value has no TTL. It is size-bounded, and its state must
  survive idle periods: DISMISSED suppression, APPLYING, cooldown and breaker evidence.
- **O-candidate D (retention):** The stored value keeps:
  - every non-terminal record;
  - the 50 newest terminal records (by `updatedAt`);
  - every `APPLIED`/`FAILED` record whose `updatedAt` is younger than
    `max(modelCooldown, failureCooldown, breakerWindow)`;
  - the `breakerThreshold` newest `APPLIED`/`FAILED` records with `initiatedBy: system:rebalancer`.

  So EXPIRED churn can never evict cooldown or breaker evidence. GET serves exactly the contract
  view: non-terminal records plus the 50 newest terminal ones, sorted newest first by `createdAt`.
  Retention trimming runs only on a commit whose callback changed something, so mode `off` never
  writes in steady state.

- **O-candidate E (record↔episode link):** A record belongs to the episode on its device key,
  `trigger.workerId:trigger.deviceIndex`. Step 3 is generalised: after the detector runs, every
  `PROPOSED`/`DISMISSED` record whose device has no open episode becomes `EXPIRED`. This covers
  closed episodes and orphans left after a failover. Mode `off` drops the episodes, so it also
  EXPIREs `DISMISSED` records (the step-3 rule; the contract's EXPIRED text includes "the mode turned
  off").
- **O-candidate F:** In step 4, the fresh decision computed for an episode is reused by step 5 in the
  same tick. A record expired in step 4 is re-proposed in the same pass, not a tick later.
- **O-candidate G (standing proposals in automatic mode, "5b"):** A `PROPOSED` record on an open
  episode is executed by the tick when all of these hold: mode is `automatic`, the breaker is closed,
  no record is `APPLYING`, and it survived step 4. Its `mode` field keeps the creation mode;
  `initiatedBy` becomes `system:rebalancer`. This is the "advisory→automatic executes the standing
  proposal next tick" behaviour.
- **O-candidate H:** A model that already has a `PROPOSED`/`APPLYING` record for another device is
  excluded from every other episode's decision.
- **O-candidate I (failure reason):** `MoveOrchestrationService` gains an additive
  `addFinishListener(listener)`, called once per successful `finish()` after the operation is
  removed. The rebalancer caches the `failureMessage` of failed moves by `replacementInstanceId`,
  bounded to 64 entries and leader-local. When it settles a record `FAILED`, it takes the first
  available of:
  1. the cached message;
  2. the replacement instance's `errorMessage`;
  3. `'move did not complete'`.

  The result is capped at 512 characters.

- **O-candidate J (apply actor):** The apply route calls `MoveInitiationService.start` **without**
  `actor`, because `MoveStartInput.actor` is for HTTP-less callers and `startMove` throws on a
  non-`system:` actor (`routes/models.ts:1962-1969`). The request's own hook audit line (action
  `applyRebalanceRecommendation`, `target.recommendationId`) audits the human. The record's
  `initiatedBy` is `assertedActor(request)`, and `requestId` is `request.id`. Automatic starts pass
  `actor: REBALANCER_ACTOR` and `requestId: <recommendation id>`.
- **O-candidate K:** The metric outcome `proposed` is counted once for every record created,
  including automatic ones started in the same tick.
- **O-candidate L:** The tick emits at most one `REBALANCE_STATE_CHANGED` per reason. Its `data`
  carries the first affected device or record. The apply and dismiss routes each emit one
  `recommendation-updated`.
- **O-candidate M:** In mode `off`, breaker open and close transitions update the gauge and internal
  state but emit no notification or cluster event (decision 5: zero steady-state writes).
- **O-candidate N (config bounds):** `MODEL_COOLDOWN_SECS` and `FAILURE_COOLDOWN_SECS` are integers
  0–86400, where 0 disables the cooldown. `BREAKER_THRESHOLD` is an integer 1–100.
  `BREAKER_WINDOW_SECS` is an integer 1–86400.
- **O-candidate O (audit):** `recommendationId` joins the audit `TARGET_KEYS`. The `deployment`
  param source also records `allowAutoMove` when it is a boolean (followups: "consider auditing flag
  changes"). `pinned` and the other flags stay out of scope.
- **O-candidate P:** The leader-only gauges (`rebalance_pressured_devices`, `rebalance_breaker_open`)
  are set to 0 on follower ticks and on every leadership reset.
- **O-candidate Q:** The step uses the mode the tick already read in `refreshRebalanceMode`, so there
  is one Postgres read per tick. A failed read means `off`.
- **O-candidate R (wording):** Notification texts and variants are as listed in §3.3.
- **O-candidate S:** On a just-promoted leader that has not ticked yet, apply and dismiss load the
  ledger under the lock before checking status. They do not answer `NOT_LEADER` just because the
  ledger is unloaded.
- **O-candidate T:** Step 2 recognises "the record's operation" by
  `getMoveOperation(modelName)?.replacementInstanceId === record.replacementInstanceId`. No
  `operationId` is stored, and records stay contract-shaped (no internal fields on records).
- **O-candidate U:** Stored episodes carry two internal fields, `remedy: 'pending' | 'no-target'` and
  `noTargetNotified: boolean`. GET derives the projected `remedy` from the device's non-terminal
  record first: APPLYING→`moving`, PROPOSED→`recommended`, DISMISSED→`dismissed`. Otherwise it uses
  the stored value.
- **O-candidate V:** If `MoveInitiationService.isBusy` throws (unbound), the model reads as busy,
  which yields no candidates (conservative).
- **O-candidate W:** Followups L2 lands here. `format: uuid` is added to
  `RebalanceStateChangedData.recommendationId`. This is an additive documentation tightening; the
  generated TypeScript gains only a JSDoc line.

## 0. Principles that apply (by name)

- **ADR-045 D5/D6/D7**:
  - One move implementation: `MoveInitiationService.start`.
  - At most one balancer move `APPLYING` cluster-wide for the automatic tick. A manual apply is
    allowed while a system move is APPLYING (decision 9).
  - The step **never stops, sleeps or evicts**. It must not import or call `stopModel`, `sleepWake`,
    `EvictionEngine` or `evaluatePoolPressure`.
  - The step does not add a "Model moved"/"Model move failed" notification; `finish()` already
    emits those.
- **ADR-037 leader gate**:
  - apply and dismiss: `if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();` is
    the first statement, followed by id validation before any Redis read.
  - GET: not gated.
  - Ledger writes are leader-only. `mutate()` re-checks the live `isLeader()` before running and
    again immediately before `SET`. A follower tick never calls `evaluate()`.
- **Leader-written shared store**, with the replica-safety shape of `services/weights-placement.ts`
  (#406): one Redis value, read by every replica, written only by the leader, loaded on promotion
  before the first evaluation.
- **Measured-only VRAM**: the detector and policy (#420) already use `isObservable` =
  `!stale && (isMeasured || allowSimulated)`. #421 never computes pressure itself. It feeds
  `memoryBudget.getAllBudgets()` unchanged and never fabricates figures.
- **`system:rebalancer`**: only `REBALANCER_ACTOR` from `services/move-initiation.ts:5`. It is never
  derived from a header; `assertedActor()` already strips client `system:` values.
- **Decision 3**: an `APPLIED` cooldown is model-wide. A `FAILED` cooldown covers the
  (model, target-device) pair, fed to `PolicySnapshot.excludedTargets`.
- **Decision 4**: `isBusy`, wrapped per O-candidate V.
- **Decision 5**: in `off` mode, exactly one write happens on the transition (expire plus drop
  episodes), then zero writes. Settling an in-flight `APPLYING` record is the only other write.
- **Decision 6**: the detector is fed the ledger's open episodes **oldest-first** every tick (that is
  the failover seed). `detector.reset()` runs on every leadership reset.
- **Decision 7**: Postgres down means mode `off` (`getEffectiveMode` already fails safe).
- **Decision 9**: manual apply during a system APPLYING is allowed; the automatic tick waits.
- **O2**: an escalation (kv-pool→device-memory) keeps the episode and any `DISMISSED` record.
- **#420 hand-off**:
  - Pass the shared `placement` (`index.ts:115`) into `PressureReliefPolicy`.
  - Enrich `lastInferenceAt` as in `reconciliation.ts:618-627`.
  - Build `holdsByDevice` from `getReservationHolders`, as in `routes/models.ts:302-309`.
  - Rebuild the stored episode list from `DetectorResult.open`. Do not delete by match.
  - `duplicates` are dropped and their records left untouched. A survivor may appear in `closed`.
  - Handle `escalated` by carrying the row's internal fields over from the prior row with the same
    key.
- **ADR-005 contract flow** for the one spec edit: edit spec → `make lint-specs` → `make codegen` →
  typecheck. `proxy/src/generated/` mirrors only `proxy_control_plane.rs`; nothing to mirror
  (verified).

## 1. File-by-file change list

### 1.1 `packages/contracts/specs/control-plane.yaml` (modify)

- `RebalanceStateChangedData.recommendationId` (~line 4927): add `format: uuid`
  (O-candidate W, followups L2). No other spec change.
- Then run `make lint-specs` and `npm run codegen -w @sardeenz/types`. Commit the regenerated
  `packages/types/src/generated/control-plane.ts`; the only expected diff is a `Format: uuid` JSDoc
  line. Do **not** touch `.redocly.lint-ignore.yaml` (L1 → #423).

### 1.2 `control-plane/src/config.ts` (modify)

Exemplar: `rebalanceMinActiveSecs` (interface line 59-60, parse 514-520, return 573).

Add to the `Config` interface, inside the M29 block after `rebalanceAllowSimulatedTelemetry` (line 63),
and update the block comment at 43-45 ("#421 adds cooldowns and breaker" → done):

```ts
/** `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`: after a balancer move of a model reaches APPLIED, the model is not a candidate for this long. Integer 0-86400 (default 900; 0 disables). */
readonly rebalanceModelCooldownSecs: number;
/** `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`: after a balancer move FAILED, its (model, target device) pairs are excluded for this long (decision 3). Integer 0-86400 (default 1800; 0 disables). */
readonly rebalanceFailureCooldownSecs: number;
/** `SARDEENZ_REBALANCE_BREAKER_THRESHOLD`: consecutive FAILED system-initiated moves that open the breaker. Integer 1-100 (default 3). */
readonly rebalanceBreakerThreshold: number;
/** `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS`: the breaker stays open this long after the last such failure. Integer 1-86400 (default 1800). */
readonly rebalanceBreakerWindowSecs: number;
```

In `loadConfig`, after `rebalanceMinActiveSecs` (line 520), use `boundedIntEnv` for each of the four.
The domain strings are:

- `'an integer number of seconds between 0 and 86400'` for the two cooldowns;
- `'an integer between 1 and 100'` for the threshold;
- `'an integer number of seconds between 1 and 86400'` for the window.

Add all four to the returned object after `rebalanceAllowSimulatedTelemetry`. There is no
cross-check.

**Every `Config` literal in tests must gain the four fields**. Use defaults 900/1800/3/1800 unless the
test needs otherwise:

- `src/__tests__/audit-log.test.ts`
- `src/__tests__/server.test.ts`
- `src/__tests__/admin-listener.test.ts`
- `src/__tests__/auth-hook.test.ts`
- `src/__tests__/tls-listener.test.ts`
- `src/__tests__/wake-request-id.test.ts`
- `src/__tests__/integration/helpers/harness.ts` (`HARNESS_API_CONFIG`, line ~484-530)

Find them with `grep -rln rebalanceAllowSimulatedTelemetry control-plane/src`.

`.env.example`, `deployment/**` and docs → **#423** (repo convention: #420's six vars are not in
`.env.example` either; nothing enforces it).

### 1.3 `control-plane/src/errors.ts` (modify)

- `ErrorCode` union: add `'REBALANCE_RECOMMENDATION_NOT_FOUND'` (the contract names it in the 404
  descriptions of both routes).
- Add a static method, shaped like `modelImportNotFound` at 316-325:
  ```ts
  static rebalanceRecommendationNotFound(recommendationId: string): ControlPlaneError  // 404, 'REBALANCE_RECOMMENDATION_NOT_FOUND', `Rebalance recommendation not found: ${id}`, { recommendationId }
  ```
- Add a second static method, free-form-reason 409 like `modelImportInProgress` 332-342:
  ```ts
  static recommendationNotProposed(recommendationId: string, status: string): ControlPlaneError
  // 409, 'INVALID_STATE', `Recommendation ${id} is ${status}, not PROPOSED`,
  // { recommendationId, status, reason: 'recommendation-not-proposed' }
  ```
  Use the literal `RebalanceConflictReason.recommendation_not_proposed` value. Do not route it
  through `operationInProgress`, whose `ConflictReason` type excludes it.
- Add a third static method:
  ```ts
  static rebalancingLedgerConflict(): ControlPlaneError // 500, 'INTERNAL_ERROR', 'The shared rebalancing ledger was changed by another writer; reloaded, retry'
  ```

### 1.4 `control-plane/src/utils/recommendation-id.ts` (create)

Exemplar: `utils/import-id.ts` (whole file).

```ts
const RECOMMENDATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function assertValidRecommendationId(id: string): void; // throws ControlPlaneError.invalidRequest('recommendationId must be a UUID')
```

### 1.5 `control-plane/src/health/metrics.ts` (modify)

Exemplar: `recoveryStalled`/`rebalanceMode` at 196-223. Import `RebalanceSignal` from
`@sardeenz/types` next to `RebalancingMode`.

```ts
/** Devices in an open rebalancing pressure episode (ADR-045). Leader-only in practice; 0 on followers and in mode off. */
export const rebalancePressuredDevices = new Gauge({
  name: 'sardeenz_control_plane_rebalance_pressured_devices',
  help: 'Devices in an open rebalancing pressure episode (0 on followers and in mode off)',
  registers: [registry],
});
export const REBALANCE_OUTCOMES = [
  'proposed',
  'applied',
  'failed',
  'dismissed',
  'expired',
  'no_target',
] as const;
export type RebalanceOutcome = (typeof REBALANCE_OUTCOMES)[number];
export const rebalanceRecommendationsTotal = new Counter({
  name: 'sardeenz_control_plane_rebalance_recommendations_total',
  help: 'Rebalancing recommendation outcomes by signal',
  labelNames: ['signal', 'outcome'] as const,
  registers: [registry],
});
export const rebalanceBreakerOpen = new Gauge({
  name: 'sardeenz_control_plane_rebalance_breaker_open',
  help: '1 while the rebalancing breaker pauses automatic moves, 0 otherwise',
  registers: [registry],
});
// Zero-initialise so a feature-off cluster exports stable series.
for (const signal of Object.values(RebalanceSignal))
  for (const outcome of REBALANCE_OUTCOMES)
    rebalanceRecommendationsTotal.inc({ signal, outcome }, 0);
rebalancePressuredDevices.set(0);
rebalanceBreakerOpen.set(0);
export function recordRebalanceOutcome(signal: RebalanceSignal, outcome: RebalanceOutcome): void {
  rebalanceRecommendationsTotal.inc({ signal, outcome });
}
```

### 1.6 `control-plane/src/services/move-orchestration.ts` (modify, additive only)

Implements O-candidate I.

```ts
export interface MoveFinishEvent { operation: MoveOperation; success: boolean; failureMessage?: string }
private readonly finishListeners: Array<(event: MoveFinishEvent) => void> = [];
addFinishListener(listener: (event: MoveFinishEvent) => void): void { this.finishListeners.push(listener); }
```

In `finish()` (line 464), immediately after `if (!removed) return;`, call each listener with
`{ operation, success, ...(failureMessage !== undefined ? { failureMessage } : {}) }`. Wrap each call
in `try { … } catch (err) { this.logger.warn({ err: msg }, 'Move finish listener failed'); }`.
`MoveOrchestrationLogger` has `warn`; verify. No other change, and notifications are unchanged.

### 1.7 `control-plane/src/services/rebalancing-ledger.ts` (create)

Exemplar: `services/weights-placement.ts`. Mirror these parts:

- key in the ctor: 159;
- `canWrite`: 614-619;
- serialized write chain: 643-653;
- `readShared`: 668-672;
- adoption: 690-760;
- `parseShared`/`asStatus` shape checks: 821-841.

The Lua shape follows `model-lifecycle.ts:551-587`.

```ts
import {
  RebalanceRecommendationStatus,
  RebalanceSignal,
  type ControlPlaneComponents,
} from '@sardeenz/types';
import { redisKey, type Redis } from '../clients/redis.js';
import type { Config } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import { REBALANCER_ACTOR } from './move-initiation.js';
import { deviceKey, type PressureEpisode } from './rebalance-policy.js';

export type RebalanceRecommendation = ControlPlaneComponents['schemas']['RebalanceRecommendation'];
export type PressuredDevice = ControlPlaneComponents['schemas']['PressuredDevice'];
export type RebalancingBreaker = ControlPlaneComponents['schemas']['RebalancingStatus']['breaker'];

export type RebalancingLedgerConfig = Pick<
  Config,
  | 'rebalanceModelCooldownSecs'
  | 'rebalanceFailureCooldownSecs'
  | 'rebalanceBreakerThreshold'
  | 'rebalanceBreakerWindowSecs'
>;

/** A stored open episode: PressureEpisode + internal fields (O-candidate U). */
export interface LedgerEpisode extends PressureEpisode {
  remedy: 'pending' | 'no-target';
  noTargetNotified: boolean;
}
export interface RebalancingLedgerState {
  episodes: LedgerEpisode[];
  recommendations: RebalanceRecommendation[];
}

export const MAX_TERMINAL_RECOMMENDATIONS = 50;
export const MAX_FAILURE_REASON_LENGTH = 512;
export const TERMINAL_RECOMMENDATION_STATUSES: ReadonlySet<string> = new Set([
  APPLIED,
  FAILED,
  DISMISSED,
  EXPIRED,
]);
export const LEDGER_FORMAT_VERSION = 1;
```

Stored JSON is `{ "v": 1, "rev": <int>, "episodes": LedgerEpisode[], "recommendations":
RebalanceRecommendation[] }` under `redisKey(prefix, 'rebalancing', 'state')`.

The Lua CAS script is an exported const so the integration test exercises it:

```lua
local cur = redis.call('GET', KEYS[1])
if cur then
  local ok, doc = pcall(cjson.decode, cur)
  local rev = 0
  if ok and type(doc) == 'table' and type(doc['rev']) == 'number' then rev = doc['rev'] end
  if rev ~= tonumber(ARGV[1]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
```

`class RebalancingLedger`:

- `constructor(redis: Redis, keyPrefix: string, isLeader: () => boolean, config: RebalancingLedgerConfig, logger: { warn; error })`
- `async readShared(): Promise<RebalancingLedgerState>`
  - Any replica. `GET` → `parseLedger(raw)`. Absent or malformed reads as empty; a Redis error
    propagates (GET → 500).
- `get isLoaded(): boolean`
- `invalidate(): void`
  - Sets `loaded=false` and `dirty=false`, and drops the local copy. Used on leadership reset and
    after a `rev` conflict.
- `snapshot(): RebalancingLedgerState`
  - A `structuredClone` of the committed local copy, or empty if not loaded.
- `async mutate<T>(fn: (draft: RebalancingLedgerState) => T | Promise<T>, now: Date): Promise<{ result: T; changed: boolean }>`
  1. Run under the lock (a promise chain `this.lock = run.catch(() => {})`, as in weights-placement
     643-653).
  2. `if (!this.isLeader()) throw ControlPlaneError.notLeader();`
  3. `if (!loaded) await this.load()`: `GET` → parse → `rev` (0 when absent or malformed) → set
     local copy, `persistedRev = rev`, `loaded = true`. A load failure propagates.
  4. `draft = structuredClone(local)`. `result = await fn(draft)`. If `fn` throws, the draft is
     discarded and the error rethrown.
  5. `changed = JSON.stringify(draft) !== JSON.stringify(local)`. If changed, apply
     `applyRetention(draft, now, config)` (O-candidate D).
  6. If `changed || dirty`:
     - Re-check `isLeader()`. If false, throw `notLeader()`, discarding the draft.
     - Call `eval(CAS, 1, key, String(persistedRev), JSON.stringify({ v: 1, rev: persistedRev + 1, ...draft }))`.
     - Reply `1`: commit `local = draft`, `persistedRev += 1`, `dirty = false`.
     - Reply `0`: `invalidate()`, log an error, and throw `ControlPlaneError.rebalancingLedgerConflict()`.
     - Redis error: commit `local = draft`, set `dirty = true`, and log a warning
       (O-candidate B; do not throw).
  7. Return `{ result, changed }`.

Exported pure helpers (used by `rebalancer.ts`, the routes and the tests):

- `recordDeviceKey(r: RebalanceRecommendation): string` — `deviceKey(r.trigger.workerId, r.trigger.deviceIndex)`
- `isTerminal(r): boolean`
- `deriveBreaker(records, now, config): RebalancingBreaker & { lastFailureAt?: string }`
  1. Take records with `initiatedBy === REBALANCER_ACTOR` and status APPLIED or FAILED.
  2. Sort ascending by `updatedAt` and walk from the newest. Count FAILED records until the first
     APPLIED; the count is `consecutiveFailures`.
  3. Let `last` be the newest such FAILED.
  4. `open = consecutiveFailures >= threshold && now - Date.parse(last.updatedAt) < windowSecs*1000`.
  5. `openUntil = new Date(Date.parse(last.updatedAt) + windowSecs*1000).toISOString()`, present
     only when open.

  Return `{ open, consecutiveFailures, ...(open ? { openUntil } : {}) }`, plus the internal
  `lastFailureAt` only for tests. Prefer returning the contract shape plus a separate helper if
  simpler. The GET body must be contract-only.

- `deriveCooldowns(records, now, config): { excludedModels: Set<string>; excludedTargets: Map<string, Set<string>> }`
  - An APPLIED record with `now - updatedAt < modelCooldownSecs*1000` adds its `modelName` to
    `excludedModels`.
  - A FAILED record with `now - updatedAt < failureCooldownSecs*1000` adds
    `deviceKey(target.workerId, i)` for every `i` in `target.deviceIndices` to
    `excludedTargets.get(modelName)`.
  - A cooldown of 0 disables that branch.
- `applyRetention(state, now, config): void` — O-candidate D, keeping order newest-first by
  `createdAt`.
- `listView(records): RebalanceRecommendation[]` — non-terminal records plus the 50 newest terminal
  ones by `updatedAt`, sorted descending by `createdAt` (the contract view).
- `toPressuredDevice(ep: LedgerEpisode, records): PressuredDevice`
  - Find the non-terminal record on the same device key, preferring APPLYING > PROPOSED > DISMISSED.
  - `remedy` is `moving`/`recommended`/`dismissed` from that record, else `ep.remedy`.
  - Include `recommendationId` when such a record exists.
  - Never include `noTargetNotified`.
- `parseLedger(raw: string): { rev: number; state: RebalancingLedgerState }`
  - Shape-check each row in the style of `asStatus`, dropping invalid rows.
  - An episode needs `workerId` string, integer `deviceIndex` ≥ 0, `signal` in `RebalanceSignal`,
    finite `usedBytes`/`totalBytes`, and a parseable `since`. `remedy` defaults to `'pending'` and
    `noTargetNotified` to `false`.
  - A record needs `id` string, `status` in the enum, `createdAt`/`updatedAt` strings, `mode`
    `advisory|automatic`, and a `trigger` object with string `workerId`, integer `deviceIndex` and a
    valid `signal`. It also needs string `modelName`/`sourceInstanceId`, numeric `footprintBytes`,
    boolean `sufficient`, and `target` with string `workerId` and a non-empty integer
    `deviceIndices` array.
  - Optional `initiatedBy`/`replacementInstanceId`/`failureReason` pass through.

### 1.8 `control-plane/src/services/rebalancer.ts` (create)

Exemplars:

- the tick-step shape: `reconciliation.ts:518-589` (`evaluatePoolPressure`);
- side effects after state change: weights-placement `cancel()` 263-295;
- notification calls: `routes/rebalancing.ts:265-274`;
- enrichment: `reconciliation.ts:618-627`;
- `holdsByDevice`: `routes/models.ts:302-309`.

```ts
export type RebalancerConfig = RebalancePolicyConfig & RebalancingLedgerConfig;
export interface RebalancerLogger {
  debug;
  info;
  warn;
  error;
} // (obj, msg) signatures
export interface RebalancerDeps {
  config: RebalancerConfig;
  ledger: RebalancingLedger;
  lifecycle: Pick<
    ModelLifecycleService,
    | 'getAllInstances'
    | 'getInstance'
    | 'getMoveOperation'
    | 'getAllMoveOperations'
    | 'getLastInferenceTimestamps'
  >;
  memoryBudget: Pick<MemoryBudgetService, 'getAllBudgets' | 'getReservationHolders'>;
  workerPool: Pick<WorkerPoolService, 'getAllWorkers'>;
  modelRepository: Pick<ModelRepository, 'findAll'>;
  moveInitiation: Pick<MoveInitiationService, 'start' | 'isBusy'>;
  notifications?: Pick<NotificationService, 'createNotification'>;
  clusterEvents?: ClusterEventSink;
  logger: RebalancerLogger;
  placement?: PlacementPipeline; // shared instance (index.ts:115)
  policy?: RebalancePolicy; // default new PressureReliefPolicy(config, placement)
  detector?: PressureDetector; // default new PressureDetector(config)
  now?: () => Date; // test seam, default () => new Date()
}
/** What ReconciliationService calls. */
export interface RebalancerTickStep {
  evaluate(mode: RebalancingMode): Promise<void>;
  resetForLeadershipChange(): void;
}
export class Rebalancer implements RebalancerTickStep {
  constructor(deps: RebalancerDeps);
  evaluate(mode: RebalancingMode): Promise<void>;
  resetForLeadershipChange(): void;
  applyRecommendation(
    id: string,
    actor: string,
    requestId: string,
  ): Promise<RebalanceRecommendation>;
  dismissRecommendation(id: string): Promise<RebalanceRecommendation>;
  readShared(): Promise<RebalancingLedgerState>; // delegates to ledger.readShared
  recordMoveFinish(event: MoveFinishEvent): void; // O-candidate I (bounded Map, 64, FIFO evict)
}
```

Imports allowed: `@sardeenz/types` enums, `node:crypto` `randomUUID`, the ledger, rebalance-policy
(`PressureDetector`, `PressureReliefPolicy`, `deviceKey`, types), move-initiation (`REBALANCER_ACTOR`,
types), metrics (`recordRebalanceOutcome`, the two gauges), type-only service imports, and
`errors.js`. **Forbidden**: `eviction.js`, `sleep-wake.js`, any `stopModel`/`sleepModel` call
(acceptance; checked by grep in §6).

Leader-local fields:

- `detector`, `policy`;
- `breakerOpen: boolean | undefined` (undefined = not yet derived this epoch);
- `failureMessages: Map<string, string>`.

#### 3.1 `resetForLeadershipChange()`

Call `detector.reset()`, `ledger.invalidate()`, `breakerOpen = undefined`,
`rebalancePressuredDevices.set(0)` and `rebalanceBreakerOpen.set(0)`. It never throws and does no I/O.

#### 3.2 `evaluate(mode)`

One `ledger.mutate` call per tick, so there is one write at most. Side effects are collected inside
and executed only after `mutate` resolves.

```
now = this.now()
effects: Effect[] = []           // notifications, events, metric increments, queued
reasons = new Map<RebalanceStateChangedReason, RebalanceStateChangedData>() // first per reason (O-candidate L)
{ changed } = await ledger.mutate(async (draft) => {
  // Phase A — every fallible read happens here, BEFORE any start() call.
  applying = draft.recommendations.filter(r => r.status === APPLYING)
  settleInputs = for each r in applying: [op = await lifecycle.getMoveOperation(r.modelName),
                                          replacement = r.replacementInstanceId ? await lifecycle.getInstance(r.modelName, r.replacementInstanceId) : null]
  if mode !== off:
    budgets = memoryBudget.getAllBudgets(); workers = workerPool.getAllWorkers()
    instances = await lifecycle.getAllInstances()
    ts = await lifecycle.getLastInferenceTimestamps(instances.map(s => s.modelName)); enrich (reconciliation.ts:618-627)
    holdsByDevice = build (routes/models.ts:302-309 shape)
    models = new Map((await modelRepository.findAll()).map(m => [m.name, m]))
    moveOps = await lifecycle.getAllMoveOperations()
  // Phase B — pure decisions plus guarded start() calls; must not throw after a start succeeded.
  step2Settle(draft, settleInputs, now, effects, reasons)
  if mode === off: step1Off(draft, now, effects, reasons); return
  step3Detect(...); step4Revalidate(...); step5Propose(...)   // see below
}, now)
```

After `mutate` resolves:

1. Run the queued effects: notifications (`.catch(() => {})`), metric increments, and
   `clusterEvents?.publish` for each entry of `reasons`.
2. Compute `breaker = deriveBreaker(ledger.snapshot().recommendations, now, config)`.
3. If `breakerOpen !== undefined && breaker.open !== breakerOpen && mode !== off`, emit the breaker
   notification and a `breaker-changed` event (O-candidate M).
4. Set `breakerOpen = breaker.open` and `rebalanceBreakerOpen.set(breaker.open ? 1 : 0)`.
5. Set `rebalancePressuredDevices.set(mode === off ? 0 : ledger.snapshot().episodes.length)`.

On the first `evaluate` of an epoch (`breakerOpen === undefined`), derive the value without
notifying.

If `mutate` throws, the error propagates, so `safeStep` logs `evaluateRebalancing`. No effects run.

**Step 2 — settle** (every mode). For each `APPLYING` record `r`:

- If `op && op.replacementInstanceId === r.replacementInstanceId`, the move is still in flight: skip.
- If `replacement?.state === ModelLifecycleState.ACTIVE`, set `status=APPLIED`, `updatedAt=now`.
  Queue the metric `(r.trigger.signal, 'applied')`.
- Otherwise set `status=FAILED`, `updatedAt=now` and
  `failureReason = cap512(failureMessages.get(r.replacementInstanceId) ?? replacement?.errorMessage ?? 'move did not complete')`.
  Queue the metric `failed`.

Either way, add `reasons[recommendation-updated] ??= { recommendationId: r.id }`. Do not add any
"moved/failed" notification.

**Step 1 — off** (after step 2):

- For every record with status PROPOSED or DISMISSED, set `EXPIRED`, `updatedAt=now`, the metric
  `expired` and `recommendation-updated` (O-candidate E).
- If `draft.episodes.length > 0`, record `reasons[episode-closed] ??=` the first episode's
  `{workerId, deviceIndex}`, then set `draft.episodes = []`.
- Call `detector.reset()` and return.

The steady state is no change, so `mutate` writes nothing (decision 5).

**Step 3 — detect:**

```
input episodes = [...draft.episodes].sort((a,b) => a.since.localeCompare(b.since))  // oldest-first
result = detector.evaluate({ budgets, instances, holdsByDevice, openEpisodes: input, now })
prevByKey = first row per deviceKey from the sorted input
draft.episodes = result.open.map(ep => ({ ...ep, remedy: prev?.remedy ?? 'pending', noTargetNotified: prev?.noTargetNotified ?? false }))
openKeys = new Set(draft.episodes.map(key))
```

- For each entry of `result.opened`, record `reasons[episode-opened] ??= {workerId, deviceIndex}`.
- For each entry of `result.closed`, record `reasons[episode-closed] ??=` with its key.
- `result.escalated` needs no extra handling: the `open` entry already carries the new
  signal/figures, and the carried-over internal fields keep dismissal (O2).
- `result.duplicates` drop out by construction. Log a warning with the count.
- **Expire orphans (O-candidate E):** every PROPOSED or DISMISSED record with
  `!openKeys.has(recordDeviceKey(r))` becomes EXPIRED, with the metric and `recommendation-updated`.

**Shared snapshot builder** `snapshotFor(episodeKey)` returns a `PolicySnapshot` with:

- `workers`, `budgets: new Map(budgets.map(b => [b.workerId, b]))`, `instances`, `holdsByDevice`,
  `models`;
- `openEpisodes: draft.episodes`;
- `excludedModels`, the union of:
  - the `moveOps` model names;
  - `deriveCooldowns(...).excludedModels`;
  - the model names of PROPOSED or APPLYING records whose device key ≠ `episodeKey` (O-candidate H);
- `excludedTargets: deriveCooldowns(...).excludedTargets`;
- `isBusy: m => { try { return moveInitiation.isBusy(m); } catch { return true; } }`
  (O-candidate V);
- `now`.

Compute `deriveCooldowns` once per tick over `draft.recommendations`, after step 2.

**Step 4 — revalidate.** `decisions = new Map<key, RebalanceDecision | NoTarget>()`.

For each PROPOSED record `r` whose key is open:

1. `d = policy.decide(episodeOf(key), snapshotFor(key))`; `decisions.set(key, d)`.
2. If `d.kind !== 'move'`, or `d.modelName !== r.modelName`, or
   `d.sourceInstanceId !== r.sourceInstanceId`, or `!sameTarget(d.target, r.target)`, set the record
   EXPIRED with the metric and `recommendation-updated`.
3. `sameTarget` compares `workerId` and the sorted `deviceIndices`.

**Step 5 — propose and execute.** Iterate `draft.episodes` sorted by `since` ascending. Before the
loop:

- `applyingCount = draft.recommendations.filter(APPLYING).length`;
- `breakerOpenNow = deriveBreaker(draft.recommendations, now, config).open`.

For each episode `ep` with key `k`:

- `existing` = the non-terminal record on `k` (APPLYING, PROPOSED or DISMISSED).
  - If it is APPLYING or DISMISSED: `continue`.
  - If it is PROPOSED (it survived step 4): when `mode === automatic && !breakerOpenNow &&
applyingCount === 0`, run `execute(existing)` (5b, O-candidate G). Then `continue`.
- No record: `d = decisions.get(k) ?? policy.decide(ep, snapshotFor(k))`.
  - **`d.kind === 'no-target'`:** set `ep.remedy = 'no-target'`. If `!ep.noTargetNotified`, set
    `ep.noTargetNotified = true` and queue three effects:
    - the warning notification (§3.3);
    - `reasons[no-target] ??= {workerId, deviceIndex}`;
    - the metric `(ep.signal, 'no_target')`.

    Then `continue` (silent on later ticks).

  - **A decision:** set `ep.remedy = 'pending'`. Build
    `rec = { id: randomUUID(), status: PROPOSED, createdAt: nowIso, updatedAt: nowIso, mode, trigger: d.trigger, modelName: d.modelName, sourceInstanceId: d.sourceInstanceId, footprintBytes: d.footprintBytes, sufficient: d.sufficient, target: d.target }`.
    - **`mode === automatic && !breakerOpenNow && applyingCount === 0`:**
      1. `started = await tryStart(rec)`. On refusal, push nothing; the retry happens next tick
         (not a breaker failure).
      2. On success:
         - set `rec.status = APPLYING`, `rec.initiatedBy = REBALANCER_ACTOR` and
           `rec.replacementInstanceId = started.replacementInstanceId`;
         - unshift `rec` and increment `applyingCount`;
         - queue the metric `proposed`, the "Automatic move started" notification and
           `recommendation-updated`.
    - **Otherwise** (advisory, or automatic held back by the breaker or one-at-a-time): unshift
      `rec` as PROPOSED, and queue the metric `proposed`, the proposal info notification (once,
      here) and `recommendation-updated`.
  - Also add `snapshotFor` exclusion bookkeeping, so a model now recommended is excluded from later
    episodes in this tick. Recompute the set from `draft.recommendations` inside `snapshotFor`.

`execute(existing)`, the 5b path:

1. `started = await tryStart(existing)`.
2. On success, set `status=APPLYING`, `updatedAt=now`, `initiatedBy=REBALANCER_ACTOR` and
   `replacementInstanceId`, and increment `applyingCount`.
3. Queue the "Automatic move started" notification and `recommendation-updated`.
4. On refusal it stays PROPOSED.

`tryStart(rec)`:

```ts
try {
  return await moveInitiation.start({
    modelName,
    instanceId: sourceInstanceId,
    targetWorkerId: target.workerId,
    targetDeviceIndices: target.deviceIndices,
    actor: REBALANCER_ACTOR,
    requestId: rec.id,
  });
} catch (err) {
  logger.info(
    {
      modelName,
      recommendationId: rec.id,
      code: err instanceof ControlPlaneError ? err.code : 'INTERNAL_ERROR',
      reason: err?.details?.reason,
    },
    'Automatic move refused; retrying next tick',
  );
  return undefined;
}
```

`startMove` already emits the one `audit: true` line with actor `system:rebalancer`, for both
success and refusal.

**At most one in flight:** `applyingCount` is checked before every start, in both 5 and 5b. Manual
applies do not consult it (decision 9).

#### 3.3 Notifications (O-candidate R)

All are fire-and-forget via `notifications?.createNotification(...).catch(() => {})`.

| When                        | title                                                       | description                                                                                                                         | variant   | source                               |
| --------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------ |
| no-target, once per episode | `GPU under memory pressure — no model could be relocated`   | `Worker ${workerId} GPU ${deviceIndex}: ${signal} at ${pct}% and no candidate could be placed` (`pct = Math.round(used*100/total)`) | `warning` | `{ type: 'worker', name: workerId }` |
| PROPOSED created            | `Rebalancing recommendation`                                | `Move ${modelName} off ${workerId} GPU ${deviceIndex} to ${target.workerId} GPU ${target.deviceIndices.join(', ')}`                 | `info`    | `{ type: 'model', name: modelName }` |
| automatic start (5 or 5b)   | `Automatic move started: ${modelName} → ${target.workerId}` | `Relieving ${trigger.workerId} GPU ${trigger.deviceIndex} (${signal})`                                                              | `info`    | `{ type: 'model', name: modelName }` |
| breaker opened              | `Automatic rebalancing paused`                              | `${consecutiveFailures} consecutive automatic moves failed; paused until ${openUntil}`                                              | `danger`  | `{ type: 'system' }`                 |
| breaker closed              | `Automatic rebalancing resumed`                             | `The failure window has passed`                                                                                                     | `info`    | `{ type: 'system' }`                 |

Cluster events use `{ type: ClusterEventType.REBALANCE_STATE_CHANGED, timestamp, message, data: { reason, ...data } }`
with **no** top-level `workerId` (contract). Messages are short, e.g.
`Rebalancing: episode opened on ${w} GPU ${d}`.

#### 3.4 `applyRecommendation(id, actor, requestId)`

```
{ result } = await ledger.mutate(async draft => {
  r = draft.recommendations.find(x => x.id === id); if (!r) throw ControlPlaneError.rebalanceRecommendationNotFound(id)
  if (r.status !== PROPOSED) throw ControlPlaneError.recommendationNotProposed(id, r.status)
  started = await moveInitiation.start({ modelName: r.modelName, instanceId: r.sourceInstanceId, targetWorkerId: r.target.workerId, targetDeviceIndices: [...r.target.deviceIndices], requestId })  // NO actor (O-candidate J); refusal propagates unchanged, draft discarded → stays PROPOSED
  r.status = APPLYING; r.updatedAt = now; r.initiatedBy = actor; r.replacementInstanceId = started.replacementInstanceId
  return structuredClone(r)
}, now)
publish recommendation-updated { recommendationId: id }; return result
```

There is no breaker or one-at-a-time check here (decision 9; the breaker pauses only automatic
execution).

#### 3.5 `dismissRecommendation(id)`

1. Inside `mutate`: return 404 or 409 as in apply. Otherwise set `status = DISMISSED` and
   `updatedAt = now`, and return a clone.
2. After `mutate`: record the metric `(trigger.signal, 'dismissed')` and publish
   `recommendation-updated`.

Suppression needs no extra code: step 5 skips an episode that has a DISMISSED record, and step 3
expires that record when the episode closes.

### 1.9 `control-plane/src/services/reconciliation.ts` (modify)

- **Import:** `import type { RebalancerTickStep } from './rebalancer.js';`
- **Constructor:** append a last optional param after `rebalancingSettings` (line 261), with a
  comment in the house style:
  ```ts
  // #421 (ADR-045 D5-D7): the leader-only rebalancer step. Optional like the collaborators above.
  private readonly rebalancer?: RebalancerTickStep,
  ```
- **`refreshRebalanceMode`** (286-294): change it to `Promise<RebalancingMode | undefined>`.
  - Return `undefined` when unwired.
  - On success, call `recordRebalanceMode(mode)` and `return mode`.
  - In the catch block, keep `recordRebalanceMode(off); throw err;`.
- **`tick()`:**
  - In the promotion branch (311-313, `if (!this.wasLeader)`), add
    `this.rebalancer?.resetForLeadershipChange();` before `publishMemoryHolds` (decision 6:
    reset/reload on leadership change).
  - Line 350 becomes
    `const rebalanceMode = (await this.safeStep('refreshRebalanceMode', () => this.refreshRebalanceMode())) ?? RebalancingMode.off;`
  - In the follower branch (357-380), before `this.wasLeader = false;`, add
    `await this.safeStep('resetRebalancer', () => { this.rebalancer?.resetForLeadershipChange(); return Promise.resolve(); });`
  - Between the second `publishMemoryHolds` (line 419) and `evaluatePoolPressure` (line 423),
    insert:
    ```ts
    // #421 (ADR-045 D6): moves get the first chance — after the holds projection, before the
    // ADR-029 pool-pressure stop. Never stops, sleeps or evicts.
    await this.safeStep(
      'evaluateRebalancing',
      () => this.rebalancer?.evaluate(rebalanceMode) ?? Promise.resolve(),
    );
    ```
- `evaluatePoolPressure` is **untouched**.

### 1.10 `control-plane/src/routes/deps.ts` (modify)

- Add `import type { Rebalancer } from '../services/rebalancer.js';`.
- Add the field `/** #421: rebalancer (shared ledger, apply/dismiss); same instance as the reconciliation tick. */ rebalancer: Rebalancer;`.
- Typed RouteDeps literals in tests must gain `rebalancer: {} as RouteDeps['rebalancer'],`:
  - `routes/__tests__/internal.test.ts:116`
  - `routes/__tests__/model-logs.test.ts:108`
  - `routes/__tests__/notifications.test.ts:47`

  The `as unknown as RouteDeps` sites need nothing, except where they exercise GET (below).

### 1.11 `control-plane/src/routes/rebalancing.ts` (modify)

The exemplar for leader-gate-first, then validate, then work is `routes/models.ts:2002-2010`.

- Delete `DEFAULT_REBALANCE_THRESHOLDS` (decision 11 ends).
- Add an exported
  `rebalanceThresholds(config: Pick<Config, 'rebalanceMemoryThresholdPercent' | 'rebalanceMemoryReleaseTargetPercent' | 'rebalancePoolThresholdPercent' | 'rebalancePoolReleaseTargetPercent' | 'rebalanceDebounceTicks'>): RebalancingStatus['thresholds']`.
- Update the module doc comment: GET is served from the shared ledger, settings and config; apply
  and dismiss are leader-gated.
- **GET `/api/v1/rebalancing`** (not gated):
  - Read `const [settingsValue, state] = await Promise.all([settings.getSettings(), deps.rebalancer.readShared()]);`.
    A settings failure gives 503; a Redis failure gives 500 via the generic handler.
  - Build `now = new Date()`.
  - Send `200 { settings: settingsValue, policy: pressure_relief, thresholds: rebalanceThresholds(deps.config), breaker: <deriveBreaker contract fields only>, pressuredDevices: state.episodes.map(e => toPressuredDevice(e, state.recommendations)), recommendations: listView(state.recommendations) }`.
- **POST `/api/v1/rebalancing/recommendations/:recommendationId/apply`:**
  ```ts
  app.post<{ Params: { recommendationId: string } }>(…, async (request, reply) => {
    if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();   // FIRST statement
    const { recommendationId } = request.params;
    assertValidRecommendationId(recommendationId);                          // before any Redis read
    const updated = await deps.rebalancer.applyRecommendation(recommendationId, assertedActor(request), request.id);
    return reply.code(202).send(updated);
  });
  ```
  A ledger conflict surfaces as the 500 from §1.3. If `mutate` threw `notLeader` because the lease
  flipped, that is 503 by itself.
- **POST `…/:recommendationId/dismiss`:** same gate and validation, then
  `deps.rebalancer.dismissRecommendation(id)`, then `reply.code(200).send(updated)`.
- The PUT route is unchanged.
- The cluster events for apply and dismiss are published inside `Rebalancer` (§3.4/3.5), not in the
  route, so tick and route share one publisher (`deps.clusterEvents`, injected into the rebalancer
  in `index.ts`).

### 1.12 `control-plane/src/utils/audit-log.ts` (modify)

- `ACTION_NAMES` (24-50): add
  `'POST /api/v1/rebalancing/recommendations/:recommendationId/apply': 'applyRebalanceRecommendation'`
  and `'… /dismiss': 'dismissRebalanceRecommendation'`. The boot guard at 112-123 fails
  `buildServer` without them.
- `TARGET_KEYS` (line 90): append `'recommendationId'` (O-candidate O).
- `buildParams` `deployment` branch (380-390): add
  `if (typeof body['allowAutoMove'] === 'boolean') params['allowAutoMove'] = body['allowAutoMove'];`.
- No `PARAM_SOURCE` entry for apply or dismiss: the body is empty, so `params` is `{}`.

### 1.13 `control-plane/src/server.ts`

No change: line 128 still passes `deps.routes`, and the route reads `deps.rebalancer`.

### 1.14 `control-plane/src/index.ts` (modify)

Add imports for `RebalancingLedger` and `Rebalancer`. After `moveInitiation` (line 244):

```ts
// #421 (ADR-045 D5-D7): one leader-written ledger + one rebalancer shared by the routes and the
// reconciliation tick. The ledger loads on the first leader use; followers only read it.
const rebalancingLedger = new RebalancingLedger(
  redis,
  config.redisKeyPrefix,
  () => leaderElection.isLeader,
  config,
  notificationLogger,
);
const rebalancer = new Rebalancer({
  config,
  ledger: rebalancingLedger,
  lifecycle,
  memoryBudget,
  workerPool,
  modelRepository,
  moveInitiation,
  notifications,
  clusterEvents,
  placement,
  logger: notificationLogger,
});
moveOrchestration.addFinishListener((event) => rebalancer.recordMoveFinish(event));
```

Then:

- add `rebalancer` to `routes: { … }` (after `rebalancingSettings`);
- append `rebalancer` as the last `ReconciliationService` argument, after `rebalancingSettings`;
- update the comments at 242-243, 350 and 352 to match.

### 1.15 `control-plane/src/__tests__/integration/helpers/harness.ts` (modify)

- `HARNESS_API_CONFIG`: add the 4 config fields.
- Export a new helper:
  ```ts
  export function buildRebalancer(harness: TestHarness, opts: { moveInitiation?: MoveInitiationService; config?: Partial<Config>; notifications?: …; clusterEvents?: ClusterEventSink; leader?: LeaderCell } = {}): Rebalancer
  ```
  It builds `new RebalancingLedger(harness.redis, harness.keyPrefix, () => (opts.leader ?? harness.leader).value, cfg, silentLogger)` and a `Rebalancer` over the harness services. It uses
  `cfg = { ...HARNESS_API_CONFIG, ...opts.config }` and
  `moveInitiation: opts.moveInitiation ?? new MoveInitiationService()`.
- `buildApiApp` deps: add `rebalancer: buildRebalancer(harness)` before `...overrides`, so GET works
  in the existing #417 suite unchanged.

### 1.16 `CHANGELOG.md` (modify)

Under `[Unreleased] → Added`, above the #420 entry, add **"Rebalancer: recommendation ledger, tick
step, apply/dismiss, breaker (M29, #421)"**. Use bullets in the #420 entry's style covering:

- the ledger key, contents, CAS and retention;
- the tick step's placement (after `publishMemoryHolds`, before `evaluatePoolPressure`);
- the advisory and automatic behaviour, and at most one automatic move in flight;
- the `system:rebalancer` audit line;
- the apply/dismiss routes and codes;
- GET now live from the ledger and config;
- the cooldowns (decision 3) and breaker;
- the three metrics;
- the four new variables with their defaults and bounds;
- the `recommendationId` audit target and the `allowAutoMove` audit param;
- `format: uuid` on `RebalanceStateChangedData.recommendationId`.

Do not touch the pre-existing prettier nit (wrap-up).

## 2. Exemplar anchors (summary)

| New thing                                                          | Copy the shape of                                                                                                                  |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Shared leader-written Redis value, `readShared`, parse/shape-check | `services/weights-placement.ts:159, 614-619, 643-653, 668-672, 821-841`                                                            |
| Promotion load / leader gate inside a service                      | `services/weights-placement.ts:304-328, 690-760`                                                                                   |
| Lua CAS with `cjson`                                               | `services/model-lifecycle.ts:551-587`                                                                                              |
| Tick step (budgets loop, debounce reset discipline)                | `services/reconciliation.ts:518-589`                                                                                               |
| `lastInferenceAt` enrichment                                       | `services/reconciliation.ts:618-627`                                                                                               |
| `holdsByDevice`                                                    | `routes/models.ts:296-310`                                                                                                         |
| Leader-gate-first route, param validation, 202                     | `routes/models.ts:1999-2021`                                                                                                       |
| Path-id validator                                                  | `utils/import-id.ts`                                                                                                               |
| 404 / free-form-reason 409 statics                                 | `errors.ts:316-325`, `errors.ts:332-342`                                                                                           |
| Gauge/counter + help text                                          | `health/metrics.ts:196-223`                                                                                                        |
| Bounded int env                                                    | `config.ts:514-520` (+ `boundedIntEnv` 299-313)                                                                                    |
| Notification + event from a mutation                               | `routes/rebalancing.ts:257-274`                                                                                                    |
| Two-replica integration over one store                             | `__tests__/integration/rebalancing-settings.integration.test.ts`, `helpers/harness.ts:457-481`                                     |
| Real move against stub workers                                     | `__tests__/integration/failure-scenarios.integration.test.ts:1384-1530` (mock workers, `deployOrchestration.deployModel`, `until`) |

## 3. Contracts touched

- `GET /api/v1/rebalancing`: same schema. It now has live content, and its thresholds come from
  config.
- apply: `202` RebalanceRecommendation. Error cases:
  - `400 INVALID_REQUEST` for a non-UUID id;
  - `404 REBALANCE_RECOMMENDATION_NOT_FOUND`;
  - `409 INVALID_STATE` with `details.reason: recommendation-not-proposed`;
  - a refusal from `start`, passed through unchanged (400/404/409/503 `PLACEMENT_FAILED`);
  - `500` for a ledger read failure or conflict;
  - `503 NOT_LEADER` first.
- dismiss: `200` RebalanceRecommendation, and 400/404/409/500/503 as for apply.
- `REBALANCE_STATE_CHANGED` data per `RebalanceStateChangedData`, with no top-level `workerId`.
- Spec edit: only `format: uuid`, which is additive. There is no Rust mirror, and no BFF or dashboard
  change (#422 owns them).

## 4. Test plan

Unit tests run under vitest (`npm test -w @sardeenz/control-plane`). The control plane has no
`vi.useFakeTimers` dependency, so use the `now` seam.

### 4.1 `src/services/__tests__/rebalancing-ledger.test.ts` (new)

Use an inline fake Redis with `get`/`set`/`eval`. Its `eval` implements the CAS semantics: parse the
stored `rev` with 0 for absent or malformed, compare it to `ARGV[1]`, and SET; it can be told to
reject. Cases:

- `readShared: absent key → empty state; malformed JSON → empty; invalid rows dropped, valid kept`
- `readShared: Redis error propagates`
- `mutate: follower (isLeader false) throws NOT_LEADER and never calls eval`
- `mutate: loads once per epoch, then serves from the local copy (one GET)`
- `mutate: no change → no eval (zero writes)`
- `mutate: change → one eval with expected rev, rev increments, value newest-first`
- `mutate: callback throws → draft discarded, nothing written, error rethrown`
- `mutate: CAS mismatch (another writer bumped rev) → INTERNAL_ERROR conflict, invalidated, next mutate reloads`
- `mutate: absent key after a write (Redis flushed) → write succeeds from local copy`
- `mutate: Redis error on SET → committed locally, dirty, next mutate re-persists even without change`
- `mutate: serialises concurrent callers (second sees the first's commit)`
- `mutate: leadership lost between callback and SET → NOT_LEADER, nothing written`
- `retention: keeps non-terminal + 50 newest terminal + in-window APPLIED/FAILED + threshold newest system records`
- `retention: not applied when the callback changed nothing`
- `deriveBreaker: trailing system FAILED run ≥ threshold within window → open with openUntil`
- `deriveBreaker: closes after the window; a later failure reopens immediately (run still ≥ threshold)`
- `deriveBreaker: an APPLIED system move resets the run; manual (non-system) records ignored`
- `deriveCooldowns: APPLIED → model-wide within window; FAILED → (model, each target device) within window; 0 disables`
- `listView: non-terminal + 50 newest terminal, newest-first by createdAt`
- `toPressuredDevice: remedy from APPLYING/PROPOSED/DISMISSED record, else stored; recommendationId present only with a record; no internal fields`

### 4.2 `src/services/__tests__/rebalancer.test.ts` (new)

Fakes:

- a ledger: the real `RebalancingLedger` over the §4.1 fake Redis;
- `lifecycle`, `memoryBudget`, `workerPool`, `modelRepository`, `moveInitiation`, `notifications`
  and `clusterEvents`, all `vi.fn`;
- `policy`/`detector`: inject stubs where a case needs exact control; otherwise use the real #420
  classes with budget fixtures in the style of `rebalance-policy.test.ts`;
- a `now` seam.

Cases:

- `off: no key, no episodes → zero eval calls, start never called (upgrade changes nothing)` (acceptance 1)
- `off: transition expires PROPOSED and DISMISSED, drops episodes, resets detector — exactly one write; next tick zero writes` (decision 5)
- `off: an APPLYING record is still settled to APPLIED when its operation is gone and the replacement is ACTIVE`
- `step2: operation still present with the same replacementInstanceId → stays APPLYING`
- `step2: operation gone, replacement ACTIVE → APPLIED (metric applied, one recommendation-updated event)`
- `step2: operation gone, replacement missing → FAILED with the finish-listener message; else instance errorMessage; else 'move did not complete'; capped 512`
- `step2: emits no 'Model moved'/'Model move failed' notification`
- `step3: closed episode expires its PROPOSED and DISMISSED records`
- `step3: ledger episodes passed oldest-first; duplicate rows dropped, their records untouched`
- `step3: escalation kv-pool→device-memory keeps since, remedy and a DISMISSED record (O2)`
- `step3: promoted leader seeds the detector from ledger episodes (no re-debounce) and keeps DISMISSED suppression` (decision 6)
- `step4: PROPOSED kept when the fresh decision matches; expired and re-proposed in the same tick when the target changed`
- `step4: PROPOSED expired when the decision becomes no-target`
- `step5 advisory: sustained pressure yields exactly one PROPOSED record and one info notification across N ticks`
- `step5 no-target: warning notification, no-target event and metric exactly once per episode; silent re-evaluation; later decision proposes`
- `step5 automatic: start called with actor system:rebalancer and requestId = record id; record APPLYING with replacementInstanceId; 'Automatic move started' notification`
- `step5 automatic: start refusal (move-in-progress) leaves no record, no breaker effect, retried next tick`
- `step5 automatic: one-at-a-time — two pressured devices, one start; second episode PROPOSED`
- `step5 automatic: another record APPLYING (incl. a manual apply) → PROPOSED only`
- `mode switch advisory→automatic: standing PROPOSED executed next tick (initiatedBy system:rebalancer, mode stays advisory)`
- `mode switch advisory→automatic: DISMISSED record is not executed`
- `mode switch automatic→off: proposals expire, in-flight move still settled`
- `breaker: threshold FAILED system moves → open; danger notification + breaker-changed event once; automatic creates PROPOSED only`
- `breaker: closes after the window → info notification + event; next tick may start`
- `breaker: an APPLIED system move resets the run`
- `breaker: mode off suppresses breaker notifications but sets the gauge`
- `cooldowns: model within modelCooldown after APPLIED is excluded; FAILED excludes only that (model, target) pair (decision 3)`
- `exclusions: model with a durable MoveOperation excluded; isBusy throwing (unbound) → treated busy`
- `exclusion: a model PROPOSED for device A is not proposed for device B in the same tick`
- `dismiss: PROPOSED→DISMISSED; suppresses proposals until the episode closes; then a new episode proposes again`
- `apply: PROPOSED → start without actor, requestId passed, APPLYING with initiatedBy = actor`
- `apply: 404 unknown id; 409 recommendation-not-proposed for APPLYING/DISMISSED/EXPIRED`
- `apply: start refusal passed through unchanged (same ControlPlaneError instance), record stays PROPOSED`
- `apply/tick race: an apply queued behind an evaluate that expires the record answers 409; a tick queued behind an apply sees APPLYING and does not start a second move`
- `dismiss/apply race: second caller gets 409`
- `follower never writes: resetForLeadershipChange + ledger isLeader false → evaluate never invoked by the tick (see 4.3), and mutate refuses`
- `gauges: pressured_devices = episode count (0 in off and after reset); breaker_open 0/1; recommendations_total zero-initialised for every signal×outcome`
- `never stops/sleeps/evicts: the deps object has no such members; module source contains none of stopModel|sleepModel|EvictionEngine|sleep-wake` (read the source via fs and regex-assert)

### 4.3 `src/services/__tests__/reconciliation.test.ts` (extend)

Add a `rebalancer?: RebalancerTickStep` option to `createService` as the new last positional
argument. Then add a `describe('tick — rebalancer step (#421)')` with these cases:

- `leader tick calls evaluate once with the mode read this tick`
- `failed mode read → evaluate(off)`
- `unwired settings → evaluate(off)`
- `runs after publishMemoryHolds and before evaluatePoolPressure`
  - Compare `invocationCallOrder` against the last `memoryBudget.publishHolds` call.
  - Compare it against a `vi.spyOn(service as unknown as { evaluatePoolPressure(): Promise<void> }, 'evaluatePoolPressure')`.
- `follower tick calls resetForLeadershipChange and never evaluate`
- `promotion tick resets before evaluating`
- `a throwing evaluate is isolated (step 'evaluateRebalancing', later steps still run)`
- `unwired rebalancer leaves the tick unaffected`

The existing gauge test `getEffectiveMode toHaveBeenCalledTimes(2)` must still pass, since there is
no extra read.

### 4.4 `src/routes/__tests__/rebalancing.test.ts` (update)

- `build()` gets `config` with the threshold fields, and a fake
  `rebalancer: { readShared, applyRecommendation, dismissRecommendation }`.
- Replace `DEFAULT_REBALANCE_THRESHOLDS` with config-derived expectations.

Cases:

- `GET returns thresholds from config, breaker/pressuredDevices/recommendations from the ledger (contract-only fields)`
- `GET on a follower is served`
- `GET 503 when settings store down; 500 when the ledger read fails`
- `apply: 503 NOT_LEADER before validation and before any rebalancer call`
- `apply: 400 for a non-UUID id with no rebalancer call`
- `apply: 202 with the record; passes assertedActor and request.id`
- `apply: passes 404/409/refusal errors through unchanged`
- `dismiss: same gate/validation order; 200 with the record`

### 4.5 Other unit files (extend)

- **`src/__tests__/config.test.ts`:**
  - `defaults the cooldown/breaker knobs (#421)` (900/1800/3/1800)
  - `reads them from env`
  - `rejects out-of-range values` (e.g. `-1`, `86401`, `0` for the threshold and window, `abc`)
- **`src/__tests__/audit-log.test.ts`:**
  - `audits apply with action applyRebalanceRecommendation, target.recommendationId, asserted actor`
  - `audits dismiss likewise`
  - `records allowAutoMove in deployModel/updateModel params only when boolean`

  The deps here need `rebalancer` fakes.

- **`src/services/__tests__/move-orchestration.test.ts`:**
  - `finish listener receives success and failure events once; a throwing listener is logged and does not break finish`

### 4.6 Integration — `src/__tests__/integration/rebalancer.integration.test.ts` (new)

Use `describe.skipIf(!AVAILABLE)` with `canConnect()`. Setup:

1. Two mock workers. `W-SRC` is built with `createMockWorker([runnerA, runnerB])` and has device 0
   at 16 GB. `W-TGT` has one runner and device 0 at 16 GB. Register both with
   `harness.registerWorker`.
2. Two models, `small` and `big`. Deploy both onto `W-SRC` device 0 via
   `harness.deployOrchestration.deployModel` (exemplar `failure-scenarios.integration.test.ts`
   1416-1436).
3. Overwrite `{prefix}:workers:W-SRC:memory` with `source: 'nvml'`, `memoryUsedBytes` = 14 GB, and
   `instances` runner-scope rows of 4 GB (small) and 6 GB (big). Overwrite `W-TGT` with `nvml` and
   1 GB used. Then call `memoryBudget.refreshAll()`.
4. Rebalancer config:
   `{ rebalanceDebounceTicks: 1, rebalanceMinActiveSecs: 0, rebalanceBreakerThreshold: 3 }`.
5. Build the API app with `buildApiApp(harness, { moveOrchestration: harness.moveOrchestration, moveInitiation, rebalancer })`,
   where `moveInitiation = new MoveInitiationService()`, so the models routes bind it, and
   `rebalancer = buildRebalancer(harness, { moveInitiation, … })`.
6. Wire `harness.moveOrchestration.addFinishListener(e => rebalancer.recordMoveFinish(e))`.

Cases:

- `mode off (upgrade): evaluate twice → no ledger key written, no worker start requests`
- `advisory: a sustained pressured shared device yields exactly one PROPOSED record, visible from a follower replica's GET`
  - Call `evaluate(advisory)` twice.
  - Call GET on a `createReplicaHarness` app.
  - Expect `pressuredDevices[0].remedy === 'recommended'`.
- `advisory: apply moves the model through the ordinary transaction and settles APPLIED`
  1. POST apply → 202 APPLYING.
  2. `until` `getMoveOperation(model) === null`.
  3. `refreshAll`, then `evaluate(advisory)`, after which the record is `APPLIED`.
  4. The replacement is `ACTIVE` on `W-TGT`, and `W-TGT.startRequests` has length 1.
- `advisory: dismiss suppresses new proposals until the episode closes`
  1. Dismiss, then evaluate twice: still only the DISMISSED record.
  2. Rewrite the memory to 50% and evaluate: the episode closes and the record is EXPIRED.
  3. Rewrite it to 87.5% and evaluate: a new PROPOSED record appears.
- `automatic: one move with actor system:rebalancer, never two in flight, settles APPLIED`
  1. Spy on `app.log.info`, then call `evaluate(automatic)`.
  2. Expect one `audit: true` line with actor `system:rebalancer` and action `moveModelInstance`.
  3. Expect the record APPLYING with `initiatedBy` `system:rebalancer`.
  4. A second `evaluate` while the move is in flight (use `setHangStart(true)` on `W-TGT`) starts
     nothing more; `W-TGT.startRequests` stays at length 1.
  5. Release, let the move complete, and evaluate again: the record is APPLIED.
- `ledger CAS (real Lua): a stale writer is fenced`
  1. Ledger A and ledger B share one key, both leaders.
  2. B loads, then A mutates (rev 1).
  3. B's mutate rejects with the 500 conflict, and the stored value is A's.
  4. B's next mutate succeeds after reloading.

Report the **executed** integration count. The baseline is 11 files / 81 tests (fix-417-v1); the
expected result is ≥ 12 files / ≥ 87 tests. Run against private Postgres and Valkey per
`docs/project/m29-handoff/README.md`. The services are private, so use ports 55433/56380 or any free
pair.

## 5. Non-goals: must NOT change

- `dashboard/**`, the BFF (`dashboard/server/**`), `proxy/**`, `deployment/**` and `.env.example`.
- `docs/**`, including ADR-045 (no amendment needed: D5–D7 already match decisions 3/9 and the
  issue). The operations, api-reference and AGENTS docs and the ADR status go to **#423**.
- `packages/contracts/.redocly.lint-ignore.yaml` (L1 → #423).
- Any other spec change beyond `format: uuid`.
- `ReconciliationService.evaluatePoolPressure` / `respondToPoolPressure` and their config. The
  eviction engine and sleep-wake.
- `services/rebalance-policy.ts`: use it as-is. If a bug surfaces, report it; do not fix it here.
- `services/move-initiation.ts` and the `/move` route behaviour. The only `models.ts` touch is none,
  because the binding already exists.
- `MoveOrchestrationService` behaviour beyond the additive listener: no new notifications.
- The PUT mode route and `RebalancingSettingsService`.
- No migration (no SQL), and no Rust.
- The failover scenarios belong to #424.

## 6. Self-check list

Take the CPU lock for every heavy command:
`mkdir -p /workspace/logs && flock -w 1800 /workspace/logs/cpu.lock nice -n 15 <cmd>`.

1. `make lint-specs` and `make codegen` (only the `Format: uuid` JSDoc should appear in the
   generated diff). Covers the contract item (O-candidate W).
2. `flock … nice -n 15 make typecheck`: every Config and RouteDeps literal is updated.
3. `flock … nice -n 15 make lint`.
4. Targeted unit tests:
   `flock … nice -n 15 npx vitest run -w @sardeenz/control-plane src/services/__tests__/rebalancing-ledger.test.ts src/services/__tests__/rebalancer.test.ts src/services/__tests__/reconciliation.test.ts src/routes/__tests__/rebalancing.test.ts src/__tests__/config.test.ts src/__tests__/audit-log.test.ts src/services/__tests__/move-orchestration.test.ts`
   (or `cd control-plane && npx vitest run <files>`). Covers acceptance items: off writes nothing;
   advisory gives one PROPOSED; automatic `system:rebalancer` with one in flight; the leader gate
   first with ids validated first.
5. `flock … nice -n 15 make test`: the full gate. Under overnight rule #427, a weights-extract flake
   counts as a pass if it passes on an isolated re-run; say so explicitly.
6. Integration: start private Postgres 16 and Valkey/redis-server per
   `docs/project/m29-handoff/README.md`. Then run
   `SARDEENZ_DATABASE_URL=… SARDEENZ_REDIS_URL=… flock … nice -n 15 npm run test:integration -w @sardeenz/control-plane`.
   State the executed file and test counts, then stop the services and remove the data dir.
7. Static acceptance grep. Both commands must print nothing:
   - `grep -nE "stopModel|sleepModel|EvictionEngine|sleep-wake|evict" control-plane/src/services/rebalancer.ts control-plane/src/services/rebalancing-ledger.ts`
   - `grep -n "evaluatePoolPressure" control-plane/src/services/rebalancer.ts`
8. Route order check: in `routes/rebalancing.ts`, the first statement of both POST handlers is the
   `notLeader` throw, and the next is `assertValidRecommendationId`.
9. Confirm the `CHANGELOG.md` `[Unreleased]` entry is present, and run `npx prettier --check
CHANGELOG.md` on the new lines only. The pre-existing nit is not this issue's.
10. Stage files explicitly (never `git add -A`):
    - `packages/contracts/specs/control-plane.yaml`
    - `packages/types/src/generated/control-plane.ts`
    - `control-plane/src/{config.ts,errors.ts,index.ts}`
    - `control-plane/src/health/metrics.ts`
    - `control-plane/src/routes/{deps.ts,rebalancing.ts}`
    - `control-plane/src/services/{rebalancing-ledger.ts,rebalancer.ts,reconciliation.ts,move-orchestration.ts}`
    - `control-plane/src/utils/{audit-log.ts,recommendation-id.ts}`
    - the test files listed in §4
    - `control-plane/src/__tests__/integration/helpers/harness.ts`
    - `CHANGELOG.md`

## 7. Notable risks (for the reviewer)

- **Advisory target flapping:** two near-equal target devices can swap order across ticks (#420 D14
  ordering). Step 4 then expires and re-proposes each tick, producing record churn plus one info
  notification per record. Retention protects the cooldown and breaker evidence (O-candidate D). If
  this shows up in advisory runs, a dampener (keep a record whose target still passes the filters)
  would need a policy hook. Out of scope; flag it.
- **Mutate holds the lock across `start()`:** both the tick and apply do. `start()` returns after the
  replacement is dispatched, not after it is healthy (`awaitDeployment` only hands back the promise;
  `routes/models.ts:1926-1950`), so a route can wait at most about one tick's duration.
- **A Redis write failure after a successful start** keeps the record only in the leader's memory
  until the next flush (O-candidate B). If the leader dies first, the new leader expires the stale
  PROPOSED, because the model has a MoveOperation. The move still completes through `resumeAll`,
  just untracked in the ledger.
- **Every `Config` literal in tests needs the 4 new fields**, or typecheck fails. Find them with the
  grep in §1.2.
