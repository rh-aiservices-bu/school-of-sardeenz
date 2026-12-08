# ADR-038: The Instance Ledger Is Pruned and Reaped Only on Positive Evidence

## Status

Accepted. Implements [#241](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/241)
(M23). Refines [ADR-009](adr-009-state-and-persistence.md)'s "who owns shared state" rule for the
instance ledger and the runner registry. Amended by
[ADR-043](adr-043-proven-vanished-worker-row-retirement.md): decisions 2 and 8 (row lifetime, "no
automatic retirement") gain one evidence-gated exception, the proven-vanished worker reap.

## Context

Postgres holds the durable instance ledger (`instances` rows) and Redis holds the live runtime state
(`InstanceState` records, worker heartbeats, the routing map). They are normally written together;
a Redis loss decouples them, and the reconciliation tick that runs on the leader is what notices.

Three properties of the pre-#241 tick made that recovery unsafe:

- **The mass-divergence guard cleared globally.** `reconcileInstanceTable`
  (`control-plane/src/services/reconciliation.ts`) refuses to prune only while Redis holds **zero**
  instance records. The first record a fast worker re-registers re-arms it, so on the next tick a
  slow worker's rows are pruned, and two ticks later `reconcileUnclaimedRunners` stops that worker's
  live runners. A guard scoped to "the episode" cannot express "this row's worker has not been heard
  from yet".
- **A missing heartbeat was treated as death.** `handleDeadWorkers` mapped an absent heartbeat key to
  `OFFLINE` with no grace and deleted the worker's ledger rows — and a Redis flush empties every
  heartbeat key, so the flush tick itself purged the evidence the recovery needed. It ran upstream of
  any recovery step.
- **Recovered instances could not be driven through the state machine.** `VALID_TRANSITIONS`
  (`services/model-lifecycle.ts`) has no `PENDING → ACTIVE` or `PENDING → SLEEPING` edge, so a row
  whose Redis record vanished cannot be transitioned back into service; only a full record write can
  do it.

The alternative designs are worse for the same reason the incident happened: any rule that deletes on
the absence of evidence (an episode boundary, a timer, a heartbeat gap) reproduces the failure with a
different trigger.

## Decision

1. **A ledger row is deleted only on positive evidence.** The prune requires the row's worker to be
   **reachable** and its `GET /runners` answer to **not contain** the instance id. A worker that is
   absent from the pool, unreachable, or answers inconclusively (`reconcileUnclaimedRunners`'s #286
   rule) keeps its rows and the tick logs and counts them. The old global guard stays as
   belt-and-braces, but it is no longer what keeps rows alive.
2. **One step owns row lifetime.** `handleDeadWorkers` no longer deletes `instanceRepository` rows; it
   clears the Redis record, marks the instance `worker-unreachable`, and releases its reservations. A
   worker that is merely late is re-adopted from the surviving row on the next tick; a worker that is
   gone leaves its rows to the operator.
3. **The runner sweep never stops a claimed runner.** Its claimed set is **Redis records ∪ Postgres
   rows**, so a live runner whose ledger row survived is never treated as unclaimed.
4. **Recovery runs every tick and is cheap.** A new `StateRecoveryService`
   (`control-plane/src/services/state-recovery.ts`) considers only rows with no Redis record, unions
   the ledger's `worker_id`s with the worker pool (the pool alone is empty on the flush tick), and
   takes one `GET /runners` snapshot per reachable worker. Verdicts are `adopt-ready`,
   `adopt-sleeping`, `runner-absent`, `worker-unreachable` and `ambiguous` (STARTING/unknown). The
   step runs after `reconcileMissingRunners` and **before** `reconcileInstanceTable`; the runner
   sweep runs after both.
5. **Rehydrate, do not transition.** A new `rehydrateInstance` primitive
   (`services/model-lifecycle.ts`) writes a fully populated `InstanceState` with `SET NX`, so a
   concurrent create races safely to one winner and a second flush is a no-op. Inputs are the ledger
   row, the `RunnerSummary` (host/port/engine port only for READY), the runner's `/sleep-status` for
   SLEEPING vs ACTIVE, and the **protocol from `models.runner_type`** through
   `CatalogService.resolveRunnerMetadata`.
6. **Unresolvable protocol defers adoption.** A new routing entry must never fall back to the Lua
   default `openai`: every `/oip` model would be re-adopted broken, because the proxy's resolver
   rejects a mismatched surface. When the catalog cannot be resolved, that model's adoption is
   skipped for the tick and retried on the next one.
7. **Routing is rebuilt, never written.** Re-adoption refreshes the routing map per affected model
   through `refreshModelRoutingState`; nothing writes routing entries directly.
8. **A permanently gone worker's rows are kept, and the operator is the exit.** After
   `recoveryStalledAfterTicks` (config, default 10) consecutive unadopted ticks a row is counted and
   the leader publishes `ClusterEventType.RECOVERY_STALLED` (one event per instance per episode) and
   sets `sardeenz_control_plane_recovery_stalled`. There is **no** automatic retirement: the operator
   retires the worker's models through the existing leader-gated delete/stop API, which removes rows
   and records (`docs/usage/operations.md`). The guard's refusal counter is split into
   `refused_row_guard` / `refused_runner_sweep` so the two mechanisms are distinguishable.
9. **Bounded work per tick, never dropped work.** Adoption is capped at
   `RECOVERY_MAX_ADOPTS_PER_TICK` (50). Rows past the cap carry **no verdict** this tick: they are
   tracked as `unclassified` and excluded from the episode-clear path, so a skipped row neither
   resets its stall counter nor suppresses its event.

> **M28 note (#403).** Decision 1's "absent from the pool" row-retention rule and decision 8's "no
> automatic retirement" now have one documented exception: a worker proven vanished by
> `SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive completed `info`-key scans has its instances'
> rows deleted ([operations.md § Stalled recovery](../../usage/operations.md#stalled-recovery)).
> [ADR-043](adr-043-proven-vanished-worker-row-retirement.md) records the amendment;
> [ADR-044](adr-044-owned-error-teardown-scope.md) fixes which instances that path may admit.

## Consequences

- A Redis flush with a worker one heartbeat late is invisible to users: its rows survive, its runners
  keep running, and the instance is re-adopted (with its real protocol) when the worker answers.
- A worker that never returns leaves visible, counted, alerting rows that block operations on its
  models until an operator deletes them. That is a deliberate leak: the alternative, a time-based
  auto-retire, can destroy the record of live runners after a long partition, and the control plane
  has no positive "this worker is gone" signal (worker RBAC is leases only).
- Reconciliation cost grows with the number of rows without a Redis record, one `GET /runners` per
  reachable worker per tick, sequential. A large permanently-gone worker set is bounded by the tick
  timeout, not by the cap.
- The recovery path depends on two existing external answers staying truthful: `GET /runners` (the
  registry) and the runner's `/sleep-status`. Both are treated as inconclusive on any failure, so a
  broken worker degrades to "keep the rows", never to "delete them".

## Non-goals

- Episode-scoped state (an "in recovery" flag, an epoch counter, a guard that clears on the first
  record): the failure it would prevent is exactly the one it re-creates.
- Time-based automatic retirement, or any deletion based on elapsed time rather than an answer.
- A repair/`reconcile` HTTP endpoint: the operator tool is the existing leader-gated delete/stop API.
- Changing the instance or state schema, or adding a migration.
