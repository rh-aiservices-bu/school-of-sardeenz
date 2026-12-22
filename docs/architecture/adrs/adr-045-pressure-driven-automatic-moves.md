# ADR-045: Memory Pressure on a Shared GPU Is Relieved by Moving a Model First; the Mode Is a Runtime Setting

## Status

Accepted (2026-12-11). Decisions taken by the project lead in the 2026-12-10/11 design discussion.
Implemented on the milestone **M29: Automatic GPU Rebalancing** by [#415](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/415) (contracts), [#416](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/416)
(move-initiation seam), [#417](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/417) (settings store and mode API), [#418](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/418) (`allowAutoMove`), [#419](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/419)
(memory-report source), [#420](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/420) (pressure detector and policy), [#421](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/421) (rebalancer, ledger,
apply/dismiss, breaker), [#422](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/422) (dashboard page) and [#423](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/423) (deployment, alerts,
documentation); verified in CI and on stub workers by [#424](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/424); the GPU cluster gate is owner-run, pending. Details the implementation settled are folded into Decisions 1,
3, 4, 5, 6 and 7. Extends
[ADR-011](adr-011-worker-capabilities-and-placement.md) (placement: the target of an automatic move
is chosen by the same pipeline) and [ADR-019](adr-019-logical-model-vs-instance-split.md) (the unit
moved is one instance). Amends [ADR-029](adr-029-colocation-hold-and-pressure-stop.md): the
pool-pressure stop stays exactly as decided there, but it is no longer the system's only non-demand
response — a move tier now sits ahead of it. Builds on the measured-only doctrine (#163) and on
[ADR-027](adr-027-shim-memory-device-scope.md) (which per-instance figures may be summed).

Amended (2026-12-20, [#468](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/468)):
the once-per-episode guarantee for the no-target warning and the advisory proposal notice is
stated as at most once per leadership epoch of the episode: a lease flap between the tick's
leadership sample and the ledger's live write-authority check discards the dirty draft (the
trade that publishing stale state is worse than a duplicate notice) and the next epoch can
re-announce the same episode once; bounded to one extra notice per flap, no state corrupted and no
move duplicated (the refusal path stays epoch-fenced). A durable outbox is out of scope; noted in
`docs/usage/operations.md` § *Known behaviour: duplicate notice per epoch*.

Amended (2026-12-16, [#429](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/429) / M32):
decision 6 gains the refused-start backoff and its once-per-episode notice; decision 7's dismissal
lifetime is rewritten (`DISMISSED` is terminal, suppression ends with the episode, and `off` no
longer "expires" a dismissal), its frozen clause gains the deferred breaker edge, and a stored ledger
that predates the suppression marker has that marker derived on load, so an upgrade does not lift a
live dismissal.

## Context

An operator can already move one ACTIVE instance to an explicit worker and device set: a durable,
leader-fenced, make-before-break transaction (`move-orchestration.ts`) starts a replacement, cuts
traffic over, drains the source and reaps it. Nothing initiates that transaction except a person.

The only self-initiated response to a crowded device is ADR-029's pool-pressure stop: a drain-free
teardown that cuts in-flight requests, triggered by the kvcached pool's `usedBytes/totalBytes`.
Three facts make that signal insufficient as the platform's only pressure sensor:

- **The fleet is mixed.** Generative runners (vLLM, with or without kvcached) and predictive
  runners (MLServer) share the platform. Non-elastic models can share a device by plain byte-fit,
  and their real usage can drift above the declared `requiredMemory`. A pool ratio exists only on
  kvcached devices.
- **Under kvcached, physical usage is live.** KV memory is consumed only when needed, so the NVML
  device figure tracks weights plus the KV memory actually in use (Gate 9b: two co-located models
  at 5.9 of 23 GiB). It is the figure that decides whether the device runs out of memory.
- **The pool total is virtual and not net of weights.** In the Gate 9b run the pool total was about
  90% of the device regardless of the weights loaded, so physical memory can be exhausted while the
  pool ratio is far below its threshold. (An inference from that run's numbers, not a measured
  saturation; the stress evidence ADR-029 asks for is still outstanding.)
  [ADR-047](adr-047-per-runner-kvcached-pools-physical-device-figures.md) has since made the
  reported pool total physical: the worker bounds it by the device's memory.

A second gap is operational: every policy knob in the control plane is a boot-time environment
variable. An administrator cannot turn a behaviour on or off without a rollout, and there is no
place to add further operator-selectable policies.

## Decision

1. **Pressure is measured physical memory on a shared device; the kvcached pool ratio is a
   secondary trigger.** The primary signal is the device's NVML `usedBytes/totalBytes`, for every
   runner type. Where a device reports a kvcached pool, `kvCache.usedBytes/kvCache.totalBytes` is
   evaluated as well, and either signal can open an episode. When both trigger, device memory is the
   episode's signal; an open pool episode escalates to device memory (keeping its `since`) when the
   device later crosses the memory threshold. A signal is acted on only when
   - the worker's report is fresh (a stale budget is absent telemetry, as in ADR-029),
   - the figure is a real measurement — the worker memory report gains a `source` marker, and a
     ledger-simulated report (no NVML) never triggers outside an explicit dev opt-in. A worker stamps
     `nvml` only when its device fleet was itself NVML-detected and every device was NVML-sampled in
     that report: a configured fleet is never `nvml`, a failed or partial read makes the whole report
     `simulated`, and a report without the marker (an older worker) is unknown and treated as not
     measured,
   - the device's co-location group (`coLocationGroup`, the single derivation) holds at least two
     members — moving the only tenant relieves nothing.

   GPU utilisation and proxy-side latency are not signals in this decision.

2. **The policy is reactive, with hysteresis and a debounce.** A device opens a pressure episode
   after its ratio stays at or above the move threshold for N consecutive leader ticks, and the
   episode closes when the ratio falls to or below the release target. Defaults: threshold 80%,
   release target 70%, debounce 3 ticks; the release target must be below the threshold, and the
   pool trigger's threshold must be below ADR-029's stop threshold when that feature is enabled
   (both validated at boot). Nothing is moved to even out or defragment an unpressured fleet. The
   decision logic sits behind a named policy interface with one implementation, `pressure-relief`,
   so later operator-selectable policies are additions.

3. **The model moved is the smallest one that is sufficient; idle wins ties.** Candidates are the
   ACTIVE members of the pressured device's group whose model allows automatic moves, that hold no
   other operation claim, that have been ACTIVE for a minimum time, that are out of their post-move
   cooldown (model-wide after an `APPLIED` balancer move; only toward the failed target device after
   a `FAILED` one, see Decision 6), that no open recommendation for another device already names,
   and for which a target exists. A candidate's footprint is its **runner-scope** measured
   bytes on the pressured device (ADR-027: a device- or unknown-scope row is never used, so such a
   candidate is skipped). With `excess = usedBytes − releaseTarget × totalBytes`:
   - among candidates whose footprint ≥ excess, take the smallest; candidates within 10% of that
     footprint are tied and the least recently used wins (`lastInferenceAt`, never-used first);
   - if no single candidate is sufficient, take the largest candidate that can be placed, and
     re-evaluate after that move completes;
   - on a pool-triggered episode per-model pool bytes do not exist (ADR-027 non-goal), so only
     members of an elastic-sharing runner type are candidates and the order is least recently used
     first, then smallest footprint.

   This is the "minimization of migrations" selection of the VM-consolidation literature. Pinned
   models are **not** exempt: pinning forbids eviction, and a move keeps the model serving.

4. **The target is chosen by the placement pipeline, emptiest device first.** Targets pass
   `PlacementPipeline`'s existing health, runner-type, hardware and capacity filters, by plain
   byte-fit only — an automatic move never consumes elastic co-location headroom. In addition a
   target device must not be one of the source's devices, must report fresh, real telemetry, must
   not be in an open episode, and its projected committed usage
   (measured use plus in-flight reservation holds, i.e. `totalBytes − availableBytes`, plus
   `footprint`) must stay at or below the memory release target (also on a `kv-pool` episode). Survivors are ordered per device by
   available bytes, emptiest first, across workers and within a worker (an optional placement
   ordering hook used only by the balancer; other placement callers are unchanged). For
   tensor-parallel moves, workers are ranked by the free bytes of the N emptiest eligible devices
   (N = tensor-parallel degree); each chosen device must still pass the release-target
   projection. Weights impose no constraint: they sit on one shared claim every worker mounts
   (ADR-042).

5. **An automatic move is the existing move transaction, initiated by the control plane.** The
   move-initiation steps that live in the HTTP route (admission checks, durable `MoveOperation`,
   replacement launch) are exposed to the reconciliation loop unchanged; there is one
   implementation and the route keeps its leader gate as its first statement (ADR-037). At most one
   balancer-initiated move is in flight cluster-wide: the tick starts nothing while a recommendation
   is `APPLYING` or any move operation exists, manual moves included. An administrator may still
   apply a recommendation while a balancer move runs; the move path itself refuses a second move of
   the same model. System-initiated moves emit an audit line
   with the actor `system:rebalancer`.

6. **A move that cannot happen never becomes a stop.** If the selected candidate has no target the
   next candidate is tried; when none can be placed the episode is recorded as having no remedy and
   the administrator is notified once per leadership epoch of the episode — see the duplicate-notice
   note below (notification, cluster event, metric). A refused
   automatic start backs off per episode rather than retrying every tick: the delay starts at one
   shipped tick (30 s) and doubles to a 15 min cap, so the refusals of a persistent determinism cost
   at most 8 attempts in the first hour and 100 in the first day. The backoff lives on the shared
   episode, so a promoted leader does not reset it, and the administrator is notified once per
   episode, never once per attempt: the notice is raised only for a backoff the shared ledger holds,
   a successful start that supersedes an unannounced notice re-arms that episode's one notice (the
   delay itself restarts at 30 s), and a closed episode drops a notice that was never announced. A
   refusal is never a stop. A move that starts and fails is
   cleaned up by the existing transaction with the source still serving;
   the model/target-device pair enters a cooldown, and a run of consecutive failures of
   balancer-initiated moves (administrator-applied moves do not count) opens a breaker that
   pauses automatic execution for a window and notifies. This feature never stops, sleeps or evicts
   a model. ADR-029's pool-pressure stop remains a separate opt-in with its own higher threshold;
   when both are enabled the balancer step runs before the stop evaluator in the tick, so moves get
   the first chance.

7. **The mode is a three-state runtime setting: `off`, `advisory`, `automatic`.** It is stored in a
   generic key/value settings table in Postgres, read by every replica, changed through the API and
   the dashboard by an administrator, and audited. An environment variable supplies only the
   default used while no row exists; that default is `off`, so an upgrade moves nothing. (One
   boot-time effect is new: the pool-threshold cross-check of Decision 2 runs whatever the mode, so an
   installation running ADR-029's stop at a threshold of 80% or lower must lower
   `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` before upgrading, or the control plane does not
   start.)
   Thresholds, debounce, cooldowns and breaker limits stay boot-time environment variables for now.
   In `advisory` the balancer records a recommendation and stops; an administrator applies it
   (the ordinary move path, which re-validates everything) or dismisses it, and a dismissal
   suppresses new proposals for that device until its episode closes (an escalation from the pool
   signal to device memory keeps the episode, and so the dismissal). The suppression is an internal
   marker on the open episode (never a record property, never served by `GET`); the record itself
   stays `DISMISSED` and is never rewritten to `EXPIRED`, so it is counted once as `dismissed`. In
   `automatic` the same record is created and executed immediately, and becomes the history of what
   was moved and why.
   Recommendation records live in a shared, leader-written store that every replica serves.
   Switching to `off` expires open **proposals** and closes every episode in one write; closing the
   episodes ends every dismissal's suppression and the dismissed records keep their status; nothing
   is written while the mode stays `off`. While the settings store cannot be read, the mode
   API answers `503` and the balancer is frozen: it proposes, starts and expires nothing, keeps its
   episodes, dismissals and debounce state, and only settles moves already running. This freeze
   (rather than treating an unreadable store as `off`) was ratified by the project lead
   2026-12-11 (O27): wiping current data (open recommendations, dismissals, episodes) would have
   worse effects than the outage itself. While frozen the breaker's transition is neither announced
   nor published: the edge is deferred, not consumed, and is announced on the first non-frozen tick
   whose live state differs from the last evaluated one — a leader that never evaluated the previous
   state (a process frozen from boot, or a replica promoted during the freeze) announces nothing.
   Both the breaker gauge and the pressured-devices gauge hold their last evaluated value across a
   frozen tick, except that a leadership change during the freeze resets both to `0` until the first
   non-frozen tick re-evaluates them. An explicitly stored `off` is the only mode change that
   expires open proposals — it also closes every episode in one write — while an ordinary tick still
   expires a proposal whose episode closes or whose decision no longer holds; a dismissal is never
   expired.

8. **Each model carries an `allowAutoMove` flag, default true, independent of `pinned`.** A model
   with the flag off is never a candidate. It is part of the model configuration (deploy, update,
   export/import).

## Consequences

- **The control plane gains its first runtime-mutable policy.** The settings table is the pattern
  for the next one; anything read from it must tolerate changing between two ticks, and must be
  read from the store, never cached across a leadership change.
- **A move is a preventive tool, not an emergency one.** It needs the model's full
  `requiredMemory` free on the target while the source still runs, and relief arrives only after a
  cold start. The move threshold is therefore deliberately lower than any stop threshold.
- **Physical pressure with no possible move has no automatic last resort.** ADR-029's stop only
  watches the pool ratio. Accepted for this decision; an NVML-driven last resort would be a new
  destructive behaviour and needs its own ADR.
- **Trap for a future engineer:** "let the balancer stop the victim when no target fits" looks like
  completing the feature. It converts an administrator's consent to relocation into consent to
  cutting requests, and is rejected here (Decision 6).
- **Trap:** summing device-scope measurements to size a candidate re-opens the ADR-027
  double-count. Candidates without a runner-scope row are skipped, not estimated.
- **Trap:** re-deriving "who shares this device" or "where does this model fit" inside the balancer.
  `coLocationGroup` and `PlacementPipeline` are the only derivations.
- **Workers without NVML are invisible to the balancer** in production. The `source` marker makes
  that explicit instead of letting a ledger-simulated figure pass as a measurement.
- **Advisory mode is the tuning instrument.** The default thresholds are starting values; the
  recommendation history shows what automatic mode would have done before it is trusted.

## Non-goals

- Spreading load across an unpressured fleet, consolidation, or demand-driven defragmentation
  ("move a model out of the way so a deploy fits") — candidates for later policies behind the same
  interface.
- Compute-saturation or latency signals, and victim selection by "which model is growing" (needs
  per-instance history the control plane does not keep).
- Moving SLEEPING instances (the move transaction requires an ACTIVE source, and a sleeping
  instance's weights are in host RAM).
- Changing ADR-029's stop trigger, thresholds or drain-free posture; whether that trigger should
  also read NVML is left open.
- Making thresholds runtime-mutable.
