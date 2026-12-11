# Implementation report: #421 Rebalancer (ledger, tick step, apply/dismiss, breaker)

Worktree /home/user/school-of-sardeenz/.claude/worktrees/issue-421, branch feat/421-rebalancer
Commit: 5fd820a "feat(control-plane): rebalancer ledger, tick step, apply/dismiss and breaker (#421)" (base 5cab1d7)

## Files

Created: control-plane/src/services/{rebalancing-ledger.ts,rebalancer.ts}, control-plane/src/utils/recommendation-id.ts,
tests: services/**tests**/{rebalancing-ledger,rebalancer}.test.ts, **tests**/integration/rebalancer.integration.test.ts
Modified: packages/contracts/specs/control-plane.yaml (format: uuid only), packages/types/src/generated/control-plane.ts (codegen; JSDoc `Format: uuid` only),
control-plane/src/{config,errors,index}.ts, health/metrics.ts, routes/{deps,rebalancing}.ts, services/{reconciliation,move-orchestration}.ts,
services/rebalance-policy.ts (DetectorResult doc comment only), utils/audit-log.ts,
tests: audit-log, config, server, admin-listener, auth-hook, tls-listener, wake-request-id (Config literals), routes/**tests**/{rebalancing,internal,model-logs,notifications}.test.ts,
services/**tests**/{reconciliation,move-orchestration}.test.ts, integration/helpers/harness.ts (buildRebalancer + config fields + rebalancer in buildApiApp)
CHANGELOG.md NOT edited (orchestrator).

## Self-check results

1. make lint-specs: "Your API descriptions are valid. You have 1 warning. 9 problems are explicitly ignored." (pre-existing; redocly telemetry host blocked, harmless). codegen diff: only the `Format: uuid` JSDoc line.
2. make typecheck: exit 0. 3. make lint: exit 0 (eslint + prettier + specs).
3. Targeted unit files: rebalancing-ledger 22 passed; rebalancer 37 passed; reconciliation/config/audit-log/move-orchestration 365 passed (4 files); routes/rebalancing 25 passed.
4. make test: exit 0. "Test Files 153 passed (153) / Tests 3084 passed | 3 skipped (3087)"; cargo: 110, 112, 105 passed. weights-extract flake did NOT occur.
   (The only edit after make test was a comment wording change in rebalancer.ts, then re-ran rebalancer.test.ts 37/37 + lint + typecheck green.)
5. Integration against private Postgres16 (port 55435) + redis-server (56382): "Test Files 12 passed (12) / Tests 87 passed (87)", 0 failed, 0 skipped
   (baseline 11 files/81; new rebalancer.integration.test.ts adds 1 file/6 tests). Services stopped, data dir deleted.
6. Static greps (stopModel|sleepModel|EvictionEngine|sleep-wake|evict in rebalancer.ts / rebalancing-ledger.ts; evaluatePoolPressure in rebalancer.ts): both print nothing.
   Unit test also reads both sources and asserts the same.
7. Route order: both POST handlers: line 1 = `if (!deps.leaderElection.isLeader) throw notLeader()`, then `assertValidRecommendationId`.

## Deviations from the blueprint (all minor; flagged)

D1. Retention (ledger.applyRetention): also keeps any DISMISSED record whose device still has an open episode. Reason: DISMISSED is a "terminal" status
in the blueprint's terminal set, so churn of >50 newer terminal records could silently drop a live suppression and re-propose.
(Blueprint O-candidate D otherwise followed exactly.) Test added.
D2. Blueprint's `isTerminal` includes DISMISSED, but step 5 / toPressuredDevice must treat DISMISSED as "non-terminal record on the device"
(blueprint text says so). Implemented via a dedicated `currentRecordFor()` helper (explicit APPLYING|PROPOSED|DISMISSED), exported from the ledger.
D3. deriveBreaker returns the contract shape only (no internal lastFailureAt), as the blueprint allowed.
D4. Rebalancer.publish() for cluster events is wrapped in try/Promise.catch so a sink error can never fail a tick/route.
D5. Added a rebalancer-aware metric: `no_target` counted together with the notification (inside the effect), per blueprint; `proposed` counted for automatic starts too (O-candidate K).
D6. Integration test deviation: instances are transitioned to STARTING with `{workerId, deviceIndices:[0]}` (deployModel alone leaves deviceIndices null, so coLocationGroup would not see them). Test-fixture only.
No code-vs-blueprint contradiction required stopping.

