# AGENTS.md

**Sardeenz v2** is a high-density GPU workload orchestration platform — the production-grade
successor to the [Sardeenz v1 prototype](https://github.com/rh-aiservices-bu/sardeenz). It moves
VRAM scheduling from Kubernetes (L3) to the application layer (L7): a software-defined VRAM
multiplexer that sleeps, wakes, and evicts models on demand.

This file is the entry point. Each component has its own `AGENTS.md` with targeted instructions —
read the one for the directory you are working in. `CLAUDE.md` files are symlinks to `AGENTS.md`.

## Components

| Component       | Directory                    | Stack                                          | Agent guide                                                    |
| --------------- | ---------------------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| Routing Proxy   | `proxy/`                     | Rust (axum/tokio)                              | [`proxy/AGENTS.md`](proxy/AGENTS.md)                           |
| Control Plane   | `control-plane/`             | TypeScript (Fastify, Postgres, Redis)          | [`control-plane/AGENTS.md`](control-plane/AGENTS.md)           |
| Admin Dashboard | `dashboard/`                 | React + PatternFly 6 (Vite) + BFF              | [`dashboard/AGENTS.md`](dashboard/AGENTS.md)                   |
| Engine Runners  | `runners/`                   | TypeScript dev worker, Python shims            | [`runners/AGENTS.md`](runners/AGENTS.md)                       |
| Contracts       | `packages/contracts/`        | OpenAPI 3.1 (source of truth)                  | [`packages/contracts/AGENTS.md`](packages/contracts/AGENTS.md) |
| Images & Deploy | `containers/`, `deployment/` | Containerfiles, SIF pipeline, Kustomize + Helm | [`deployment/AGENTS.md`](deployment/AGENTS.md)                 |
| Cannery game    | `game/`                      | Browser ES modules + three.js (no build step)  | [`game/AGENTS.md`](game/AGENTS.md)                             |

**Architecture:** [`docs/architecture/overview.md`](docs/architecture/overview.md) (system
description, request flows, data architecture). **Decisions:**
[`docs/architecture/adrs/`](docs/architecture/adrs/). **Component specs:**
[`docs/architecture/components/`](docs/architecture/components/).

Key design facts an agent needs on first pass:

- Four strictly decoupled components talk only through the OpenAPI contracts in
  `packages/contracts/` (ADR-005). TypeScript types are generated; Rust types are hand-maintained.
- Engine runtimes ship as **Apptainer SIF** files on a shared volume, `apptainer exec`-ed by a slim
  worker image (ADR-015/016/017); official SIFs are distributed via ORAS from a
  [`runners.yaml`](runners.yaml) catalog ([`docs/usage/runner-catalog.md`](docs/usage/runner-catalog.md)).
- A logical model has one or more instances (ADR-019); configuration name and served model name
  are distinct (ADR-020); proxy paths are split by protocol family `/openai` | `/oip` (ADR-021).
- VRAM shown to users is **measured-only** (NVML); `requiredMemory` is a placement input, never a
  user-facing "reserved" figure.
- **Security fails closed (M15):** service tokens are required at startup (dev-only opt-out
  `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true`, never in `deployment/**`); Valkey requires AUTH from
  `sardeenz-redis-credentials`; the `sardeenz` namespace ships default-deny ingress with explicit
  allow NetworkPolicies (flow table in `docs/usage/deployment-security.md` — add a rule per new
  flow); the worker allowlists `POST /runners` `entrypoint` argv against its configured
  `SARDEENZ_RUNNER_ENTRYPOINT`; the BFF `?token=` query fallback is SSE-routes-only. The inference
  port is open unless `SARDEENZ_PROXY_INFERENCE_API_KEY` is set (optional single shared secret, no
  per-client identity — a gateway remains the production answer); in-namespace traffic is plaintext
  by design ([ADR-031](docs/architecture/adrs/adr-031-in-namespace-plaintext-traffic.md)).

## Repository Structure

```
sardeenz/
├── proxy/              # Rust proxy — cargo workspace root
├── control-plane/      # TypeScript (Fastify) orchestrator
├── dashboard/          # React + PatternFly 6 frontend, `server/` = BFF
├── packages/           # contracts/ (OpenAPI), types/ (generated TS), utils/ (type-only)
├── runners/            # dev-worker/ (TS worker agent + stubs), vllm/, mlserver/, conformance/
├── containers/         # Service images, worker-base, versioned runners/<engine>/<version> → SIFs
├── deployment/         # Kustomize bases, the Helm chart that mirrors them (helm/sardeenz), install.sh
├── docs/               # architecture/, project/, development/, usage/
├── scripts/, tests/    # build-sif.sh, dev-proxy.sh; tests/gates/ spike gates
└── Makefile            # `make help` lists every target
```

## Installing and using Sardeenz

User-facing documentation lives in [`docs/usage/`](docs/usage/README.md) and starts at
[`docs/usage/installation.md`](docs/usage/installation.md) (installer → first model → first
request). Three install paths produce the same resources: `deployment/install.sh`, the Helm chart
in `deployment/helm/sardeenz/`, and the Kustomize bases, which stay the source of truth
([ADR-046](docs/architecture/adrs/adr-046-helm-chart-alongside-kustomize.md)). When a change alters
what a user must do — a prerequisite, a Secret, a default, a flag — update the installation guide
and the chart README in the same PR, in plain task-oriented language.

## Development

- Setup, dev services, logs, common commands: [`docs/development/setup.md`](docs/development/setup.md).
- Coding standards (TS, Rust, cross-language): [`docs/development/coding-standards.md`](docs/development/coding-standards.md).
- Contract workflow (edit spec → validate → `make codegen` → fix consumers): [`docs/development/contracts.md`](docs/development/contracts.md).
- A manifest change is made in the Kustomize base **and** the Helm chart; `make verify-helm-chart`
  (needs `helm` + `kustomize`, also a CI job) fails when they differ.
- `make lint typecheck test` is the pre-commit gate; `make test-python` covers the Python shims.
  `make test-integration` (Postgres + Valkey) runs in CI on every PR as a blocking gate — it
  self-skips and exits 0 when the services are absent, so use the CI job's executed-count gate as
  the proof, not a local exit code.

## Workflow Rules

- **Branching:** `dev` is the integration branch; `main` is for releases only. Branch from `dev`,
  PR back to `dev` ([details](docs/development/setup.md#branching-strategy)).
- **CHANGELOG:** always update `CHANGELOG.md` under `[Unreleased]` before committing.
- **Package manager:** npm, never pnpm (hardlink store breaks across the container/host mount).
- **Commit hygiene:** run lint/typecheck before marking work complete. Stage specific files, not
  `git add -A`.
- **Parallel sessions:** sessions sharing this checkout coordinate through
  `/workspace/logs/session-bus/` — **absolute paths only**, since a worktree's own `logs/` is a
  different directory. Read
  [`docs/development/parallel-sessions.md`](docs/development/parallel-sessions.md) before running a
  heavy gate while another session is active: CPU lock, shared test database, message bus, merge
  claim. The CPU-lock line is restated in every subagent brief. Never merge to `dev` without the
  owner.
- **Terminology:** engine abstractions are "runners", not "plugins".

## Project Status

Phases 0–5 and milestones M2–M18, M20–M25 are complete and merged to `dev` (M18 via
#324 after #325 fixed the #322 cutover barrier; M20 via #326; M21 via #345; M22 via #344, ADR-032…035
via #346, #337 via #348, and the Trivy triage follow-ups #350/#353 via #355 and #354 via #358; M23 via
PR #360 with ADR-037; M24 via #374…#380 with ADR-041/ADR-042; M25 via #391), as are M19's Phase 5 track
and its image/supply-chain half (#266 via #316, #267 via #318) plus the M19 docs/contracts items (#249
via #319, #248 via #320, #268 via #273). M28 "Backlog" is implemented on `milestone/m28-backlog` and
merged to `dev` as `033a85a` (PR #407): #403 reaps the instances and ledger rows of a worker _proven_ absent from the pool and
from consecutive completed `info`-key scans (`SARDEENZ_WORKER_VANISHED_AFTER_TICKS`; ADR-043/ADR-044),
while #351 (the Node 22.24.0 base roll shipped in M30) closed in M35 on the published `libpam`
evidence, and #352 (distroless base blocked upstream) and #356 (accepted-risk CVE re-triage, kept
open as the revisit trigger) stay open; #315 (cluster-only SCC evaluation) closed via #412. **M30 "Base-image
pin and CVE re-triage sweep"** is merged to `dev` as `9c1c4a4` (PR #455): the shared `node:22-slim`
pin moved to Node 22.24.0 on a package-identical base, so it closed zero findings (publish run
`49621887359` scanned to the same fixable set), and the images' 51 fixable findings each were #454
(milestone **M35**, delivered below). M29 "Automatic GPU Rebalancing" (#415–#424) is merged to `dev` as `e112ca1` (PR #431) with
[ADR-045](docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md) accepted: a leader-only
rebalancer relieves measured memory pressure on a shared GPU by moving one model with the existing move
transaction — a runtime mode `off`/`advisory`/`automatic` (default `off`), never a stop or eviction
([operator guide](docs/usage/operations.md#automatic-rebalancing)); verified in CI and on stub workers
by #424, GPU cluster gate owner-run, pending. **M31 "Control-plane correctness and test hygiene"**
merged to `dev` as `2d0108e` (PR #459): the migration runner applies a file whose version is missing
below the highest recorded one (#428), parser-rejected request bodies answer their own 4xx status in
the project envelope (#426), and the 10 001-entry weights-extract test declares a 30-second timeout
(#427). **M35 "Base-image security refresh"** merged to `dev` as `012b085` (PR #463) and is
published, promoted to `latest` and runtime-smoked: both Debian service images apply
`bookworm-security` at build time in their `runtime` stage (`apt-get update --error-on=any`, a
blanket `upgrade`, then the purge), the two publish workflows pass `no-cache-filters: runtime` so the
refresh re-runs on every publish rather than being served from the layer cache, and
[ADR-048](docs/architecture/adrs/adr-048-build-time-security-updates.md) amends ADR-030's provenance
claim — the 51 fixable Debian findings per image are zero, and #351 closed on the published
`libpam 1.5.2-6+deb12u3`. **#465 "Wake on a parked stream and Playground retention"** merged to `dev`
as `7cc015a` (PR #466) with
[ADR-049](docs/architecture/adrs/adr-049-parked-stream-callback.md): a `"stream": true` chat
completion sent to a sleeping or starting model is answered at once with `200 text/event-stream` —
`: sardeenz:waking <model>`, a keepalive every `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (default 5 s,
`0` disables), then the runner's tokens or a terminal `: sardeenz:error <code>` — while a
non-streaming request keeps the silent park and `503`, and the Playground keeps its pane and history
across a model's transient states instead of deleting them on the next list poll. Next:
**M33 → M34** in that order (M32 and M33 both edit
`reconciliation.ts` and must not run concurrently; the milestone is merged below); #352 (distroless
base) and #356 (accepted-risk
CVE row) stay open as re-entry triggers, joined by #461 (guard the workflows' cache bypass) and #462
(npm `semver` advisory), plus the vLLM/MLServer SIF republishes and the cluster-gated proofs recorded
in [`docs/project/status.md`](docs/project/status.md).
Details and history: [`docs/project/status.md`](docs/project/status.md); full plan:
[`docs/project/overall-plan.md`](docs/project/overall-plan.md).

## Sardeenz v1 Reference

The [v1 codebase](https://github.com/rh-aiservices-bu/sardeenz) is a living reference for
cherry-picking UI components and patterns ([component mapping](docs/project/v1-component-mapping.md)).
It is not being refactored — v2 is a new platform (ADR-006).
