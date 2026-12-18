# Control Plane — AGENTS.md

TypeScript (Fastify) orchestrator: model lifecycle, instance placement, VRAM budget, LRU eviction,
sleep/wake, worker pool, runner catalog import, automatic GPU rebalancing, and the routing map the
proxy consumes. State is Postgres (models, instances, runtime settings) + Redis/Valkey (routing map,
worker reports, pub/sub, claims, rebalancing ledger).

**Architecture:** [`docs/architecture/overview.md`](../docs/architecture/overview.md) (Control
Plane section, request flows, data architecture). **Key ADRs:**
[009 state & persistence](../docs/architecture/adrs/adr-009-state-and-persistence.md),
[011 placement](../docs/architecture/adrs/adr-011-worker-capabilities-and-placement.md),
[014 recency tracking](../docs/architecture/adrs/adr-014-inference-recency-tracking.md),
[019 model vs instance](../docs/architecture/adrs/adr-019-logical-model-vs-instance-split.md),
[020 naming split](../docs/architecture/adrs/adr-020-config-name-vs-served-model-name.md),
[045 automatic moves](../docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md).
**API:** [`packages/contracts/specs/control-plane.yaml`](../packages/contracts/specs/control-plane.yaml)
(dashboard-facing), `proxy-control-plane.yaml` (proxy-facing), `worker-agent.yaml` (what it calls
on workers).

## Layout

