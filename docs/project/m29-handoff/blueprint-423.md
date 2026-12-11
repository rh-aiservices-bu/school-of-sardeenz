# Implementation Blueprint — #423 M29 deployment wiring, alerts and documentation; ADR-045 → Accepted

Worktree: `/home/user/school-of-sardeenz/.claude/worktrees/issue-423` (branch
`docs/423-rebalancing-deploy-docs` at `aaffa95`, contains #415–#421). #422 (dashboard page) lands on
`milestone-M29` before this integrates; its diff is
`/home/user/school-of-sardeenz/docs/project/m29-handoff/wip-422.patch`. All paths below are relative
to the worktree unless absolute.

**No product code changes.** The only non-doc edits are deployment YAML, the Prometheus-rule gate
scripts (alert count + anchor), one OpenAPI description (wording only, + codegen), one lint-ignore
comment, and three code **comments** in the dev worker. The CHANGELOG entry is added by the
orchestrator, not the implementer.

## O-candidates (orchestrator decisions taken in this blueprint — list them in the issue status comment and PR)

- **O-A (merge commit):** ADR-045's Status, the root `AGENTS.md` status line and `docs/project/status.md`
  say "implemented on `milestone-M29`" and list the issues; they do **not** carry a `dev` merge hash
  (unknown until the milestone PR merges). The orchestrator adds "merged to `dev` as `<hash>` via PR #<n>" at wrap-up, in the same commit as the consolidated CHANGELOG entry.
- **O-B (alert shapes):** breaker alert is gated on the leader **and** on the effective mode being
  `automatic` (the breaker pauses nothing in advisory/off; the mode gauge reads `off` during a
  settings-store outage) — silent on a feature-off cluster. No-target alert is
  `sum by (signal) (increase(…{outcome="no_target"}[30m])) > 0`, `for: 5m`; counters need no leader
  gate (file convention), and the counter never increments in mode `off` (rebalancer.ts returns
  before step 5 in off/frozen) — silent on a feature-off cluster.
- **O-C (runbook anchor):** the two alerts point at a new operations-page anchor
  `#automatic-rebalancing`; `tests/deployment/verify-prometheus-rules.mjs` gains it in its fixed
  `anchors` list, `expectedAlerts` 24 → 26, and the cases harness's expected stdout string is
  updated. The breaker/pressured gauges are **not** added to `leaderOnlyMetrics` (they are
  zero-initialised and zeroed on followers every tick, so "a follower exports no series" — the
  list's definition — does not hold); the breaker rule is leader-gated in its expression anyway.
- **O-D (ADR-045 corrections):** corrections are made in place in the Decision text (as #420 already
  did for D1/D4), not in a separate section; each is listed in the PR. O27's "frozen" behaviour is
  written into ADR-045 D7 and the operations page as implemented, and **flagged for project-lead
  review** in the PR text, the issue status comment and `docs/project/status.md` Open follow-ups
  (not in user-facing ops text).
- **O-E (docs truthfulness beyond the issue's list):** also edited because the feature makes them
  false: `deployment/README.md` (alert count + table + verifier output), `docs/usage/deployment-security.md`
  (audit `params` allowlist gains `mode`), `docs/architecture/components/dashboard.md` (route,
  fallback and namespace rows), `dashboard/AGENTS.md` drops the non-existent `GpuMemory` page folder
  (it is a redirect) and adds `Weights` + `Rebalancing`. Pre-existing Prettier emphasis nits
  (`*proven*` → `_proven_`) in `docs/usage/operations.md`, `docs/architecture/overview.md` and the
  root `AGENTS.md` are normalised because those files are rewritten anyway.
- **O-F (upgrade note):** the pool-pressure ≤80 boot break and the "older workers send no `source`"
  effect are documented as a new subsection of operations.md "Upgrade and migration order", and
  ADR-045 D7's "an upgrade changes no behaviour" is qualified. `control-plane/src/config.ts:595`'s
  comment with the same phrase is product code and is left (wrap-up follow-up nit, with the stale
  `reconciliation.ts:360-366` comment).
- **O-G (i18n.md):** the missing `weights` namespace row is added on top of #422's version of the
  table (after the rebase onto `milestone-M29`), never on the pre-#422 table.
- **O-H (manifest comment):** the deployment comment refers to "the dev-only simulated-telemetry
  opt-in" without naming the variable, so `grep -r SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY deployment/`
  returns nothing (acceptance grep).
- **O-I (ADR cross-refs):** ADR-019 Status gets "Extended by ADR-045" and its "Automatic move
  balancing" non-goal a parenthetical pointer; ADR-029 Status "Amended by ADR-045" + one sentence in
  Decision 5; README index lines for 019/029/045 updated. ADR-011 is not touched (the README already
  omits ADR-029's amendment of it; same convention).
- **O-J (N4):** the apply route's `500` description in `control-plane.yaml` gains the O28 case
  (wording only); generated types change only in a JSDoc comment (codegen-drift gate).

No STOP condition: nothing contradicts an Accepted ADR (ADR-029's own feature still ships disabled;
ADR-037's gate reservation is honoured — `PUT …/mode` and `GET` are not gated, apply/dismiss are),
no security weakening (dev-only flag stays out of `deployment/**`; no new flow/token/RBAC), no
contract break (description-only spec change).

---

## 0. Verified facts (from code, not memory)

`control-plane/src/config.ts` — all twelve `SARDEENZ_REBALANCE_*` variables:

| Variable                                           | Default | Bounds / rule (config.ts)                                                                                                            |
| -------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `SARDEENZ_REBALANCE_DEFAULT_MODE`                  | `off`   | exactly `off` \| `advisory` \| `automatic` (case-sensitive), else boot error (l.280-289)                                             |
| `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`      | `80`    | integer 1–100                                                                                                                        |
| `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT` | `70`    | integer 1–100, < memory threshold                                                                                                    |
| `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`        | `80`    | integer 1–100; < `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT` while `SARDEENZ_POOL_PRESSURE_ENABLED` is on (checked whatever the mode) |
| `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT`   | `70`    | integer 1–100, < pool threshold                                                                                                      |
| `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`                | `3`     | integer 1–60                                                                                                                         |
| `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`               | `300`   | integer 0–86400                                                                                                                      |
| `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`           | `900`   | integer 0–86400 (0 disables)                                                                                                         |
| `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`         | `1800`  | integer 0–86400 (0 disables)                                                                                                         |
| `SARDEENZ_REBALANCE_BREAKER_THRESHOLD`             | `3`     | integer 1–100                                                                                                                        |
| `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS`           | `1800`  | integer 1–86400                                                                                                                      |
| `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`     | `false` | `boolEnv`: `1`/`true`/`yes`/`on` (case-insensitive) = true; **dev only, never in `deployment/**`**                                   |

Metrics (`control-plane/src/health/metrics.ts:208-267`): `sardeenz_control_plane_rebalance_mode{mode}`
(every replica, every tick; `off` while the store is unreachable), `…_rebalance_pressured_devices`
(0 on followers and in off), `…_rebalance_recommendations_total{signal,outcome}` with outcomes
`proposed|applied|failed|dismissed|expired|no_target`, signals `device-memory|kv-pool`, zero-initialised,
`…_rebalance_breaker_open` (zero-initialised; `resetForLeadershipChange` zeroes it on followers each tick).

Routes (`control-plane/src/routes/rebalancing.ts`, spec `control-plane.yaml:1590-1858`):
`GET /api/v1/rebalancing` (any replica, 200 / 503 `DATABASE_ERROR`), `PUT /api/v1/rebalancing/mode`
(any replica, body `{mode}`, 200 `RebalancingSettings` / 400 `INVALID_REQUEST` / 503 `DATABASE_ERROR`),
`POST /api/v1/rebalancing/recommendations/{recommendationId}/apply` (leader-gated, 202) and `…/dismiss`
(leader-gated, 200). Audit actions (`utils/audit-log.ts:47-51`): `setRebalancingMode` (`params: {mode}`),
`applyRebalanceRecommendation`, `dismissRebalanceRecommendation` (`target.recommendationId`). System
moves: one audit line `actor: "system:rebalancer"`, `action: "moveModelInstance"`, `requestId` = the
recommendation id (`routes/models.ts:1974`, `rebalancer.ts:417-427`).
Event: `REBALANCE_STATE_CHANGED`, `data.reason` ∈ `mode-changed|episode-opened|episode-closed|recommendation-updated|breaker-changed|no-target`.
Notifications (rebalancer.ts): "Rebalancing recommendation" (info), "Automatic move started: …" (info),
"GPU under memory pressure — no model could be relocated" (warning, once per episode),
"Automatic rebalancing paused" (danger) / "resumed" (info), "Rebalancing mode changed to …" (routes).
Model field `allowAutoMove`: `ModelDeploymentRequest` (default true), `ModelConfigurationUpdateRequest`
(optional, absent keeps stored; `PUT /api/v1/models/{modelName}` requires a fully stopped model),
`ModelDetail`, `ModelExportEntry`. `GET /api/v1/cluster/memory` → `workers[].memorySource` (`nvml`|`simulated`, absent = unknown).
Migrations: `010-settings.sql` (adds `settings.updated_by`), `011-add-allow-auto-move.sql` (`models.allow_auto_move boolean DEFAULT true`).
Ledger key: `{prefix}:rebalancing:state` (rebalancing-ledger.ts:16).
BFF (#422 patch): `GET /api/rebalancing` (`admin-readonly`), `PUT /api/rebalancing/mode`,
`POST /api/rebalancing/recommendations/:id/{apply,dismiss}` (`admin`); page route `/rebalancing`,
nav item "Rebalancing" (`nav.rebalancing`), namespace `rebalancing`, component `RebalancingPage`.

Local tool facts: `kustomize`, `kubectl`, `oc`, `promtool`, `mkdocs` are **not installed**; GitHub
release downloads and PyPI are reachable (self-check §6 downloads pinned binaries into the scratchpad).
Prettier baseline: `docs/development/setup.md` (2 diff lines), `docs/project/status.md` (98),
`AGENTS.md` (2), `docs/architecture/components/dashboard.md` (2), `docs/usage/operations.md` and
`docs/architecture/overview.md` (emphasis `*x*` only) fail today; every other target file passes.
`node tests/deployment/verify-prometheus-rules.mjs` today prints `verified 24 alerts, 19 metrics`.

---

## 1. File-by-file change list

### 1.1 `deployment/control-plane/deployment.yaml` (modify)

Insert directly after the `SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS` entry (currently l.98-99), before
`SARDEENZ_API_TOKEN`. Every value is a **quoted string** (`'off'` unquoted is a YAML 1.1 boolean):

```yaml
# ADR-045 (M29): automatic GPU rebalancing. The mode is a runtime setting (dashboard
# Rebalancing page or PUT /api/v1/rebalancing/mode, stored in Postgres); DEFAULT_MODE is
# only what applies while no mode is stored, and ships 'off' so an upgrade moves nothing.
# Thresholds are integer percents 1-100 of measured (NVML) device memory or of the
# kvcached pool; each release target must stay below its threshold, and the pool
# threshold below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT while the stop above is
# enabled (all cross-checked at boot, whatever the mode). Debounce 1-60 leader ticks;
# min-active and cooldowns 0-86400 s (0 disables a cooldown); breaker 1-100 consecutive
# failed automatic moves, paused for a 1-86400 s window. The dev-only simulated-telemetry
# opt-in must never be set in these manifests.
- name: SARDEENZ_REBALANCE_DEFAULT_MODE
  value: 'off'
- name: SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT
  value: '80'
- name: SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT
  value: '70'
- name: SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT
  value: '80'
- name: SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT
  value: '70'
- name: SARDEENZ_REBALANCE_DEBOUNCE_TICKS
  value: '3'
- name: SARDEENZ_REBALANCE_MIN_ACTIVE_SECS
  value: '300'
- name: SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS
  value: '900'
- name: SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS
  value: '1800'
- name: SARDEENZ_REBALANCE_BREAKER_THRESHOLD
  value: '3'
- name: SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS
  value: '1800'
```

Exemplar: the `SARDEENZ_POOL_PRESSURE_*` block directly above (comment + quoted values). No other
`deployment/**` file changes (no NetworkPolicy, RBAC, Secret, Service).

### 1.2 `deployment/monitoring/prometheusrule.yaml` (modify)

a) Header comment: after the "Leader-only gauges: …" paragraph (ends l.14), add:

```yaml
#
# Rebalancing gauges (`rebalance_breaker_open`, `rebalance_pressured_devices`) are zero-initialised
# and zeroed on followers every tick, so they are not leader-only in the sense above; the breaker
# rule still reads the leader's series, and only while the effective mode is `automatic`.
```

b) In group `sardeenz.control-plane`, insert after `SardeenzControlPlanePoolPressure` and before
`SardeenzControlPlaneWakeSlow`:

```yaml
# The breaker pauses only automatic starts, so the rule reads the leader's gauge while the
# leader's effective mode is `automatic`; the mode gauge reads `off` while the settings store
# is unreachable. A feature-off (or advisory) cluster stays silent.
- alert: SardeenzControlPlaneRebalanceBreakerOpen
  expr: >-
    max(sardeenz_control_plane_rebalance_breaker_open
      and on(pod) (sardeenz_control_plane_leader_is_leader == 1)
      and on(pod) (sardeenz_control_plane_rebalance_mode{mode="automatic"} == 1)) == 1
  for: 5m
  labels:
    severity: warning
    component: control-plane
  annotations:
    summary: Automatic rebalancing paused by its failure breaker
    description: >-
      SARDEENZ_REBALANCE_BREAKER_THRESHOLD (default 3) consecutive automatic moves failed,
      so the leader starts no automatic move until SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS
      (default 1800 s) after the last failure. A failed move is cleaned up by the move
      transaction with its source still serving, and recommendations can still be applied
      by hand. Read the FAILED records' failureReason in GET /api/v1/rebalancing.
    runbook_url: https://rh-aiservices-bu.github.io/school-of-sardeenz/usage/operations/#automatic-rebalancing
# A counter (no leader gate): +1 once per pressure episode for which no model could be
# relocated. It never increments in mode `off`, so a feature-off cluster stays silent.
- alert: SardeenzControlPlaneRebalanceNoTarget
  expr: >-
    sum by (signal) (increase(sardeenz_control_plane_rebalance_recommendations_total{outcome="no_target"}[30m])) > 0
  for: 5m
  labels:
    severity: warning
    component: control-plane
  annotations:
    summary: A shared GPU is under memory pressure and no model can be moved off it
    description: >-
      A pressure episode opened on a shared GPU (signal label) and no candidate model could
      be placed on another GPU within the release target. Nothing is stopped: automatic
      rebalancing never stops or evicts. GET /api/v1/rebalancing lists the device with
      remedy no-target; free or add capacity elsewhere, allow a candidate (allowAutoMove,
      minimum active age, cooldowns), or move or stop a model by hand.
    runbook_url: https://rh-aiservices-bu.github.io/school-of-sardeenz/usage/operations/#automatic-rebalancing
```

Exemplars: `SardeenzControlPlaneRecoveryStalled` (gauge + leader gate shape, l.293-308) and
`SardeenzControlPlaneInstanceLedgerGuardRefused` (counter `increase` shape, l.309-323).

### 1.3 `tests/deployment/verify-prometheus-rules.mjs` (modify)

- l.49-52: `expectedAlerts = 26`; comment "13 proxy rules + 13 control-plane rules (two rebalancing
  rules since M29, #423)".
- l.54 `anchors`: comment "#250's fixed anchors (plus M29's `automatic-rebalancing`, #423) — the only
  runbook links this rule set may use."; append `'automatic-rebalancing',` after `'memory-pool-pressure',`.
- `leaderOnlyMetrics`: unchanged (O-C).

### 1.4 `tests/deployment/verify-prometheus-rules.cases.mjs` (modify)

- l.44 comment: "keeps the alert count at 26".
- l.302: `'verified 26 alerts, 22 metrics'` — **take the exact string from the real run** after §1.2
  (`node tests/deployment/verify-prometheus-rules.mjs` must print it; expected 22 = 19 + breaker_open,
  rebalance_mode, recommendations_total; `leader_is_leader` is already counted).

### 1.5 `deployment/README.md` (modify) — O-E

- l.163 "with 24 alerts" → "with 26 alerts".
- After the leader-only-gauges paragraph (ends l.173), add one sentence: "The rebalancing gauges
  (`rebalance_breaker_open`, `rebalance_pressured_devices`) are zeroed on followers every tick; the
  breaker rule still reads the leader's series, and only while the effective mode is `automatic`."
- Alert table: after the `SardeenzControlPlanePoolPressure` row add
  - `SardeenzControlPlaneRebalanceBreakerOpen` | rebalancing breaker open on the leader in `automatic` mode for 5 m | warning | `#automatic-rebalancing`
  - `SardeenzControlPlaneRebalanceNoTarget` | a pressure episode found no relocation target (30 m window) | warning | `#automatic-rebalancing`
- l.209 `# verified 24 alerts, 19 metrics` → the real output (`# verified 26 alerts, 22 metrics`).
- Then `npx prettier --write deployment/README.md` (file passes today; re-aligns the table).

### 1.6 `.env.example` (modify)

Insert after `# SARDEENZ_RECONCILIATION_INTERVAL_SECS=30        # reconciliation loop interval (default 30s)`
(still inside the "Control plane" section), preceded by a blank line:

```bash

# Automatic GPU rebalancing (ADR-045; docs/usage/operations.md#automatic-rebalancing). The mode is a
# runtime setting (dashboard Rebalancing page or PUT /api/v1/rebalancing/mode); this is only the
# mode used while none is stored: off | advisory | automatic.
# SARDEENZ_REBALANCE_DEFAULT_MODE=off
# Move thresholds and release targets, integer percents 1-100. Each target must stay below its
# threshold, and the pool threshold below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT while the
# pool-pressure stop is enabled — otherwise the control plane refuses to start.
# SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT=80
# SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT=70
# SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT=80
# SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT=70
# SARDEENZ_REBALANCE_DEBOUNCE_TICKS=3            # consecutive pressured leader ticks before an episode (1-60)
# SARDEENZ_REBALANCE_MIN_ACTIVE_SECS=300         # a model must be ACTIVE this long to be moved (0-86400)
# SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS=900     # after an applied move the model is left alone (0-86400; 0 disables)
# SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS=1800  # after a failed move that model/target pair is skipped (0-86400; 0 disables)
# SARDEENZ_REBALANCE_BREAKER_THRESHOLD=3         # consecutive failed automatic moves that pause automatic mode (1-100)
# SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS=1800    # the pause lasts this long after the last failure (1-86400)

# Dev-only: lets simulated or unknown worker memory figures (stub workers without NVML) trigger
# rebalancing, so the feature can be exercised without GPUs. Never set this in-cluster or in
# deployment/**: a simulated figure is the worker's own allocation ledger, not a measurement, and
# must never move a real model.
# SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true
```

Exemplar: the `SARDEENZ_ALLOW_UNAUTHENTICATED_API` dev-only block (l.95-97).

### 1.7 `docs/development/setup.md` (modify; do NOT run `prettier --write` — baseline 2 diff lines must stay 2)

After the "Tokens fail closed" blockquote (ends l.83 with `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES` …)
and before `## Prometheus rules check in CI`, add a blank line and:

```markdown
> **Automatic rebalancing (ADR-045).** The control plane reads twelve `SARDEENZ_REBALANCE_*`
> variables, all optional with defaults: `SARDEENZ_REBALANCE_DEFAULT_MODE` (`off`), the memory and
> pool `…_THRESHOLD_PERCENT` / `…_RELEASE_TARGET_PERCENT` pairs (80/70), `…_DEBOUNCE_TICKS` (3),
> `…_MIN_ACTIVE_SECS` (300), `…_MODEL_COOLDOWN_SECS` (900), `…_FAILURE_COOLDOWN_SECS` (1800),
> `…_BREAKER_THRESHOLD` (3), `…_BREAKER_WINDOW_SECS` (1800) and the dev-only
> `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`. Bounds and meaning are in
> [`operations.md`](../usage/operations.md#automatic-rebalancing); an out-of-range value, a release
> target not below its threshold, or a pool threshold not below
> `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT` while `SARDEENZ_POOL_PRESSURE_ENABLED=true` fails the start.
>
> Dev workers have no NVML, so their memory reports are `simulated` and never trigger rebalancing.
> To exercise the feature locally, set `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true` in `.env`
> and choose the mode on the dashboard's Rebalancing page (or `PUT /api/v1/rebalancing/mode`).
> **Dev only** — the same posture as `SARDEENZ_ALLOW_UNAUTHENTICATED_API`: never set it in-cluster or
> in `deployment/**`. A simulated figure is the worker's own allocation ledger, and with the flag on
> it can move a model.
```

Write the full names in the blockquote if Prettier/readers prefer; the `…_` shorthand is acceptable
because every full name is in `.env.example` and the ops table. (Do not link to #424's
`m29-rebalancing-gate.md` — it may not exist yet and `mkdocs build --strict` fails on a dead link.)

### 1.8 `docs/usage/operations.md` (modify; then `npx prettier --write docs/usage/operations.md`)

**(a) Intro** (l.3-9): no change.

**(b) Migration table** (l.42-54): "The nine files and what each adds:" → "The eleven files and what
each adds:"; append rows:

| `010-settings.sql` | `settings.updated_by`: who last wrote a runtime setting (ADR-045) |
| `011-add-allow-auto-move.sql` | `allow_auto_move`: per-model consent to automatic rebalancing (default `true`) |

**(c) New subsection** at the end of "Upgrade and migration order", after "### Worker and proxy
rollouts" (i.e. just before `## Readiness`):

```markdown
### Upgrading to automatic rebalancing (M29)

The release that adds automatic rebalancing moves nothing on its own: the mode defaults to `off`
(§ [Automatic rebalancing](#automatic-rebalancing)), migrations `010` and `011` only add a column
each, and no network flow, token or RBAC rule is new. Three things still need attention:

- **The pool-threshold cross-check can stop the control plane from starting.** It runs whatever the
  mode: while `SARDEENZ_POOL_PRESSURE_ENABLED=true`, `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`
  (default `80`) must be below `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT`. An installation running
  the pool-pressure stop at `80` or lower must set a lower rebalancing pool threshold (and a release
  target below that) in its overlay before rolling the control plane. The shipped manifest (stop
  disabled, threshold `90`) is unaffected.
- **Workers report where their memory figures come from.** A worker image older than this release
  sends no `source` marker; its figures read as unknown and rebalancing never acts on its devices
  until the worker is rolled. `GET /api/v1/cluster/memory` shows `memorySource` per worker.
- **The dashboard page ships with the dashboard image.** Roll it after the control plane, as usual.
```

**(d) "Metrics worth reading" table** (l.524-530): add two rows (prettier realigns):

| `sardeenz_control_plane_rebalance_mode{mode}` | `1` for the effective rebalancing mode (§ [Automatic rebalancing](#automatic-rebalancing)) |
| `sardeenz_control_plane_rebalance_recommendations_total{signal,outcome}` | Rebalancing outcomes, including `no_target` |

**(e) "Memory pool pressure"** (l.590-631): append a final paragraph:

```markdown
Automatic rebalancing (next section) is a separate, opt-in feature that runs **before** this
evaluator in the same leader tick and moves a model instead of stopping one. While both are
enabled, its pool threshold must be below this one, so a move gets the first chance; this evaluator
is unchanged and stays opt-in.
```

**(f) New top-level section** `## Automatic rebalancing` between `## Memory pool pressure` and
`## Routing map health`. Content (write it out; wording may be tightened, facts may not change):

```markdown
## Automatic rebalancing

Automatic rebalancing relieves memory pressure on a **shared** GPU by moving one model to another
GPU through the ordinary make-before-break move: a replacement instance starts on the target, traffic
cuts over, then the source is drained and removed. It never stops, sleeps or evicts a model. The
design is [ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md); the dashboard
surface is the **Rebalancing** page (`/rebalancing`).

### What opens a pressure episode

The leader evaluates devices on every reconciliation tick (`SARDEENZ_RECONCILIATION_INTERVAL_SECS`,
default 30 s). Two signals can open an episode:

- `device-memory` — the device's NVML `usedBytes/totalBytes`, for every runner type;
- `kv-pool` — the kvcached pool's `kvCache.usedBytes/kvCache.totalBytes`, where the device reports
  a pool.

A device opens an episode once a ratio stays at or above its move threshold for
`SARDEENZ_REBALANCE_DEBOUNCE_TICKS` consecutive leader ticks (default 3, about 90 s), and the episode
closes when the ratio falls to or below the release target. When both signals trigger, device
memory is the episode's signal; an open `kv-pool` episode switches to `device-memory`, keeping its
start time, when the device later crosses the memory threshold.

Only a device that is all of the following is evaluated:

- **shared** — at least two instances in its co-location group; moving the only tenant relieves
  nothing;
- **fresh** — a stale worker report is absent telemetry, never zero;
- **measured** — the worker's memory report says `source: nvml` (`memorySource` per worker in
  `GET /api/v1/cluster/memory`). A worker reports `nvml` only when its device fleet was itself
  NVML-detected and every device was NVML-sampled in that report; a failed or partial NVML read makes
  that report `simulated`. A `simulated` report, or one without a marker (a worker older than M29),
  is never acted on. The Rebalancing page lists the workers it cannot see.

### Modes

| Mode            | What happens                                                                                                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | Nothing is tracked, recommended or moved. Switching to `off` expires open proposals and dismissals and closes every episode in one write; nothing is written while it stays `off`.                                                 |
| `advisory`      | Each episode gets one recommendation (`PROPOSED`). An administrator applies it — the ordinary move path, which re-validates everything — or dismisses it, which suppresses new proposals for that device until its episode closes. |
| `automatic`     | The same recommendation is created and started at once and settles `APPLIED` or `FAILED`. A proposal left standing from advisory mode is started on the next tick.                                                                 |

The mode is a runtime setting stored in Postgres and read by every replica on every tick.
`SARDEENZ_REBALANCE_DEFAULT_MODE` (shipped `off`) applies only while no mode has been stored. Start in
`advisory`: the recommendation history shows what `automatic` would have done before you trust it.

Change it on the Rebalancing page (the `admin` role; switching to Automatic asks for confirmation) or
through the API. `PUT /api/v1/rebalancing/mode` is not leader-gated — any replica stores it, and the
leader obeys it on its next tick. With `CP`, the CA file and the port-forward from
[The remedy](#the-remedy):

    (bash block)
    curl -sS -X PUT "$CP/api/v1/rebalancing/mode" \
      --cacert /tmp/sardeenz-service-ca.crt \
      --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
      -H "Authorization: Bearer $SARDEENZ_API_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"mode":"advisory"}'
    # -> 200 {"mode":"advisory","source":"stored","updatedAt":"…","updatedBy":"service"}

The change is audited (`action: "setRebalancingMode"`, `params: {"mode": …}`; `updatedBy` is the
asserted actor, `service` for a direct token call), emits a `REBALANCE_STATE_CHANGED` cluster event
(`reason: mode-changed`) and raises a notification. While Postgres is unreachable the route answers
`503` (`code: DATABASE_ERROR`) and stores nothing.

The page is readable with `admin-readonly`; the mode switch, Apply and Dismiss need `admin`. It shows
the mode and thresholds, an alert while the breaker is open, the devices under pressure, the
recommendation history with Apply (confirmation dialog) and Dismiss, and the workers whose memory
figures are not measured.

### Rebalancing variables

All on the control plane ([`deployment/control-plane/deployment.yaml`](../../deployment/control-plane/deployment.yaml)),
boot-time only — the effective values are in `GET /api/v1/rebalancing` under `thresholds`:

| Variable | Default | Bounds | Meaning |
| `SARDEENZ_REBALANCE_DEFAULT_MODE` | `off` | `off`, `advisory`, `automatic` | Mode while none is stored |
| `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT` | `80` | 1–100 | Device-memory move threshold |
| `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT` | `70` | 1–100, below the threshold | Device-memory episode closes at or below this |
| `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` | `80` | 1–100 | kvcached-pool move threshold |
| `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT` | `70` | 1–100, below the threshold | Pool episode closes at or below this |
| `SARDEENZ_REBALANCE_DEBOUNCE_TICKS` | `3` | 1–60 | Consecutive pressured leader ticks before an episode opens |
| `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS` | `300` | 0–86400 | Minimum time ACTIVE before an instance may be moved |
| `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS` | `900` | 0–86400, `0` disables | After an `APPLIED` move, the model is not a candidate |
| `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS` | `1800` | 0–86400, `0` disables | After a `FAILED` move, that model/target-device pair is skipped |
| `SARDEENZ_REBALANCE_BREAKER_THRESHOLD` | `3` | 1–100 | Consecutive failed automatic moves that open the breaker |
| `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS` | `1800` | 1–86400 | Breaker stays open this long after the last failure |
| `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` | `false` | boolean | **Dev only** — lets simulated or unknown figures trigger; never in a cluster |

The control plane refuses to start on a value outside its bounds, on a release target that is not
below its threshold, and — while `SARDEENZ_POOL_PRESSURE_ENABLED=true` — on a rebalancing pool
threshold that is not below `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT`, whatever the mode
(§ [Upgrading to automatic rebalancing](#upgrading-to-automatic-rebalancing-m29)).

### Which model moves, and where

Candidates are the ACTIVE instances on the pressured device whose model has `allowAutoMove: true`,
that have been ACTIVE for at least `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`, that hold no other
operation, that are out of their cooldown, that no open recommendation for another device already
names, and that have a runner-scope measured figure on the device (a device- or unknown-scope figure
is never estimated; that candidate is skipped). With `excess = usedBytes − releaseTarget ×
totalBytes`, the smallest candidate whose footprint covers the excess is chosen; candidates within
10% of that footprint are tied and the least recently used wins. If no single candidate is enough,
the largest one that can be placed moves and the device is re-evaluated afterwards. On a `kv-pool`
episode only models of an elastic-sharing runner type are candidates, least recently used first.
Pinned models are candidates: pinning forbids eviction, and a move keeps the model serving.

The target comes from the same placement pipeline as a deploy (health, runner type, hardware,
capacity) by plain byte-fit — never elastic co-location headroom. A target device must not be one of
the source's devices, must report fresh measured telemetry, must not be in an episode itself, and its
committed use after the move (`totalBytes − availableBytes`, i.e. measured use plus in-flight holds,
plus the candidate's footprint) must stay at or below the release target. Devices are tried
emptiest first; a tensor-parallel model needs that many eligible devices on one worker, and workers
are ranked by their combined free bytes. Weights impose no constraint: every worker mounts the same
weights claim.

### One move at a time, cooldowns and the breaker

- **One automatic move at a time.** The tick starts nothing while a recommendation is `APPLYING` or
  any move operation exists, manual moves included. An administrator can still apply a
  recommendation while an automatic move runs; the move path refuses a second move of the same model.
- **Cooldowns.** After a recommended move of a model reaches `APPLIED`, that model is not a candidate
  for `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`. After one `FAILED`, only that model/target-device pair
  is skipped for `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`. A failed move is cleaned up by the move
  transaction with its source still serving.
- **The breaker.** `SARDEENZ_REBALANCE_BREAKER_THRESHOLD` consecutive failed automatic moves (actor
  `system:rebalancer`; moves an administrator applied do not count) open it: no automatic move starts
  until `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS` after the last failure. Proposals are still recorded
  and can be applied by hand. Opening and closing raise a notification ("Automatic rebalancing
  paused" / "resumed"), a `REBALANCE_STATE_CHANGED` event (`reason: breaker-changed`) and set
  `sardeenz_control_plane_rebalance_breaker_open`; `SardeenzControlPlaneRebalanceBreakerOpen` alerts
  on it in `automatic` mode. Read the `failureReason` of the `FAILED` records before the window ends.

Cooldowns and the breaker are derived from the stored records, so a newly elected leader computes the
same ones.

### No target

`remedy: no-target` on a pressured device means no candidate on it could be placed anywhere. Once per
episode the control plane raises a warning notification ("GPU under memory pressure — no model could
be relocated"), a `REBALANCE_STATE_CHANGED` event (`reason: no-target`) and increments
`sardeenz_control_plane_rebalance_recommendations_total{outcome="no_target"}`, which
`SardeenzControlPlaneRebalanceNoTarget` alerts on. Nothing is stopped. The balancer keeps evaluating
every tick and proposes as soon as a target exists. What you can do: free or add capacity on another
GPU (room below its release target); make a candidate eligible (`allowAutoMove`, or wait out the
minimum active age or a cooldown); move or stop a model by hand; or wait for usage to fall to the
release target, which closes the episode.

### With the pool-pressure stop

The two features are independent and both opt-in. In the leader tick the rebalancer runs first,
then the pool-pressure evaluator (§ [Memory pool pressure](#memory-pool-pressure)). While both are
enabled the rebalancing pool threshold must be below the stop threshold (boot-checked), so a move
gets its chance before a drain-free stop. A move that cannot happen never becomes a stop, and the
stop itself is unchanged.

### Per-model consent: `allowAutoMove`

Every model configuration carries `allowAutoMove` (default `true`, independent of `pinned`): on the
deploy form and `POST /api/v1/models`, on model detail next to `pinned`, and in export/import
documents (omitted on export when `true`; absent on import means `true`). Migration `011` reads every
existing model as `true`. With the flag off the model is never a candidate; a manual move is
unaffected. Changing it on an existing model goes through `PUT /api/v1/models/{modelName}`, which
requires the model to be fully stopped; leaving the field out keeps the stored value.

### Evidence

- **Metrics:** `sardeenz_control_plane_rebalance_mode{mode}` (every replica; `1` for the mode in
  effect, `off` while the settings store is unreachable), `…_rebalance_pressured_devices` (leader; `0`
  on followers and in `off`), `…_rebalance_recommendations_total{signal,outcome}` (`proposed`,
  `applied`, `failed`, `dismissed`, `expired`, `no_target`) and `…_rebalance_breaker_open` (leader).
- **Cluster events:** `REBALANCE_STATE_CHANGED` with `data.reason` one of `mode-changed`,
  `episode-opened`, `episode-closed`, `recommendation-updated`, `breaker-changed`, `no-target`, plus
  `recommendationId` or `workerId`/`deviceIndex`; at most one event per reason per tick. The
  dashboard refetches on it.
- **Audit lines:** an automatic start logs one line with `actor: "system:rebalancer"`,
  `action: "moveModelInstance"`, the move's target and params, and `requestId` set to the
  recommendation id. Human actions log `setRebalancingMode`, `applyRebalanceRecommendation` and
  `dismissRebalanceRecommendation` with `target.recommendationId` (§ [Following a request id](#following-a-request-id)
  for reading both replicas):

      (bash block)
      for p in $(oc get pods -l app.kubernetes.io/name=sardeenz-control-plane -o name); do
        oc logs "$p" -n "$SARDEENZ_NAMESPACE" \
          | jq -c 'select(.audit == true and .actor == "system:rebalancer")'; done

- **`GET /api/v1/rebalancing`** (any replica): the settings, policy, thresholds, breaker, every
  pressured device (`remedy`: `pending`, `recommended`, `moving`, `dismissed`, `no-target`) and the
  recommendations — every non-terminal one plus the 50 newest terminal ones, newest first:

      (bash block)
      curl -sS "$CP/api/v1/rebalancing" \
        --cacert /tmp/sardeenz-service-ca.crt \
        --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
        -H "Authorization: Bearer $SARDEENZ_API_TOKEN" \
        | jq '{mode: .settings.mode, breaker, pressured: .pressuredDevices,
               recent: [.recommendations[:5][] | {status, modelName, target, initiatedBy, failureReason}]}'

  Apply and dismiss (`POST /api/v1/rebalancing/recommendations/<id>/apply` → `202`, `…/dismiss` →
  `200`) are leader-gated: a forward that lands on the follower answers `503 NOT_LEADER` — address the
  leader pod as in [The remedy](#the-remedy).

### When Postgres is unreachable

The mode cannot be read, so the balancer is **frozen**: it proposes, starts and expires nothing, and
keeps its episodes, proposals, dismissals and debounce counts; moves already running still settle.
`GET` and `PUT` on the rebalancing routes answer `503 DATABASE_ERROR`, the mode gauge reads `off`,
and every tick counts an error for the step `refreshRebalanceMode`
(`SardeenzControlPlaneReconciliationErrors`). When Postgres is back the next tick resumes with the
stored mode. Side effects of the freeze: the pressured-devices gauge keeps its last value, a breaker
window that elapses during the outage is still announced as "resumed", a device that was one tick
short of the debounce can open its episode on its first pressured tick afterwards, and an
administrator can still apply a standing proposal (the move path re-validates it).

### Known behaviours

- A refused automatic start (for example the target no longer fits) is retried every tick: each
  attempt logs one `system:rebalancer` audit line with the refusal and an
  `Automatic move refused; retrying next tick` line, until the decision changes.
- In `advisory`, when the best decision for a device changes between ticks (the emptiest target
  changes, or a candidate becomes busy or enters a cooldown), the standing proposal expires and a new
  one is proposed, each with its own notification.
- In `automatic` while starts are paused (breaker open, or another move running), a new record raises
  the "Rebalancing recommendation" notification and later "Automatic move started".
- A dismissed record turns `EXPIRED` when its episode closes or the mode goes `off`: the history then
  shows it as expired, and both `dismissed` and `expired` were counted for it.
- For up to one tick after switching to `off`, a standing proposal can still be applied.

### Known limits

From ADR-045's Consequences, verbatim:

- **A move is a preventive tool, not an emergency one.** It needs the model's full
  `requiredMemory` free on the target while the source still runs, and relief arrives only after a
  cold start. The move threshold is therefore deliberately lower than any stop threshold.
- **Physical pressure with no possible move has no automatic last resort.** ADR-029's stop only
  watches the pool ratio. Accepted for this decision; an NVML-driven last resort would be a new
  destructive behaviour and needs its own ADR.
- **Workers without NVML are invisible to the balancer** in production. The `source` marker makes
  that explicit instead of letting a ledger-simulated figure pass as a measurement.
```

(The `(bash block)` markers above stand for fenced ` ```bash ` blocks at column 0 / list
indentation — the blueprint indents them only to nest inside this outer fence.) Exemplars for tone and
curl shape: "## Memory pool pressure" (l.590-631) and "### The remedy" (l.353-410). After writing,
`npx prettier --write docs/usage/operations.md` (aligns tables, normalises the pre-existing `*proven*`).

Heading slugs used as anchors: `automatic-rebalancing` (alerts + verifier), `upgrading-to-automatic-rebalancing-m29`
(verify by `node -e` with the verifier's `headingSlug` rule — lowercase, drop `[^a-z0-9\s-]`, spaces→`-`;
"(M29)" → `m29`). Do not reuse an existing heading text (e.g. no bare "### Variables").

### 1.9 `docs/usage/api-reference.md` (modify)

Insert a new section before `## Proxy request limits`:

```markdown
## Rebalancing routes and fields

Automatic GPU rebalancing ([ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md))
adds four `control-plane.yaml` routes, all on the shared `SARDEENZ_API_TOKEN`; the operator view is in
[`operations.md`](operations.md#automatic-rebalancing).

| Route                                                                           | Leader-gated | Success                         | Notable errors                                                                                                                                          |
| ------------------------------------------------------------------------------- | ------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/rebalancing`                                                       | no           | `200` `RebalancingStatus`       | `503 DATABASE_ERROR` (settings store unreachable)                                                                                                       |
| `PUT /api/v1/rebalancing/mode` (`{"mode": "off" \| "advisory" \| "automatic"}`) | no           | `200` `RebalancingSettings`     | `400 INVALID_REQUEST`; `503 DATABASE_ERROR` (nothing stored)                                                                                            |
| `POST /api/v1/rebalancing/recommendations/{recommendationId}/apply`             | yes          | `202` `RebalanceRecommendation` | `409` (`recommendation-not-proposed` or a move refusal), `404`, `400`, `503 NOT_LEADER`/`PLACEMENT_FAILED`; `500` after the move started (do not retry) |
| `POST /api/v1/rebalancing/recommendations/{recommendationId}/dismiss`           | yes          | `200` `RebalanceRecommendation` | `409 recommendation-not-proposed`, `404`, `503 NOT_LEADER`                                                                                              |

The mode write and the two actions are audited (`setRebalancingMode`,
`applyRebalanceRecommendation`, `dismissRebalanceRecommendation`); state changes are announced as the
`REBALANCE_STATE_CHANGED` cluster event. Each model configuration carries `allowAutoMove` (boolean,
default `true`): accepted on `POST /api/v1/models`, optional on `PUT /api/v1/models/{modelName}`
(absent keeps the stored value), returned on model detail, and carried in model export/import
documents (omitted when `true`). `GET /api/v1/cluster/memory` reports `memorySource` per worker
(`nvml`, `simulated`, or absent for unknown); only `nvml` figures can trigger a move.
```

(Escape the pipes inside the table cell as `\|`, or move the body example into the prose; let
`npx prettier --write docs/usage/api-reference.md` format the table — file passes today.)

### 1.10 `docs/architecture/overview.md` (modify; then `npx prettier --write` it)

- l.116 (device memory budget bullet): replace the final clause "and the shared-pool pressure evaluator
  (a reconciliation step that stops victims … off by default)." with "the shared-pool pressure evaluator
  (a reconciliation step that stops victims from the pressured device's co-location group when the pool
  stays near-full, off by default) and, since M29, the rebalancing pressure detector, which reads the
  NVML device ratio and, where reported, the pool ratio — only on shared devices with fresh,
  NVML-sourced reports ([ADR-045](adrs/adr-045-pressure-driven-automatic-moves.md))."
- l.118 (Eviction bullet): append "Automatic rebalancing (below) is not eviction: it never stops or
  sleeps a model."
- New bullet directly after **Workload placement** (l.120):
  `- **Automatic rebalancing (ADR-045, M29).** A leader-only reconciliation step that relieves memory
pressure on a shared device by initiating the same move transaction an operator uses — one model,
chosen as the smallest sufficient candidate whose configuration allows automatic moves, to a target
the placement pipeline picks (emptiest device first, within the release target). Its mode is a
runtime setting (`off`by default,`advisory`records recommendations for an administrator,`automatic` executes them), stored in Postgres; episodes and recommendation records live in one
leader-written Redis value every replica serves. It never stops, sleeps or evicts, runs before the
pool-pressure evaluator, and a failure breaker pauses automatic moves after consecutive failures —
see [`operations.md`](../usage/operations.md#automatic-rebalancing).`
- Data-architecture table (l.240, Redis row "What"): append ", rebalancing episodes and recommendations".
- l.455 paragraph: append "Since M29 a move tier sits ahead of that stop
  ([ADR-045](adrs/adr-045-pressure-driven-automatic-moves.md)): when a shared device's measured memory
  or pool ratio stays above a lower threshold, the rebalancer moves one model off it with the
  make-before-break move transaction instead of stopping anything. It is also off by default
  (`SARDEENZ_REBALANCE_DEFAULT_MODE=off`, a runtime setting), runs first in the tick, and never turns
  into a stop."

### 1.11 `docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md` (modify)

- **Status** (l.5-6): replace "Proposed (2026-12-11). Decisions taken by the project lead in the
  2026-12-10/11 design discussion; implementation is tracked in the GitHub milestone **M29: Automatic
  GPU Rebalancing**." with "Accepted (2026-12-11). Decisions taken by the project lead in the
  2026-12-10/11 design discussion. Implemented on the milestone **M29: Automatic GPU Rebalancing** by
  [#415](…/issues/415) (contracts), [#416](…/issues/416) (move-initiation seam), [#417](…/issues/417)
  (settings store and mode API), [#418](…/issues/418) (`allowAutoMove`), [#419](…/issues/419)
  (memory-report source), [#420](…/issues/420) (pressure detector and policy), [#421](…/issues/421)
  (rebalancer, ledger, apply/dismiss, breaker), [#422](…/issues/422) (dashboard page) and
  [#423](…/issues/423) (deployment, alerts, documentation); verified by [#424](…/issues/424). Details
  the implementation settled are folded into Decisions 1, 3, 4, 5, 6 and 7." (full URLs
  `https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/<n>`, exemplar ADR-029 Status l.5-7).
  Keep the rest of the paragraph ("Extends ADR-011 … ADR-027 …") unchanged. Merge hash: O-A.
- **D1** bullet "the figure is a real measurement …" (l.49-50): append after "outside an explicit dev
  opt-in": ". A worker stamps `nvml` only when its device fleet was itself NVML-detected and every
  device was NVML-sampled in that report: a configured fleet is never `nvml`, a failed or partial read
  makes the whole report `simulated`, and a report without the marker (an older worker) is unknown and
  treated as not measured," (keep list punctuation consistent).
- **D3** (l.63-65): "that are out of their post-move cooldown, and for which a target exists." →
  "that are out of their post-move cooldown (model-wide after an `APPLIED` balancer move; only toward
  the failed target device after a `FAILED` one, see Decision 6), that no open recommendation for
  another device already names, and for which a target exists."
- **D5**: "At most one balancer-initiated move is in flight cluster-wide." → "At most one
  balancer-initiated move is in flight cluster-wide: the tick starts nothing while a recommendation is
  `APPLYING` or any move operation exists, manual moves included. An administrator may still apply a
  recommendation while a balancer move runs; the move path itself refuses a second move of the same
  model."
- **D6**: "the model/target pair enters a cooldown, and a run of consecutive failures opens a breaker"
  → "the model/target-device pair enters a cooldown, and a run of consecutive failures of
  balancer-initiated moves (administrator-applied moves do not count) opens a breaker".
- **D7**: "that default is `off`, so an upgrade changes no behaviour." → "that default is `off`, so an
  upgrade moves nothing. (One boot-time effect is new: the pool-threshold cross-check of Decision 2
  runs whatever the mode, so an installation running ADR-029's stop at a threshold of 80% or lower must
  lower `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` before upgrading, or the control plane does not
  start.)"; "a dismissal suppresses new proposals for that device until its episode closes." → append
  "(an escalation from the pool signal to device memory keeps the episode, and so the dismissal)";
  after "Recommendation records live in a shared, leader-written store that every replica serves."
  append: "Switching to `off` expires open proposals and dismissals and closes the episodes in one
  write; nothing is written while the mode stays `off`. While the settings store cannot be read, the
  mode API answers `503` and the balancer is frozen: it proposes, starts and expires nothing, keeps its
  episodes, dismissals and debounce state, and only settles moves already running."
- README index: see §1.14.

### 1.12 `docs/architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md` (modify)

- Status paragraph (ends l.16 "…what #276's fail-closed capability guard delivers."): append
  " Amended by [ADR-045](adr-045-pressure-driven-automatic-moves.md): a move tier now runs ahead of the
  pool-pressure stop; the decisions below are unchanged."
- Decision 5 (l.91-95), after "…an upgrade changes no behavior until an operator enables it.": append
  " Since [ADR-045](adr-045-pressure-driven-automatic-moves.md) a move tier (automatic rebalancing, also
  off by default) runs before this stop in the leader tick and, while both are enabled, must trigger at
  a lower pool threshold, so a move gets the first chance; this stop's trigger and drain-free posture
  are unchanged."
- Nothing else (do not change its decisions).

### 1.13 `docs/architecture/adrs/adr-019-logical-model-vs-instance-split.md` (modify)

- Status paragraph (ends l.9 "…not a running-instance record."): append " Extended by
  [ADR-045](adr-045-pressure-driven-automatic-moves.md): the control plane may itself initiate this
  ADR's move transaction to relieve memory pressure on a shared device."
- Non-goals (M7) l.174: "- Automatic move balancing, cancellation, …" → "- Automatic move balancing
  (since added by [ADR-045](adr-045-pressure-driven-automatic-moves.md)), cancellation, …".

### 1.14 `docs/architecture/adrs/README.md` (modify)

- l.21: `… — Logical Model vs. Instance Split _(refines ADR-014; extended by ADR-045)_`
- l.31: `… — Co-location Keeps Sleep's Hold, and Pressure Evicts by Stopping _(extends ADR-011/ADR-014; amends ADR-011; amended by ADR-045)_`
- l.47: `… — Memory Pressure on a Shared GPU … Runtime Setting _(extends ADR-011/ADR-019; amends ADR-029)_` (drop `proposed;`).

### 1.15 `control-plane/AGENTS.md` (modify; passes Prettier today → `npx prettier --write` after)

- Intro l.3-5: "…runner catalog import, automatic GPU rebalancing, and the routing map …"; "State is
  Postgres (models, instances, runtime settings) + Redis/Valkey (routing map, worker reports, pub/sub,
  claims, rebalancing ledger)."
- Key ADRs list: append `[045 automatic moves](../docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md)`.
- Layout table: `src/routes/` gains `rebalancing`; `src/services/` gains `move-initiation`,
  `settings-repository`, `rebalancing-settings`, `rebalance-policy`, `rebalancing-ledger`, `rebalancer`.
- New invariant bullet after "Ledger-row deletion is evidence-gated":

```markdown
- **Automatic rebalancing (ADR-045):** the rebalancer only ever _starts moves_ through
  `MoveInitiationService.start` — it never stops, sleeps or evicts a model, and never touches the
  ADR-029 pool-pressure stop, which runs after it in the tick. Who shares a device is `coLocationGroup`
  and where a model fits is `PlacementPipeline`; they are the only derivations — never re-derive
  either inside the balancer. Telemetry counts only when `isMeasured(budget) && !budget.stale`. The
  mode is read from the settings store on every tick, never cached across ticks or a leadership
  change, and fails safe: a failed read freezes the balancer (settle in-flight moves only; propose,
  start and expire nothing) and the mode API answers 503; only an explicitly stored `off` expires
  records. The ledger (`{prefix}:rebalancing:state`) has one writer — the leader, through
  `RebalancingLedger.mutate` (in-process lock plus a `rev` compare-and-set); apply/dismiss are
  leader-gated first, GET serves any replica, and cooldowns and the breaker are derived from the
  records, never stored.
```

### 1.16 `dashboard/AGENTS.md` (modify; passes Prettier today → `--write` after)

`src/pages/` row → "One folder per route: `Models`, `Workers`, `ClusterOverview`, `Catalog`,
`Weights`, `Rebalancing`, `Metrics`, `Playground`, `Login`" (O-E: `GpuMemory` is not a folder; `/gpu-memory`
is a redirect, see dashboard.md route table).

### 1.17 `docs/architecture/components/dashboard.md` (modify; `--write` allowed, its only baseline diff is one env-table row)

- Route structure table: after `/weights` add `| /rebalancing | RebalancingPage | Automatic GPU rebalancing (ADR-045): mode switch, devices under pressure, recommendations with apply/dismiss (writes need admin) |`.
- Fallback coverage: add `| GET /api/rebalancing | None | Rebalancing status unavailable (no Redis fallback) |` and `| PUT/POST /api/rebalancing/* | None | Mode change, apply and dismiss fail |`.
- Namespaces table: add `weights` (Weights page) and `rebalancing` (Rebalancing page) rows.

### 1.18 `docs/development/i18n.md` (modify; **after** rebasing onto `milestone-M29` with #422 — O-G)

#422 adds the `rebalancing` row and re-widths the table. Add, after `catalog`:
`| \`weights\` | \`weights.json\` | Weights page — placement directory, provenance, placement jobs |`then`npx prettier --write docs/development/i18n.md`. (Check `dashboard/src/locales/en/weights.json` top-level keys
for the description wording.)

### 1.19 `docs/usage/deployment-security.md` (modify) — O-E

l.202-203: "`params` is built from a per-action allowlist (`force`; `targetWorkerId` +
`targetDeviceIndices`; `runnerType` + `requiredMemory`)" → "(`force`; `targetWorkerId` +
`targetDeviceIndices`; `runnerType` + `requiredMemory`; the rebalancing `mode`)". No flow-table row
(no new flow). Verify the `deployModel` params claim against `audit-log.ts` `buildParams` before editing
(only add `mode`; do not rewrite the rest).

### 1.20 `packages/contracts/specs/control-plane.yaml` (modify — wording only, O-J / #421 r2 N4)

Apply route `500` (l.1764-1769) description →

```yaml
description: |
  The shared rebalancing ledger could not be read or written; a corrupt active source
  endpoint; or the move started but the record could not be updated afterwards
  (`code: INTERNAL_ERROR`, `details.replacementInstanceId`): the move is running, so do
  not retry.
```

Then codegen (`npm run codegen -w @sardeenz/types`) — `packages/types/src/generated/control-plane.ts`
changes only in that JSDoc line. `proxy-control-plane.yaml` untouched → no Rust mirror change
(`proxy/src` mirrors none of these types).

### 1.21 `packages/contracts/.redocly.lint-ignore.yaml` (modify — #415 L1)

Delete the duplicated header block l.14-17 (the `#` separator line plus the three
`# RebalanceStateChangedData — documents the … no schema property can $ref it.` lines). Keep the copy
at l.52-54 next to its `control-plane.yaml` entry.

### 1.22 `runners/dev-worker/src/registration.ts` and `src/__tests__/response-types.ts` (comments only — #419 acceptance)

- registration.ts l.241-242: "`source` states which of the two paths produced the report (`nvml` only
  when every advertised device was NVML-sampled; see ADR-045 Decision 1)." → "`source` states which of
  the two paths produced the report (`nvml` only when the advertised fleet itself was NVML-detected and
  every advertised device was NVML-sampled in this report — a configured fleet is always `simulated`;
  see ADR-045 Decision 1)."
- registration.ts l.252-255 first sentence: "`nvml` only when THIS report's figures all came from an
  NVML sample" → "`nvml` only when the advertised fleet was NVML-detected (`fleetMeasured`; a configured
  fleet never is) and THIS report's figures all came from an NVML sample".
- response-types.ts l.66: `/** Report-level provenance (#419): \`nvml\` only when the fleet was
  NVML-detected and every device was NVML-sampled. */`

### 1.23 Root `AGENTS.md` (CLAUDE.md is a symlink — edit `AGENTS.md` only)

Project Status paragraph: after "…(cluster-only SCC evaluation) stay open." insert:
"M29 "Automatic GPU Rebalancing" is implemented on `milestone-M29` (#415–#423, verified by #424) with
[ADR-045](docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md) accepted: a leader-only
rebalancer relieves measured memory pressure on a shared GPU by moving one model with the existing move
transaction — a runtime mode `off`/`advisory`/`automatic` (default `off`), never a stop or eviction
([operator guide](docs/usage/operations.md#automatic-rebalancing))." Also change `*proven*` → `_proven_`
in the M28 sentence (removes the file's only Prettier diff). Do not touch the rest. (Wrap-up replaces
"implemented on" with the merge facts — O-A.)

### 1.24 `docs/project/status.md` (modify; hand-edit, no `--write`; baseline 98 diff lines may grow only by the one new table row)

- l.4 "Last update: 2026-12-08 (**M28 — Backlog** was merged …" → "Last update: 2026-12-11
  (**M29 — Automatic GPU Rebalancing** is implemented on `milestone-M29` with
  [ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md) accepted — see the M29
  section below. Before it, **M28 — Backlog** was merged …" (rest unchanged).
- Milestones table: add after M28, same unpadded style as the M28 row:
  `| M29       | Automatic GPU Rebalancing (implemented on \`milestone-M29\`; ADR-045 accepted) — runtime rebalancing mode off/advisory/automatic (#417), per-model \`allowAutoMove\` (#418), measured-only memory source (#419), pressure detector and pressure-relief policy (#420), rebalancer with ledger, apply/dismiss, cooldowns and breaker (#421), Rebalancing page (#422), manifests, two alerts and docs (#423), verification (#424) |`
- New section `## M29 — Automatic GPU Rebalancing (implemented on \`milestone-M29\`)`placed **before**`## M28 — Backlog` (exemplar: the M28 section l.621-691): one intro paragraph (scope, ADR-045,
  lead decisions 1–14 and orchestrator decisions O1–O29 recorded in the hand-off and PR), one bullet per
  issue #415–#424 (one or two lines each, facts from §0), then "**Not provable here (owner-run):**"
  #424 part 3 (GPU cluster gate: physical trigger, pool-vs-NVML ordering — the ADR-029 measurement —
  predictive mix, no-target, threshold tuning), a real two-replica leader handoff mid-move. Leave a
  one-line "Verification on the integrated tree: recorded at milestone merge." for the orchestrator.
- Open follow-ups: new block "From M29 (implemented on `milestone-M29`):" before "From M28", bullets:
  **O27 awaits lead review** (a failed settings read freezes the balancer instead of acting as `off`);
  #426 (FST_ERR_CTP → 500) and #427 (weights-extract flake) filed in Backlog; accepted rebalancer LOWs
  (DISMISSED→EXPIRED double count, apply in `off` for ≤1 tick, refused start retried each tick, advisory
  churn, N1 cached no-target, N2 frozen breaker announcement and stale pressured gauge, N3 debounce kept
  through an outage, two error lines per tick during an outage, stale comments in
  `reconciliation.ts:360-366` and `config.ts:595`) — candidate follow-up issue; ModelDetail RTL test for
  both `allowAutoMove` branches and an e2e mock echoing `false`; the audit log does not record boolean
  flag changes (pre-existing); #424 part 3 owner-run.
- Notable changes: new top entry "M29 — Automatic GPU Rebalancing (2026-12-11, implemented on
  `milestone-M29`):" with three bullets (feature + modes; operator surface: page, API, metrics, two
  alerts; upgrade note: pool-threshold cross-check and worker `source`).

### Files NOT changed (non-goals, §5) are listed below.

---

## 2. Exemplar anchors

| New thing                                  | Copy the shape of                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------- |
| Manifest env block                         | `deployment/control-plane/deployment.yaml:83-99` (`SARDEENZ_POOL_PRESSURE_*`) |
| Gauge alert w/ leader gate                 | `deployment/monitoring/prometheusrule.yaml:293-308` (`RecoveryStalled`)       |
| Counter `increase` alert                   | `prometheusrule.yaml:309-323` (`InstanceLedgerGuardRefused`)                  |
| Dev-only env block                         | `.env.example:95-97` (`SARDEENZ_ALLOW_UNAUTHENTICATED_API`)                   |
| Setup blockquote                           | `docs/development/setup.md:72-83` ("Tokens fail closed")                      |
| Ops section with variable table + evidence | `docs/usage/operations.md:590-631` ("Memory pool pressure")                   |
| Ops curl through port-forward + TLS        | `docs/usage/operations.md:359-410` ("The remedy")                             |
| Ops log query over both replicas           | `docs/usage/operations.md:680-693` ("Following a request id")                 |
| ADR Accepted status with issues            | `adr-029-…md:5-9`, `adr-043-…md:5-9`                                          |
| status.md milestone section                | `docs/project/status.md:621-691` (M28)                                        |

---

## 3. Contracts and principles

- **ADR-005:** the only spec edit is a response description; regenerate types (`npm run codegen -w
@sardeenz/types`); CI's codegen-drift step (`ci.yml:134-137`) requires the regenerated file committed.
  No schema/enum/path change; no Rust mirror (proxy mirrors only `proxy-control-plane.yaml`).
- **M15 security posture:** `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` and
  `SARDEENZ_ALLOW_UNAUTHENTICATED_API` never appear anywhere under `deployment/**` (not even in a
  comment). No new network flow, token, Secret, RBAC or NetworkPolicy — `docs/usage/deployment-security.md`
  flow table gets no row; say so in the PR.
- **ADR-037:** documentation must say `GET`/`PUT mode` are served by any replica and apply/dismiss are
  leader-gated (503 NOT_LEADER, safe to retry).
- **Measured-only VRAM (#163):** docs describe triggers as NVML-measured; `requiredMemory` is never
  described as a reserved figure (it appears only as "full `requiredMemory` free on the target", ADR text).
- **ADR-045 vs issue:** where the issue text and ADR/decisions differ, the docs follow the ADR +
  decisions.md (decision 3 per-pair failure cooldown; decision 9; decision 12-14; O1-O3; O27-O29).
- **Configurable values** documented with code-verified defaults and bounds (table §0).

---

## 4. Test / validation plan

No vitest cases are added (no behaviour change). Validation:

1. `node tests/deployment/verify-prometheus-rules.mjs --out <scratch>/rules.yaml` → `verified 26 alerts, 22 metrics`
   (metric names resolve, leader gate, anchor exists on operations.md).
2. `node tests/deployment/verify-prometheus-rules.cases.mjs` → green (expected-string updated).
3. `promtool check rules <scratch>/rules.yaml` (pinned 3.6.0, checksum from `ci.yml:226`) → SUCCESS, 26 rules.
4. `kustomize build` for `deployment/`, `deployment/control-plane`, `deployment/monitoring` → exit 0;
   rendered env shows `SARDEENZ_REBALANCE_DEFAULT_MODE` with `value: "off"` (string).
5. Acceptance greps (§6.7): dev-only vars absent from `deployment/**`; every documented
   `SARDEENZ_REBALANCE_*` name and `sardeenz_control_plane_rebalance_*` metric exists in code.
6. `make lint-specs` (Redocly) → valid; codegen drift → only the JSDoc line.
7. `make lint`, `make typecheck` green (generated types + dev-worker comments).
8. Prettier: `--check` green on every file that passed before; baselines held for setup.md (2),
   status.md (≤99), dashboard.md (≤2); AGENTS.md now 0.
9. Optional but recommended: `mkdocs build --strict` in a venv — compare against a pre-edit baseline run.

---

## 5. Non-goals (must NOT change)

- Any `control-plane/src/**`, `dashboard/**` (except `dashboard/AGENTS.md`), `proxy/**`,
  `runners/**` code (only the three comments in §1.22), migrations, tests other than the two
  `tests/deployment/verify-prometheus-rules*.mjs` constants/strings.
- `deployment/**` beyond the control-plane env block and the two alerts: no NetworkPolicy, RBAC,
  Secret, ServiceMonitor, worker or dashboard manifest edits. **Never** add
  `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` or `SARDEENZ_ALLOW_UNAUTHENTICATED_API` to `deployment/**`.
- `CHANGELOG.md` (orchestrator consolidates the `### Added` entry at wrap-up).
- `docs/project/m29-handoff/**` (temporary hand-off state).
- #424's documents (`docs/project/m29-rebalancing-gate.md`, `…-run.md`) — do not create or link them.
- ADR-029's decisions, thresholds and posture; ADR-011; ADR-019's decisions.
- `deployment/control-plane/README.md` env table (does not list the pool-pressure knobs either).
- Do not `prettier --write` `docs/development/setup.md` or `docs/project/status.md` (pre-existing
  whole-file diffs; setup.md's would alter a blockquote).

---

## 6. Self-check list (run from the worktree; heavy commands under the CPU lock)

Prefix for heavy commands: `mkdir -p /workspace/logs && flock -w 1800 /workspace/logs/cpu.lock nice -n 15 <cmd>`.
Tool scratch: `T=/tmp/claude-0/s/150878307713/scratchpad/m29/tools423; mkdir -p "$T"`.

0. **Baseline before editing** (record outputs): `node tests/deployment/verify-prometheus-rules.mjs --out "$T/rules-before.yaml"`
   (24/19); prettier baseline counts (`for f in docs/development/setup.md docs/project/status.md AGENTS.md docs/architecture/components/dashboard.md; do echo "$f $(npx prettier "$f" | diff - "$f" | grep -c '^[<>]')"; done` → 2/98/2/2).
1. **Rule gate** (AC: PrometheusRule lints; metrics exist):
   `node tests/deployment/verify-prometheus-rules.mjs --out "$T/rules.yaml"` → `verified 26 alerts, 22 metrics`;
   `node tests/deployment/verify-prometheus-rules.cases.mjs` → green.
2. **promtool** (AC: PromQL valid):
   ```bash
   curl -sSfL -o "$T/prom.tgz" https://github.com/prometheus/prometheus/releases/download/v3.6.0/prometheus-3.6.0.linux-amd64.tar.gz
   echo "2002ef4a55a64161affccd2786c7081d4e3b3a8d08786a98b3bb110971414916  $T/prom.tgz" | sha256sum -c -
   tar -xzf "$T/prom.tgz" -C "$T" --strip-components=1 prometheus-3.6.0.linux-amd64/promtool
   "$T/promtool" check rules "$T/rules.yaml"
   ```
3. **kustomize** (AC: manifests build):
   ```bash
   V=v5.4.3; B="https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2F$V"
   curl -sSfL -o "$T/kustomize_${V}_linux_amd64.tar.gz" "$B/kustomize_${V}_linux_amd64.tar.gz"
   curl -sSfL -o "$T/checksums.txt" "$B/checksums.txt"
   (cd "$T" && sha256sum -c --ignore-missing checksums.txt) && tar -xzf "$T/kustomize_${V}_linux_amd64.tar.gz" -C "$T"
   for k in deployment deployment/control-plane deployment/monitoring; do "$T/kustomize" build "$k" > "$T/$(echo $k | tr / _).yaml" || echo "FAIL $k"; done
   grep -A1 'SARDEENZ_REBALANCE_DEFAULT_MODE' "$T/deployment_control-plane.yaml"   # value: "off"
   grep -c 'SARDEENZ_REBALANCE_' "$T/deployment_control-plane.yaml"               # 11
   ```
   If the download is refused, fall back to `node -e` parsing each manifest with the repo's `yaml`
   package and say so in the report.
4. **Spec + codegen** (AC: contract unchanged in shape):
   `make lint-specs` (under lock); `npm run codegen -w @sardeenz/types` (under lock);
   `git diff --stat packages/types/src/generated/` → only `control-plane.ts`, one JSDoc line.
5. **Lint + typecheck** (AC: `make lint` green): under lock `make lint`, `make typecheck`,
   `npm run typecheck -w @sardeenz/dev-worker`.
6. **Prettier** (AC: markdown/prettier): `npx prettier --check deployment/control-plane/deployment.yaml deployment/monitoring/prometheusrule.yaml deployment/README.md tests/deployment/verify-prometheus-rules.mjs tests/deployment/verify-prometheus-rules.cases.mjs docs/usage/operations.md docs/usage/api-reference.md docs/architecture/overview.md docs/architecture/adrs/README.md docs/architecture/adrs/adr-019-logical-model-vs-instance-split.md docs/architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md control-plane/AGENTS.md dashboard/AGENTS.md AGENTS.md docs/development/i18n.md docs/usage/deployment-security.md docs/architecture/components/dashboard.md packages/contracts/.redocly.lint-ignore.yaml runners/dev-worker/src/registration.ts runners/dev-worker/src/__tests__/response-types.ts` → all pass;
   baseline loop from step 0 → setup.md 2, status.md ≤ 99. `git diff --check` clean.
7. **Acceptance greps** (AC: dev var absent; names match code):
   ```bash
   grep -rn 'SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY\|SARDEENZ_ALLOW_UNAUTHENTICATED_API' deployment/ ; echo "exit=$? (must be 1)"
   grep -ohE 'SARDEENZ_REBALANCE_[A-Z_]+' control-plane/src/config.ts | sort -u > "$T/cfg.txt"
   grep -rohE 'SARDEENZ_REBALANCE_[A-Z_]+' deployment .env.example docs/usage docs/development docs/architecture AGENTS.md control-plane/AGENTS.md | sort -u > "$T/doc.txt"
   comm -13 "$T/cfg.txt" "$T/doc.txt"     # must print nothing (no invented names)
   comm -23 "$T/cfg.txt" "$T/doc.txt"     # must print nothing (all twelve documented)
   grep -ohE "sardeenz_control_plane_rebalance_[a-z_]+" control-plane/src/health/metrics.ts | sort -u > "$T/m-code.txt"
   grep -rohE 'sardeenz_control_plane_rebalance_[a-z_]+' docs deployment --include=*.md --include=*.yaml | sort -u > "$T/m-doc.txt"
   comm -13 "$T/m-code.txt" "$T/m-doc.txt" # must print nothing
   grep -rn '/api/v1/rebalancing' docs/usage | grep -v 'rebalancing\(/mode\|/recommendations/\)\?' ; true  # eyeball: only the four routes
   ```
   Then eyeball the ops variable table defaults against §0 (each default/bound once).
8. **ADR acceptance** (AC): `grep -n '^Accepted' docs/architecture/adrs/adr-045-*.md`;
   `grep -n 'ADR-045' docs/architecture/adrs/adr-029-*.md docs/architecture/adrs/adr-019-*.md docs/architecture/adrs/README.md`
   (029 Status + D5, 019 Status + non-goal, three README lines; no `proposed` on line 47).
9. **Anchors:** `node -e "const s=h=>h.trim().toLowerCase().replace(/[^a-z0-9\s-]/g,'').replace(/\s+/g,'-');console.log(s('Automatic rebalancing'),s('Upgrading to automatic rebalancing (M29)'))"`
   → `automatic-rebalancing upgrading-to-automatic-rebalancing-m29`; every in-page link
   (`#the-remedy`, `#following-a-request-id`, `#memory-pool-pressure`, `#automatic-rebalancing`,
   `#upgrading-to-automatic-rebalancing-m29`) resolves to a heading.
10. **Optional mkdocs** (links): `python3 -m venv "$T/venv" && "$T/venv/bin/pip" install -q -r requirements-docs.txt && NO_MKDOCS_2_WARNING=1 "$T/venv/bin/mkdocs" build --strict -d "$T/site"` — run once before editing too; report only new warnings.
11. **Rebase step (O-G):** after #422 lands on `milestone-M29`: `git rebase milestone-M29`, then do
    §1.18, re-run steps 6 and 1 (#422 touches `i18n.md` and `accessibility-audit.md` only among docs).

No `make test` / `make test-integration` run is needed (no behaviour change); if the orchestrator
wants a smoke, `npm run test -w @sardeenz/dev-worker` under the lock covers the comment-only files.

---

## 7. PR text items for #423 (orchestrator)

- No new network flow, token, Secret or RBAC: the M15 flow table needs no row (grep evidence of the
  absent dev-only vars).
- ADR-045 corrections (each): D1 source-marker rule (#419: configured fleet never `nvml`, partial read
  → `simulated`, absent = unknown); D3 cooldown scope + cross-episode exclusion; D5 one-at-a-time
  includes any move operation and admin apply during a balancer move (decision 9, O29); D6 per
  target-device failure cooldown and breaker counts only balancer moves (decision 3); D7 upgrade
  qualification (pool-pressure ≤80 installs fail to boot), dismissal survives escalation (O2), `off`
  write semantics (decision 5), frozen on store failure (**O27 — flagged for lead review**).
- O-A … O-J from the top of this blueprint.
- Carried PR-text items from followups.md: generated `ModelDeploymentRequest.allowAutoMove` is required
  in TS though optional on the wire; policy single-value enum vs the issue's "const";
  `identical-source-placement` is 400 not 409 on apply; #417 issue-vs-code difference (settings table
  pre-existed in 001; 010 adds `updated_by`); `system:*` Kubernetes usernames forwarded by the BFF are
  logged as `service`; e2e cannot cover the read-only role (AUTH_MODE=none; covered by BFF + component
  tests); apply calls `start()` without an actor (human recorded by the request's audit line and
  `initiatedBy`); a stale PROPOSED can be applied during a Postgres outage; O29 pauses automatic
  starts while any MoveOperation exists.
- Pre-existing Prettier emphasis normalised in `operations.md`, `overview.md`, root `AGENTS.md`;
  `dashboard/AGENTS.md` page list corrected (`GpuMemory` removed, `Weights` added).
