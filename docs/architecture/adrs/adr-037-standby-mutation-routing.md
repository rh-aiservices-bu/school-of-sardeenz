# ADR-037: Standby Mutations Route by Retry, Not by a Leader-Only Service

## Status

Accepted. Implements [#329](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/329)
(M23). Implements the control-plane standby of
[ADR-007](adr-007-redundancy-and-scaling.md) and narrows how a standby's mutations are routed.

Amended 2026-12-16
([#447](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/447)) — decision 4 and the
BFF consequence: the `NOT_LEADER` retry class gets its own budget on the two leader-gated
rebalancing mutations; the proxy is unchanged.

## Context

A Kubernetes Lease makes exactly one control-plane replica able to act: reconciliation, deploys,
evictions, moves and wakes are leader-only. Until now the Deployment ran a single replica with
`strategy: Recreate` because `/readyz` gated on holding the Lease — a surge pod could never become
Ready, so a rollout wedged and no standby ever existed.

Three facts bound the options:

- **A Service selector cannot read a Lease.** Kubernetes has no built-in way to route to the pod
  that holds a `coordination.k8s.io` Lease, and a leader-only Service would mean a second,
  hand-maintained endpoint set that silently empties during a handover.
- **A follower has no address another pod may trust for a redirect.** Leadership is observable only
  in-process; there is no registry of "who is the leader now" that a client could resolve, and
  inventing one adds a second source of truth for the same fact.
- **The refusals already exist and are safe.** All 15 leader-gated routes throw
  `ControlPlaneError.notLeader()` — `503 { code: "NOT_LEADER" }` — as their first statement, before
  reading state or dispatching work. A refusal therefore costs one round trip and claims nothing,
  which is what makes a blind retry safe where a 409 or a 500 would not be (the work may already
  have happened).

The clients that mutate through the Service also had the failure mode this design had to fix: the
proxy's wake trigger and the dashboard BFF's control-plane client used one keep-alive connection
pool, so a retry could reuse the dead leader's socket, and neither retried at all.

## Decision

1. **Readiness means "dependencies reachable".** `/readyz` reports Redis and Postgres; leadership is
   informational (`checks.leader` = `leader|follower`, `checks.lease_failures`) and already exported
   as `sardeenz_control_plane_leader_is_leader`. A follower is Ready and inert, so it joins the
   Endpoints and serves every non-leader-gated route.
2. **Two Ready replicas behind the existing Service.** `replicas: 2` with `RollingUpdate`
   (`maxSurge: 1`, `maxUnavailable: 0`) and a PodDisruptionBudget `minAvailable: 1`. No
   `sessionAffinity`, no leader-only Service, no redirect.
3. **Leader-gated routes keep answering `503 NOT_LEADER` before doing any work.** The gates stay the
   first statement of their handlers; a gate that moved behind work would make the client retry
   unsafe and is a defect.
4. **Both clients retry on one closed predicate.** Retry only (a) HTTP 503 whose body `code` is
   `NOT_LEADER` — the replica did nothing, so the retry is safe; (b) a transport-level failure
   (connect refused/reset, request error, per-attempt timeout); (c) 502; (d) 504. Every other
   status, including 500, 409 and 400, is returned to the caller. Each attempt goes out on a
   **fresh connection** (proxy: `pool_max_idle_per_host(0)`; BFF: a new undici `Agent` per
   attempt, closed after the body is read), with a per-attempt timeout of
   `max(50 ms, min(5 s, remaining − margin))` and the shared schedule `0/2/5/10/20 s` — five
   scheduled attempts, the first immediate — clamped to the budget the caller already had — the
   proxy's parking timeout, and on the BFF `upstreamTimeoutMs` **except** the two leader-gated
   rebalancing mutations (apply, dismiss), which use `SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS`
   (default 50 000 ms: the 40 s leaderless bound plus one 5 s attempt and slack,
   `max`-clamped against `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` so a misconfiguration can only
   lengthen them). The class split matters as much as the route split: on those two routes only
   a `NOT_LEADER` refusal may extend to the leader budget — it alone may also take the fallback
   final attempt described below — while a transport failure, 502 or 504 is never retried past
   `upstreamTimeoutMs` (an attempt already admitted keeps its ceiling). That single formula
   covers every attempt: the ceiling is `max(50 ms, min(5 s, remaining − 1 s margin))`, so an
   attempt admitted late is clamped by what is left rather than granted its full 5 s. The
   schedule applies to **every** retryable class, `NOT_LEADER` included: a leaderless pair
   answers `NOT_LEADER` until the survivor acquires the Lease, so a zero-delay retry would
   spend the whole attempt budget inside the leaderless window. A _scheduled_ retry only starts
   when the next delay still fits the class-appropriate budget.

   The schedule alone cannot cover the window it exists for, so the leader-gated `NOT_LEADER`
   class is not bounded by it: its fifth attempt lands at 37 s, inside the 40 s a hard kill
   can leave the pair leaderless, and a slow refusal can push that attempt past the window
   entirely. When a leader-gated call's schedule is spent — or its next delay no longer fits
   — and the failure was a `NOT_LEADER` refusal, the loop therefore issues **one clamped
   final attempt** whenever at least the 50 ms floor plus the margin remains, sleeping
   `max(0, remaining − 5 s − margin)`: as late as the remainder funds and never later. Its
   ceiling is whatever the formula above allows from the remainder: a full 5 s when the
   schedule ended at 37 s (the attempt goes out at 44 s at the 50 s default), a clamped
   ~4.75 s when a slow fifth attempt refused at 44.25 s and the attempt must go out at once,
   and as little as the 50 ms floor when the remainder is nearly gone. The client tests script
   a served answer on that attempt to prove it is issued and that its answer — not a BFF
   timeout — is relayed; no test simulates an election.

   What that does and does not promise: a leader-gated `NOT_LEADER` refusal is retried through
   its schedule and, for this class only, through one final clamped attempt inside whatever
   remainder is left, so the call keeps trying past the 40 s leaderless bound for as long as
   its remainder funds an attempt. It cannot promise that every election inside the budget is
   answered — a 44 s final attempt can itself be refused before a 44.5 s election, and a very
   late final attempt can be left too little ceiling to receive one. The budget is the knob for
   more headroom (`SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS`). A flag makes that attempt the last
   one, so a residual refusal can return at 44 s with budget still unused; that call's total
   wait cannot exceed the leader budget (50 s by default), because the delay and the ceiling
   are both computed from the remainder. Retry _admission_ for every other class and every
   non-opted-in call still stops at `upstreamTimeoutMs`, and a spent budget returns the last
   error or upstream answer rather than failing slowly; an attempt admitted before that limit
   keeps its own ceiling, which on an opted-in call is measured against the leader budget (the
   tested shape — four instant refusals, the fifth send admitted under the leader budget, that
   send hanging — ends with `504 UPSTREAM_TIMEOUT` at 42 s).
   The ingress read timeout in front of the BFF must exceed the leader budget, or the browser
   receives a gateway error instead of the residual alert.

   The proxy needs no such final attempt: its parking budget already exceeds the leaderless
   window (decision 5), so its 37 s fifth attempt is not its last word by budget, only by
   schedule — the numbers are in the consequence below.

5. **The proxy keeps the parked herd in flight across attempts.** The retry loop lives inside
   `WakeTriggerClient::trigger_wake`, between the `pending_wakes` insert and the success/failure
   branch, so piggybacked parkers never receive `Failed` from a follower's refusal; the #245
   fan-out fires only after the last attempt fails.

6. **Failover is proved in-process in CI, and measured on a cluster.** Two control-plane graphs over
   the same Redis/Postgres with a flippable leader verdict exercise a refusal followed by a served
   wake and a durable move transaction resumed by the standby; `LeaderElectionService` is unit-tested
   through an injected fetch/base-URL/identity seam against a fake Lease store. The real two-pod
   kill with its parked-request time-to-recover is a documented, cluster-gated procedure
   (`deployment/control-plane/README.md`), not a CI gate.

## Consequences

- A wake trigger that reaches the follower first waits 2 s before its next attempt (then 5, 10,
  20 s if the pair stays leaderless) instead of failing: the parked herd holds its place across
  the attempts, and the default 120 s parking budget absorbs the 62 s worst case. Parked herds
  fire one trigger each (`manager.rs` herd suppression), so this is per herd, not per request.
- A hard kill leaves up to `leaseDurationMs` (30 s) of leaderless window plus up to one renew
  interval (10 s) to acquire the Lease. During it, leader-gated mutations answer 503 and the
  clients retry — with the numbers each client actually runs. The BFF's `upstreamTimeoutMs`
  default of 20 s admits attempts at 0, 2, 7 and 17 s only: the fifth needs 38 000 ms of deadline
  at t = 17 s (43 000 ms for its full 5 s ceiling), which is the gap #447 closed, and the
  schedule's own fifth attempt at 37 s still ends inside the window, which is the second gap #447
  closed. The numbers per client:

  | Client                                | Attempt starts    | Final attempt                                                    | Bound on the total wait                                                                                                                                                                                                                                                                            |
  | ------------------------------------- | ----------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | BFF, `not-leader` on apply/dismiss    | 0, 2, 7, 17, 37 s | one clamped attempt in the remainder (44 s, 5 s, at the default) | leader budget, 50 s by default (never exceeded)                                                                                                                                                                                                                                                    |
  | BFF, a call that did not opt in       | 0, 2, 7, 17 s     | none                                                             | `upstreamTimeoutMs` of admission (20 s by default); the last admitted attempt may still run to its ≤5 s ceiling, so a call can end up to ~25 s after it started                                                                                                                                    |
  | BFF, opted-in call, transport/502/504 | 0, 2, 7, 17 s     | none                                                             | admission still stops at `upstreamTimeoutMs`, but the attempt's ceiling is measured against the leader budget, so the call can end well past it — at 42 s when only the last scheduled attempt hangs, at 49.05 s when refusals run to the last one (both tested), and never past the leader budget |
  | Proxy wake trigger                    | 0, 2, 7, 17, 37 s | none (its budget already exceeds the window)                     | parking budget, 120 s by default                                                                                                                                                                                                                                                                   |

  The two leader-gated rebalancing mutations compose their route disconnect signal with the same
  leader budget, so the route's own 20 s signal no longer cuts their wait short; a refusal the
  loop receives — the residual one included — is relayed unchanged, while the client's
  per-attempt timeout can still end the call with `504 UPSTREAM_TIMEOUT` (tested at 42 s and
  49.05 s). The proxy is unchanged and needs no split: its loop is clamped by the parking budget
  (`SARDEENZ_PARKING_TIMEOUT_SECS`, default 120 s), which already covers the 40 s leaderless
  window and the 62 s all-timeouts worst case (5 × 5 s plus 37 s of delays). Inference to ACTIVE
  models is unaffected because it does not go through the control plane.

- A killed pod's address remains in the Endpoints for a moment, which is why transport errors are in
  the retry predicate, not just `NOT_LEADER`.
- A leaderless pair is Ready and inert — visible as
  `sum(sardeenz_control_plane_leader_is_leader) == 0`; the alert and the runbook entry belong to
  #341 and #250.
- A mutation retried after a 502/504/transport failure may already have executed on the pod that
  died. The control plane's operation fences surface that as 409 (`ConflictReason`) or
  `MODEL_ALREADY_EXISTS`; there is no silent double-execution path.
- The retry schedule is written once per language (Rust `proxy/src/parking/wake.rs`, TypeScript
  `dashboard/server/clients/control-plane.ts`) and mirrored by hand. A cross-language shared module
  would be a new convention for two clients with different budget mechanisms.

## Non-goals

- A leader-only Service, an HTTP redirect to the leader, `sessionAffinity`, or per-replica address
  discovery — each replaces a Lease-derived fact with a second source of truth.
- Automatic leader promotion outside the Lease, quorum, or an etcd-backed alternative.
- Retrying any mutation other than the two client calls named above; no route gains a retry.
- A fake Kubernetes API server for tests, or a pod-kill CI gate.