| Path            | Role                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/config.ts` | All `SARDEENZ_*` env vars with defaults and validation                                                                                                                                                                                                                                                                                                                                                                |
| `src/server.ts` | Fastify app assembly, auth hook, route registration                                                                                                                                                                                                                                                                                                                                                                   |
| `src/routes/`   | `models`, `workers`, `cluster`, `catalog`, `weights`, `model-logs`, `notifications`, `rebalancing`, `internal` (proxy wake), `deps` (typed DI bag)                                                                                                                                                                                                                                                                    |
| `src/services/` | One service per concern: `model-lifecycle`, `deploy-orchestration`, `placement`, `memory-budget`, `eviction`, `sleep-wake`, `reconciliation`, `routing-map`, `worker-pool`, `leader-election`, `catalog-service`, `sif-importer`, `module-store`, `instance-repository`, `model-repository`, `move-initiation`, `settings-repository`, `rebalancing-settings`, `rebalance-policy`, `rebalancing-ledger`, `rebalancer` |
| `src/clients/`  | `database` (pg), `redis`, `worker` (worker-agent API), `runner` (engine-runner API), `migrations`                                                                                                                                                                                                                                                                                                                     |
| `src/health/`   | Probes + Prometheus metrics                                                                                                                                                                                                                                                                                                                                                                                           |
| `migrations/`   | Numbered SQL migrations, applied at startup                                                                                                                                                                                                                                                                                                                                                                           |

## Invariants (do not break)

- **Model vs instance (ADR-019):** a logical model owns N instances; state, placement, and
  routing entries are per instance. Never collapse them.
- **Naming (ADR-020):** `name` is the configuration name (unique key), `servedModelName` is what
  the engine serves and the proxy routes on, `displayName` is cosmetic.
- **Memory doctrine (#163):** `usedBytes` **is** the measured NVML figure; there is no separate
  ledger and no user-facing "reserved" number. In-flight placement holds only lower
  `availableBytes` internally and are never exposed as a field. Read the header comment in
  `services/memory-budget.ts` before touching budget math.
- **Long-running ops hold a claim** (delete / stop / instance ops). Conflicts answer `409` with
  `details.reason` (`delete-in-progress`, `stop-in-progress`, …) as documented in the contract.
- **Leader election:** reconciliation, eviction and health **mutations** only run on the leader; the
  read-model refresh (worker discovery, heartbeat checks, memory budgets) runs on every replica so a
  follower never answers from a boot-time snapshot (#401). A follower tick proves nothing — it clears
  the vanished-worker confirmation window.
- **Ledger-row deletion is evidence-gated (ADR-043/ADR-044):** a row is deleted only by the
  reachable-worker prune (`reconcileInstanceTable`), or by the vanished-worker reap after the worker is
  absent from the pool **and** from `SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive completed
  `info`-key scans. `handleDeadWorkers` never deletes rows (#241), and a failed vanished-path delete
  must leave the #241/#328 guards refusing to prune — never force that prune from the new path.
- **Automatic rebalancing (ADR-045):** the rebalancer only ever _starts moves_ through
  `MoveInitiationService.start` — it never stops, sleeps or evicts a model, and never touches the
  ADR-029 pool-pressure stop, which runs after it in the tick. Who shares a device is `coLocationGroup`
  and where a model fits is `PlacementPipeline`; they are the only derivations — never re-derive
  either inside the balancer. Telemetry counts only when `isMeasured(budget) && !budget.stale`. The
  mode is read from the settings store on every tick, never cached across ticks or a leadership
  change, and fails safe: a failed read freezes the balancer (settle in-flight moves only; propose,
  start and expire nothing) and the mode API answers 503; an explicitly stored `off` is the only
  mode change that expires open proposals (an ordinary tick still expires one whose episode closes
  or whose decision no longer holds), and a dismissal is never expired. The ledger
  (`{prefix}:rebalancing:state`) has one writer — the leader, through `RebalancingLedger.mutate`
  (in-process lock plus a `rev` compare-and-set); apply/dismiss are leader-gated first, GET serves
  any replica, and cooldowns and the breaker are derived from the records, never stored.
- **Path params validate before Redis:** every route taking `:modelName` calls
  `assertValidModelName`, and every route taking `:instanceId` calls `assertValidInstanceId`,
  before any Redis key or Postgres query — both params flow into keys by plain string join.
- **Trust boundary:** every route is behind the auth hook (`SARDEENZ_API_TOKEN`), except when
  `SARDEENZ_ALLOW_UNAUTHENTICATED_API` opts out (startup fails without a token unless it is set —
  a dev-only posture, never set in deployments); workers use `SARDEENZ_WORKER_TOKEN`. The optional
  `X-Sardeenz-Actor` / `X-Sardeenz-Actor-Roles` headers are honoured only on a
  service-token-authenticated request and only feed the audit line (`utils/audit-log.ts`); absent
  or untrusted means `actor: "service"`; a value starting with `system:` (case-insensitive, after
  NFKC normalisation and removal of control/format characters; Kubernetes `system:*` usernames
  therefore lose attribution) is reserved for control-plane-initiated actions (e.g.
  `system:rebalancer`, ADR-045) and is dropped the same way — the value is asserted, never an
  authorization input. Every asserted actor is stored NFKC-normalised with control, format and
  default-ignorable characters removed (`ｂｏｂ` → `bob`); an empty persisted actor replays as `service`.
  Plain `http://` catalog sources are rejected unless
  `SARDEENZ_ALLOW_INSECURE_CATALOG` is set (dev only); imported SIFs are verified unless
  `SARDEENZ_VERIFY_SIF` is disabled.

## Build & Test

```bash
npm run typecheck -w @sardeenz/control-plane
npm run test -w @sardeenz/control-plane               # vitest unit tests (services/__tests__, routes/__tests__)
npm run test:integration -w @sardeenz/control-plane   # needs Postgres + Redis; with them unreachable it exits 0 with every test skipped (describe.skipIf) — never read a green exit as coverage
```

Dev server: `make dev-cp` (or `npm run dev:logged` → `logs/control-plane.log`). Env comes from
the repo-root `.env` via `src/load-env.ts`. Migrations: add a new numbered file in `migrations/`,
never edit an applied one. Name it `NNN-slug.sql` — leading digits, a hyphen, then the name, zero-padded
by convention (a `.sql` file whose name does not start with digits and a hyphen is ignored with a
warning) — never reuse a version — two pending files of one version stop startup — and keep every
statement idempotent (`IF NOT EXISTS`), because the runner applies a file whose version is missing
below the highest recorded one against a newer schema.
