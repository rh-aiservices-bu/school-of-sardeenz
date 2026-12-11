# ADR-043: A Proven-Vanished Worker Retires Its Instances' Ledger Rows

## Status

Accepted. Implements [#403](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/403)
(M28). Amends [ADR-038](adr-038-evidence-based-ledger-pruning.md) decisions 2 and 8 (and the
matching consequences): row lifetime keeps its "evidence, never elapsed time" rule but gains a
**second, evidence-gated owner**, the vanished-worker reap. [ADR-044](adr-044-owned-error-teardown-scope.md)
fixes which instances that owner may admit.

## Context

A dev-cluster upgrade on 2026-12-08 repinned the control plane to two replicas while the worker
Deployment stayed `strategy: Recreate`. Two engines died with the old worker pod and the dashboard
kept showing the models **ACTIVE** although their processes were gone:

- the worker id **is** the pod name (`deployment/sif-runner/worker-deployment.yaml`), so `Recreate`
  produces a new id, and the dying worker deletes its own `workers:<id>:*` registration;
- every control-plane replica in that apply started with an empty in-memory pool, and
  `discoverWorkers` only adds workers whose `info` key it scans, so the old id was never discovered;
- every reap step requires pool membership (`handleDeadWorkers` iterates the pool's stale
  heartbeats; `reconcileMissingRunners` and `recoverAmbiguousStarts` defer unknown workers to "the
  dead-worker path's jurisdiction"; `recoverStuckInstances` covers transitional states only;
  `reconcileInstanceTable` prunes only rows with no Redis record).

Consequences of that gap: `POST /models/<name>/stop` and a non-forced `DELETE` answered
`worker <id> is unknown`, the stale routing endpoint answered 502 instead of 503, the Redis instance
records stayed `ACTIVE` forever, the ledger rows were retained, and they counted toward a
recovery-stall episode. The same shape reproduces on any control-plane restart or failover that
overlaps a worker replacement — and, more generally, for any worker whose `info` key expired while
no control plane was running.

ADR-038's rule did not cover it for a good reason: it forbids deleting a row on **presumption**
(no heartbeat, a flush, elapsed time) because those are the shapes that can destroy the record of a
runner still holding VRAM. The vanished-worker case offers a different answer — the worker's own
registration key, read from a **completed** scan — which is the worker's liveness statement rather
than an inference from silence.

## Decision

### 1. Discovery reports what it saw, and only a completed scan is evidence

`WorkerPoolService.discoverWorkers()` returns
`DiscoveryOutcome = { ok: true; workerIds: string[] } | { ok: false }`. `ok: true` means the SCAN
reached cursor zero; `workerIds` is built from the scanned `info` **keys**, never parsed payloads,
so a malformed or unreadable blob still proves that the worker is registered (#286). An empty key
space is a legitimately empty scan (`{ ok: true, workerIds: [] }`); a null batch read is
`{ ok: false }`; a thrown read surfaces as `undefined` through the caller's `safeStep`. Neither
failed shape is evidence.

### 2. One leader-only step reaps instances of a proven-vanished worker

`reapVanishedWorkerInstances` runs in the reconciliation tick **after** `reconcileMissingRunners`
and **before** state recovery and the instance-table prune, only on the leader. A worker is
*proven vanished* when it is absent from **both** the pool (any status — an in-pool `OFFLINE`
worker remains `handleDeadWorkers`' case) **and** the tick's completed scan, for
`SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive proving ticks (default 3, range 1–60; about
60–90 s at the default 30 s interval, which is an order of magnitude above the ≤5 s a live worker
needs to re-register a lapsed key).

The proof chain resets on: a positive observation (before any fallible inventory read), a failed or
thrown scan, a tick that observed follower status, and a tick with no candidate for that worker.
Leader handoff re-arms it.

### 3. Cleanup mirrors the dead-worker path and retires the ledger row

Per instance, in order: transition to `ERROR` (`Worker <id> is no longer registered`), remove the
instance's routing endpoint, refresh the model's routing state, remove the Redis record with the
audited `worker-unreachable` disposition, release the instance's VRAM reservations, then delete the
Postgres row. One `WORKER_LEFT` and one notification are published per **continuous absence**,
claimed jointly with `handleDeadWorkers`; a partial cleanup publishes nothing and retries.

The ledger delete is this record's amendment to ADR-038. The dead-worker path keeps ADR-038's
retention untouched (`No instanceRepository.delete here (#241)`), and a failed or missing ledger
delete leaves Redis-gone + row-present, which is exactly the state in which the #241 inconclusive
rule and the #328 mass-divergence guard refuse to prune. This path never forces that prune.

## Consequences

- Row lifetime now has two **evidence-gated** owners with distinct dispositions: `worker-unreachable`
  after proof (this record) versus presumption-and-retain (ADR-038).
- The residual is explicit: a live worker **partitioned from Redis** for the whole window is
  indistinguishable from a vanished one and loses its records and rows; its runners are then stopped
  by the unclaimed sweep rather than re-adopted. This is the issue's stated design — the registration
  key is the worker's own liveness statement — and it is documented for operators in
  [`operations.md` § Stalled recovery](../../usage/operations.md#stalled-recovery).
- The confirmation window, the in-flight teardown ownership and the departure claim are **per
  control-plane process**. A leader handoff can only delay a reap (never hasten one), and a
  departure straddling a handoff can be announced once per replica. Documented, not persisted.
- No schema, migration or contract change; `ClusterEventType` is reused (`WORKER_LEFT` with a
  distinct message) rather than extended.

## Non-goals

- Time-based retirement of ledger rows, or any deletion on elapsed time rather than a completed scan.
- Persisting the confirmation window, the teardown ownership or the departure claim in Redis.
- Retiring rows for shapes the step cannot prove (in-pool `OFFLINE`, null-`workerId`, non-terminal
  states outside the admitted scope of ADR-044).
- A dedicated cluster event type for a vanished worker.

## References

- Issue [#403](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/403); incident found
  during the 2026-12-08 dev-cluster upgrade.
- [ADR-038](adr-038-evidence-based-ledger-pruning.md) — evidence-based pruning and retention.
- [ADR-044](adr-044-owned-error-teardown-scope.md) — which instances this path may admit.
- [#286](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/286) — inconclusive is never
  evidence; [#240](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/240) — worker key
  TTL/deregister.
- `control-plane/src/services/reconciliation.ts`, `worker-pool.ts`, `control-plane/src/config.ts`.
