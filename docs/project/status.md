# Project Status

Living record of what is delivered and what comes next. Update when a phase or milestone closes.
Last update: 2026-12-22 (**v0.3.0 release prep** — `CHANGELOG.md` cut to `[0.3.0] - 2026-12-22`, `package.json`/`package-lock.json`, `proxy/Cargo.toml`/`Cargo.lock` and the Helm chart `appVersion` bumped to 0.3.0 (chart `0.1.2`); tag pending the `dev` → `main` release merge — see [Releases](#releases)). Before that, 2026-12-16 (**M32 — Rebalancing follow-ups and dashboard polish** merged to `dev`
as `5b781f5` via
[PR #469](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/469)
— see the M32 section below: five follow-ups from M29 — the progress track that rendered full from
the start, a rebalancer backoff with once-per-episode refusal notices and frozen-breaker handling,
a retry budget that keeps a transient `NOT_LEADER` from reaching the operator, a stacked Apply/Dismiss
layout, and the 1440 px table/notice polish — plus the `#465 — Wake on a parked stream and
Playground retention` that merged earlier to `dev` as `7cc015a` via
[PR #466](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/466) with
[ADR-049](../architecture/adrs/adr-049-parked-stream-callback.md) — see the #465 section below: a
`"stream": true` chat completion sent to a sleeping model is answered at once with
`200 text/event-stream` and reports its wake as SSE comments instead of parking silently for up to
120 s and then answering `503`, and the Playground keeps its pane and conversation across a model's
transient states. Before that, **M35 — Base-image security refresh** merged to `dev` as `012b085` via
[PR #463](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/463), published, promoted to
`latest` and runtime-smoked — see the M35 section below: both Debian service images apply
`bookworm-security` at build time in their `runtime` stage (`apt-get update --error-on=any`, a blanket
`upgrade`, then the cache/list purge), the two publish workflows force that stage past the GHA layer
cache so the refresh re-runs on every publish, and
[ADR-048](../architecture/adrs/adr-048-build-time-security-updates.md) amends ADR-030's provenance
claim. The 51 fixable Debian findings per service image are **zero** from the publish on, and #351
closed on the promoted image's `libpam 1.5.2-6+deb12u3`. Before M35, **M31 — Control-plane
correctness and test hygiene** merged to `dev` as `2d0108e` via
[PR #459](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/459) — see the M31 section below:
the migration runner applies a file whose version is missing below the highest recorded one, warns
on the gap fill and refuses a _pending_ duplicate version at startup (#428); a request body the
content-type parser rejects answers its own 4xx status in the project envelope instead of `500
INTERNAL_ERROR` (#426); and the 10 001-entry weights-extract test declares a 30-second timeout
(#427). Before M31, **M30 — Base-image pin and CVE re-triage sweep** merged to `dev` as
`9c1c4a4` (PR #455) and its images are published. The shared
`node:22-slim` pin moved to `sha256:bb1bfa8e…` (Node 22.24.0) on a **package-identical** base — 88
packages, no version moved — so the bump ships a runtime patch and closes **zero** findings; #351's
`libpam` criterion was met later by M35's build-time refresh (the issue closed on 2026-12-16). #352's
distroless tag has still not moved, so its record-only outcome stands, and #356's `zlib1g` accepted
risk was re-triaged from the 2026-12-14 inventory sweep, re-worded and retained with its trigger
renamed to **vendor/base movement**. Before M30, **M29 — Automatic GPU Rebalancing** merged to `dev`
as `e112ca1` via
[PR #431](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/431) with
[ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md) accepted, and **M28 —
Backlog** as `033a85a` via
[PR #407](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/407) with
[ADR-043](../architecture/adrs/adr-043-proven-vanished-worker-row-retirement.md) and
[ADR-044](../architecture/adrs/adr-044-owned-error-teardown-scope.md) accepted. M19, M23, M24,
M25 and M32 are closed and recorded below. The **Helm chart and installer** ship alongside the Kustomize
bases as the second install path
([ADR-046](../architecture/adrs/adr-046-helm-chart-alongside-kustomize.md), proposed; PR #434). Next:
**M33 → M34** in that recorded order — M32 is merged below, so `reconciliation.ts` is
free — plus the M28 cluster-side proofs, the
M29 GPU cluster gate, the vLLM/MLServer SIF republishes and the two M35 follow-ups (#461, #462); see
[Open follow-ups](#open-follow-ups).)

## Phases (complete)

| Phase | Scope                                                                    | Plan                                                                                                                   |
| ----- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 0     | Engine runner contract (spec only)                                       | [`phase0.md`](phase0.md)                                                                                               |
| 1     | Rust proxy with connection parking                                       | [`phase1.md`](phase1.md)                                                                                               |
| 2     | Control plane sleep/wake orchestration                                   | [`phase2.md`](phase2.md)                                                                                               |
| 3     | Admin dashboard (fresh build)                                            | [`phase3.md`](phase3.md)                                                                                               |
| 3.6   | Dev worker agent — local-process worker with runner stubs                | [`phase3.6.md`](phase3.6.md)                                                                                           |
| 4     | SIF runner runtime (Apptainer) — spike verdict GO                        | [`phase4.md`](phase4.md), [`phase4-apptainer-spike.md`](phase4-apptainer-spike.md), [`phase4-perf.md`](phase4-perf.md) |
| 5     | kvcached oversubscription & co-location policy — Gate 9b PASS on-cluster | [`phase5.md`](phase5.md), [`phase5-gate9b-run.md`](phase5-gate9b-run.md)                                               |

Phase 4 delivered the `containers/` runner images, the `RunnerLauncher`/`ApptainerLauncher`
worker-agent abstraction, the vLLM runner shim (`runners/vllm/`), the
`runtimeModule`/`kvCacheElasticSharing` contract additions, the SIF librarian pipeline
(`deployment/librarian/`, `scripts/build-sif.sh`), the worker security + Deployment manifests
(`deployment/sif-runner/`), and the spike-gate integration suite (`tests/gates/`).
Cluster/GPU-gated acceptance (live image builds, SIF conversion, SCC admission, kvcached Gate 9,
CephFS perf) is tracked in [`phase4.md`](phase4.md) and [`phase4-perf.md`](phase4-perf.md).

## Phase 5 delivered (merged to `dev`)

Phase 5 merged via PR #281 (`06ff80a`), with the decisions ratified as
[ADR-029](../architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md) (#283). It delivered the
co-location placement policy (#276: `allowCoLocation` opt-in, fail-closed capability guard,
capped KV-pool headroom, per-device wake pre-check with group-scoped wake eviction), the
consumer-side attribution rule (#278: `attribution` on `InstanceMemoryMeasurement` with the
shared control-plane summation helper — closing the #244 per-model double-count residual), the
shared-pool pressure response (#277: reconciliation pressure step, stop-based relief from the
device's co-location group, off by default), and [`phase5.md`](phase5.md) with the Gate 9b
recipe (#279). Gate 9b ran on-cluster on 2026-11-17 —
[`phase5-gate9b-run.md`](phase5-gate9b-run.md) — and passed: the control plane admitted a 20 GiB
requirement against 18.01 GiB of available device memory (elastic headroom), refused the same
requirement with the opt-in off, and NVML under concurrent inference on two co-located models
stayed at 5,934 of 23,034 MiB. The run surfaced four follow-up bugs
([#286](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/286),
[#287](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/287),
[#288](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/288),
[#289](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/289)).

## Milestones (merged to `dev`, plus the open ones)

| Milestone | Theme                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M2        | Reliable Wake-on-Request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| M3        | Orchestration Correctness                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M4        | Worker & Runner Lifecycle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M5        | Security & Trust Boundaries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| M6        | Contracts & Docs Accuracy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M7        | Multi-Instance & Move Foundations ([ADR-019](../architecture/adrs/adr-019-logical-model-vs-instance-split.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| M8        | Dashboard v1 Parity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| M9        | Engine Expansion — MLServer, `/openai` and `/oip` proxy split ([ADR-021](../architecture/adrs/adr-021-protocol-family-path-prefixes.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| M10       | Control-Plane Orchestration Correctness — delete/stop/instance-op claims, 409 `details.reason`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| M11       | Dashboard Stability & Test Infrastructure — Playwright e2e green and enforced in CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| M12       | Runner & Engine Hardening — configurable vLLM bind host, per-runner 4-port blocks, Python suites gated in CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| M13       | Feature & Resilience Backlog — move-model action (#146), playground stream cap (#149), dashboard notification/e2e follow-ups (#178/#179), proxy→engine NetworkPolicy rule (#181), CI container-image builds (#187)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| M14       | Dependency Security Remediation — Dependabot alert sweep across npm/cargo: fast-jwt (#224), undici (#225), react-router-dom (#226, → v7 in #229), @fastify/static → v10 (#231), rustls/quinn-proto (#259), vitest → 4 (#228/#262), transitive sweep (#261)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| M15       | Security Hardening — Cluster & Auth — Dependabot automation (#233), labeled Namespace prereq (#232), Valkey AUTH + default-deny NetworkPolicies (#230), manifest hardening manifest-half (#235), instanceId validation (#236), fail-closed tokens (#234), SSE-only query-token gate (#237), worker entrypoint allowlist (#238)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| M16       | Orchestration Resilience — Proxy & Control Plane — async wake eviction (#242), piggybacked-parker wake-trigger fast-fail (#245), crashed-worker Redis key flap (#240), phantom device-memory gauges (#254), protocol-family admission (#246), control-plane dead config + proxy hot-path cleanups (#258, two PRs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| M17       | Runner & Shim Correctness — vLLM labeled-metric scrape (#239), launcher health-probe timeout (#243), device-scope memory attribution (#244), executor offload of blocking reads (#253), worker start fixes (#257); per-issue detail in that milestone's CHANGELOG entry and Notable changes below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| M19       | Deployment, Release & Docs Hygiene — Phase 5 co-location (#276 placement, #278 attribution rule, #277 pressure response, #279 phase doc + Gate 9b recipe) merged via #281 and its Gate 9b run recorded; publish/rollout documented, pull policy fixed (#247/#211); image hardening (#266 via #316), ADR-016/SCC wording reconciled (#267 via #318); release 0.2.1 recorded (#249 via #319), 409 reason enum (#248 via #320), token gate (#268 via #273) closed; milestone **closed 2026-12-07** with #315 moved to Backlog (evaluated: cluster-only — `supplementalGroups: MustRunAs` needs a range and injects its minimum as a default gid)                                                                                                                                                                                                                                                                                                                               |
| M18       | CI & Test Infrastructure (merged via #324 → `27a8742`, after #325 fixed the #322 cutover barrier) — blocking integration job in CI (#251), conformance conflict/ERROR/poller coverage (#252), dashboard unit-test renderability (#176), lint ignores mkdocs `site/` (#314)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| M20       | Dashboard Performance & Resilience (merged via #326 → `5fc0332`) — SSE re-render scope, route code splitting, one charting stack (#255); BFF timeout/abort propagation + hijacked-stream shutdown + ErrorBoundary route coverage (#256)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| M21       | Failure-Mode Resilience (merged via #345 → `a5cee3f`) — lint honesty for `logs/` (#306), bounded catalog fetch (#296), no defaulted routing protocol tag (#309), typed wake-claim failures (#303), optional inference API key (#332), mass-divergence instance-row guard (#328), additive-only Redis-schema rule with version-skew tests (#331), `/wake` idempotency (#323), buffered-body budget (#300), two-replica proxy HA with PDB and a derived shutdown deadline (#330), ADR-031 plaintext posture (#333), scripted failure scenarios in both harnesses (#340) — milestone closed 2026-11-28                                                                                                                                                                                                                                                                                                                                                                         |
| M22       | Security Posture & Supply Chain (merged via #344 → `270ade4`; decisions ADR-032…035 via #346 → `bebe3e8`) — OAuth exchange code instead of a URL-fragment JWT (#136), pinned Python test constraints (#182), pickle-weights refusal with `allowUnsafeWeights` (#336, ADR-032), gitleaks PR gate + nightly advisories + CODEOWNERS (#338, ADR-034), digest-pinned prereq images with a Dependabot coverage check (#339); #337 (SECURITY.md + threat model) via #348, then the Trivy triage follow-ups #350/#353 via #355 and ADR-036 (fixable-only code scanning) via #358 — milestone closed 2026-11-28                                                                                                                                                                                                                                                                                                                                                                     |
| M23       | High Availability & Operability (merged via #360 → `2b7ab65`; decisions ADR-038/ADR-039 via #361 → `e849cfd`) — control-plane `/metrics` on a dedicated admin listener (#135), Redis-loss recovery with evidence-based prune/reap and `RECOVERY_STALLED` (#241), two Ready replicas with retryable `NOT_LEADER` failover (#329, ADR-037), end-to-end `x-request-id` (#342), the operator runbook `docs/usage/operations.md` (#250), 24 PrometheusRule alerts + the seven metrics they needed + a `promtool` CI gate (#341)                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| M24       | Encrypted Internal Hops & Weights Lifecycle (merged via #374…#380; decisions ADR-041/ADR-042) — native TLS on the BFF→CP and proxy→CP hops with one CA knob and TLS-on manifests (#369), weights discovery + Weights page + realpath deploy validation (#370), data-store TLS client support (`rediss`/`sslmode` + CA, proxy `tokio-rustls-comp`) with the shipped PoC stores left plaintext (#371, follow-ups #377), digest-pinned ORAS weights placement with the single-writer guard, dedicated write token and admission policy (#372), and the dashboard placement surface with provenance (#373)                                                                                                                                                                                                                                                                                                                                                                      |
| M25       | Backlog Hardening (merged via #391 → `6ce5582`) — one bounded control-plane startup wait for all TLS material (#384), a tested SSE-degraded placements poll and the `Config` hint (#385), the e2e mock's startup-logs route (#386), a synchronous `stopChild` exit (#387), the shim unhandled-500 request id on the flat error envelope (#388), and token-aware Rust test exclusions in the Prometheus rule gate (#389). ADR-041 §6 and ADR-039's known-gap consequence updated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| M28       | Backlog (merged to `dev` as `033a85a` via PR #407) — instances of a worker that vanished before discovery are reaped after a proven-absence window (`SARDEENZ_WORKER_VANISHED_AFTER_TICKS`, #403); #351/#352 re-checked and #356 re-triaged, both retained/open; #315's SCC tightening validated on OKD and merged (#412)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M29       | Automatic GPU Rebalancing (merged to `dev` as `e112ca1` via PR #431; ADR-045 accepted) — runtime rebalancing mode off/advisory/automatic (#417), per-model `allowAutoMove` (#418), measured-only memory source (#419), pressure detector and pressure-relief policy (#420), rebalancer with ledger, apply/dismiss, cooldowns and breaker (#421), Rebalancing page (#422), manifests, two alerts and docs (#423), verification in CI and on stub workers (#424; GPU cluster gate owner-run, pending)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M30       | Base-image pin and CVE re-triage sweep (merged to `dev` as `9c1c4a4`, PR #455) — the shared `node:22-slim` pin moves to `sha256:bb1bfa8e…`/Node 22.24.0 on a package-identical base (88 packages, no version moved), so the bump ships a runtime patch and closes **zero** findings while #351 stayed open on `libpam` (M35 closed it); #352's distroless tag re-probed unmoved (record only); #356's `zlib1g` accepted risk re-triaged from the 2026-12-14 inventory sweep, re-worded and retained, its trigger renamed to vendor/base movement. The 51 fixable findings per service image are #454 (milestone **M35**)                                                                                                                                                                                                                                                                                                                                                    |
| M31       | Control-plane correctness and test hygiene (merged as `2d0108e`, PR #459) — the migration runner applies a version missing below the highest recorded one, warns on the gap fill, ignores a misnamed `.sql` with a warning and refuses a pending duplicate version at startup (#428); a parser-rejected request body answers its own 4xx status in the project envelope (#426); the 10 001-entry weights-extract test declares a 30-second timeout (#427)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M35       | Base-image security refresh (merged to `dev` as `012b085`, PR #463; published, `latest` promoted, signatures verified) — both Debian service images apply `bookworm-security` at build time in their `runtime` stage (`apt-get update --error-on=any`, blanket `upgrade` with the dpkg conffile options, cache/list purge), the publish workflows pass `no-cache-filters: runtime` for the two legs so the refresh re-runs on every publish, ADR-048 amends ADR-030's provenance claim, and the packaging guard asserts the idiom: 51 fixable findings per image → **0 Debian** (one new npm advisory tracked in #462), #351 closed on `libpam 1.5.2-6+deb12u3`                                                                                                                                                                                                                                                                                                             |
| M32       | Rebalancing follow-ups and dashboard polish (merged to `dev` as `5b781f5`, PR #469) — the progress track paints from the theme token instead of overwriting it (#444); the rebalancer backs off refused automatic starts, defers the frozen breaker edge and keeps `DISMISSED` terminal with per-episode notice and epoch-stamped ledger publishing (#429, twelve rework rounds, ADR-045 amended in place); `NOT_LEADER` has a 50 s retry budget with a clamped final attempt and a Retry action (#447, ADR-037 amended); Apply/Dismiss stack with a gap and a cell-layout convention (#446); the Rebalancing tables keep identifiers on one line, bound the reason column, scroll instead of clipping, fix the unmeasured notice and record who dismissed a recommendation (`dismissedBy`) (#430). Verified: lint/typecheck/unit 3328 + cargo + contract codegen clean, integration **94/94** pending 0, e2e rebalancing **7/7** incl. the 1440 px visual gate (`5b781f5`) |

Also merged outside a milestone: the configuration-name vs. served-model-name split
([ADR-020](../architecture/adrs/adr-020-config-name-vs-served-model-name.md), #154), the
measured-only VRAM telemetry doctrine (#163/#164, ts-nvml), and the parked-stream wake callback with
the Playground's session retention (#465 via [PR #466](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/466)
→ `7cc015a`, [ADR-049](../architecture/adrs/adr-049-parked-stream-callback.md)).

Milestone PR drafts: [`milestone-M3-pr-draft.md`](milestone-M3-pr-draft.md) through
[`milestone-M9-pr-draft.md`](milestone-M9-pr-draft.md).

## Releases

| Release  | Date       | Record                                                                                                                                                                                         |
| -------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v0.2.0` | 2026-09-15 | First v2 release, tagged on the `dev` → `main` merge of #209 (`2088868`). Per-change detail in `CHANGELOG.md` `[0.2.0] - 2026-09-15`.                                                          |
| `0.2.1`  | 2026-10-29 | Version bump `3c92d45` (`package.json`, an end-to-end PR → image-publish pipeline exercise). Recorded in `CHANGELOG.md` `[0.2.1] - 2026-10-29`; `proxy/Cargo.toml` aligned. **No tag exists.** |
| `v0.3.0` | 2026-12-22 | Version bump on `chore/release-0.3.0` (`package.json`, `package-lock.json`, `proxy/Cargo.toml` + `Cargo.lock`, Helm `appVersion` 0.3.0 with chart `0.1.2`). Per-change detail in `CHANGELOG.md` `[0.3.0] - 2026-12-22` (everything since `0.2.1`: M28–M35, #465, #471, #484, #486). Tag to be placed on the `dev` → `main` release merge. |

## M19 — Phase 5 (merged) and the image/supply-chain half

Phase 5 (kvcached oversubscription & co-location policy) merged via PR #281 and its deploy-only
verification ran on 2026-11-17 ([`phase5-gate9b-run.md`](phase5-gate9b-run.md)). The
image/supply-chain half of the theme is closed — #266 (digest pins, non-root worker `USER`, Trivy
scan, cosign sign) merged via #316 and #267 (ADR-016/SCC wording) via #318. The theme also carried
the four defects the Gate 9b run raised (#286–#289); all four are fixed and merged. #287's code
half is merged, but its remedy is operational:
the published vLLM SIFs still predate #275 and must be republished (`rc2`) and re-imported — the
runbook is in [`../usage/runner-catalog.md`](../usage/runner-catalog.md).

#247 documents the platform-image half of the intended manual flow — publish, pin through the
overlay's `images:` block, roll out — and removes the mutable-tag footgun (`imagePullPolicy:
Always` on all four platform Deployments); its registry re-resolution and worker-restart
behaviour are deploy-only and unproven until the first rollout.

**M19 closed on 2026-12-07** (10/10) with #315 moved to Backlog: tightening `supplementalGroups`
is viable but not a one-liner (`MustRunAs` requires a range and injects its minimum as a default
supplemental gid), so the SCC + ADR-016/header change waits on the cluster run with the handoff
checklist on the issue. Tracked outside the milestone: #287's operational half (the vLLM SIF `rc2`
republish + re-import above).

| Issue | Delivered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| #276  | Co-location placement policy: a model opts in with `allowCoLocation` on the deploy request (migration `008-add-allow-co-location.sql`, dashboard deploy-form switch); the placement pipeline may then place past naive byte-sum capacity iff every resident instance on the device — including sleeping ones (sleep never releases the VRAM hold) — belongs to a runner type declaring `kvCacheElasticSharing` and the device reports a kvcached pool. Fail-closed capability guard: an unresolvable co-resident (deleted model record, dropped runner-type report, any unknown-placement resident — including an ERROR instance retaining its hold) blocks co-location, so non-kvcached runners are never silently co-located (the phase-4 OOM guard). Headroom is `min(min(freeBytes + preallocBytes, poolTotal), cap% × poolTotal)` with `SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT` (integer 0–100, default 50, 0 disables; boot-validated — the control plane refuses to start on a bad value). `placeFixed` (move) applies the same rules and still never evicts. The wake pre-check is per-device and excludes the waking instance's own hold (the old worker-wide sum produced a phantom shortfall); wake-eviction victims are scoped to the waker's device co-location group (`coLocationGroup` in `placement.ts` — the single derivation #277 imports), sized per device, bounded by `SARDEENZ_EVICTION_MAX_PER_CYCLE`; legacy instances without `deviceIndices` keep the worker-wide fallback.                                                                                                                                                                                                                                                                                                            |
| #278  | Consumer-side attribution rule (closes the #244 residual): the worker-agent contract's `InstanceMemoryMeasurement` gains the optional `attribution: "runner" \| "device"` field — the worker stamps NVML rows `"runner"` and promotes a no-NVML ledger row only while its runner is the device's sole record — and the control plane scope-checks every per-instance summation site through one shared helper (`sumInstanceMeasurementsByInstance`): `runner`-scope rows sum; a `device`- or unknown-scope row is kept only while it is its device's sole >0-byte row, else dropped, so `/api/v1/cluster/memory`, `/api/v1/workers/:workerId`, and the models' `currentMemory` can never double-count a co-located whole-device figure. Two co-located models on a worker without NVML no longer render two whole-device bars; dropped bytes surface in the dashboard's "Other" bucket. Legacy workers not labeling a scope lose per-model display for unlabeled co-located rows until they upgrade (the conservative direction); unlabeled sole-resident rows keep displaying.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| #277  | Shared-pool pressure response: the reconciliation tick gains `evaluatePoolPressure` (directly after `refreshMemoryBudgets`) — when a device's kvcached pool stays at/above `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT` (default 90) of `totalBytes` for `SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS` (default 3) consecutive ticks, the control plane reclaims capacity through the existing `EvictionEngine`, the system's first memory-pressure eviction trigger (eviction is otherwise demand-only). Victims come only from the pressure device's co-location group (a pressure event on device D never tears down a co-tenant on device E; solo-device guard) and are **stopped** — `stopModel` deliberately drain-free (the null runner client skips `waitForDrain`: pressure relief cuts in-flight requests instead of waiting on the traffic causing the pressure), then a best-effort `stopRunner` reap whose non-404 failure reclassifies the stranded STOPPED record as observable ERROR; holds release in `stopModel`; sizing by configured `requiredMemory` (the overshoot for a pool-sized problem is accepted). The wave's `requiredBytes` targets `SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT` (default 75, must stay below the threshold — boot cross-check); one tick's fired devices share one `SARDEENZ_EVICTION_MAX_PER_CYCLE` budget; each stopped victim logs a wave record, sends a danger notification, and publishes the first `EVICTION_TRIGGERED` cluster event (existing enum, no contract change). Stale budgets, missing `kvCache` blocks, and zero pool totals never trigger (telemetry tolerance is structural). Off until `SARDEENZ_POOL_PRESSURE_ENABLED=true` (shipped `'false'` in `deployment/`); leader failover resets the in-memory debounce counters (the conservative direction). |
| #279  | [`phase5.md`](phase5.md): the phase document (goal, per-issue design notes, deliverables) plus the **Gate 9b recipe** — the deploy-only, control-plane-driven co-location verification complementing worker-driven Gate 9 (which asserts `deviceIndex` only): deploy two `allowCoLocation: true` vLLM models pinned to one device through the CP, assert both ACTIVE with both runners' `/memory-report` `kvCache` blocks satisfying the `KVCachePoolStats` partition invariant (`totalBytes = usedBytes + preallocBytes + freeBytes`), an optional concurrent-inference smoke, and a required NVML reality check (see the deploy-only list below). Also: `overall-plan.md`'s Phase 5 section points at the phase doc, and `phase4.md`'s deferred-OOM-guard sentence is closed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Review/verification ran per issue (blueprint/implement → 2× review → fix → verify → accept);
cumulative reports in `.omp/reports/` (agent scratchpad, not committed). Cumulative gate:
typecheck (dev-worker + control-plane) clean, full vitest + the scoped new suites green, Python
shims + conformance green, contracts validate + codegen reproducibility; per-issue numbers in
the `.omp/reports/build-27*.md` / `review-*` / `verify-*` / `accept-*` files.

## M18 — CI & Test Infrastructure (merged to `dev` via #324)

Branch `milestone/m18-ci-test-infrastructure` off `dev@129d5ec`, merged as squash `27a8742`
after #325 (the #322 cutover-barrier fix) landed; four issues, each through
review → verify → acceptance:

- **#314** — `site/` (the gitignored mkdocs output) joins the ESLint flat config's global ignores, so
  `make docs-build` no longer poisons `make lint`. One line in `eslint.config.js`; no other build
  output was excluded. The exact ~1454-error repro is CI-only here (no mkdocs in this container); the
  proof was a synthetic `site/` file with and without a matching ignore.
- **#252** — the shared engine-runner conformance suite grows 8 → 13 named cases (16 → 25 tests):
  `409` while `STARTING` on `/sleep` and `/memory-report` (both shims), vLLM's in-flight `/sleep`
  guard behind a per-adapter `CONFORMANCE_FEATURES` capability set (never a shim name), `ERROR`
  surfaced in `/health` after the engine dies, `/wake` from a non-sleeping runner pinned at today's
  `200` (documented divergence from the spec, alignment tracked as #323), and three real
  `_health_poller` cases per shim (startup death, post-`READY` death, death while `SLEEPING`).
  Engine control calls are now asserted over `httpx.MockTransport` instead of a substituted fake. A
  pre-existing seam leak that made the combined `pytest runners/...` invocation order-dependent is
  fixed. Tests, test-only adapters and docs only — no shim runtime or contract change. The
  conformance README documents the capability-gating mechanism and the `/wake` divergence.
- **#176** — dashboard unit tests can render PatternFly, router, i18next and react-query components.
  `dashboard/vitest.config.ts` resolves the graph ESM-first (`resolve.mainFields`), pins the remaining
  CJS entrypoints (`react-router-dom`, `react-router`, `react-router/dom`,
  `react-virtualized-auto-sizer`, `use-sync-external-store`) to their ESM builds, and inlines every
  React-consuming package family so its `react` imports resolve the dashboard's own React 18.3.1.
  A 10-case `src/__tests__/render-probes.test.tsx` covering the acceptance families and 8 of the 13
  inlined package families (all failing before the change) guards the boundary; the remaining
  inlined entries ride the same mechanism without a dedicated probe. `ProtectedRoute` moved out of
  `App.tsx` so `NotificationProvider`'s tests render the real gate instead of a hand-mirrored one.
  No dependency, lockfile or production-build change.
- **#251** — the control-plane integration suite runs in CI: an `integration` job with `postgres:16`
  - `valkey:8` service containers, the same `triage` gate and pinned-action preamble as the other
    gates, and a final `if: always()` step running
    `control-plane/scripts/verify-integration-report.mjs`. That script reads vitest's JSON report and
    fails the job when zero tests were collected or any were skipped — without it the suite's
    `describe.skipIf` + `passWithNoTests: true` exits 0 silently. The job is **blocking**: it
    landed staged with `continue-on-error: true` and was flipped after its first green run (PR #324,
    32/32 tests, 2026-11-25) once #322 was fixed in #325. `docs/development/setup.md` documents the
    job and `make test-integration`.

The job's first CI run executed 32 tests against real services and was **31/32** — the single
failure is the pre-existing cutover-barrier bug **#322** (`routing-map.integration.test.ts`: an
expired proxy presence key is read as `0`, so the barrier never observes the lapse and waits its
full 30 s timeout). #322 was fixed in #325 (`presenceTimestamp()` maps a missing key to `NaN`), and
the next run on the refreshed branch (head `d46a05e`) was **green: 6/6 files, 32/32 tests, 0
pending** — the staged `continue-on-error` line was then removed. Draft PR #321 (a CI proof
harness for #251, not the delivery PR) was closed at merge time; its remote branch
`wt/251-integration-ci` is deletion-pending.

Review/verification ran per issue (blueprint/implement → 2× review → fix → verify → accept);
cumulative reports in `.omp/reports/` (agent scratchpad, not committed). Cumulative gate: root
`npx vitest run` green (106 files / 1856 passed + 1 skipped), control-plane unit 807/807, Python
shims + conformance `138 passed, 1 skipped` in both file orders, `tsc --build` clean, eslint +
prettier clean on touched files, and the #251 CI run judged gate-by-gate.

## M20 — Dashboard Performance & Resilience (merged to `dev` via #326)

Landed via PR #326 (squash `5fc0332`, 2026-11-26) from `milestone/m20-dashboard-perf-resilience`
off `dev@27a8742`. Two issues (#255 Light pipeline, #256 Full), each through review → fix →
verify → acceptance:

- **#255** (render/bundle efficiency) — the EventStream context splits into a status context
  (a `ConnectionStatus` primitive, consumed by the polling data hooks and the degraded banner) and
  a separate events context (only `RecentEvents` reads the appended array), so SSE messages stop
  re-rendering the whole data-hook tree; a render-count test pins the isolation. The Metrics page
  and the Playground become route-level `React.lazy` chunks behind one `Suspense` fallback (the
  chart core stays eager — the ClusterOverview donut uses it). The placement panel's stacked VRAM
  bars are re-rendered with PatternFly charts (`ChartStack`/`ChartBar`, the app's single charting
  stack); `@nivo/bar` and the dead direct `victory` dependency are removed, and the sleeping-model
  hatch becomes a 0.55-opacity fill (matching the compact view's CSS bar). Entry bundle 1,634 →
  1,158 kB (497 → 345 kB gzip), CSS 1,572 → 1,344 kB.
- **#256** (BFF resilience) — every buffered-JSON BFF upstream call is bounded by
  `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` (default **20000 ms**, deliberately above the control plane's
  own 15 s catalog-source fetch bound) composed with client-disconnect abort
  (`dashboard/server/clients/upstream-signal.ts`, `AbortSignal.any`; the disconnect half hangs off
  `reply.raw` because `request.raw` 'close' fires at POST body consumption). A timeout maps to the
  existing 504 `UPSTREAM_TIMEOUT` — putting a stalled control plane on the read routes' Redis
  fallback instead of hanging for undici's ~300 s default — a client disconnect rethrows without a
  5xx (logged at info), and genuine network faults keep their 502. Streaming routes (SSE relay,
  chat completions, model logs) stay untimed on purpose. The dashboard's `ErrorBoundary` moves to
  `src/components/ErrorBoundary.tsx` and gains a second, hoisted instance around the whole
  `<Routes>` tree (auth pages, providers, `AppLayout`), keeping the page-level boundary inside
  `AppLayout`. Follow-up fix in the same milestone: every hijacked stream (the `/api/events` SSE
  relay, the model/startup-log tail, the streaming chat proxy) registers its cleanup in
  `dashboard/server/routes/hijacked-streams.ts`, and one `preClose` hook ends all three on
  shutdown — before it, `server.close()` waited on open SSE clients until the pod grace period,
  which was also the deterministic e2e teardown hang (`models.spec.ts`).

Deferred / out of scope (recorded in the blueprint's non-goals): no retry policy added
(timeout + Redis fallback is the failure story); `main.tsx`-level providers sit above the hoisted
boundary (a render exception there still blanks — wrapping them needs a boundary with no router);
ErrorBoundary crash-recovery keying (`resetKeys`) unchanged; deployment manifests do not set the
new env var (the default is safe; operators may set it for a slow Prometheus — documented in the
env table).

Review/verification ran per issue; cumulative reports in `.omp/reports/` (agent scratchpad, not
committed). Cumulative gate at head `5ed4d4c`: `make typecheck` clean, root vitest 110 files / 1895
passed + 1 skipped, dashboard e2e 107/107 (Playwright chromium in-container), scoped eslint clean
(repo-wide eslint OOM is pre-existing), plus live runtime proofs — 504 within a shrunk knob,
default 20000 confirmed, disconnect abort at 296 ms with no error-level logs, SIGTERM-to-exit
~15 ms per stream type, and a browser pass on a mock-stack harness (lazy chunk + Suspense
fallback, placement bars, `/login` intact).

## M21 — Failure-Mode Resilience (merged to `dev` via #345)

Landed via PR #345 (squash `a5cee3f`, 2026-11-27) from `milestone/m21-failure-mode-resilience` off
`dev@d0e9db9`; twelve issues, each through review → verify → acceptance, with #340 last as the proof:

- **#306** — `logs/` excluded from ESLint and Prettier, so `make lint` is honest on a working checkout.
- **#296** — the catalog fetch streams and refuses more than 1 MiB (`CATALOG_FETCH_FAILED`, 502).
- **#309** — the routing protocol tag is never authored from a defaulted value; conflicts are counted and logged.
- **#303** — typed wake-claim conflicts, real failure reporting in the model wake loop, and the benign `202` for a lost CAS.
- **#332** — optional static inference API key (proxy and BFF from one Secret), `401` before the body is read and before any parking or wake, rotation-safe.
- **#328** — reconciliation refuses wholesale instance-row pruning on mass divergence, reusing #286's notion and episode counters.
- **#331** — an additive-only rule for Redis-transported schemas, with version-skew tests in both directions.
- **#323** — `/wake` documented idempotent (200 from any state); an unclaimed wake is a counted no-op.
- **#300** — a global buffered-body budget (`SARDEENZ_PROXY_MAX_BUFFERED_BYTES`, 256 MiB default) with a gauge; `413` unchanged.
- **#333** — ADR-031 records the plaintext in-namespace posture and the verified TLS-client facts.
- **#330** — two proxy replicas, a PDB, soft spread, `preStop` `/drain`, 180 s grace and a derived shutdown deadline, with a two-replica wake proof.
- **#340** — scripted failure scenarios in both integration harnesses, with the pre-fix failures recorded for #328 and #303.

Gate at the merge tip: `make lint typecheck test` green (1937 tests, 1 skipped), `make test-integration`
44/44 executed through the executed-count gate, `cargo test` with and without
`--features redis-integration`, `make test-python` 140 passed, and `kubectl kustomize deployment`
rendering two replicas plus the PDB. Cluster-only remainder: a real node drain and PDB eviction, a
real rollout under traffic, and a real Redis restart (the harness models both in-process).

## M22 — Security Posture & Supply Chain (merged to `dev` via #344)

Landed via PR #344 (squash `270ade4`) from `milestone/m22-security-supply-chain` off `dev@d0e9db9`,
with the four decisions recorded as ADR-032…035 in a follow-up (`bebe3e8`, #346):

- **#136** — the OAuth callback no longer puts the JWT in the URL fragment: a 256-bit, 60 s, single-use exchange code is redeemed at `POST /api/auth/exchange` (oauth mode only, per-IP rate limited, no cookie), and the BFF request log redacts `code` alongside `token`.
- **#182** — `runners/ci-constraints.txt` pins the shims' `[test]` closure; CI installs with `-c` and `make python-constraints` regenerates it. The SIF runtime trees stay unpinned by design.
- **#336** — both shims refuse pickle-family weights unless the model opts in with `allowUnsafeWeights` (persisted on the record, delivered as `SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1`); the control plane's early refusal is advisory. ADR-032.
- **#338** — a blocking gitleaks `secrets` PR job, a nightly advisories job (`npm audit`, `cargo audit`, `pip-audit`) maintaining one issue, and CODEOWNERS over the gate's control surface (ADR-034).
- **#339** — the prereq Valkey/PostgreSQL images pin a dated tag plus multi-arch digest, and `make verify-dependabot-coverage` fails when a runner version has no catalog entry or the reverse.

Closed 2026-11-28. **#337** landed via #348 (`539fdca`): SECURITY.md plus the one-page threat model,
whose accepted risks link ADR-031/032/035, ADR-022's non-goals, #284, #332 and #334. The milestone's
last three items came from the same day's Trivy triage: **#350/#353** via #355 (`240b66f`) drop the
npm CLI from the two service runtime images and ship a production-only dependency tree, and **#354**
via #358 (`34d9d78`, [ADR-036](../architecture/adrs/adr-036-fixable-only-code-scanning.md)) makes code
scanning report only findings that have an upstream fix, keeping the unfiltered SARIF as a 30-day
artifact and the publish gate unchanged. The full `Publish platform images` run afterwards took the
board from 2,354 open alerts to 10 — all fixable HIGH — and left the vendor-owned inventory in five
`trivy-<role>-full-sarif` artifacts. Two of those ten need a base-digest bump that is blocked
upstream (#351: libpam and libzstd1; #352: proxy tzdata/ca-certificates — both still blocked when
re-checked 2026-12-07), and #356 re-triages the two accepted-risk CRITICAL CVEs (the `cyrus-sasl-lib`
row was retired on 2026-11-30 and the `zlib1g` row kept on 2026-12-07 — see [Landed on
2026-12-07](#landed-on-2026-12-07)).

Deploy-only remainder: the MLServer `1.7.1-rc4` → `rc5` republish (then the `runners.yaml` digest and
`shimSource` bump) and the vLLM `rc2` republish, both on cluster; a real OpenShift OAuth round trip;
and the new PR gate's first real runs.

## M23 — High Availability & Operability (merged via #360 → `2b7ab65`)

Implemented on `milestone/m23-high-availability-operability` (tip `11fadd9`, base `dev@aea58b4`,
114 files +10,685/−659) from the approved plan (`D1–D8`, decision comments on all six issues).
All six issues ran the Full pipeline with their assigned add-on seats; each landed through
blueprint → implement → 2× review → fix round(s) → verify → acceptance, with ADR-037 written by
#329 (ADR-036 was taken by #354 on `dev` mid-milestone):

- **#135** — the control plane listens twice: `SARDEENZ_CONTROL_PLANE_ADMIN_ADDR` (default
  `0.0.0.0:3001`) serves `/metrics` (404 on the API port — the acceptance criterion) plus the
  `/healthz`/`/readyz` the kubelet probes use; the probes, the Service's `admin` port, the
  ServiceMonitor (`port: admin`) and the NetworkPolicy (3001 admitted to
  `openshift-user-workload-monitoring` only; 3000 to proxy+BFF) moved together. A port collision
  fails at boot.
- **#241** — Redis-loss recovery: every leader tick re-derives runtime state from the Postgres
  ledger (`services/state-recovery.ts`, verdicts `adopt_ready`/`adopt_sleeping`/`runner_absent`/
  `worker_unreachable`/`ambiguous`/`deferred_catalog`, `SET NX` rehydrate, protocol resolved
  strictly from `models.runner_type` with catalog-defer), row pruning and runner reaping are
  **permanently evidence-based** (a row is deleted only when its worker is reachable and lists the
  instance absent; the reaper's claimed set is Redis records ∪ ledger rows; `handleDeadWorkers`
  no longer deletes rows), and a worker that never returns keeps its rows, fires the
  `RECOVERY_STALLED` cluster event and the `sardeenz_control_plane_recovery_stalled` gauge — no
  automatic retirement, by design (D1); the operator remedy is the ordinary model delete,
  documented in the runbook. (M28's #403 later added the evidence-gated exception — a _proven_
  vanished worker's rows retire automatically; see the M28 section.) Fix round 1 repaired a real
  bug: rows skipped by the adoption budget (50/tick) had their stall counters wiped, suppressing
  the stall gauge.
- **#342** — end-to-end `x-request-id`: adopted-or-generated at the proxy (one validation rule —
  1–128 chars of `[A-Za-z0-9._:-]`, over-long **replaced** not truncated, repeated headers
  first-wins), echoed on **every** response including errors (a proxy `map_response` layer over
  both routers; Fastify `onSend` hooks on the CP and BFF), carried on every hop (CP→worker,
  CP→runner, proxy→runner, BFF→CP on every method) into both shims' logs, with the first parked
  request's id as the wake correlation id plus one bounded piggyback log line. The header contract
  is documented in `docs/usage/request-ids.md`. Fix round 1 removed dead `sleepModel` logger
  wiring and restored the dropped hop-11 integration tests.
- **#329** — two Ready control-plane replicas (`RollingUpdate` `maxSurge: 1`/`maxUnavailable: 0`,
  PDB `minAvailable: 1`); readiness is dependency reachability with leadership informational;
  leader-gated routes keep answering `503 NOT_LEADER` before doing work, and **both** internal
  clients (proxy `WakeTriggerClient`, BFF `ControlPlaneClient`) retry `NOT_LEADER`/transport/502/
  504 on a fresh connection with the 0/2/5/10/20 s schedule, clamped to the caller's budget.
  [ADR-037](../architecture/adrs/adr-037-standby-mutation-routing.md) records the decision.
  Round 1 found a CI-invisible HIGH: an immediate `NOT_LEADER` burned the attempt budget in one
  round trip — the schedule is now expressed in time, never attempts. The real two-pod kill with
  its time-to-recover is a documented cluster-gated procedure
  (`deployment/control-plane/README.md`).
- **#250** — the operator runbook [`docs/usage/operations.md`](../usage/operations.md): upgrade and
  migration order (control plane first, the enum exception, the parking-floor invariant), readiness
  triage, leader loss, Redis loss and recovery, stalled recovery and its remedy, the instance
  ledger guard, the admin listener, proxy saturation, memory pool pressure, routing map health and
  the request-id query recipes. `deployment/README.md` points at it and its upgrade-order section
  moved there. Eleven stable H2 anchors are the alert links' contract.
- **#341** — 24 alerts in `deployment/monitoring/prometheusrule.yaml` (`sardeenz.proxy` +
  `sardeenz.control-plane` groups) plus the seven metrics they needed: proxy rejection reasons
  (`sardeenz_proxy_request_rejections_total{reason}`), proxy Redis-connected and routing-map
  sync-age gauges, configured parking limits, CP kvcached pool bytes, oldest-instance-state age,
  and the #241 refusal-counter split; the stale `models_total` help text was fixed (it counts
  instances). Leader-only gauges are gated on `sardeenz_control_plane_leader_is_leader` (a
  follower exports no series for them). A `monitoring` CI job runs a pinned, checksum-verified
  `promtool check rules` on the extracted groups, behind `tests/deployment/verify-prometheus-rules.mjs`
  (every alert's metrics resolve to real emission sites; runbook anchors must exist; the
  leader-gate rule is checked) with a fixture harness proving the test-source exclusion cannot rot.

Cumulative verification at the tip (per issue, latest at #341): `make lint typecheck test` green
(root vitest 121 files / 2,114 passed + 1 pre-existing skip), `make test-integration` executed with
services up (57/57: the failure-scenarios suite grew from 44 to 57 tests with the standby-failover,
Redis-loss, late-worker and request-id scenarios), `cargo test` in `proxy/` (85 lib + 87 + 100
integration, including the four `test_wake_leader_retry` cases; `--features redis-integration`
last exercised in the M21-era gate), `make test-python` for both shims (228 passed, 1 skipped),
`kubectl kustomize deployment/` rendering the two ServiceMonitors on `port: admin` plus the
PrometheusRule, and the strict docs build. Full per-issue reports in `.omp/reports/` (agent
scratchpad, not committed).

Next, in execution order (as of 2026-12-07):

| Order | Milestone               | Issues                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----- | ----------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| —     | M35 merge               | #454                                      | **Merged to `dev` as `012b085` (PR #463)**, published (run `49820636918`) and promoted to `latest` (run `49822234057`, five images, signatures verified). Post-publish inventories: 0 Debian fixable rows on both service images (was 51 each); one new npm advisory (`semver`, #462). #351 closed on the promoted image's `libpam 1.5.2-6+deb12u3`; #461 files the workflow-wiring guard. See [M35](#m35--base-image-security-refresh-merged-as-012b085-pr-463).                                                                                                                                                                                                                                                                                                                                                                                                           |
| —     | M25 merge               | #384, #385, #386, #387, #388, #389        | **Merged via #391 → `6ce5582`**, all six closed. The PR's CI proved the `promtool` half of #389; its cluster-only proofs (a real late service-CA injection for #384, a real engine crash for #388) stay owner-run — see the M25 section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| —     | M28 merge               | #403 (+ #315, #351, #352, #356 kept open) | **Merged to `dev` as `033a85a` (PR #407)** (`fd339a3`, `9f13681`, `6db3e24`, `6eefc9e`, `3ea1e84`, `16d486c`, `9ac9b33`, `3d3492c`, `04f80b4`, `73155da`). Its cluster-side proofs (a real leader handoff, live `WORKER_LEFT` delivery) stay owner-run — see the M28 section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| —     | M23 merge               | #135, #241, #329, #342, #250, #341        | **Merged via #360 → `2b7ab65`**; ADR-038/ADR-039 via #361 (`e849cfd`). The cluster-gated proofs (pod-kill TTR, alert load test, a live stalled-ledger remedy) are still owner-run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| —     | M24 merge               | #369, #370, #371, #372, #373, #377        | **Merged via #374 (`54ef076`), #375 (`85c9832`), #376 (`2add8f9`), #378 (`1664d26`), #379 (`95b85d5`), #380 (`033726b`)**; ADR-041 amended, ADR-042 added. Every item's cluster-gated proofs are owner-run (see the M24 section).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 1     | M24 follow-ups          | see [Open follow-ups](#open-follow-ups)   | Cluster-gated TLS/placement proofs and the recorded #334 TLS-hop narrows (the M25 test residuals and the control-plane late-CA wait are delivered by #384/#385)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2     | M23 follow-ups          | see [Open follow-ups](#open-follow-ups)   | The remaining review-seat residuals: Fastify's `FSTDEP024` startup warning and the request-ids hop-table nit (the shim-500 id and metric-stripper gaps are closed by #388/#389)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| —     | Backlog                 | #315 (ex-M19)                             | **Merged as PR #412** — `supplementalGroups: MustRunAs` validated on OKD 2026-12-09: worker and librarian admitted as `serviceaccount` subjects, the namespace's allocated group injected, any other request refused; Apptainer exec/build, `/scratch` and one engine deploy to READY/completion unaffected. Also the vLLM SIF `rc2` republish, the MLServer `rc5` republish, and the platform-image rollout proof                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| —     | Backlog                 | #351, #352                                | #334/#284 were closed on 2026-12-01 (every M24 item landed); #334's three deferred TLS hops stay recorded in ADR-041 §3 and Open follow-ups. #351/#352 are blocked until the `node:22-slim` and distroless tags are rebuilt upstream (re-entry conditions on the issues; re-checked 2026-12-07 and 2026-12-08, both digests unchanged, still blocked). **Superseded 2026-12-15:** M30 took the shared `node:22-slim` bump to `sha256:bb1bfa8e…`/Node 22.24.0 on a package-identical base (zero findings closed, #351 was still open on `libpam`), and #352's distroless tag still had not moved — see [M30](#m30--base-image-pin-and-cve-re-triage-sweep-merged-in-9c1c4a4). **#351 closed on 2026-12-16:** M35's build-time security refresh put `libpam 1.5.2-6+deb12u3` in the published images without touching the base digest; #352 stays open as a record-only item. |
| —     | Backlog (CVE re-triage) | #356                                      | Quarterly revisit of the remaining accepted-risk CRITICAL CVE (`zlib1g` CVE-2023-45853); the `cyrus-sasl-lib` row was retired on 2026-11-30 and the second row was re-triaged on 2026-12-07 and again on 2026-12-08 (newest full publish, run 47925425288) and kept — evidence in the threat model's re-triage log. Re-triaged a third time on 2026-12-15 (M30, run 49320966323) and retained with corrected wording; the trigger is now vendor/base movement rather than the calendar. Re-triaged a fourth time on 2026-12-16 (M35) against the promoted images: the security refresh moved `zlib1g` to `1:1.2.13.dfsg-1+deb12u1`, which is still vulnerable, so the `CVE-2023-45853` row is retained with the same artifact reading. Open issues: #352, #356, #461, #462                                                                                                  |
| —     | Parking Lot             | —                                         | Emptied 2026-11-30: #10 via #364 (`27f89f8`), #171 via #365 (`3a44e6d`), #186 via #366 (`3e0a6a2`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### Landed on 2026-12-07

- **The advisory sweeps are clean again — #347 closed.** The 2026-12-06 sweep's high `dompurify`
  finding (`SAFE_FOR_TEMPLATES` bypass, `< 3.5.0`) and its moderate sibling were cleared by moving
  the root `monaco-editor` override to 3.5.1, with a dev-only nested `minimatch` 11.0.9 → 11.0.10
  (`npm audit`: 0 findings) — #393 → `84807a6`. The sweep dispatched on that commit then surfaced two
  `serde_json` RustSec advisories the npm checks cannot see (RUSTSEC-2026-0649/-0650, `< 1.0.157`);
  `cargo update -p serde_json` in `proxy/` moved the lockfile to 1.0.157 — #394 → `a96c9d0` — and
  the next sweep reported all four checks clean and closed #347.
- **#390 — an empty service-CA read now fails closed (#395 → `edcb4d9`).** All three
  `redisTlsOptions` copies (control plane, dashboard BFF, worker agent) and the control plane's
  `withServiceCa` reject a zero-byte or whitespace-only `SARDEENZ_SERVICE_CA_PATH` at construction
  (`Empty SARDEENZ_SERVICE_CA_PATH (<path>): the service-CA bundle must not be empty`) instead of
  handing `ca: ''` to Node `tls` (default trust store) or an empty `sslrootcert` to `pg`. Nine new
  cases; blank-knob, plaintext, unreadable-path and valid-bundle behaviour unchanged; ADR-041 §8
  records the strengthened reading. Accepted residual: `pg` re-reads `sslrootcert` per pooled
  connection (ADR-041 §5 rotation contract).
- **#396 — the BFF's Prometheus hop gets the same guard (#397 → `222c5e4`).** `PrometheusClient`
  rejects a blank `SARDEENZ_PROMETHEUS_CA_PATH` read before building its undici `Agent`; two new
  cases plus the existing valid-PEM dispatcher control. Deliberate non-goals: no startup-wait change
  (`needsServiceCaWait` stays control-plane/Redis only), no PEM parse, no shared helper.
- **#356 re-triage — the `zlib1g` row stays (#398 → `9426b29`).** The last full publish's unfiltered
  inventory SARIF still reports `CVE-2023-45853` CRITICAL on `zlib1g 1:1.2.13.dfsg-1`; Debian still
  marks bookworm **and bookworm-security** `zlib` vulnerable (fixed only in trixie/sid) while
  recording bookworm `<ignored>` because `contrib/minizip` is not built. The separate `minizip`
  source package fixed at `1.1-8+deb12u1` is not part of `zlib1g` and is not shipped. The threat
  model gains the dated re-triage-log entry; #356 stays open.
- **#351/#352 re-checked; #315 validated and merged (#412).** `node:22-slim` still resolves to
  `sha256:be979e5…` (tag built 2026-11-24) and `distroless/static-debian12:nonroot` to
  `sha256:afa5c872…` — both equal the pins, so no base change and no new Dependabot PR. Tightening
  `supplementalGroups` to `MustRunAs` needs no explicit range: on OKD 2026-12-09 OpenShift derived
  it from the namespace's `openshift.io/sa.scc.supplemental-groups` annotation, injected that group
  into the worker and librarian pods, and refused any other request, while Apptainer exec/build and
  an engine deploy still worked. The change merged as PR #412; #315 moved to Backlog on
  2026-12-07 so **M19 closed the same day** (10/10).
- **Verification at the tip:** `make lint typecheck test` green (vitest 2459 passed / 1 skipped across
  141 files — the eleven new cases from #390/#396 — cargo 110/112/105, eslint/clippy clean), scoped
  BFF tsconfig and prettier clean, the PR/publish workflows green, and the advisories sweep clean.
  The `weights-extract` entry-count-bound test timed out once under full-suite load and passed on
  re-run (26/26 scoped); unrelated to these diffs.

### Landed on 2026-11-30

- **Parking, delete-race, advisories, proxy benchmark** — #10 via #364 (`27f89f8`): routing-map
  updates advance only the generations of models that actually changed, so a parked request no
  longer re-reads its entry per unrelated update; #171 via #365 (`3a44e6d`): model DELETE refuses
  while its deploy has no instance yet (record-only `409 operation-in-progress`); #347's remaining
  advisory warnings via #362/#363 (five RustSEC vulns, then `anyhow`/`tokio`); #186 via #366
  (`3e0a6a2`): the proxy's forwarding overhead is now measured — p99 added latency 354 µs (OpenAI)
  and 357 µs (OIP) on loopback, inside the Phase 1 "< 1 ms p99" criterion.
- **#138 closed — the librarian verifies a source image before it signs the SIF** (via #367 →
  `9204681`, [ADR-040](../architecture/adrs/adr-040-librarian-source-image-verification.md)).
  `build-sif.sh` gained keyless (`--cosign-identity-regexp`/`--cosign-oidc-issuer`) and key-based
  (`--cosign-key`) verification that runs **before** `apptainer build` and fails closed;
  `worker-base` ships cosign 3.1.5 (version + SHA-256 pinned) because the conversion stage runs
  that image; the librarian Job gained `COSIGN_VERIFY`/`COSIGN_IDENTITY_REGEXP`/
  `COSIGN_OIDC_ISSUER`/`COSIGN_KEY` defaulting to this repository's keyless CI identity. Residual,
  recorded in the ADR: an image the Job built itself carries no Sigstore identity, so verification
  is opt-in for that path. Merging republished `worker-base` and `worker` (publish green).
- **#356 re-triage — one accepted risk retired, one kept.** From the unfiltered all-severity
  inventory SARIF of the last full publish (not the code-scanning board, which ADR-036 filters to
  fixable findings): the `cyrus-sasl-lib`/CVE-2026-129483 row is gone (the scan no longer reports
  it, and RHEL marks RHEL 9 `cyrus-sasl` `Not affected` — the flaw is in the SRP server mechanism),
  while `zlib1g`/CVE-2023-45853 stays (Debian still marks bookworm `zlib` `<ignored>` with no fixed
  version, and the scans still report it CRITICAL in the service images). #356 was rewritten to that
  single row and left open; [`threat-model.md`](../architecture/threat-model.md#accepted-risks) now
  carries a dated **re-triage log**.
- **#351/#352 re-checked, unchanged** — both upstream tag digests (`node:22-slim`,
  `distroless/static-debian12:nonroot`) still equal the pins, so no Dockerfile change; the dated
  checks are on the issues.

Earlier milestones:

- ~~**M23** (High Availability & Operability)~~ — **merged to `dev` via #360** (`2b7ab65`), with
  ADR-038/ADR-039 recorded via #361 (`e849cfd`). See the M23 section above; the cluster-gated
  proofs and the accepted-CVE re-triage remain owner-run.
- ~~**M21** (Failure-Mode Resilience)~~ — **merged to `dev` via #345** (`a5cee3f`); its twelve issues
  were closed by the PR and the milestone was closed 2026-11-28. See the M21 section above.
- ~~**M22** (Security Posture & Supply Chain)~~ — **merged to `dev` via #344** (`270ade4`), with the
  decisions as ADR-032…035 via #346 (`bebe3e8`), #337 via #348 (`539fdca`), #350/#353 via #355
  (`240b66f`) and #354/ADR-036 via #358 (`34d9d78`); closed 2026-11-28. See the M22 section above.
- ~~**M18** (CI & Test Infrastructure)~~ — **merged to `dev` via #324** (`27a8742`, after #325
  fixed #322) and closed. See the M18 section below for what shipped.
- ~~**M20** (Dashboard Performance & Resilience)~~ — **merged to `dev` via #326**
  (`5fc0332`) and closed; #255, #256 and the M20 milestone were closed manually after the merge
  (the default branch was still `main` then, so `Closes #N` did not fire; it is `dev` now, so they
  will). See the M20 section below.
- ~~**M19** (Deployment, Release & Docs Hygiene)~~ — **closed 2026-12-07** (10/10). The
  image/supply-chain half is closed (#266 via
  #316, #267 via #318), Phase 5 is merged and verified on-cluster, the platform-image rollout is
  documented (#247) and still needs one on-cluster rollout proof, and the docs/contracts items are
  closed (#249 via #319, #248 via #320, #268 via #273). Closed with #315 moved to Backlog (tighten
  `supplementalGroups`, cluster-only validation); #287's operational half (the vLLM SIF `rc2`
  republish and re-import) stays tracked outside the milestone.
- **Gate 9b follow-ups** (#286–#289): the leaked-runner divergence, the duplicate
  `POST /runners`, the stale runner modules, and the worker-catalog deployment gap. All four are
  fixed and merged: #289 (worker catalog default), #286 (teardown boundary + `GET /runners`
  reverse sweep, PR #292), #288 (idempotent worker start + contract-visible retained launches,
  PR #294) and #287 (runner-shim provenance + staleness gate + republish runbook, PR #297).
  #287's operational half remains: republish the three vLLM SIFs (`rc2`), bump the digest-pinned
  `runners.yaml` entries on `main`, re-import, and verify `attribution: "device"` from two
  co-located runners.
- M16 (Orchestration Resilience) is complete: #242 (model wake returns before victim eviction),
  #245 (proxy piggybacked parkers fast-fail on wake-trigger failure), #240 (crashed-worker
  `info`/`memory` Redis keys never expired → join/leave flap), #254 (phantom device-memory gauge
  series for departed workers and stale reports), #246 (protocol-family admission) and #258
  (control-plane dead config + proxy hot-path allocations, two PRs) are all fixed and merged.
  #286 and #288 had already merged early as P1/P2 follow-ups.

Full plan: [`overall-plan.md`](overall-plan.md).

## M24 — Encrypted Internal Hops & Weights Lifecycle (merged via six PRs)

Planned as five work items in two waves; each item ran as its own PR off `dev` (owner merges, no
milestone integration branch), through the Full pipeline with its assigned add-on seats (security
and/or boundary) — blueprint → implement → review rounds → fix → verify → independent acceptance.
Closed: #369, #370, #371, #372, #373 and the #377 follow-ups. The umbrellas
[#334](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/334) and
[#284](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/284) were closed on
2026-12-01 once every sub-issue had landed; their closing comments carry the record, and #334's
three deferred hops remain recorded narrows (see Open follow-ups).

- **#369 / I1 (PR #374 → `54ef076`)** — native TLS on the two Service-addressed token hops
  (BFF→control plane, proxy→control plane). The API listener on `:3000` serves the OpenShift
  service-serving certificate iff `SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH` and `…_KEY_PATH` are both
  set (both-or-neither, a load error otherwise); both clients dial
  `https://sardeenz-control-plane.<ns>.svc:3000` and trust the bundle at
  `SARDEENZ_SERVICE_CA_PATH` — the single knob, now declared in all four configs and mounted from
  `sardeenz-dashboard-service-ca` in the control-plane, proxy and worker pods. The shipped
  manifests enable TLS (`appProtocol: https`, service-serving-cert annotation); admin `:3001`
  stays plaintext and NetworkPolicy-bound. [ADR-041](../architecture/adrs/adr-041-native-tls-service-hops.md)
  records the posture, the "verified name = dialed host" SAN rule, rotation by rollout restart, the
  bounded 120 s fresh-install wait and the three narrows below; ADR-031 is marked amended.
- **#370 / I2 (PR #375 → `85c9832`)** — weights discovery on the shared volume and a Weights page
  (per-directory size/file count/manifest hints, breadcrumb navigation, `relativePath` identity),
  plus deploy-time validation: `modelPath` is resolved to its real path and re-checked for
  containment, and the deploy is refused when the path is absent or lacks weights markers while the
  weights root is readable, failing open with a warning when it is not. ADR-032 amended with the
  CephFS attribute-cache residual.
- **#371 / I3 (PR #376 → `2add8f9`) and #377 (PR #378 → `1664d26`)** — the four Redis clients and
  the control plane's PostgreSQL pool can verify a store certificate against the same bundle. Opt-in
  is the connection string only (`rediss://`, `sslmode`), never a switch: the proxy gains
  `tokio-rustls-comp` and one `build_redis_client` helper at both call sites; the three ioredis
  clients pass `tls: { ca }`; `pg` receives the bundle as `sslrootcert`. D2 holds — the knob
  replaces the trust store (a mixed-trust deployment supplies one combined PEM), a bad path fails
  closed at startup, and the shipped PoC Valkey/PostgreSQL stay plaintext (`deployment/prereq/**`
  untouched). ADR-041 §8 records it; the follow-up #377 extends the bounded injection wait to a
  `rediss`-only BFF/worker and points ADR-031 §3 at the supersession.
- **#372 / I4a (PR #379 → `95b85d5`)** — digest-pinned ORAS weights placement: the control plane
  pulls a single-layer tar into `<weights>/.staging`, writes the `.sardeenz-weights.json` sidecar
  inside staging, and atomically renames it into place, with a hardened reader (traversal, links,
  entry/size bounds), progress + cancellation over the placement endpoints, five
  `WEIGHTS_PLACEMENT_*` cluster events, and provenance read-back. Authority is a dedicated
  `SARDEENZ_WEIGHTS_API_TOKEN` held only by the BFF; workers flip to a read-only weights mount and a
  `sardeenz-weights` admission policy admits only the control-plane ServiceAccount as writer.
  [ADR-042](../architecture/adrs/adr-042-weights-placement.md) records the decision; ADR-022 and the
  air-gapped catalog path (D12, `/etc/sardeenz/catalog/runners.yaml`) move with it.
- **#373 / I4b (PR #380 → `033726b`)** — the dashboard surface: an admin-only **Place weights**
  action (digest-pinned reference + single-segment target, 409/503/400 mapping), an in-page
  placements table (progress, terminal labels, failure text, admin cancel, 2 s poll only while a row
  is active and 5 s when SSE is degraded), and a Details modal rendering the directory fields and the
  sidecar provenance — a `404` renders "no provenance recorded", never an alert. `admin-readonly`
  users read the page and Details and see no control; the BFF role gates remain the authority.

Merged with dev CI green and the impacted-image publish green on every PR. **Cluster-gated (not
provable in the dev container):** serving-cert SANs and CA injection lag against the 150 s probe
budget, rotation by rollout restart, two replicas sharing one TLS Secret, a non-default namespace
with the overlay-patched URL, a real `rediss://`/`sslmode=verify-full` handshake (including the
knob-unset fail-closed observation and `pg_stat_ssl`), a multi-GB ORAS pull with registry auth, and
CephFS `rename(2)`.

## M25 — Backlog Hardening (merged via #391 → `6ce5582`)

Planned as six independent hardening items (#384–#389) in three waves; all are in-repo, none is
cluster- or upstream-image-gated at implementation time. Each ran its own pipeline (four
`pipeline/light`; #384 full + security; #388 full + boundary after its dated body decision), with
per-item review, verification and acceptance. All six are committed on the milestone branch —
`a7849b6` #389, `f78f19a` #387, `bea760c` #384, `5700a11` #386, `1992c6c` #385, `a5e052d` #388 —
on top of `dev` `49e5416`. **Merged to `dev` via PR #391 (squash `6ce5582`); the PR's CI run was
green (typecheck/lint/test, control-plane integration, dashboard e2e, pytest, `promtool`, gitleaks).**

- **#384 — one bounded control-plane startup wait.** New `control-plane/src/bootstrap.ts`:
  `needsServiceCaWait` and `startupMaterialPaths` collect the material the process reads once — the
  service-CA bundle when `SARDEENZ_SERVICE_CA_PATH` is set and either data-store client opts into
  TLS (`rediss://`, or an `sslmode` with no operator-supplied `sslrootcert`), plus the serving
  cert/key when TLS serving is on — and `bootstrapDataStores` performs one `waitForFile` (≤120 s)
  before constructing both clients. `index.ts` constructs through it, keeps `redis.connect()` as a
  separate boot step before migrations, and loses the second serving-cert wait that would have made
  the worst case 240 s against the 150 s startup probe. No predicate semantics changed:
  `withServiceCa` and the exported `databaseUsesServiceCa` share the same private
  `serviceCaTarget` predicate, and `isTlsRedisUrl` is the exported scheme test. ADR-041 §6 states the one-wait rule.
- **#385 — Weights degraded poll coverage and the `Config` hint.** The placements poll policy is
  now the exported pure `placementRefetchInterval(status, rows)` — degraded → 5 s regardless of
  rows; any other status polls at 2 s while a placement is active and not at all once every row
  is terminal — tested directly plus one hook-wiring case. The directory table renders `hasConfig` after the tokenizer, in the modal's order, with
  `LabelGroup numLabels={4}` so four hints do not collapse; a separate render test and the
  `weights.spec.ts` `model-x` row assert `Config` without opening Details.
- **#386 — e2e mock startup logs.** `MockControlPlane` serves
  `GET /api/v1/models/:name/startup-logs` → `{ sessions: [] }`, answering 200 for any name (a
  deliberate divergence from the real route's 400 on an invalid name, recorded in the mock); the
  model-detail spec registers the response waiter before navigating and asserts 200, so the mock
  stack no longer logs 404 console noise.
- **#387 — `stopChild` synchronous exit.** `ApptainerLauncher.stopChild` arms both stop timers
  before wiring `exit`/`error` and sending `SIGTERM`, so a child that emits `exit` synchronously
  inside `kill` resolves instead of throwing a TDZ `ReferenceError`; a resolved stop leaves no
  timer armed (the un-`unref`'d backstop included), and a throwing `kill` rejects after clearing
  both timers because the signal was never delivered.
- **#388 — shim unhandled 500 carries the request id.** Both shims' `_request_id` middleware
  stores the id on the request and wraps `call_next` in `try/except`: an unhandled exception logs
  one `ERROR` line with `request_id=` and the traceback and answers `500 application/json`
  `{"error":"Internal Server Error","code":"INTERNAL_ERROR"}` — the contract's flat
  `ErrorResponse` — echoing the adopted-or-generated `x-request-id`. `str(exc)` never reaches the
  body, `ClientDisconnect` is re-raised as a peer abort, and handled-error responses are unchanged.
  The flat envelope was the dated decision on the issue; ADR-039's known-gap consequence is
  updated.
- **#389 — token-aware Rust test exclusions.** `verify-prometheus-rules.mjs` now scans attributes
  token-wise (comments, strings and raw strings skipped) and blanks items gated by bare `#[test]`,
  `#[tokio::test]`, and a `#[cfg(…)]` predicate that can be test-only (`test` directly, or an
  `all`/`any` branch), including multi-line forms; `not(test)` and `feature = "test"` stay
  production. The fixture harness covers each form in both directions, including the comment /
  raw-string false-blank. Deliberately fail-closed: an `any(test, feature = "x")` item that can
  compile in production may be blanked (a false failure, never a false pass). The rule set and its
  24-alert expectation are unchanged.

Cumulative verification on the integrated tree: full gate green (vitest 2,443 passed + 1 skipped;
cargo 110/112/105), the control-plane integration suite 57/57 executed, and the full dashboard
Playwright suite 118 passed. Per-item reports in `.omp/reports/` (agent scratchpad, not
committed).

**Not provable here (owner-run):** #384's wait against a real service-ca operator injection lag
(the ordering is proven with a temp CA written after construction starts, and the timeout path by
`wait-for-file.test.ts`) and #388's 500 from a real engine crash inside a SIF (both shims are
driven over ASGI with a test-only throwing route) are cluster/deploy-only; #389's
`promtool check rules` is the CI `monitoring` job — only the node scripts run locally.

Debt surfaced by the security review, now delivered: the pre-existing `stat`→`read` race in the
`rediss` CA path — `waitForFile` proves the file non-empty, but the later `readFileSync` is a
separate observation, so a CA file truncated to empty in between yielded an empty `ca` (the default
trust store) rather than failing closed — was fixed by
[#390](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/390) (all three
`redisTlsOptions` copies plus the PostgreSQL `sslrootcert` half), and the BFF's Prometheus knob of the
same class by `#396`. Still open: the `request-ids.md` hop-table nit and Fastify's `FSTDEP024`.

## M32 — Rebalancing follow-ups and dashboard polish (merged as `5b781f5`, PR #469)

Five follow-ups from M29, planned as milestone #36 on `milestone/m32-rebalancing-followups` off
`dev@257696f`. Twenty-five commits — six for #444/#429 foundations, nine for #447's retry budget
and #446's layout, three for #430's dismisser and table polish, plus seven rework rounds — squash-merged
as `5b781f5` (PR #469). ADR-045 amended in place (#429), ADR-037 amended
(#447); `reconciliation.ts` stays M32-free by construction (M33's migration `012` untouched).

- **#444 — the progress track painted the full bar.** PatternFly paints the track from
  `var(--pf-v6-c-progress__bar--BackgroundColor)` on `.pf-v6-c-progress__bar`; the theme set the
  same property directly on that element (`--sdz-accent`), so the track was invisible. The rule now
  sets the PF custom properties on `.pf-v6-c-progress` — track `--sdz-bar-free` (`#e6e9ef`), fill
  `--sdz-accent` — in both theme blocks. Six consumers verified; a committed Playwright case proves
  the track is present at 0 % and 33 % in light and dark (`dashboard/e2e/progress.spec.ts:7`).
- **#429 — rebalancer: backoff, frozen deferral, terminal dismissal, epoch guard.** Exponential
  backoff per device on refused automatic starts (ledger episode state, survives promotion), a
  once-per-episode refusal warning staged per mutation and emitted only on an exact match with the
  shared `refusalBackoff` (`attempts` + `retryAfter`), refund of the unemitted notice when a start
  supersedes it, and load-time legacy marker derivation gated on `record.createdAt >= episode.since`.
  While frozen no breaker notification or `REBALANCE_STATE_CHANGED` is published and the breaker
  edge is deferred (the `breakerOpen` assignment skipped). `DISMISSED` is terminal — suppression
  rides an episode marker, not a rewritten record. The ledger refuses to publish from a superseded
  epoch (guard tied to the loaded state's generation, re-checked after the CAS reply). ADR-045
  amended in place. Twelve rework rounds; gap #468 filed for the durable outbox.
- **#447 — `NOT_LEADER` no longer reaches the operator on apply/dismiss.** The BFF gives the
  leader-gated retry class its own budget `SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS` (default 50 000 ms,
  `max`-clamped against `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS`) on the two rebalancing mutations only;
  the schedule's 0/2/7/17 s attempts are admitted instead of stopping at 17 s, and a leader refusal
  whose next delay no longer fits gets one clamped final attempt inside the remaining budget, so the
  total wait never exceeds the leader budget and each attempt's ceiling is
  `max(50 ms, min(5 s, remaining − 1 s))`. A residual `503 NOT_LEADER` offers **Retry** (re-issues
  the mutation); a timeout has no Retry; a lost race degrades to `409 recommendation-not-proposed`.
  Every other route and the proxy's 120 s parking budget unchanged. ADR-037 amended.
- **#446 — Apply/Dismiss stack with a gap.** The recommendation actions now sit in a column flex
  — Apply above Dismiss, centered with a gap — so a narrow Actions column no longer wraps them onto
  touching lines. Same buttons, same cell; every other status still renders no buttons.
- **#430 — Rebalancing page at 1440 px, notice wording, and `dismissedBy`.** Identifiers keep
  `white-space: nowrap`, the Footprint and Initiated-by headers keep the width of their label, the
  Reason wraps in a bounded 22–32 ch block, and both tables sit in `overflowX: auto` so they scroll
  rather than clip — `#444`'s `theme.css` untouched (`inline` props only). The "Some GPUs are not
  monitored" notice no longer claims workers "are never considered" (untrue with simulated telemetry);
  it now says their devices are watched only when simulated telemetry is enabled. A dismissed
  recommendation records who dismissed it (`dismissedBy` on `RebalanceRecommendation` beside
  `initiatedBy`, optional `maxLength: 256`; route reads `assertedActor(request)` — the
  `X-Sardeenz-Actor` header, never a body field — and records `service` when no usable actor is
  present; records dismissed before the field existed carry no actor and keep the em dash). The
  dashboard renders "Dismissed by <actor>" in the existing Initiated-by cell; `GET /api/v1/rebalancing`
  serves it and the operator runbook's `jq` projection lists it. No migration — ledger is a single
  Redis value keyed `{prefix}:rebalancing:state` (`012` stays M33's). Tests cover double-click, the
  read-only locale, the cached-table isolation, the body-ignored route, and a named-actor path
  through route → shared ledger → GET (header honoured only behind the service token); the 1440 px
  visual gate lives in `dashboard/e2e/rebalancing.spec.ts:161`.

Verification on the integrated tree: `make lint` green (eslint + clippy `-D warnings`), `make typecheck`
green, `make test` `Test Files 162 passed (162)` / `Tests 3328 passed | 1 skipped`, `cargo test`
`130+132+118 passed, 1 ignored`, contracts validate and `make codegen` reproducing only the
`dismissedBy` hunk, integration **94/94** pending 0 via
`verify-integration-report.mjs`, e2e `rebalancing.spec.ts` **7/7** incl. the 1440 px
visual gate (`5b781f5`).

## #465 — Wake on a parked stream and Playground retention (merged as `7cc015a`, PR #466)

Two defects reported from a live cluster, planned as one ad-hoc issue (no milestone) and run through
one Full pipeline with the boundary and security add-ons. Branched off `dev@4aee92b`; eight commits —
`fb19c5f` (Part A, dashboard), `b91f9ac` (Part B, proxy), `9b60dbf` (review round 1), `5f58777`
(review round 2), `3864a36` (verification) and `184f7d8`/`b01f475`/`36bc3e8` (three acceptance
rounds) — squash-merged as `7cc015a` via
[PR #466](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/466).

- **Part A — the Playground deleted its own chat pane.** `deployableModels` offers only
  `ACTIVE|SLEEPING` models, and the workspace reconciler treated every model outside that list as
  gone and deleted its session, so the first 10-second poll during a wake (`SLEEPING → STARTING →
ACTIVE`) dropped the pane and aborted the in-flight request. The fix separates _chattable_ from
  _retainable_: `deployableModels`/`isChattableState` keep their meaning (sidebar membership and
  send-gating), and `syncSessions` now takes the raw model list and closes a session only when the
  model is truly absent. Transient and terminal non-chattable states keep the pane with the model's
  state shown, the composer is disabled, and the conversation survives a reload mid-wake.
- **Part B — a parked stream said nothing until it was over.** The proxy parked the request before
  any response existed, so a streaming client waited in silence and then got a `503`. A
  `"stream": true` request that meets a sleeping or starting model now commits
  `200 text/event-stream` immediately and reports the wake as SSE comments —
  `: sardeenz:waking <model>`, then `: sardeenz:keepalive` every
  `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (default 5 s; `0` restores the silent park) — and then
  carries the runner's tokens through to `data: [DONE]`. Comments are invisible to a standard SSE
  client, so nothing enters completion content or the stored Playground history; the Playground shows
  "waking the model…" under the reply bubble until the first token.
- **What moved, and why it had to.** Once the `200` is committed no second status code exists, so
  every later outcome is a stream event: `: sardeenz:error model_unavailable|parking_timeout|
upstream_error|internal_error` for a failure at or before the proxy accepts the runner's response.
  After acceptance the body is passed through untouched, so a failure or EOF from then on truncates
  the stream with no comment — [ADR-049](../architecture/adrs/adr-049-parked-stream-callback.md)
  states that boundary and the dashboard reader implements it (a close without `data: [DONE]` is a
  failed turn, not a truncated answer). The parking permit, the routing lease and the buffered-body
  budget moved inside the response body: the budget is released at the forward transition rather than
  at handler return, and the permit still spans the stream, so M21's drain rule (#330) holds.
  Non-streaming requests keep today's silent park and `503` exactly, and an ordinary (non-parked)
  request still forwards the caller's `Accept-Encoding`.
- **The wire is guarded, not trusted.** The callback forward asks the runner for
  `Accept-Encoding: identity` — the caller's `gzip, deflate` (browsers and `undici` default) would
  get a compressed body that cannot be spliced into a plaintext SSE stream, and the reply would be
  discarded after a successful wake — a response is accepted only when every `Content-Encoding` field
  and token is identity and the media type is exactly `text/event-stream`, and the model name in the
  comment is whitelist-filtered (`[A-Za-z0-9._:/-]`, anything else `?`) so it cannot inject an SSE
  frame. New counter `sardeenz_proxy_parked_callback_total{result}`; the knob is mirrored into the
  Kustomize base and the Helm chart's `proxy.env` (chart `0.1.1`).
- **Evidence.** Eleven integration cases in
  `proxy/tests/integration/test_parked_stream_callback.rs` — callback disabled, non-streaming path,
  keepalive cadence, herd sharing, drain during the stream, terminal error codes, compressed and
  non-SSE replies — plus the unit cases in `proxy/src/parking/callback.rs`, each named for the
  mutation it kills. `make lint typecheck test` (vitest 3 250 passed, Rust 380 passed),
  `cargo test --all-targets`, `clippy -D warnings`, `make verify-helm-chart` and `git diff --check`
  are green, and all seven of PR #466's executing CI checks passed (its triage job skips when the
  change is already covered). The review round caught the chart's missing env
  entry — the exact `kustomize`/`helm` parity failure `make verify-helm-chart` enforces — and the
  acceptance seat returned **NOT ACCEPTED three times** before accepting, each round on a real gap: a
  callback that could splice compressed runner bytes into the SSE stream with a buffered-body budget
  charged for the whole response, then a repeated `Content-Encoding` field the first-value check
  missed plus an overstated terminal-comment promise in ADR-049, and finally the `Accept-Encoding`
  negotiation that would have discarded a good plaintext reply.

## M35 — Base-image security refresh (merged as `012b085`, PR #463)

One Full + security work item ([#454](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/454))
on the finding M30 made durable: both Debian service images carried **51 fixable Trivy rows each**
(16 HIGH / 25 MEDIUM / 10 LOW), every one a package whose fixed version was already published in
`bookworm-security` while the pinned `node:22-slim` tracks bookworm **main**. Branched off
`dev@60d5b8b`; commits `290131d` (#454), `87dcbee` (acceptance gap) and `f5a2d35` (drift), squash-merged
as `012b085` via [PR #463](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/463).

- **The mechanism.** Each service image's `runtime` stage now runs
  `apt-get update --error-on=any` then `DEBIAN_FRONTEND=noninteractive apt-get upgrade -y
--no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold`
  before its effective `USER`, then purges the apt cache and lists. The dashboard image had no apt
  layer before. Base digests never moved (`node:22-slim@sha256:bb1bfa8e…` in both), and nothing uses
  `dist-upgrade`, `autoremove`, a snapshot pin or a `.trivyignore.yaml` entry.
- **The cache bypass, without which the layer is a one-shot.** Both publish workflows pass
  `no-cache-filters: runtime` for the control-plane and dashboard legs (`matrix.noCacheFilters`), so
  the `runtime` stage re-runs on every publish while the earlier stages stay cached — the round-1
  security review found that the GHA layer cache would otherwise serve the apt layer forever once its
  instruction text settled. The dry-run build log shows it working (`[runtime …] RUN apt-get update
--error-on=any` executed while the preceding stages read `CACHED`).
- **ADR-048** ([`adr-048-build-time-security-updates.md`](../architecture/adrs/adr-048-build-time-security-updates.md))
  amends ADR-030: the digest pins what the base contributed, the built image's package set is the base
  plus the configured archives at build time, and the published digest — scanned and signed — is the
  record of what shipped. ADR-030's status, decision-1 provenance sentence, Consequences and
  Non-goals carry the amendment; decisions 2–9 (scan set, fixable-CRITICAL gate, keyless signature,
  promotion by digest, air-gap rule, worker-base pairing) are unchanged.
- **The guard.** `verify-runtime-packaging.mjs` asserts, per service image, exactly one refresh `RUN`
  before the effective `USER`, the `--error-on=any` index guard, inline `DEBIAN_FRONTEND`, both dpkg
  options, `--no-install-recommends`, upgrade-before-install, `&&`-only chaining and the purge — nine
  assertions with two positive and eight negative fixtures. Its ceiling is stated in the file: it
  proves the instruction, never the image, and it does not read the workflows (#461).

**Evidence.** Pre-merge dry run `49817243406` (branch ref) built and scanned all five images: the two
service inventories went from 51 fixable rows to **1 each, 0 Debian**, and the control-plane image's
own `var/lib/dpkg/status` showed the full 18-package move set (`libpam* 1.5.2-6+deb12u3`, `libc6`
`2.36-9+deb12u15`, the util-linux set `2.38.1-5+deb12u4`, `libzstd1` `1.5.4+dfsg2-5+deb12u1`,
`zlib1g` `1:1.2.13.dfsg-1+deb12u1`). The merge publish (`49820636918`, `012b085`) repeated it on the
dev-signed tags, and the promotion run (`49822234057`) moved `latest` on all five images to the
scanned, gated and signed digests — `sardeenz-control-plane` `sha256:acc20b20…`,
`sardeenz-dashboard` `sha256:df925dcb…`, `sardeenz-proxy` `sha256:d22309db…`,
`sardeenz-worker-base` `sha256:00c314c8…`, `sardeenz-worker` `sha256:3995a77f…` — each verified with
`cosign verify` against the `publish-(platform-)?images.yml@refs/heads/dev` identity and the GitHub
OIDC issuer. A runtime smoke of the promoted images followed (no container runtime here, so the
published images' own binaries were executed from their extracted rootfs against a throwaway
PostgreSQL 18 + Valkey: `node v22.24.0`, `apptainer 1.3.6`, the 16 packages at the versions above,
control-plane `/healthz` and admin `/readyz` ready, BFF `/healthz` and `/readyz` ready).

- **#351 closed** on that evidence: the promoted control-plane image reports `libpam
1.5.2-6+deb12u3`, so the issue's remaining criterion is met by the mechanism rather than a base
  digest bump.
- **A new advisory arrived mid-milestone.** The dry run's residual row is npm `semver 7.7.4`
  (`CVE-2026-137201`, MEDIUM, fixed `7.8.6`), published after the 2026-12-15 baseline and unrelated
  to the Debian refresh — filed as **#462**. #356's `zlib1g` CRITICAL stays unfixed (the security
  build is still vulnerable), now reported against the moved installed version.

## M31 — Control-plane correctness and test hygiene (merged as `2d0108e`, PR #459)

Three isolated defects found during M29's review and verification, planned as a single milestone
because two of them fire inside each other's gates. Branched off `dev@48ab1bb`; commits `87f436a`
(#427), `0799db5` (#428), `9b80280` (gate hygiene), `191999a` (#426), `da08c4f` (contract and
test-comment precision) and `53c3f6a` (drift fixes), squash-merged as `2d0108e` via
[PR #459](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/459).

- **#427 — the weights-extract bound test declares its own timeout.** The 10 001-entry case that
  proves the extractor's 10 000-entry bound takes a few seconds on a loaded machine and used to hit
  Vitest's 5-second default inside a parallel `make test`; it now passes `{ timeout: 30_000 }`.
  Nothing else changed — the fixture, the production constant and the `/10000-entry limit/`
  assertion stay.
- **#428 — a migration version missing below the highest recorded one is applied.** The runner read
  only `schema_migrations`' maximum, so a database that recorded a later file first (a shared
  development or test database that ran a feature branch's file) skipped the lower file forever —
  the M29 `settings` table missing `updated_by`. It now reads every recorded version, applies every
  file whose version is absent in numeric order under the same advisory lock and per-file
  transaction, and warns once per gap-filled file with the file name, its version and the highest
  recorded version. A migration is a `.sql` file named `NNN-slug.sql`: a non-conforming `.sql` file
  (which `parseInt` used to apply by accident, `012b` as `12`) is ignored with a warning, and two
  **pending** files of one version stop startup naming both, before either runs. Recorded versions
  with no file stay ignored, and an already-recorded stray duplicate stays inert. Gap fill re-runs an
  older file against a newer schema, so migration files must be idempotent — the new authoring rule
  in [`operations.md`](../usage/operations.md#upgrade-and-migration-order).
- **#426 — a body the content-type parser rejects answers as a client error.** An empty or malformed
  JSON body, a `__proto__`/`constructor`-poisoned body, a `Content-Length` mismatch and an
  unsupported media type fell through the global handler to `500 INTERNAL_ERROR` on every JSON
  route. One branch now answers the parser's own 4xx status with the parser's fixed message,
  `code: INVALID_REQUEST` and no `details`, logged at warn under the request id; the parser's 500
  codes and the transport `413` keep their branches. `ErrorResponse`'s contract description records
  the whole-4xx rule and the `POST /api/v1/model-imports` over-size exception, and the generated
  types changed only in that JSDoc.

Verification on the branch (final code head `da08c4f`; the docs sync follows it): typecheck clean, root `vitest run` and the
control-plane unit suite green, `make test-integration` executed **92/92** against local Postgres +
Valkey (proved with `verify-integration-report.mjs`, not a self-skipping exit), `make lint` green
after `eslint.config.js` gained a `**/.venv/` ignore, specs valid and `make codegen` reproducing only
the description hunk. **Not provable here:** two real replicas racing the advisory lock at boot, and
an operator reading the gap warning in pod logs — the warning was proven on a real Node process
against a real Postgres instead.

## M30 — Base-image pin and CVE re-triage sweep (merged in `9c1c4a4`)

Planned as three image-hygiene probes; the owner re-scoped **#351** from probe to a Full work item
on 2026-12-15 ("take the Node 22.24.0 bump now"), so the milestone ships one two-file pin change and
two records. Branch off `dev@d9bd664`; commits `a00a4b5` (#351) and `58b4f6b` (#356), merged as
`9c1c4a4` (PR #455). The publish run (`49621887359`, green) shipped `sardeenz-dashboard`
`sha256:936877a5…` and `sardeenz-control-plane` `sha256:4ded4930…`, both signed (keyless cosign),
both reporting `NODE_VERSION=22.24.0`, with the fixable set unchanged (51 per image: 16 HIGH /
25 MED / 10 LOW). Evidence: the probe summary
`logs/m30-probe-20261215T181124Z/summary.md` (gitignored, this checkout).

- **#351 — the shared base moves to Node 22.24.0 and closes nothing.** `node:22-slim` moved upstream
  on 2026-12-09 (index `sha256:bb1bfa8e…`, `NODE_VERSION` 22.24.0) while both service Dockerfiles
  pinned the 2026-11-24 build (`sha256:be979e55…`, 22.23.5). Both line-1 pins now carry the new
  **index** digest — tag kept in front, ` AS base` kept
  ([ADR-030](../architecture/adrs/adr-030-platform-image-signing-and-scanning.md) decisions 1–3). The
  deciding test is the candidate's **package set**, not the digest: the amd64 child's
  `var/lib/dpkg/status` (last layer wins) is byte-identical — 88 unique packages, no version moved,
  all four `libpam*` still `1.5.2-6+deb12u2`, `libzstd1` still `1.5.4+dfsg2-5` — so **none** of the
  images' 51 fixable findings closes (the `libpam*` and `libzstd1` HIGH families included) and #351
  stays open. There is no date to wait for: `libpam 1.5.2-6+deb12u3` is `bookworm-security`-only
  (published 2026-11-26) and bookworm main is 12.15 with `deb12u2`, so a `node:22-slim` rebuild
  cannot carry it until a point release promotes the security version into main, or an apt security
  apply lands (#454). The re-entry condition is therefore **watch the candidate base's package
  versions**, never the tag digest.
- **#352 — the distroless tag still has not moved; its four findings are inventory-only.**
  `gcr.io/distroless/static-debian12:nonroot`'s **index** digest is still `sha256:afa5c872…`, equal
  to `proxy/Dockerfile:61`; the 2026-12-09 comment's `sha256:52dcfba…` is the linux/amd64 **child**
  of that same index, not a tag move. `tzdata` stays `2026b-0+deb12u1` — bookworm main still ships
  `2026b-0+deb12u1`, the fixed `2026f-0+deb12u1` is in `bookworm-security` (which the `node` base
  applies at build time and the distroless image has not rebuilt onto) — and `ca-certificates` stays
  `20250419~deb12u1`. The four DLA rows are severity **UNKNOWN**, which the report scan never
  uploads (`CRITICAL,HIGH` only per
  [ADR-036](../architecture/adrs/adr-036-fixable-only-code-scanning.md)), so they never reach the
  code-scanning board. Record only, no diff; the issue stays open on its re-entry condition.
- **#356 — the `zlib1g` row is retained with corrected wording.** Re-triaged from the newest full
  five-role inventory sweep (run `49320966323`, 2026-12-14, `3da6fb3`, success): exactly one
  `CVE-2023-45853` CRITICAL result per dashboard/control-plane inventory SARIF on
  `zlib1g 1:1.2.13.dfsg-1` with an empty `Fixed Version`; proxy and worker-base carry none. The
  scans ran at a head whose two service Dockerfiles pinned `sha256:be979e55…`, and #351's
  replacement base is package-identical, so the scans still describe the shipped package set.
  Debian (tracker fetched 2026-12-15) marks bookworm main `1:1.2.13.dfsg-1` **and**
  bookworm-security `1:1.2.13.dfsg-1+deb12u1` vulnerable to this CVE (`nodsa_reason=ignored`, fixed
  in trixie and later only), while that same security build does fix `CVE-2026-85091` (HIGH) and
  `CVE-2026-27171` (MEDIUM) on the same package — a different pair of CVEs, so the row's old "no
  fixed `zlib1g` exists for bookworm" wording was wrong and is replaced. The issue stays open as the
  revisit trigger, now keyed to **vendor/base movement** (a new or moved base image, a Debian point
  release, or a fixed package appearing in the tracker) with the quarterly sweep as a backstop.
- **The images' fixable findings are #454, not this milestone.**
  [#454](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/454)
  (`P2`/`area/security`/Full, milestone **M35**) owns the 51 fixable findings per service image — 16
  HIGH, 25 MEDIUM, 10 LOW in five families, every fixed version already published in
  `bookworm-security` — and the base-refresh policy change it needs (an apt security apply, or a
  base that tracks security). M30 deliberately adds no `apt-get` layer and no `.trivyignore.yaml`
  entry.

Verification on the branch: `make verify-image-pins` = "Verified 9 pinned FROM line(s) across 9
container file(s); 18 alias/ARG/scratch FROM line(s) exempt."; `git diff --stat d9bd664..HEAD` = four
files (`CHANGELOG.md`, both service Dockerfiles, `docs/architecture/threat-model.md`) before this
wrap-up; the probe records `NODE_VERSION` `22.24.0` / `22.23.5`, `88` / `88` unique packages and an
empty package diff. **Not provable here (owner-run):** the publish run of the bumped images — there
is no container daemon in this container — so a green build + scan is the post-merge evidence, and
its fixable set is expected to be **identical** to the previous run (zero closures by design).

## M29 — Automatic GPU Rebalancing (merged to `dev` as `e112ca1` via PR #431)

A shared GPU whose measured memory (or kvcached pool) stays above a threshold is relieved by
**moving one model** to another GPU with the existing make-before-break move transaction, never by
stopping or evicting anything. Decisions:
[ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md) (accepted), the
project lead's decisions 1–14 and the orchestrator decisions O1–O50 recorded in the milestone
hand-off and the PR. The mode is a runtime setting — `off` (shipped default), `advisory` or
`automatic` — stored in Postgres; operator guide:
[`operations.md`](../usage/operations.md#automatic-rebalancing).

- **#415 — contracts.** Four rebalancing routes, `allowAutoMove`, the memory-report `source` marker
  and the `REBALANCE_STATE_CHANGED` event in `control-plane.yaml` / `worker-agent.yaml`; additive
  only, no Rust mirror change (the proxy mirrors none of these types).
- **#416 — move-initiation seam.** The route's move-start steps are callable from inside the
  control plane (`MoveInitiationService`), with a read-only `isBusy`; client-asserted `system:`
  actors are dropped (recorded as `service`, with a warning logged), not rejected.
- **#417 — settings store and mode API.** Migration `010-settings.sql` (`settings.updated_by`);
  `GET /api/v1/rebalancing` and `PUT /api/v1/rebalancing/mode` on any replica; Postgres down answers 503.
- **#418 — `allowAutoMove`.** Migration `011-add-allow-auto-move.sql` (default `true`); deploy,
  update (optional, absent keeps the stored value), detail, export/import and the deploy form.
- **#419 — memory-report source.** Workers stamp `nvml` only when the fleet was NVML-detected and
  every device was NVML-sampled in that report; the control plane carries `memorySource` and treats
  anything else as not measured.
- **#420 — detector and policy.** Debounced two-signal pressure episodes on shared, fresh, measured
  devices; smallest-sufficient candidate, emptiest-first target within the release target; pure
  logic behind a named `pressure-relief` policy.
- **#421 — rebalancer.** Leader-written Redis ledger, tick step, advisory/automatic execution,
  apply/dismiss (leader-gated), model and per-target failure cooldowns, failure breaker, metrics,
  notifications and audit lines (`actor: system:rebalancer`).
- **#422 — Rebalancing page.** Mode switch, pressured devices, recommendation history with
  Apply/Dismiss, breaker alert and the workers whose memory is not measured; BFF routes with
  `admin-readonly` reads and `admin` writes.
- **#423 — deployment and documentation.** The eleven `SARDEENZ_REBALANCE_*` variables in the
  control-plane manifest (mode `off`), `.env.example` and setup notes, two alerts
  (`SardeenzControlPlaneRebalanceBreakerOpen`, `SardeenzControlPlaneRebalanceNoTarget`), the
  operations section, API reference, architecture overview, ADR cross-references and an upgrade
  note. No new network flow, token or RBAC rule.
- **#424 — verification.** Failover integration cases in CI, a dev stub recipe and an owner-run
  cluster gate.

**Not provable here (owner-run):** the GPU-cluster gate of #424 part 3 (physical trigger, the
pool-versus-NVML ordering measurement ADR-029 left open, the predictive mix, no-target on real
hardware, threshold tuning) and a real two-replica leader handoff in the middle of a move.

Verification on the integrated tree: recorded at milestone merge.

## M28 — Backlog (merged to `dev` as `033a85a` via PR #407)

Planned as the five Backlog issues; only one could change code here. **#403** ran the Full pipeline
(blueprint → implement → conformance/quality reviews plus a security seat → verify → independent
acceptance, then five more fix/review rounds); its decisions are
[ADR-043](../architecture/adrs/adr-043-proven-vanished-worker-row-retirement.md) (proven-vanished
row retirement, amending ADR-038) and
[ADR-044](../architecture/adrs/adr-044-owned-error-teardown-scope.md) (owned-ERROR teardown scope); **#351**, **#352** and **#356** are
probe/record issues whose correct outcome today is a dated record — both base-image tags still
resolve to their pinned digests and the accepted-risk CVE is still unfixed upstream. All three stay
open; **#315** was validated on OKD and merged afterwards (PR #412). Commits off `dev` `6d25426`: `fd339a3` (#356 re-triage), then
`9f13681`, `6db3e24`, `6eefc9e`, `3ea1e84`, `16d486c`, `9ac9b33` (#403), `3d3492c` (docs sync) and
`04f80b4` (drift fix) and `73155da` (ADR/context ratification). **Merged to `dev` as `033a85a` via
[PR #407](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/407)** — every CI check green on
the final head.

- **#403 — instances of a worker that vanished before discovery are reaped.** A worker that
  deregistered, or whose `info` key lapsed while no control plane was running, is in no pool, so
  every pool-gated step skipped its ACTIVE/STARTING instances forever: stop and a non-forced delete
  answered `worker <id> is unknown`, the stale endpoint 502'd and the ledger row never cleared. A
  new leader-only step (after `reconcileMissingRunners`, before ledger recovery) treats a worker
  absent from **both** the tick's pool and its _completed_ `info`-key scan for
  `SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive scans (default 3, range 1–60 — about 60–90 s)
  as gone: each selected instance becomes `ERROR` (`Worker <id> is no longer registered`), its
  endpoint and VRAM reservations are released and its Postgres row is deleted. Scope is ACTIVE,
  STARTING (including an overdue start `recoverStuckInstances` defers rather than times out) and the
  ERROR records the step itself selected, e.g. a cleanup that failed after its ERROR write; an
  unselected ERROR row is never adopted, so the #241-retained rows of the dead-worker path stay with
  the instance-table prune, and an in-pool OFFLINE worker stays `handleDeadWorkers`'. Teardown
  ownership is instance-scoped and claimed before any fallible step, so an interrupted cleanup
  survives a follower tick, a failed scan and a transiently unreadable record (ownership is kept
  for `max(3, knob)` consecutive misses, then dropped as retired); an owned ERROR is retried
  immediately rather than re-earning the window. One `WORKER_LEFT` event and one notification are
  published per continuous absence across both cleanup paths, only once every instance was retired.
  A failed or thrown scan is never evidence, positive observation invalidates the proof before the
  instance inventory is read, and the proof set comes from the scanned keys (a malformed `info`
  payload still proves registration, #286). The existing
  `sardeenz_control_plane_reconciliation_dead_workers_total` counter now covers vanished workers too
  (help text updated); the knob is optional with a default and no reconciliation knob is declared in
  `deployment/**`, so no manifest or contract change was needed. Operator guidance is rewritten in
  [`operations.md`](../usage/operations.md#stalled-recovery), with the overdue-`STARTING` deferral
  recorded in its stuck-shapes list and the tick order updated.
- **#356 — the `zlib1g` row stays.** Re-triaged from the newest full publish (run `47925425288`,
  2026-12-07T21:39Z, `:b78101d`; artifacts live to 2027-01-06 — the issue text's run id is older,
  and the procedure says _the last_ full publish): one `CVE-2023-45853` CRITICAL result per
  dashboard/control-plane inventory SARIF on `zlib1g 1:1.2.13.dfsg-1` with no fixed version, and the
  Debian tracker on 2026-12-08 still marks bookworm `status=open`, `nodsa_reason=ignored`, fixed
  only at `1:1.3.dfsg-2` (trixie/sid). The threat model's re-triage log gains the dated row; the
  accepted-risk row itself is unchanged. Commit `fd339a3`.
- **#351 / #352 — still upstream-blocked.** `node:22-slim` still resolves to `sha256:be979e5…`
  (equal to the byte-identical pins in `containers/control-plane/Dockerfile:1` and
  `containers/dashboard/Dockerfile:1`) and distroless `static-debian12:nonroot` to
  `sha256:afa5c872…` (equal to `proxy/Dockerfile:61`); no Dependabot `docker` PR was open. Dated
  re-entry comments posted on both; no Dockerfile change. (Superseded for #351 by M30 on
  2026-12-15, which took the then-moved tag; #352's tag has still not moved.)
- **#315 — no cluster, so no manifest or SCC edit.** `kubectl cluster-info` was refused and
  `oc whoami` unconfigured; the 2026-12-07 evaluation (the two possible SCC shapes, the required gid
  range, the seven-step cluster checklist) is a day old and nothing in `deployment/` changed, so no
  new comment and no change. The issue stays in Backlog for the cluster session.

Verification on the integrated tree: `make lint typecheck test` green (vitest 2,523 passed + 1
skipped across 141 files; proxy cargo 105 passed, 1 ignored), `make test-integration` with real
Postgres/Valkey 58/58 executed — including the #403 lost/live-split case (two scans arm, the third
reaps, a live sibling and its row survive, one `WORKER_LEFT`, no mass-divergence event) — and
`prettier --check` on the changed TS files plus `git diff --check fd339a3..HEAD` clean. Per-round
reports are in `.omp/reports/` (agent scratchpad, not committed).

**Not provable here (owner-run):** behavior across a _real_ leader handoff between two replicas
(the window re-arm, forgotten in-flight ownership and at-most-one-announcement-per-replica are
covered with a mocked leader election), end-to-end `WORKER_LEFT` delivery to a live dashboard, a
real Redis partial outage at production tick cadence, and the motivating worker-pod `Recreate`
replacement in the dev cluster.

## Limitations and deploy-only verification

Several M17 and Phase 5 behaviors are structurally not provable in the dev container (no GPU, no
vLLM/MLServer runtimes, no Apptainer node, no cluster); they are recorded per issue or per phase
and must be exercised on first post-merge deployment. The M17 list is unchanged from the last
revision except where #278 changed the follow-through:

- **#239**: a live `curl <runner>:<engine-port>/metrics` capture on a GPU runner (the CHANGELOG's
  stated release gate) — confirming the parser's assumptions about real vLLM 0.26 metric text
  (names, label set, float-string values); and the drain-window behaviour on-cluster: 409 →
  instance ERROR with an in-flight generation, and 200-but-unparsed → 504 → instance ERROR.
- **#244**: a real two-runner co-location observation showing both shims reporting the same
  whole-device figure with `attribution: "device"` — with #278's consumer-side rule now shipped,
  the observation doubles as the check that the CP/dashboard render deduped figures (only the
  genuinely per-runner bars plus the residual in "Other"), not two whole-device bars.
- **#253**: `/health` staying responsive while a real `mem_get_info`/kvcached read stalls under
  GPU contention (locally proven only with a 150 ms fake).
- **#243**: a real wedged shim inside a real SIF on an Apptainer node (locally proven with a
  never-settling injected probe and a never-writing `node:http` server).
- ~~**Phase 5 — Gate 9b run (required, [#279](phase5.md) recipe)**~~ — **run 2026-11-17, PASS**:
  two `allowCoLocation: true` vLLM models on one L4 through the control plane, both ACTIVE on
  device 0, both `/memory-report` `kvCache` blocks satisfying the `KVCachePoolStats` partition
  invariant with the same pool, elastic admission of 20 GiB against 18.01 GiB available, the
  same requirement refused with the opt-in off, and NVML peaking at 5,934 of 23,034 MiB under
  concurrent inference. Record: [`phase5-gate9b-run.md`](phase5-gate9b-run.md). The run also
  showed `attribution` absent from the published modules (#287 — now detected as
  `updateReason: "unprovenanced"`; the republish is the remaining step) and could not stress the
  virtual headroom — see that note's "What this run does not prove".
- **#289**: a fresh `deployment/` apply on a GPU node must show
  `vllm: kvCacheElasticSharing: true` in `GET /api/v1/workers` with no manual patch, and the
  worker log must carry no `[dev-worker] … catalog …` warning.
- **#287**: the `rc2` librarian republish of vLLM 0.21/0.24/0.26, the digest-pinned `runners.yaml`
  bump on `main`, the cluster re-import, and the live check that two co-located runners report
  `attribution: "device"` with deduped per-runner bars in the dashboard (not two whole-device
  bars). Until then the imported modules report `updateAvailable: true`,
  `updateReason: "unprovenanced"` — the provenance gate's intended visibility. Runbook:
  [`../usage/runner-catalog.md`](../usage/runner-catalog.md).
- **Phase 5 — live pool-pressure behavior (#277)**: the evaluator ships off
  (`SARDEENZ_POOL_PRESSURE_ENABLED=false`); first on-cluster exercise needs a device whose
  kvcached pool is driven to the threshold (≥90% of `totalBytes`) for 3 consecutive ticks, then
  observes the stop-based relief wave: victims drawn only from that device's co-location group,
  the drain-free stop cutting in-flight requests, the `EVICTION_TRIGGERED` cluster event, and
  the release target measured against `SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT`.
- ~~**Phase 5 — migration `008-add-allow-co-location.sql` on a live database**~~ — **exercised
  2026-11-17**: pre-existing `models` rows survived the upgrade with `allow_co_location`
  defaulting to false, and the flag round-tripped through stop → config-edit → start cycles.

M31's own boundaries (as implemented):

- **#428's two-replica boot race and pod-log visibility** — the migration harness runs in one
  process, so the advisory lock's serialisation is asserted through query order, not against two
  real control-plane replicas; and the operator seeing the gap warning was proven on a real Node
  process against a real Postgres rather than read from `kubectl logs`. The runner's per-process
  assumptions are unchanged: one connection and one session advisory lock per startup process.
- **#428's carried review low** — the multi-gap test case asserts the warning count and the file
  name but not the second case's format assertion (no `Error`, no newline), so the warning line's
  shape is pinned in one case rather than both. Non-blocking (one template emits both), left as
  debt.
- **#427's teardown remains concurrency-unsafe by nature** — a Vitest timeout cannot cancel in-flight
  extraction, so the `ENOTEMPTY` teardown noise can only follow a timeout that already fails the
  test. The 30-second budget buys headroom; it does not fix teardown.

M23's own boundaries (as implemented):

- **Cluster-gated two-pod kill / TTR** — #329's live failover measurement (hard kill of the leader
  with one parked request, recording the elapsed time and the retry lines) needs a cluster; the
  behaviour itself is proved in-process by the integration suite. Procedure:
  `deployment/control-plane/README.md` § Verifying failover.
- **Cluster-gated UWM load test** — #341's user-workload-monitoring exercise (apply
  `deployment/monitoring/`, drive `SardeenzProxyScrapeFailing` to `pending` by scaling the proxy to
  zero) is documented with exact commands and is the operator's to run; the rules themselves are
  `promtool`-checked and metric-resolved in CI.
- **Untracked-overlay render** — `deployment/overlays/` is deliberately gitignored (owner decision,
  commit `4de4c77`); the README's snippet is the reference shape and cannot be rendered by CI.
  `kubectl kustomize deployment/` (the tracked root) is the render gate.
- **No time-based retirement of stalled rows, by design** (D1) — a row whose worker stays
  registered but unreachable is kept until an operator deletes the model; `recovery_stalled` alerts
  and the runbook document the remedy. The one automatic retirement (M28's #403) is evidence-gated,
  not timed: it needs a worker _proven_ absent from the pool and from N completed `info`-key scans,
  and it cannot see the stalled shape at all (a stalled row has no Redis record). Elapsed time alone
  remains rejected as a trigger: it would destroy the record of live runners after a long partition.
  The exception is deliberate — the registration key is the worker's own liveness statement, so a
  worker missing from consecutive _completed_ scans is treated as gone; a live worker partitioned
  from Redis for the whole window is indistinguishable from a vanished one to a leader that never
  had it in its pool, and is retired the same way (accepted and documented in `operations.md`).
- ~~**Shim 500s carry no request id** — both runner shims' unhandled-exception `_error` responses
  are built before the correlation middleware can attach the id (a #342 security LOW).~~
  — closed by M25's #388: both shims render the unhandled 500 inside the middleware with the flat
  `ErrorResponse` envelope and the echoed id.
- **Fastify `FSTDEP024`** — the BFF logs Fastify's `requestIdLogLabel` deprecation warning on every
  startup; accepted by two review seats with a reasoned Fastify-6 follow-up (the deprecated option
  is load-bearing for the per-request `requestId` field until Fastify 6 lands).
- **Sequential per-worker probes** — the recovery step probes workers sequentially with the client
  default timeout (60 s) and up to 50 sleep-status probes at 30 s, so hung endpoints can stretch a
  leader tick past the 30 s interval (boundary LOW, identical to the pre-existing reverse-sweep
  posture; bounded by the budget constants). `SardeenzControlPlaneReconciliationStalled` fires if
  ticks stop.
- **Blank-worker rows after a flush** — a worker that re-registers blank (all rows `runner_absent`)
  with zero Redis records hits the #328 row guard; those rows persist with only the guard's
  mass-divergence signal and never count toward a stall (designed conservative direction, D1).

M35's own boundaries (as implemented):

- **The runtime smoke is not a container smoke.** This container has no
  `docker`/`podman`/`buildah`/`apptainer`, so the smoke pulled each published digest, extracted every
  layer to a rootfs and executed the image's own `node`, `dpkg-query` and `apptainer` through the
  image's own loader against a throwaway PostgreSQL 18 + Valkey. It proves the image contents,
  config validation, startup, routing and store connectivity; it does not prove namespaces, the
  `ENTRYPOINT`/`CMD` layer config or the runtime's own filesystem setup.
- **The pre-merge dry run is branch-signed.** Its four built images carry the
  `refs/heads/milestone/…` identity, so they must not be verified with the `refs/heads/dev` regexp,
  and the worker leg fails by design (worker-base branch-signed, its verifier pinned to
  `refs/heads/dev`). The promotion dispatch therefore ran with `--ref dev`.
- **Every publish re-runs the whole `runtime` stage**, not only the apt lines: the cache bypass is
  per stage, so the trim and the `COPY`s after the refresh re-execute too (tens of seconds per
  image). Layers before `runtime` stay cached.

M30's own boundaries (as implemented):

- **The publish run is post-merge.** There is no container daemon in this container, so neither
  bumped image was built or started here; the branch's evidence is the pin validator, the
  package-identity proof (88/88, empty diff) and the unchanged `NODE_VERSION`-only delta. The green
  build + Trivy scan of the owner-merged commit is the remaining evidence, and it is expected to
  report the **same** fixable set.
- **The bump cannot move a Debian package.** `node:22-slim` tracks bookworm main, so no digest bump
  reaches `bookworm-security`'s `libpam 1.5.2-6+deb12u3`, `libc6 2.36-9+deb12u15`,
  `util-linux`/`mount`/`bsdutils` `…u4` or `libzstd1 1.5.4+dfsg2-5+deb12u1` until a point release
  promotes them. The route to closing those alerts is the base-refresh policy in
  [#454](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/454), not another tag watch.
- **#352 stays a record.** The four distroless DLA findings are inventory-only by
  [ADR-036](../architecture/adrs/adr-036-fixable-only-code-scanning.md) (the report scan uploads
  `CRITICAL,HIGH`), so they will not appear on the code-scanning board however often the tag is
  re-probed.

M28's own boundaries (as implemented):

- **The vanished-worker reap's bookkeeping is process-local** — the confirmation window, in-flight
  teardown ownership and the once-per-absence announcement live in memory, not in shared storage, so
  a leader handoff re-arms the window and forgets in-flight teardowns. It can only delay a reap,
  never hasten one, a straddled departure can be announced once per replica, and an in-progress
  `ERROR` record it forgets is left for the operator remedy. Persistence would need a new shared
  store surface the issue did not ask for; documented in `operations.md` and the CHANGELOG.
- **Two accepted review LOWs** — (a) an owned instance whose Redis record stays permanently
  unreadable keeps its ownership and blocks that worker's departure announcement indefinitely
  (bounded by the instance count, self-healing on the first readable read, and the conservative
  direction — no duplicate announcement); (b) the departure claim is taken before
  `publishClusterEvent`, whose Redis-publish failure is logged and swallowed, so that one absence
  can go unannounced (the pre-existing swallow shape; claiming after the publish would risk
  duplicates). Both were accepted by the final review as no-action.
- **Pre-existing markdown-prettier emphasis markers** in `docs/usage/operations.md` (`*proven*`,
  `*completed*` at the `#403` paragraphs) — the final review's remaining LOW; they predate the
  milestone and are a repo-wide formatting decision, not this diff.

M18's own boundaries (merged to `dev`):

- ~~**#251/#322** — the integration job cannot be flipped to blocking until the pre-existing
  cutover-barrier bug #322 is fixed~~ — resolved: #325 fixed #322, the refreshed branch's run was
  green (32/32), and the `continue-on-error` line was removed before the #324 merge.
- **#323** — the conformance suite pins `/wake` from a non-sleeping runner at today's `200`, which
  the engine-runner spec describes as `409`. Aligning spec + both shims + the control plane's wake
  path is a follow-up issue, deliberately not done inside #252.
- **#176** — the React-18 pin is per package: a new React-consuming dependency omitted from
  `test.server.deps.inline` still binds the hoisted root React 19 and only fails at first render.
  The probe file is the guard; the config alone does not make React 19 unreachable.
- **#314** — the exact ~1454-error repro (mkdocs installed, repo-wide `eslint .`) was not runnable
  in this container; the evidence is the synthetic-`site/` lint with and without the ignore.

M15 items still pending first deployment exercise (merged to `dev` via #270/#271): Secret
resolution at pod creation and the Valkey AUTH handshake (#230), CNI admission and enforcement of
the default-deny + allow NetworkPolicies and the Prometheus scrape of proxy 9099 (#230), VAP
admission and enforcement (#232), SCC/`readOnlyRootFilesystem`/`runAsNonRoot` runtime behavior
(#235), and the empty-string-Secret crash-loop (#234). Full list in the M15 entries of the
previous revision of this file and in `.omp/plans/m15-notes.md` (agent scratchpad, not committed).

## Open follow-ups

From #465 (merged as `7cc015a`, PR #466):

- **The cluster proof is owner-run.** Everything above is proven locally against the stub runner: a
  real vLLM answering the callback forward's `Accept-Encoding: identity` with a plaintext SSE stream,
  an ingress `curl -N` showing `: sardeenz:waking …` before the first token, and a browser Playground
  session that survives a wake and a reload mid-wake. The deployed proxy also needs a republished
  image and an overlay re-pin (#247).
- **A carried review low** — the dashboard reader's unterminated-stream return does not cancel its
  fetch reader; it matches that file's existing early-return convention, so it was left as is.

From M35 (merged as `012b085`, PR #463; published, promoted to `latest` and runtime-smoked):

- **#461** — the packaging guard deliberately does not read the publish workflows, so a dropped
  `no-cache-filters: runtime` (or a renamed `runtime` stage) re-opens the silent drift with every
  check green. ADR-048 states the ceiling; the issue asks for the structural check.
- **#462** — npm `semver 7.7.4` (`CVE-2026-137201`, MEDIUM, fixed `7.8.6`) through `fastify` in both
  service images' production trees. A new advisory published after the baseline, not a regression.
- **Operator note** — the dry run left five `m35-dryrun`/`m35-dryrun-staging` tags in Quay for
  inspection, and the deployment overlays keep their previous digest pins until an operator re-pins
  them (#247).

From M31 (merged as `2d0108e`, PR #459):

- **The carried review low above** — the second gap case's warning-format assertion; a one-line test
  addition, deliberately not folded into the milestone.
- **Two-replica boot race and gap-warning pod-log visibility** — owner-run on the first deployment
  that has two replicas starting against a database with a hole; the behaviour is unit- and
  process-proven here (see the limitations above).
- **#457** — the proxy-facing `proxy-control-plane.yaml` does not document the parser-4xx envelope
  #426 introduced on `POST /api/v1/wake`; found by the milestone's drift check, needs a boundary pass
  (the proxy's Rust types and retry mapping).
- **#458** — pre-existing status drift: merged M29/M28 sections still read as branch-only, and the
  milestone table promises open-milestone rows that M32–M35 lack.

From M30 (merged in `9c1c4a4`, published and scanned):

- **The publish run of the bumped base — done.** Run `49621887359` built, scanned, gated and signed
  both service images; the post-bump inventory shows the **same** fixable set as the 2026-12-14
  baseline (51 per image: 16 HIGH / 25 MED / 10 LOW, zero closures by design) and both configs
  report Node 22.24.0, which confirms the candidate base is package-identical. A `/healthz` probe
  of the published images was not run — the run's build is the evidence recorded here.
- **The durable fix is #454 / M35**, not another base-tag watch — see the image-triage block below
  for the current re-entry reading (#351/#352) and the accepted-risk trigger (#356).

From M29 (merged to `dev` as `e112ca1` via PR #431):

- **O27 ratified by the project lead on 2026-12-11 (closed).** A failed settings read (Postgres down) freezes the
  balancer — no proposals, starts or expiry; episodes, dismissals and debounce counts are kept —
  instead of acting as `off`. Decision 7's intent (no moves while the mode is unknown) holds;
  the alternative would discard an administrator's dismissal on one Postgres blip. Written into
  ADR-045 Decision 7 and the operations page.
- **#426** (Fastify `FST_ERR_CTP_*` 4xx mapped to 500) and **#427** (weights-extract test flake)
  were filed in Backlog and fixed in M31; **#429** collects the accepted rebalancer follow-ups: a
  refused automatic start retried every tick, a cached no-target reused for one tick, breaker
  announcements and a
  stale pressured gauge while frozen, DISMISSED→EXPIRED double counting, debounce counts kept
  through an outage, two error lines per tick during an outage, and a stale comment at
  `config.ts:595` (the `rebalance_mode` help text and the `reconciliation.ts` comment were fixed
  with the O27 ratification).
- A `ModelDetail` test for both `allowAutoMove` branches and an e2e mock echoing `false`; the audit
  log does not record boolean flag changes on update (pre-existing).
- #424 part 3 (the cluster gate) is owner-run, as above.

From M28 (merged to `dev` as `033a85a`; the list is also in the M28 section and the
limitations above):

- **#403's cluster-side proofs** — a real two-replica leader handoff (window re-arm, forgotten
  in-flight ownership, at most one announcement per replica), live `WORKER_LEFT` delivery to the
  dashboard, a real Redis partial outage at production cadence, and the motivating worker-pod
  `Recreate` replacement. Owner-run; the unit/integration suites are the implemented-behaviour
  proof.
- **The process-local reap bookkeeping** — accepted as the conservative direction (a handoff can
  only delay a reap and may leave an in-progress `ERROR` row for the operator remedy). Persisting
  it would need a new shared store surface the issue did not ask for; re-open only if a two-replica
  deployment shows repeated handoffs delaying reaps or double announcements in practice.
- **The two accepted review LOWs** — a permanently unreadable owned record can block its worker's
  departure announcement, and a swallowed `publishClusterEvent` failure can lose the announcement
  without retry. Both documented; no action taken.
- **#351 / #352 / #356** — superseded by M30 (2026-12-15): #351's pin moved on a package-identical
  base, #352's tag still has not moved, and #356's row was re-triaged and retained. All three stay
  open; their current re-entry conditions are under _From the 2026-11-28 image triage_ below.

From M24 (recorded at the item level; none blocks the merge):

- **Cluster-gated proofs** — the list at the end of the M24 section above: SAN/CA-injection timing,
  rotation, two-replica cert sharing, non-default-namespace overlay, a live `rediss://` and
  `sslmode=verify-full` handshake with `pg_stat_ssl`, the multi-GB ORAS pull and CephFS
  `rename(2)`. Owner-run; ADR-041 §6 and ADR-042 carry the procedures.
- **Recorded TLS-hop narrows** — #334 and #284 were closed on 2026-12-01 with every sub-issue
  landed. #334's three deferred hops remain narrows with their re-entry conditions: control
  plane→worker (pod-IP addressed; re-entry = StatefulSet + per-pod Services or cert-manager IP
  SANs), dashboard BFF→proxy inference (re-entry = a second TLS listener + Route re-encrypt), and
  proxy→runner (mesh territory). They are recorded in ADR-041 §3 and here; scheduling one means a
  new issue and a decision, not a reopening of the umbrella.
- ~~**Test residuals** — the weights placement SSE-degraded 5 s backoff branch is not exercised by a
  test, and the Weights directory table's hint column still omits `hasConfig` (pre-existing #370
  asymmetry).~~ — delivered by M25's #385: `placementRefetchInterval` is tested directly (degraded,
  active and terminal cases) with one hook-wiring case, and the table renders `hasConfig` with
  `numLabels={4}`, covered by a unit render test and the full e2e suite.
- ~~**Control plane on restart backoff for a late CA** — the BFF and worker waited 120 s for the
  bundle when their Redis URL opted in (#377); the control plane still relied on Kubernetes restart
  backoff for its Redis/PostgreSQL clients on a fresh install.~~ — delivered by M25's #384: one
  consolidated ≤120 s wait before both data-store clients (ADR-041 §6).

From M23 (review-seat residuals, none blocking the merge):

- ~~**Shim 500s carry no request id** — the runner shims' unhandled-exception error responses had
  no `x-request-id` (the middleware cannot attach to a response built outside the request flow);
  fixing it changes the shims' error surface and was deliberately left out of #342.~~ — delivered
  by M25's #388 (flat `ErrorResponse` envelope, echoed id, one correlated ERROR line).
- **Fastify `FSTDEP024` deprecation warning** — `requestIdLogLabel` warns on every BFF startup; the
  option is load-bearing until the Fastify 6 bump. Worth an issue/ADR note at that bump.
- ~~**Metric-stripper latent gap** — `verify-prometheus-rules.mjs`'s test-source exclusion does not
  cover `cfg(all(test, …))` attributes or bare `#[test]` functions in `proxy/src` (no current
  bypass exists; a round-2 LOW). A line for a future hardening pass.~~ — delivered by M25's #389:
  the exclusion is token-aware and covers bare `#[test]`, `#[tokio::test]` and
  `cfg(all/any(…, test, …))`, with `not(test)` and `feature = "test"` left as production.
- **`request-ids.md` hop-table nit** — the proxy→runner inference row says "the engine's own
  request log", understating that the shim middleware also logs the id (boundary LOW, left as-is).

From the 2026-11-28 image triage (M22 follow-ups; current state as of M35, 2026-12-16):

- **#351 — closed on 2026-12-16.** The pin moved on 2026-12-15 (M30) to `sha256:bb1bfa8e…` (Node
  22.24.0) on a package-identical base, which closed nothing; M35 then delivered the durable route —
  the `runtime` stages apply `bookworm-security` at build time — and the promoted
  `sardeenz-control-plane:latest` (`sha256:acc20b20…`) reports `libpam 1.5.2-6+deb12u3` from its own
  dpkg status. **Standing re-entry rule:** judge a base by its **package versions**, never its tag
  digest (a rebuild can be package-identical), and rely on the build-time refresh for the security
  suite.
- **#352** — the distroless `:nonroot` **index** tag still resolves to the pinned `sha256:afa5c872…`
  (re-checked 2026-12-07, 2026-12-08, 2026-12-15; tzdata `2026b-0+deb12u1`, ca-certificates
  `20250419~deb12u1`). Four **UNKNOWN**-severity DLA rows, inventory-only: the report scan uploads
  `CRITICAL,HIGH` only (ADR-036), so they never reach the code-scanning board. Note for future
  probes: compare index to index — the `sha256:52dcfba…` quoted on 2026-12-09 is the amd64 **child**
  of the same index.
- **#356** — the only remaining accepted-risk CRITICAL CVE: `CVE-2023-45853` on `zlib1g` in the
  service images. The `cyrus-sasl-lib`/`CVE-2026-129483` row was retired on 2026-11-30; the `zlib1g`
  row was re-triaged on 2026-12-07, 2026-12-08 and again on 2026-12-15 (M30, newest full five-role
  inventory sweep, run `49320966323`, `3da6fb3`) and retained — bookworm **and bookworm-security**
  are still vulnerable, fixed only in trixie/sid, and the security build's `1:1.2.13.dfsg-1+deb12u1`
  fixes two _different_ CVEs on the package. **Trigger, renamed on 2026-12-15:** vendor/base
  movement (a new or moved base image, a Debian point release, a fixed package in the tracker), with
  the quarterly sweep as a backstop. Re-triaged a fourth time on 2026-12-16 (M35): the build-time
  refresh moved the installed package to `1:1.2.13.dfsg-1+deb12u1`, the CRITICAL still reports an
  empty fixed version, and the row is kept. Evidence in the
  [`threat-model.md`](../architecture/threat-model.md#accepted-risks) re-triage log.
- **The 51 fixable findings per service image — gone (M35, 2026-12-16).** They were 16 HIGH, 25
  MEDIUM and 10 LOW in five families (`libpam*`, `libc6`, `util-linux`/`mount`/`bsdutils`,
  `libzstd1`, and the remainder), every fixed version already published in `bookworm-security`. The
  build-time refresh (#454) moved all of them: the post-publish inventories of both service images
  now report **0 Debian fixable rows**, and the only residual is the npm `semver` advisory filed as
  #462.

From the Phase 5 Gate 9b run (2026-11-17, see [`phase5-gate9b-run.md`](phase5-gate9b-run.md)):

- **#286**: instance records can be dropped without stopping the runner — a failed start left a
  live `READY` runner holding 5.0 GB that the control plane no longer knew about.
- ~~**#287**: published vLLM runner modules predate #275 (no `attribution` in `/memory-report`).~~
  — fixed in code: the catalog may declare `shimSource` (the runner-shim commit an image was built
  from), the import sidecar records it (`schemaVersion: 2`, v1 still readable), and
  `GET /api/v1/catalog` flags a module as `unprovenanced`, `shim-source-advanced` or
  `digest-changed`, with a maintainer check script and the `rc2` republish runbook
  (`docs/usage/runner-catalog.md`). The republish + re-import remain the deploy-only step
  (PR #297).
- ~~**#288**: the deploy path issued `POST /runners` twice for one instanceId.~~ — fixed:
  `POST /runners` is idempotent per `instanceId` (identical repeat or in-flight join returns
  `200` + `reused: true`, `201` means this request spawned, a different spec or an undying prior
  launch is `409` naming the runner), retained failed launches are contract-visible as `FAILED`
  and stopped + reaped by the control plane, and `Started runner … pid=` distinguishes a
  duplicated log block from a real double spawn (PR #294).
- ~~**#289**: a stock `deployment/` cannot advertise `kvCacheElasticSharing` (worker catalog URL
  unset; loader accepts local paths only), which makes Phase 5 co-location unreachable.~~ —
  fixed: the worker shares the control plane's catalog default and fetches http(s) catalogs, with
  a startup warning naming any unresolved runner type.

~~Untracked candidates surfaced by M20 verification (not yet issues): `MockControlPlane`
(`dashboard/e2e/mocks/control-plane.ts`) has no `/api/v1/models/:name/startup-logs` route, so any
browser session that opens a model detail page logs 404 console errors against the mock stack
(contract + BFF route both exist); the M20 browser pass's one failing check was exactly this,
pre-existing and unrelated to #255.~~ — closed by M25's #386: the mock serves
`{ sessions: [] }` for that route (200 for any name) and the model-detail spec asserts the 200.

From the Parking Lot:

- ~~**#302**: the dashboard BFF's control-plane client has no request timeout.~~ — delivered by
  M20's #256 (as a superset): every buffered upstream call is bounded by
  `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` (default 20000) and composed with client-disconnect abort;
  a timeout is the 504 `UPSTREAM_TIMEOUT` gateway error, streaming/SSE routes are explicitly
  exempt, and the env var is documented in `.env.example` and the dashboard docs. Closed after the
  M20 merge (#326).

From M15:

- ~~**#266** (M19): image/supply-chain hardening — non-root `USER` in worker images, base-image
  digest pins, cosign sign + scan for platform images (the #235 split).~~ — merged via #316.
- ~~**#267** (M19): reconcile ADR-016's "no `RunAsAny` / exactly one change" wording with the
  shipped SCC's second relaxation (`fsGroup: RunAsAny`).~~ — merged via #318.
- **#268**: fail-closed token gate accepts whitespace-only tokens — fix merged via #273; the issue
  is still open.
- ~~**#269**: BFF request logger writes `?token=` SSE URLs (including JWTs) into access logs.~~ —
  closed (fix merged via #274).

From M17 (reviewer-recorded, non-blocking):

- **#244 residual**: ~~the consumer-side rule for `attribution`~~ — closed by Phase 5 (#278,
  merged via #281): the shared `sumInstanceMeasurementsByInstance` helper and the
  dashboard's "Other" bucket now own the dedup; the `getKvCacheDeviceStats` first-wins precedent
  remains the pool-stats analogue. The on-cluster run showed the rule is only as good as the
  shim inside the published modules — see #287 (the provenance gate now flags it; the republish
  remains).
- **#253 carried low**: the `test_health_responds_while_memory_report_blocks` retry leaves the
  first attempt's `report_task` unawaited (harmless under `asyncio.run` teardown).
- ~~**#243 pre-existing**: TDZ latent bug in `ApptainerLauncher.stopChild` — a child emitting
  `exit` synchronously inside `kill` throws before the timer declarations; invisible today
  (start swallows it, real children exit async). Worth an issue.~~ — fixed by M25's #387: both
  timers are armed before the listeners and the signal, a synchronous `exit` resolves with no
  timer left armed, and a throwing `kill` rejects after clearing them.

## Notable changes

#465 — Wake on a parked stream and Playground retention (2026-12-16, merged as `7cc015a`):

- **A streaming request to a sleeping model answers immediately and says it is waking it.** Instead
  of a silent wait and a `503`, a `"stream": true` chat completion opens with
  `200 text/event-stream`, carries `: sardeenz:waking <model>` and a keepalive every
  `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (default 5 s, `0` disables), and then streams the answer.
  A standard SSE client ignores the comments, so nothing lands in the completion; the Playground
  renders them as "waking the model…". Failures after the commit arrive as
  `: sardeenz:error <code>`, and a client must treat a close without `data: [DONE]` as a failed turn
  — the dashboard reader now does. Non-streaming requests and unconfigured proxies behave exactly as
  before.
- **The Playground keeps the conversation across a wake.** A model in `STARTING`, `PENDING`,
  `DRAINING`, `STOPPING`, `STOPPED` or `ERROR` no longer closes the chat pane or drops its history;
  the pane stays, shows the model's state, and refuses to send until the model can chat again. Which
  models the sidebar offers, and which the composer will send to, is still decided by the model list
  alone.
- **[ADR-049](../architecture/adrs/adr-049-parked-stream-callback.md) refines ADR-037**: a parked
  streaming request commits its response immediately, so the proxy's terminal states become stream
  events for that request, and the identity-encoding request on the callback forward is what keeps a
  saved reply from being discarded after a successful wake.

M35 — Base-image security refresh (2026-12-16, merged as `012b085`):

- **The platform images now carry Debian's security updates.** Both Debian service images apply
  `bookworm-security` at build time in their `runtime` stage — `apt-get update --error-on=any` and a
  blanket `apt-get upgrade` with the noninteractive/conffile flags, before the effective `USER` — and
  the publish workflows force that stage past the layer cache, so the refresh re-runs on every
  publish. The 51 fixable Trivy findings each image carried (16 HIGH / 25 MEDIUM / 10 LOW, all
  already fixed in the security suite) are **zero**, and a fresh install that pulls `latest` gets the
  fixed package set.
- **The digest still pins the base; the published digest records the package set.** ADR-048 amends
  ADR-030 to say so: the same commit can build a different package set later, every publish needs
  builder-side egress to `deb.debian.org`/`security.debian.org`, and the published digest — scanned
  and signed — is the record of what shipped. Base digests did not move.
- **#351 closed** on the published control-plane image's `libpam 1.5.2-6+deb12u3`; #462 tracks the one
  new npm advisory (`semver`, CVE-2026-137201) that arrived after the baseline, and #461 asks for a
  check on the workflows' cache wiring, which the packaging guard deliberately does not read.

M31 — Control-plane correctness and test hygiene (2026-12-15, merged as `2d0108e`):

- **A client mistake no longer answers `500`.** An empty or malformed JSON body, a
  `__proto__`/`constructor`-poisoned body, a `Content-Length` mismatch and a media type no parser
  accepts now answer their parser's own `400`/`415` with the parser's fixed message,
  `code: INVALID_REQUEST` and no `details`, logged at warn under the request id, on every JSON
  route. The transport `413` and the model-import over-size `400 IMPORT_DOCUMENT_INVALID` are
  unchanged, and `ErrorResponse`'s contract description records the rule
  ([API reference](../usage/api-reference.md#client-errors-from-the-control-plane)).
- **A migration missing below the schema's high-water mark is applied at the next control-plane
  startup**, with a warning naming the file, its version and the highest recorded version. Migration
  files are named `NNN-slug.sql` (a misnamed `.sql` is ignored with a warning), two pending files of
  one version stop startup, a recorded stray duplicate stays inert, and every migration must now be
  idempotent because a gap fill re-runs an older file against a newer schema
  ([operations](../usage/operations.md#upgrade-and-migration-order)).
- The 10 001-entry weights-extract case declares a 30-second timeout; no fixture, production
  constant or assertion changed.

M30 — Base-image pin and CVE re-triage sweep (2026-12-15, merged in `9c1c4a4`):

- The two service images' shared `node:22-slim` base moves to **Node 22.24.0** (`sha256:bb1bfa8e…`,
  the 2026-12-09 build) in both
  [`containers/control-plane/Dockerfile`](../../containers/control-plane/Dockerfile) and
  [`containers/dashboard/Dockerfile`](../../containers/dashboard/Dockerfile). The base is
  **package-identical** to the one it replaces — 88 packages, no version changed — so this is a
  runtime patch only and **closes no Trivy finding**; the images' fixable set is unchanged until
  the base-refresh policy in
  [#454](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/454) lands. No `apt-get`
  layer, no `.trivyignore.yaml` entry, no manifest or contract change.
- The threat model's accepted-risk process text now keys the image-CVE re-triage to **vendor/base
  movement** — a new or moved base image, a Debian point release, or a fixed package appearing in
  the tracker — instead of "whenever a base digest moves", and the `zlib1g` `CVE-2023-45853` row's
  wording is corrected: bookworm-security's `1:1.2.13.dfsg-1+deb12u1` is published and still
  vulnerable to this CVE, and it fixes two _different_ CVEs on the same package
  ([#356](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/356)).
- The distroless `static-debian12:nonroot` base was re-probed and has **not** moved; its four DLA
  findings are `UNKNOWN`-severity inventory rows that the report scan never uploads, so #352 remains
  a record-only probe.

M29 — Automatic GPU Rebalancing (2026-12-11, merged to `dev` as `e112ca1` via PR #431):

- A leader-only **rebalancer** relieves measured memory pressure on a shared GPU by moving one model
  with the existing move transaction. The runtime mode is `off` (default), `advisory` (recommend,
  an administrator applies or dismisses) or `automatic`; it never stops, sleeps or evicts a model,
  runs before the opt-in pool-pressure stop, and a failure breaker pauses automatic moves.
- The operator surface: the Rebalancing page, `GET /api/v1/rebalancing`, `PUT /api/v1/rebalancing/mode`
  and the apply/dismiss routes, four `sardeenz_control_plane_rebalance_*` metrics, the
  `REBALANCE_STATE_CHANGED` event, and two alerts; per-model `allowAutoMove` consent.
- **Upgrade note:** the pool-threshold cross-check runs whatever the mode, so an installation
  running the pool-pressure stop at 80% or lower must lower
  `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` before rolling the control plane; workers older than
  this release send no memory `source` and are never acted on until rolled.

M28 — Backlog (2026-12-08, merged to `dev` as `033a85a` via PR #407):

- A worker that **vanished before discovery** no longer leaves immortal instances: a leader-only
  step treats absence from both the pool and a _completed_ `info`-key scan for
  `SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive ticks as proof, retires the worker's
  ACTIVE/STARTING instances (plus the ERROR records it owns), releases their endpoints and VRAM
  reservations and deletes their ledger rows ([#403](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/403)).
  It never adopts the rows the dead-worker path retains (#241), a failed scan is never evidence, and
  one `WORKER_LEFT` + one notification are published per continuous absence. Teardown ownership and
  the once-per-absence claim are per control-plane process: a leader handoff can delay a reap and
  may announce a straddled departure once per replica.
- The new optional knob **`SARDEENZ_WORKER_VANISHED_AFTER_TICKS`** (default 3, range 1–60) is
  boot-validated; the operator runbook's stalled-recovery section now distinguishes the
  evidence-gated reap from the stalled-row remedy, the overdue-`STARTING` deferral is recorded in
  its stuck-shapes list, and the reconciliation step order includes `reapVanishedWorkerInstances`.
  The existing `sardeenz_control_plane_reconciliation_dead_workers_total` counter now covers
  vanished workers (help text updated). No manifest or contract change.
- **#356's `zlib1g` accepted risk was re-triaged** from the newest full publish (`47925425288`,
  `:b78101d`) and retained — still CRITICAL, no fixed version, Debian bookworm `status=open` with
  `nodsa_reason=ignored`; #351/#352 were re-checked and remain upstream-blocked. The threat model's
  re-triage log carries the dated evidence.

M25 — Backlog Hardening (2026-12-02, merged 2026-12-03 via #391 → `6ce5582`):

- The control plane now proves **all** the startup material it will read in one bounded 120 s wait
  before it constructs its Redis and PostgreSQL clients — serving cert/key and, when a data-store
  URL opts into TLS, the service-CA bundle ([#384](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/384),
  ADR-041 §6). A fresh install with `rediss://`/`sslmode` no longer crash-loops into Kubernetes
  restart backoff, and the consolidated wait keeps the worst case inside the 150 s startup probe.
- An **unhandled exception in either runner shim** now answers the contract's flat
  `{"error":"Internal Server Error","code":"INTERNAL_ERROR"}` with `application/json`, echoes the
  `x-request-id`, and logs exactly one correlated `ERROR` line
  ([#388](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/388), ADR-039). No
  internals in the body; handled errors unchanged.
- The Weights directory table shows the **`Config`** manifest hint without opening Details
  ([#385](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/385)), and its
  SSE-degraded 5 s poll policy is now a tested pure helper.
- The deployment **Prometheus rule gate** understands every Rust test form — bare `#[test]`,
  `#[tokio::test]`, and `cfg(all/any(…, test, …))` in single- or multi-line form — while
  `not(test)` and `feature = "test"` items stay counted and comments/strings blank nothing
  ([#389](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/389)).
- `ApptainerLauncher.stopChild` resolves a child that exits synchronously inside `kill('SIGTERM')`
  and leaves no timer behind ([#387](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/387));
  the e2e mock control plane serves the model startup-logs route, removing the 404 console noise
  from the mock stack ([#386](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/386)).

M23 — High Availability & Operability (2026-11-28, milestone branch `11fadd9`):

- The control plane runs **two Ready replicas** with a Lease-elected leader; a follower answers
  leader-gated mutations `503 NOT_LEADER` before doing any work, and both internal clients retry
  that (plus transport errors, 502, 504) on a fresh connection with a time-based 0/2/5/10/20 s
  schedule clamped to the caller's budget ([ADR-037](../architecture/adrs/adr-037-standby-mutation-routing.md)).
  Inference never goes through the control plane, so it rides out a handover untouched.
- Redis loss is a **recovery episode, not an outage**: the Postgres instance ledger is re-adopted
  per leader tick (`SET NX` rehydrate, strict protocol lookup), destructive decisions are
  permanently evidence-based, and a worker that never returns surfaces as `RECOVERY_STALLED`
  (event + gauge + alert) instead of being silently retired.
- One **`x-request-id`** now spans client → proxy → control plane → worker → runner, echoed on
  every response including errors, with a documented per-hop carrier/field contract
  ([`request-ids.md`](../usage/request-ids.md)) and one bounded wake-correlation log line per herd.
- `/metrics` left the control plane's API listener for a dedicated admin listener
  (`:3001`, monitoring-namespace-only by NetworkPolicy), and the operator-facing platform gained
  the runbook ([`operations.md`](../usage/operations.md)), 24 alerting rules and a `promtool` CI
  gate.

Post-M22 image hygiene and scan signal (2026-11-28):

- The two service runtime images stop shipping the `npm`/`npx`/`corepack` CLI bundle and install a
  production-only dependency tree, with `typescript-eslint` at 8.74 so `minimatch` leaves the advisory
  range (#350/#353 via #355). The 24 language-package code-scanning alerts closed on the next publish.
- Code scanning now reports only findings that have an upstream fix, and `trivy-action`'s SARIF
  severity quirk is handled explicitly (`limit-severities-for-sarif`); the unfiltered all-severity
  SARIF survives as a 30-day artifact and the fixable-CRITICAL gate is unchanged (#354 via #358,
  ADR-036). Board: 2,354 → 10 open alerts on the full publish that followed.
- The threat model records the two unfixed CRITICAL image CVEs as accepted risks with a re-triage
  trigger (#356, via #357).

M20 (merged via #326 → `5fc0332`):

- The dashboard's frontend render scope and bundle cost are cut on three axes (#255): the
  EventStream context split (status primitive vs. events array), `React.lazy` route chunks for
  Metrics and Playground behind one `Suspense` fallback, and one charting stack —
  `@patternfly/react-charts/victory` only, with `@nivo/bar` and the dead direct `victory`
  dependency removed (the sleeping-model hatch becomes a 0.55-opacity fill). Entry bundle
  1,634 → 1,158 kB.
- The BFF's buffered upstream calls are bounded and disconnect-aware (#256):
  `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` (default 20000, above the control plane's own 15 s
  catalog-source bound) composed with a `reply.raw`-based client-disconnect signal; timeout →
  504 `UPSTREAM_TIMEOUT` (read routes then take the Redis fallback), disconnect → info log, no
  5xx; streaming routes stay untimed. The `ErrorBoundary` is its own module with a second,
  route-tree-hoisted instance.
- Hijacked-stream shutdown (#256 follow-up): every `reply.hijack()` route registers its cleanup
  in `dashboard/server/routes/hijacked-streams.ts`; one `preClose` hook (each closer in its own
  try/catch) ends the SSE relay, the log tail and the streaming chat proxy on shutdown, so
  `server.close()` no longer waits for open dashboard tabs — this was also the deterministic e2e
  teardown hang. The contract for future hijacked routes: register a closer or SIGTERM hangs.
- Docs: `docs/architecture/components/dashboard.md` gains the streaming-shutdown section, the
  timeout env var and the context-split/lazy-routing notes; `docs/development/patternfly.md`
  gains the one-charting-stack rule; `dashboard/AGENTS.md` gains the shutdown and signal rules.

M18 (merged to `dev` via #324, `27a8742`):

- CI gains another gate job, `integration`, against real `postgres:16` + `valkey:8` service
  containers. It runs the existing control-plane integration vitest config with a JSON reporter and
  adds a fail-closed report check (`control-plane/scripts/verify-integration-report.mjs`: zero
  collected tests, any skipped test, a failed test or a missing/malformed report all red). Blocking
  since its first green run (32/32, 2026-11-25) after #322 was fixed in #325; it landed staged via a
  single `continue-on-error: true` until that run existed. The
  `ci.yml` trailer no longer lists `make test-integration` as deliberately ungated.
- Dashboard unit tests get a working React-18 render tree: ESM-first `resolve.mainFields`,
  exact-file ESM aliases for the remaining CJS entrypoints (`react-router-dom`, `react-router`,
  `react-router/dom`, `react-virtualized-auto-sizer`, `use-sync-external-store`), and
  `test.server.deps.inline` per React-consuming package family. New
  `dashboard/src/__tests__/render-probes.test.tsx` (10 cases) guards the acceptance families and
  most of the inlined set; `ProtectedRoute` is now its own module
  (`dashboard/src/components/ProtectedRoute.tsx`) so its tests render the real gate. No dependency,
  lockfile or production-build change — the hoisted root React 19 stays.
- The conformance test-adapter contract gains `CONFORMANCE_FEATURES`, `APP_MODULE` and
  `PATCHED_SEAMS`, and `build_conformance_app()` gains keyword-only `ready`/`alive` (plus
  `active_requests` for adapters declaring the sleep guard); the zero-argument call is unchanged.
  Fixtures restore patched seams after the app lifespan, so the shared suite no longer leaks its
  doubles into the shims' own unit suites in a combined `pytest` invocation. The suite is 13 named
  cases / 25 tests and documents both the capability-gating rule and the `/wake` divergence (#323).
- The ESLint flat config's global ignores gain `site/`, so the gitignored mkdocs output cannot fail
  `make lint` after `make docs-build`.
- Docs: `docs/development/patternfly.md` gains a "Unit testing (Vitest)" section (the three levers,
  the per-package cover, the jsdom measurement limits); `docs/development/setup.md` documents the
  CI integration job and adds `make test-integration` to the command table.

Phase 5 (merged via #281; decisions ratified as
[ADR-029](../architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md) in #283):

- Two contract surfaces moved: `control-plane.yaml` gains `allowCoLocation` on the deploy/config
  request and response plumbing plus the elastic-branch `DeviceInfo.kvCache` description;
  `worker-agent.yaml` gains `attribution` on `InstanceMemoryMeasurement` — with the
  description-only reword naming both placement consumers of `kvCache` (elastic co-location
  headroom and the #277 pool-pressure evaluator; everything else stays telemetry). Generated
  types committed.
- Five operator-facing knobs land, all boot-validated: `SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT`
  (default 50, 0 disables), `SARDEENZ_POOL_PRESSURE_ENABLED` (`'false'`),
  `_THRESHOLD_PERCENT` (90), `_RELEASE_TARGET_PERCENT` (75, must stay below the threshold),
  `_DEBOUNCE_TICKS` (3) — all wired through `deployment/`.
- New migration `control-plane/migrations/008-add-allow-co-location.sql` — exercised against the
  live database on 2026-11-17 (existing rows default to false; the flag round-trips through
  stop → edit → start).
- Worker catalog behaviour for operators (#289): the co-location capability is worker-declared
  and read from the runner catalog, which the worker now loads from `SARDEENZ_RUNNER_CATALOG_URL`
  — defaulting to the same official `runners.yaml` as the control plane, with the same
  `https`-only gate and a 10 s fetch timeout. A local path or `file://` catalog still works for
  air-gapped clusters; load failures are non-fatal and each unresolved runner type gets a
  `[dev-worker] … catalog …` warning instead of a silent `kvCacheElasticSharing: false`.

M17:

- Engine-runner contract gains the optional `attribution: "runner" | "device"` field on
  `DeviceMemoryUsage` (#244); generated TypeScript types committed (spec stays 0.1.1 — an
  additive optional field). Phase 5 (#278) supplies its first worker-agent-side consumer rule.
- New user-visible behaviour in the vLLM shim (#239): a sleep attempted while generations are
  in flight answers 409 and lands the instance in ERROR (previously it silently offloaded
  weights out from under them); a 200-but-unrecognized `/metrics` body stalls the drain to its
  504 deadline instead of reporting a fake `0`.
- The launcher's health probe is budgeted per attempt (#243) and the worker's memory-report
  publish is coalesced to one push per tick with a logged failure handler (#257) — neither adds
  an operator-facing knob.
- Python shims gained app-level test harnesses (`tests/test_app.py`) built on
  `httpx.ASGITransport` — no new test dependency (`pytest-asyncio` remains absent by design).

M15 (merged to `dev` via #270/#271):

- Five ADRs record M15's decisions: [ADR-022](../architecture/adrs/adr-022-fail-closed-service-tokens.md)
  (tokens fail closed; dev-only opt-out — resolves ADR-013's inter-component-auth deferral),
  [ADR-023](../architecture/adrs/adr-023-sse-only-query-token-fallback.md) (SSE-only query-token
  fallback), [ADR-024](../architecture/adrs/adr-024-worker-entrypoint-allowlist.md) (entrypoint
  allowlist seeding), [ADR-025](../architecture/adrs/adr-025-namespace-default-deny-ingress.md)
  (namespace default-deny posture), [ADR-026](../architecture/adrs/adr-026-vap-activation-labeled-namespace.md)
  (VAP activation by the shipped labeled Namespace — completes ADR-017's deferred mechanism
  choice).
- Worker-agent contract bumped 0.1.2 → 0.1.3 (`entrypoint` description constraint); generated types
  committed.
- Dependency-update pressure now automated (#233) — the M14-style manual alert chasing has a
  weekly bottom-up complement.
- New secret-scaffolding pattern: `sardeenz-redis-credentials` mirrors the
  `sardeenz-postgres-credentials` operator pattern (runbook in `deployment/prereq/README.md`);
  local dev stays passwordless.
- Docs synchronized with the code in the M15 docs commit: deployment-security.md flow
  table, deployment/prereq runbooks, setup.md fail-closed notes, runner-catalog allowlist
  semantics, dashboard.md JWT-flow/SSE claims.

## Environment note (dev container)

The Python-side venv is bespoke — if `make test-python` hits import errors, recreate with
`rm -rf .venv && python3 -m venv .venv && make test-python-deps` (or run the suite as
`.venv/bin/python -m pytest`; system python3 lacks fastapi). The earlier `node_modules` staleness
warning is resolved: a root `npm install --no-audit --no-fund` reconciles `node_modules` to the
lockfiles, after which `tsc --build` for dev-worker/control-plane and the full `npx vitest run`
work locally.