## Behavioural notes for reviewer

- Known blueprint risks stand (advisory target flapping; mutate holds lock across start(); Redis write failure after successful start keeps record only locally until next flush; ledger CAS conflict after a start leaves the move untracked).
- Finish-listener race: finish() removes the operation before notifying listeners; a tick that lands between those two awaits would settle FAILED with the instance errorMessage / 'move did not complete' instead of the cached message. Narrow; not addressed (blueprint-specified order).
- Follower ticks call resetForLeadershipChange every tick (cheap, no I/O) so gauges read 0 and the loaded copy is dropped.
- Retention only runs when the callback changed something (mode off writes nothing in steady state, test-asserted).

## Not implemented / left to others

.env.example, deployment/**, docs, ADR text, redocly lint-ignore header nit (L1) -> #423 (per non-goals). CHANGELOG -> orchestrator. No dashboard/proxy/Rust changes (none needed; verified no Rust mirror).

## Proposed CHANGELOG entry ([Unreleased] -> Added, above the #420 entry)

- **Rebalancer: recommendation ledger, tick step, apply/dismiss, breaker (M29, #421).** The leader's reconciliation tick now runs
  `evaluateRebalancing` after `publishMemoryHolds` and before `evaluatePoolPressure`; it only ever starts moves (through
  `MoveInitiationService.start`) and never stops, sleeps or evicts. Open pressure episodes and recommendation records live in one shared
  Redis value `{prefix}:rebalancing:state`, written only by the leader (in-process lock plus a Lua compare-and-set on an integer `rev`,
  so a stale writer is fenced) and read by every replica; it has no TTL and keeps every non-terminal record, the 50 newest terminal ones,
  and the APPLIED/FAILED evidence cooldowns and the breaker need. Cooldowns and the breaker are derived from the records, so a promoted
  leader rebuilds them. Advisory mode proposes once per episode (info notification), dismiss suppresses the device until its episode
  closes; automatic mode starts at most one move at a time (audit line `actor: system:rebalancer`, action `moveModelInstance`) and
  executes a standing proposal after an advisory->automatic switch; `off` expires proposals (one write) while still settling an in-flight
  move. An APPLIED move puts its model in a model-wide cooldown; a FAILED move excludes that (model, target device) pair; N consecutive
  FAILED system moves open the breaker (proposals only) until the window passes. New routes
  `POST /api/v1/rebalancing/recommendations/{id}/apply` (202) and `/dismiss` (200): leader gate first, UUID validated before any ledger
  access, 404 `REBALANCE_RECOMMENDATION_NOT_FOUND`, 409 `INVALID_STATE` reason `recommendation-not-proposed`, move refusals passed through.
  `GET /api/v1/rebalancing` is now served live from the ledger and config on any replica. Metrics:
  `sardeenz_control_plane_rebalance_pressured_devices`, `..._rebalance_recommendations_total{signal,outcome}`,
  `..._rebalance_breaker_open`. New variables (boot-validated): `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS` (900, 0-86400, 0 disables),
  `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS` (1800, 0-86400), `SARDEENZ_REBALANCE_BREAKER_THRESHOLD` (3, 1-100),
  `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS` (1800, 1-86400). The audit log gains the `recommendationId` target and records `allowAutoMove`
  (boolean only) in deploy/update params. Contract: `format: uuid` on `RebalanceStateChangedData.recommendationId` (additive).
  `MoveOrchestrationService` gains an additive `addFinishListener`.
