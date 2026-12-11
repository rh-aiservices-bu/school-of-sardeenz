# ADR-045: Memory Pressure on a Shared GPU Is Relieved by Moving a Model First; the Mode Is a Runtime Setting

## Status

Proposed (2026-12-11). Decisions taken by the project lead in the 2026-12-10/11 design discussion;
implementation is tracked in the GitHub milestone **M29: Automatic GPU Rebalancing**. Extends
[ADR-011](adr-011-worker-capabilities-and-placement.md) (placement: the target of an automatic move
is chosen by the same pipeline) and [ADR-019](adr-019-logical-model-vs-instance-split.md) (the unit
moved is one instance). Amends [ADR-029](adr-029-colocation-hold-and-pressure-stop.md): the
pool-pressure stop stays exactly as decided there, but it is no longer the system's only non-demand
response — a move tier now sits ahead of it. Builds on the measured-only doctrine (#163) and on
[ADR-027](adr-027-shim-memory-device-scope.md) (which per-instance figures may be summed).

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
     ledger-simulated report (no NVML) never triggers outside an explicit dev opt-in,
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
   cooldown, and for which a target exists. A candidate's footprint is its **runner-scope** measured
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
   `footprint`) must stay at or below the release target. Survivors are ordered per device by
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
   balancer-initiated move is in flight cluster-wide. System-initiated moves emit an audit line
   with the actor `system:rebalancer`.

6. **A move that cannot happen never becomes a stop.** If the selected candidate has no target the
   next candidate is tried; when none can be placed the episode is recorded as having no remedy and
   the administrator is notified once per episode (notification, cluster event, metric). A move
   that starts and fails is cleaned up by the existing transaction with the source still serving;
   the model/target pair enters a cooldown, and a run of consecutive failures opens a breaker that
   pauses automatic execution for a window and notifies. This feature never stops, sleeps or evicts
   a model. ADR-029's pool-pressure stop remains a separate opt-in with its own higher threshold;
   when both are enabled the balancer step runs before the stop evaluator in the tick, so moves get
   the first chance.

7. **The mode is a three-state runtime setting: `off`, `advisory`, `automatic`.** It is stored in a
   generic key/value settings table in Postgres, read by every replica, changed through the API and
   the dashboard by an administrator, and audited. An environment variable supplies only the
   default used while no row exists; that default is `off`, so an upgrade changes no behaviour.
   Thresholds, debounce, cooldowns and breaker limits stay boot-time environment variables for now.
   In `advisory` the balancer records a recommendation and stops; an administrator applies it
   (the ordinary move path, which re-validates everything) or dismisses it, and a dismissal
   suppresses new proposals for that device until its episode closes. In `automatic` the same
   record is created and executed immediately, and becomes the history of what was moved and why.
   Recommendation records live in a shared, leader-written store that every replica serves.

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
