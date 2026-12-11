# ADR-044: Vanished-Worker Teardown Admits Only the ERROR Records It Owns; Ownership Is Instance-Scoped

## Status

Accepted. Implements the admission model behind
[#403](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/403) (M28). Refines
[ADR-019](adr-019-logical-model-vs-instance-split.md)'s per-instance model for the teardown path
and applies [ADR-043](adr-043-proven-vanished-worker-row-retirement.md) (the step's authority to
retire rows).

## Context

ADR-043 reaps instances of a worker proven absent from the pool and from consecutive completed
`info`-key scans. The issue's first cut scoped admission to `ACTIVE` and `STARTING` instances with a
non-null `workerId`. Two shapes escape that scope, and one widening breaks a different invariant:

- **A start that times out during the window.** `recoverStuckInstances` runs earlier in the same
  tick and flips an overdue `STARTING` instance to `ERROR`. It then no longer matches an
  `ACTIVE`/`STARTING` filter, and nothing else retires it: the instance-table prune skips a row with
  a Redis record, and the orphan pass does not apply while the model exists.
- **A cleanup that fails after its ERROR write.** The transition persists first (so the audit says
  why). If a later step fails, the record is already `ERROR`, so the next tick excludes it and the
  endpoint, reservations and row leak.
- **Widening to "state `ERROR`" is wrong.** `handleDeadWorkers` deliberately skips instances already
  in `ERROR` (its filter is `isActiveOrTransitional`) and retains their rows per ADR-038. A filter
  that admits every `ERROR` instance of an unobserved worker adopts exactly those retained rows,
  deletes them and announces the same departure a second time.

So state alone cannot decide admission: the distinguishing fact is **who took responsibility for the
teardown**.

## Decision

### 1. Admission is ownership-driven, not state-driven

An instance is a candidate when its `workerId` is non-null, its worker is unobserved in this tick
(pool ∪ completed scan), and either:

- its state is `ACTIVE` or `STARTING` (this path claims it), or
- its state is `ERROR` **and** `vanishedInstanceOwners` maps its instance id to that worker.

`ERROR` rows the path never claimed — including everything `handleDeadWorkers` retained — are never
admitted. A new lifecycle state must decide ownership explicitly rather than inherit it.

### 2. Ownership is claimed before any fallible step and survives resets

`vanishedInstanceOwners` (instance id → worker id) is written when an instance is **selected**,
before any fallible or destructive call. It survives ticks that observe follower status, failed
scans (`{ ok: false }` or a thrown read), and inventory reads that transiently miss the instance:
ownership is dropped only after `max(3, workerVanishedAfterTicks)` consecutive reads that do not
return it while its worker stays unobserved — one tolerant miss is not evidence that another path
retired the record (#286). It is also dropped when the worker is observed again (its record is then
another path's or the operator's), and when the cleanup completes.

### 3. An owned ERROR retries immediately; the retry tick is a proving tick

An owned `ERROR` instance is retried on the next tick whose scan completed and shows the worker
absent, without waiting a fresh confirmation window — its worker's absence is already proven and the
only thing a reset cleared is this leader's counter. That tick carries the same completed,
key-derived scan as any other, so it counts toward the window for the worker's other instances: an
`ACTIVE` sibling is still reaped on the Nth consecutive proving tick, not earlier.

### 4. The stuck-timeout path defers a STARTING instance to this one

`recoverStuckInstances` takes the tick's discovery outcome and skips the deploy timeout for an
overdue `STARTING` instance whose worker is non-null, absent from the pool, and not proven
registered by this tick's scan (a failed scan also defers — no evidence either way). The instance
stays `STARTING`, is claimed by the vanished path, and is retired when the window matures. Pooled
workers, scan-proven workers and null-`workerId` instances keep the plain timeout. `DRAINING` and
`STOPPING` are unaffected: they keep their timeout → `ERROR` path, which this path never admits.

### 5. One departure claim, shared and process-local

`announcedWorkerDepartures` is claimed by whichever path announces a worker's departure
(`handleDeadWorkers` claims it even when some of its per-instance cleanups failed) and is cleared
when the worker is observed again, on every replica. One `WORKER_LEFT` and one notification are
therefore published per continuous absence, across both paths and across repeated or partial
cleanup attempts. Like the window itself, the claim is per control-plane process (ADR-043's
documented limitation).

### 6. Publication requires a complete pass

Per worker, the departure is announced only when every selected instance was cleaned this tick; with
any failure the counter is kept at the threshold (immediate retry), a warning is logged, and nothing
is published. A tolerant inventory that hides a sibling therefore cannot produce a premature
announcement.

## Consequences

- Admission no longer depends on a state list that other steps can move; the invariant is "own it or
  leave it".
- The `#241` retention rule keeps its exclusive owner for every shape this path does not own, and
  the dead-worker path keeps its no-delete behaviour.
- `STARTING` instances of a vanished worker outlive the deploy timeout by design (bounded by the
  window); a pooled or scan-proven worker's timeout is unchanged.
- Tick arithmetic (which tick retries, which tick reaps a sibling) is pinned by tests so a future
  reordering cannot silently change it.
- Bookkeeping is per process; a handoff loses ownership and the claim, which can only delay a reap
  and can duplicate at most one announcement per replica.

## Non-goals

- Persisting ownership or the departure claim in Redis.
- Admitting arbitrary `ERROR` rows, or changing `handleDeadWorkers`' retention.
- Changing lifecycle edges (there is no `ERROR → ERROR` transition).
- Retiring `DRAINING`/`STOPPING` instances through this path.

## References

- Issue [#403](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/403).
- [ADR-043](adr-043-proven-vanished-worker-row-retirement.md) — the proven-vanished authority.
- [ADR-019](adr-019-logical-model-vs-instance-split.md) — per-instance state and placement.
- [ADR-038](adr-038-evidence-based-ledger-pruning.md) — row retention and its guards.
- `control-plane/src/services/reconciliation.ts` (`reapVanishedWorkerInstances`,
  `recoverStuckInstances`, `handleDeadWorkers`), `control-plane/src/services/model-lifecycle.ts`.
