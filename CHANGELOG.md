# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **The Cannery, a browser game that explains Sardeenz (`game/`).** A third-person 3D game set in
  the cannery of the "Every Gigabyte" film: a GPU is a tray of brine, models are sardines, and the
  player fits an engine, drives the crane and serves orders by hand. It is an experiment that
  simulates Sardeenz and talks to no cluster; it ships no platform code and changes no component.
  Plain ES modules with no build step, a headless playthrough test
  (`node game/tests/playthrough.mjs`) and its design in `game/docs/DESIGN.md`. Shift 1, "First
  fish", and Shift 2, "The full tray", are playable; the plan for Shifts 3 to 6 is in the design
  document, and `game/docs/ENGINE.md` is the guide to writing one.

## [0.3.0] - 2026-12-22

### Added

#### Runner engine lines and GPU-less simulation (M34)

- **GPU-less simulation via llm-d-inference-sim (#413).** New `SARDEENZ_WORKER_MODE=sim` runs the Sardeenz contract stub on the management port and spawns `llm-d-inference-sim` (v0.9.0) on the engine port for realistic OpenAI inference without GPUs or weights. Supports variable-length responses, completions/embeddings, configurable TTFT/inter-token latency, and failure injection. `stub` remains the default.

- **vLLM 0.31.0 rhaiv.7 runner image (#475).** New versioned runner line under `containers/runners/vllm/0.31.0/` templated from 0.26.0. Pins `quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7` with kvcached autopatch (no `VLLM_USE_V2_MODEL_RUNNER` pin — 0.31 uses V2 natively, unlike 0.24/0.26).

- **Measured memory hint per weights location (#449).** The platform now persists each model's NVML-measured device footprint keyed by normalized weights path (runner-scope attribution only) and surfaces it as a hint under the Required Memory field when deploying or editing a model on known weights, plus on the Model Detail page (declared vs measured). Sampling runs on the leader reconciliation tick after the holds projection; the lookup endpoint is read-only on any replica and the dashboard hint never auto-fills the field.

- **A parked streaming request now says it is waking the model (#465, ADR-049).** A chat completion
  sent with `"stream": true` to a sleeping or starting model is answered immediately with
  `200 text/event-stream` instead of waiting silently and failing with a `503`: the stream opens
  with `: sardeenz:waking <model>`, repeats `: sardeenz:keepalive` every
  `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (default 5 s, `0` turns the callback off and restores the
  old silent park), and then either carries the runner's tokens through to `data: [DONE]` or — when the failure
  happens at or before the proxy accepts the runner's response — closes with `: sardeenz:error <code>`
  (`model_unavailable`, `parking_timeout`, `upstream_error`, …); a compressed runner body or a
  non-`text/event-stream` answer that would have to be decoded is refused the same way, and not only
  the first `Content-Encoding` field is checked — though the forward first asks the runner for an
  identity encoding (`Accept-Encoding: identity` instead of the caller's, which browsers and
  `undici` set to `gzip, deflate` by default), so a runner that negotiates answers plain SSE
  instead of being refused. An ordinary request still forwards the caller's `Accept-Encoding`
  unchanged. Once that response is accepted its body is passed
  through as-is, so a failure or EOF — even before any `data:` frame — truncates the stream without a
  comment, and a client must treat a close without `data: [DONE]` as a failed turn, which the reader does. The committed stream holds only
  the buffered-body budget until the request is handed off (an ordinary request dropped it at handler
  return; the callback releases it at the forward transition), not for the response's lifetime. Every
  outcome after the commit is a stream event, never a second status code. Comments are
  invisible to a standard SSE client, so nothing lands in completion content. Non-streaming
  requests keep today's `503` exactly. New counter `sardeenz_proxy_parked_callback_total{result}`
  counts parked streams by outcome, and the Playground shows "waking the model…" under the reply
  bubble until the first token. The dashboard's reader now treats a stream that closes without
  `data: [DONE]` as a failed turn instead of a finished reply, so a proxy or network failure
  mid-stream can no longer render as a truncated answer. Where to look: [Operator runbook](docs/usage/operations.md#proxy-saturation-and-parking-rejections).
- **Runner output after startup: in the worker pod log and as a live view in the dashboard
  (#437).** The worker now mirrors every runner's stdout/stderr, startup and runtime, to its own
  stdout as `[runner <runnerId> <modelName> <stdout|stderr>] <line>`, so engine errors, tracebacks
  and out-of-memory messages after startup show up in `oc logs` on the worker pod instead of being
  dropped. Chunks are re-assembled into whole lines per stream, the control-endpoint poll lines and
  the shim's engine `/metrics` scrape lines are filtered, and `SARDEENZ_RUNNER_LOGS_TO_STDOUT=false`
  turns the mirror off (default `true`). On a model's detail page, a running instance (`ACTIVE`,
  `SLEEPING`, `DRAINING`) now also offers **Live logs**: a live tail of the runner's output after
  startup, replayed from a bounded per-runner buffer on the worker (last 1000 lines,
  `SARDEENZ_RUNNER_RUNTIME_LOG_LINES`; 16 KiB per line; dropped when the runner stops) and then
  followed live. Nothing is streamed unless the view is open: the worker's new
  `GET /runners/by-instance/{instanceId}/runtime-logs` is relayed by the control plane's
  `GET /api/v1/models/{modelName}/instances/{instanceId}/runtime-logs` and the BFF's
  `GET /api/models/:name/instances/:instanceId/runtime-logs` only while a browser holds it, and
  closing the view tears the chain down. Admin roles only, like the startup logs, since runtime
  output can contain prompt fragments. Contracts change additively (one new route in
  `worker-agent.yaml` and in `control-plane.yaml`); no NetworkPolicy change. Stub mode mirrors its
  simulated startup lines and, dev only, prints one access line per inference request so the live
  view has data locally. The launch-log stream ("View starting logs") is unchanged and still ends at
  startup. Where to look: [Runner logs](docs/usage/operations.md#runner-logs).

- **Documentation site: "How it works" section and in-browser films.** Five new pages under
  `docs/how-it-works/` explain the mechanisms for newcomers — the wasted corner, packing by size,
  one front door, sleep/park/swap, and a who-is-who glossary — illustrated with stills from the
  "Every Gigabyte" cannery film. Both explainer films (`docs/assets/films/`) play live in the
  browser from their drawing code, with a small player; no video files are added. A transcript page
  gives the narration for every scene of both films, with a still and a description of the scene.

- **Helm chart and installer (ADR-046).** `deployment/helm/sardeenz/` is a Helm chart that renders
  the same stack as the Kustomize bases, and `deployment/install.sh` wraps it with cluster
  preflight checks, namespace creation, rollout waiting and a login summary — a first install is
  one command. Chart defaults add what Kustomize leaves to the operator: generated Secrets
  (stable across upgrades, kept on uninstall), a generated inference API key, the dashboard Route,
  namespace-derived control-plane URLs, a worker NetworkPolicy generated from the same values as
  the worker's port environment, and PVC write protection that selects the release namespace by
  name. The Kustomize bases stay the source of truth: the new `helm` CI job
  (`make verify-helm-chart`, `tests/deployment/verify-helm-chart.mjs`) fails when the chart and
  `kustomize build deployment/` differ in any resource. `tests/deployment/test-install.sh` (part of
  `make test-deployment`) covers the installer against fake `oc`/`helm`. Not cluster-validated in
  CI: the first installer run on a cluster is owner-run. ADR-046 is proposed.
- **Installation guide.** `docs/usage/installation.md` takes a new user from prerequisites to a
  first inference request (install, log in, import a runner, place weights, deploy, call the
  model, upgrade, uninstall, troubleshooting) and is the entry point from the README and the
  published site.

- **Automatic GPU rebalancing (ADR-045, M29, #415–#424).** A leader-only rebalancer relieves
  measured memory pressure (NVML device ratio, kvcached pool ratio) on a shared GPU by moving one
  model with the existing make-before-break move transaction; it never stops, sleeps or evicts a
  model and runs before the opt-in pool-pressure stop. The mode is a runtime setting stored in
  Postgres — `off` (shipped default), `advisory` (recommendations an administrator applies or
  dismisses) or `automatic` — changed on the new Rebalancing dashboard page or
  `PUT /api/v1/rebalancing/mode`. ADR-045 is accepted. A settings-store (Postgres) outage
  freezes rebalancing: in-flight moves settle, nothing is proposed, started or expired (ADR-045
  D7). Eleven `SARDEENZ_REBALANCE_*` variables ship in the control-plane manifest with defaults (mode `off`); the dev-only
  `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` is never set in `deployment/**`. Two alerts
  (`SardeenzControlPlaneRebalanceBreakerOpen`, `SardeenzControlPlaneRebalanceNoTarget`) join the
  Prometheus rules with runbook entries. Upgrade note: the pool-threshold cross-check runs whatever
  the mode, so an installation running the pool-pressure stop at 80% or lower must lower
  `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` before upgrading; workers older than this release send
  no `source` and are not acted on until rolled. Operator guide:
  `docs/usage/operations.md#automatic-rebalancing` (#423).

  - **Contracts for automatic GPU rebalancing (M29, #415).** `control-plane.yaml` gains a
    `Rebalancing` tag with `GET /api/v1/rebalancing` (`RebalancingStatus`: settings, the
    `pressure-relief` policy's thresholds, breaker, pressured devices and recommendation history),
    `PUT /api/v1/rebalancing/mode` (`off | advisory | automatic`, not leader-gated) and the
    leader-gated `POST …/recommendations/{recommendationId}/apply` / `…/dismiss`; a model
    configuration flag `allowAutoMove` (default true, independent of `pinned`; optional on update,
    where absent keeps the stored value); the `REBALANCE_STATE_CHANGED` cluster event with a
    documented `RebalanceStateChangedData` shape; and an optional `memorySource` (`nvml | simulated`)
    on `GET /api/v1/cluster/memory` workers. `worker-agent.yaml`'s `WorkerMemoryReport` gains an
    optional `source`, and the `X-Sardeenz-Actor` description reserves the `system:` prefix. All
    additive; types are regenerated. No Rust mirror is affected.
  - **Worker memory reports state their source (M29, #419).** The worker stamps each
    `WorkerMemoryReport` with `source: nvml` only when its device fleet was itself detected by NVML
    and every device's figure in that report came from an NVML sample; otherwise (configured fleet,
    empty fleet, failed or partial NVML read) it is `simulated`, decided per report. The control plane
    parses it into `WorkerBudget.measurementSource` (absent or unrecognised → unknown, report kept),
    exposes `isMeasured()` as the single "real measurement" check the balancer uses, and
    returns `memorySource` on `GET /api/v1/cluster/memory` workers (and the BFF fallback snapshot)
    when known.
  - **Runtime settings store and the rebalancing mode API (M29, #417).** Migration `010-settings.sql`
    adds `updated_by` to the long-unused `settings` table (it already existed from `001`, so the
    migration alters rather than creates it). A generic `SettingsRepository` (get/upsert) backs
    `RebalancingSettingsService` for `rebalancing.mode`: the default comes from the new
    `SARDEENZ_REBALANCE_DEFAULT_MODE` (`off`; an invalid value fails at boot), an invalid stored row
    reads as the default with a warning, and nothing is written at boot.
    `GET /api/v1/rebalancing` returns the settings, the `pressure-relief` policy with its default
    thresholds, the breaker state and the live episodes and recommendations (#421);
    `PUT /api/v1/rebalancing/mode` is served by any replica, audited as `setRebalancingMode`, and emits
    `REBALANCE_STATE_CHANGED` (`mode-changed`) plus an info notification. Both answer
    `503 DATABASE_ERROR` when Postgres is unreachable, and the reconciliation tick then freezes
    rebalancing (#421). The `sardeenz_control_plane_rebalance_mode{mode}` gauge is refreshed every
    tick on every replica.
  - **Per-model `allowAutoMove` flag (M29, #418).** Migration `011-add-allow-auto-move.sql` adds
    `models.allow_auto_move` (default true; existing rows read true). Deploy accepts it (non-boolean →
    400), `GET /api/v1/models/{name}` returns it, a configuration update takes it optionally (absent
    keeps the stored value), export emits it only when false and import defaults it to true. The
    deploy/edit form has an **Allow Automatic Moves** switch (default on) and the model detail page
    shows it next to Pinned. Independent of `pinned`; the rebalancer never picks a model whose flag
    is false.
  - **Rebalancing policy: pressure detection and move selection (M29, #420).** New pure module
    `control-plane/src/services/rebalance-policy.ts` (ADR-045 Decisions 1–4). The rebalancer
    (#421) calls it every leader tick.
    - `PressureDetector` opens a device episode after `SARDEENZ_REBALANCE_DEBOUNCE_TICKS` consecutive
      ticks at or above the device-memory or kvcached-pool threshold. The device must be fresh,
      NVML-measured, and shared by at least two instances.
    - An episode closes at the release target, on lost telemetry, or when the device no longer has two
      tenants. An open `kv-pool` episode escalates to `device-memory` when the device crosses the memory
      threshold, keeping its start time. Duplicate ledger rows for a device are reported separately.
    - `PressureReliefPolicy` picks the smallest sufficient candidate (ties within 10% go to the least
      recently used), sized by its runner-scope measured bytes only.
    - The target goes through `PlacementPipeline` by plain byte-fit. Two new optional `PlacementOptions`
      hooks (`deviceFilter`, `deviceOrder`) are used only by the rebalancer, so other callers are
      unchanged. The emptiest device wins.
    - The target filter excludes source devices, pressured devices, and non-measured or stale workers. It
      also excludes devices whose committed bytes (used plus in-flight holds) plus the footprint would
      exceed the release target.
    - ADR-045 D1/D4 are amended to match.
    - New boot-validated variables:
      - `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT` (80)
      - `_MEMORY_RELEASE_TARGET_PERCENT` (70)
      - `_POOL_THRESHOLD_PERCENT` (80). When the pool-pressure stop is enabled, it must be below
        `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT`. An install with that stop enabled at a threshold of
        80 or less now fails to boot.
      - `_POOL_RELEASE_TARGET_PERCENT` (70)
      - `_DEBOUNCE_TICKS` (3)
      - `_MIN_ACTIVE_SECS` (300, capped at 86400)
      - the dev-only `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` (false)
  - **Rebalancer: recommendation ledger, tick step, apply/dismiss and breaker (M29, #421).** Wires the
    #420 policy into the leader's reconciliation tick (ADR-045 Decisions 5–7).
    - New services `rebalancing-ledger.ts` and `rebalancer.ts`. The ledger is one shared Redis value
      (`{prefix}:rebalancing:state`) that only the leader writes. Writes are serialised under an
      in-process lock and a Lua compare-and-set on a revision. The ledger holds the open episodes and the
      recommendation records: every non-terminal record, the 50 newest terminal ones, and the records the
      cooldowns and breaker still need.
    - `evaluateRebalancing` runs after `publishMemoryHolds` and before `evaluatePoolPressure`:
      - It settles `APPLYING` moves, using the move's finish event.
      - It expires stale proposals and proposes in `advisory` mode.
      - In `automatic` mode it starts at most one move cluster-wide, only while no move operation exists,
        under `actor: system:rebalancer`.
      - It warns once per episode when no model can be relocated.
      - It never stops, sleeps or evicts anything.
    - Mode `off` expires proposals and dismissals but still settles an in-flight move. If the settings
      store cannot be read, rebalancing freezes instead: nothing new is proposed or started, and nothing
      is expired.
    - Cooldowns and the failure breaker are derived from the records, so a new leader reconstructs them.
    - `GET /api/v1/rebalancing` is served from the ledger and config.
    - New `POST /api/v1/rebalancing/recommendations/{id}/apply` (202) and `…/dismiss` routes. The leader
      gate comes first, and the id is validated as a UUID before any Redis read. Both are audited as
      `applyRebalanceRecommendation` and `dismissRebalanceRecommendation`, with a `recommendationId`
      target.
    - A move that started but whose record could not be updated answers a non-retryable 500 naming the
      replacement instance.
    - New metrics: `sardeenz_control_plane_rebalance_pressured_devices`,
      `…_rebalance_recommendations_total{signal,outcome}` and `…_rebalance_breaker_open`.
    - New boot-validated variables: `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS` (900),
      `_FAILURE_COOLDOWN_SECS` (1800), `_BREAKER_THRESHOLD` (3) and `_BREAKER_WINDOW_SECS` (1800).
    - Contract: `RebalanceStateChangedData.recommendationId` gains `format: uuid`.
  - **Dashboard Rebalancing page (M29, #422).**
    - **BFF routes:**
      - `GET /api/rebalancing` requires `admin-readonly`.
      - `PUT /api/rebalancing/mode` and `POST /api/rebalancing/recommendations/:id/{apply,dismiss}`
        require `admin`.
      - The BFF validates the mode and the recommendation UUID and builds the upstream body itself. The
        upstream status and `details.reason` pass through, and the actor comes only from the verified
        session.
    - **`/rebalancing` page**, in the Fleet nav:
      - an Off/Advisory/Automatic switch, with a confirmation step for Automatic;
      - read-only thresholds, a breaker alert, devices under pressure with their remedy, and
        recommendations with Apply (confirmed) and Dismiss plus their history;
      - a notice for workers whose memory is not NVML-measured.
    - Confirm buttons are disabled while a request is pending. The page refetches on
      `REBALANCE_STATE_CHANGED`.
    - New `rebalancing` i18n namespace.
    - e2e specs for the page, navigation and an axe scan. The read-only role is covered by BFF and
      component tests, because the e2e harness runs `AUTH_MODE=none`.
  - **Rebalancing verification gates (M29, #424).** A new blocking integration file,
    `rebalancing-failover.integration.test.ts`, runs five scenarios over two control-plane graphs
    sharing one Postgres/Valkey (ADR-037 two-graph harness): an automatic move resumed and settled
    `APPLIED` by the new leader after a mid-transaction leader change, a dismissal that survives a
    leader change until its episode closes, a mode change on a follower obeyed by the leader's next
    tick, mode `off` writing nothing on either graph, and the balancer running before the ADR-029
    pool-pressure stop in one tick with the record settling instead of hanging. With it the
    integration suite counts 92 tests for the CI executed-count gate. New
    `docs/project/m29-rebalancing-gate.md`:
    the CI gate, a stub-worker dev recipe (advisory apply, no-target, automatic) with captured output
    and dashboard screenshots, and the owner-run GPU cluster procedure (physical and pool triggers,
    mixed vLLM/MLServer fleet, no target, threshold tuning).

- **Models can be exported and imported as a YAML or JSON document.** The Models page gains an **Export** menu (YAML or JSON; configuration only — no lifecycle state, instances, placement or measured memory) and an admin **Import** dialog. An import validates the whole document, every weights path and every model it would destroy before touching anything, then either merges (per-`modelName`: keep and skip, or stop-delete-recreate) or replaces every model. Imported models are restored as stopped configuration — they are not started automatically. Import runs as a leader-owned asynchronous job with a shared, replica-safe status ledger (poll `GET /api/v1/model-imports/{importId}`; a leader change resolves it to `INTERRUPTED` and never lets the interrupted job resume mutating, not even when its own replica regains the lease before the in-flight teardown returns), duplicates are decided on the configuration name only, and failures after execution starts are reported per operation and never rolled back. A second
  submission while one runs answers `409` with that job's id and the dialog opens its progress; an
  import replacement whose runner teardown cannot be confirmed fails without deleting the
  configuration row or starting a second process; and a merge/keep plan lists its creates before
  its skips.

- **The Weights page can place a model directory and show where it came from (#373).** Admins get a
  **Place weights** action that submits a digest-pinned `oras://…@sha256:…` reference and a target
  directory name; an in-page placements table follows each pull/extract to `PLACED`, `FAILED` (with
  the reason) or `CANCELLED`, with cancel for admins. Every user can open a directory's **Details**
  to see its `.sardeenz-weights.json` provenance — or an explicit "no provenance recorded" state when
  the sidecar is absent. Read-only admins see the page and provenance but no control; the BFF keeps
  the write authorization.

- **Weights discovery, a Weights page, and a filesystem-backed `modelPath` check (#370).**
  `WeightsEntry` reports `relativePath`, `sizeBytes`, `fileCount`, `sizeCapped` and filename-only
  `manifestHints` from a bounded walk (≤ 4 directory levels, ≤ 5000 regular files per entry and
  ≤ 20000 per listing response across all entries, 4 entries scanned at a time, symlinks not
  followed, per-request memo — never a recursive `du`), and a standalone **Weights** page beside
  Runner Catalog renders them (a capped figure renders as a lower bound, `≥`). The listing's own
  `path` is `realpath(2)`-checked, so a symlink planted inside the root neither escapes it nor
  appears as a descendable directory. `POST`/`PUT /api/v1/models` and every start now resolve
  `modelPath` with `realpath(2)`, re-check containment, and — only while the weights root is
  readable — refuse an absent or marker-less directory (`400`, one 250 ms retry for CephFS lag);
  `allowUnsafeWeights` skips the marker check only, and an unreadable root fails open with one
  `weights-validation-skipped` warning. `POST /api/v1/models/{modelName}/instances` documents the
  same `400` (its launcher re-checks the stored record), an entry whose directory cannot be
  read reports `sizeCapped: true` instead of an exact empty total, and a nested directory the
  scan cannot read makes the entry's totals a lower bound rather than an exact figure. Pickle
  formats are no longer described as model markers, and ADR-032 records the courtesy/strictness
  split, the real-path rule, the one marker list, the request-wide measurement budget and the
  CephFS residual.
- **Two decision records for M23 (#241, #342).** [ADR-038](docs/architecture/adrs/adr-038-evidence-based-ledger-pruning.md) records that the instance ledger is pruned and reaped only on positive evidence — no episode-scoped state, no time-based retirement — and names the operator's leader-gated delete as the exit for a permanently gone worker. [ADR-039](docs/architecture/adrs/adr-039-one-request-id-rule.md) records the single request-id validation rule, its seven adoption edges and the response-layer echo that makes a new route unable to forget the id.
- **End-to-end `x-request-id` (#342)** — one correlation id per request, adopted from
  `x-request-id` when the caller sends a valid one (1–128 chars of `[A-Za-z0-9._:-]`) and
  generated otherwise, echoed on every response including error replies. It rides the proxy →
  control-plane wake trigger (header and the contract's `requestId`), the background wake's child
  logger, control-plane → worker and → runner calls, proxy → runner inference, and the dashboard
  BFF → control plane / playground hops; the worker agent and both runner shims log it. See
  `docs/usage/request-ids.md`.
- **Operator runbook and upgrade path (#250).** `docs/usage/operations.md` is the single
  operator page for upgrading the stack — forward-only migrations applied at control-plane
  startup under a Postgres advisory lock, control plane rolled before the proxy, with the
  enum exception — and for the stuck states: the #241 Redis-loss recovery episode and its
  `sardeenz_control_plane_recovery_stalled` gauge with the operator remedy (retire the model
  or instance through the leader-gated delete API), the #328 mass-divergence guard, the #135
  admin listener that now serves `/metrics`, the post-#329 readiness meaning and leader-loss
  window, proxy parking saturation, pool pressure, routing-map health, and following a request
  id. `deployment/README.md`'s upgrade-order section became a pointer to the page, whose
  eleven headings are the stable anchors #341's alerts link.
- **Parallel agent sessions have a committed coordination contract.** Two sessions share one
  checkout, one test database and one CPU, so the rules now live in the repository instead of in a
  prompt: `docs/development/parallel-sessions.md` (CPU lock around every heavy command with an
  absolute lock path, the shared `_test` database taken before the CPU lock, the message bus, and
  the dev-merge claim), `scripts/session-bus/bus.sh` with a 20-case self-test
  (`scripts/session-bus/bus.test.sh`) implementing the bus, the claim and a join banner, and a
  pointer from `AGENTS.md`. A worktree has its own untracked `logs/`, so every path is absolute —
  a relative lock would serialise nothing.
- **Runner-shim provenance and staleness gate (#287).** The catalog accepts an optional
  `shimSource` — the full 40-char git commit of the runner-shim tree an image was built from
  (the librarian job's logged `Source commit`) — validated at catalog ingest; the imported module's
  sidecar is now `schemaVersion: 2` and records it (a v1 sidecar still reads as digest-only, and a
  catalog without `shimSource`, e.g. mlserver, keeps digest-only semantics). `GET /api/v1/catalog`
  items gain `updateReason` (`digest-changed` / `shim-source-advanced` / `unprovenanced`),
  `catalogShimSource` and `importedShimSource`, and the dashboard shows a reason-specific label
  plus a `Shim source:` line. A maintainer script
  (`control-plane/scripts/check-catalog-shim-source.mts`, manual only — never a CI gate because
  published digests lag `dev`) compares the catalog against `git log -1 -- runners/vllm`, and
  `docs/usage/runner-catalog.md` plus `deployment/librarian/README.md` gain a republish runbook
  (`rc2` tags, digest + `shimSource` bump, re-import verification). Operational consequence: the
  existing vLLM modules (v1 sidecars, `rc1` digests still matching the catalog) now report
  `updateAvailable: true`, `updateReason: "unprovenanced"` until re-imported after the `rc2`
  republish.

- **Worker `GET /runners` + reverse reconciliation (#286).** The worker agent can now report its
  own runner registry (`GET /runners`: every READY runner plus any launch still in flight as
  `STARTING`), and the leader reconciliation loop gained `reconcileUnclaimedRunners`, which lists
  each reachable worker's registry and stops runners whose `instanceId` has no control-plane
  record — after two consecutive observations, publishing `RUNNER_ORPHANED`
  (`data.reason: 'unclaimed'`), a warning notification, and
  `sardeenz_control_plane_reconciliation_unclaimed_runners_total{action}`. With zero instance
  records in Redis the sweep refuses (`action: 'refused'`, `data.reason: 'mass-divergence'`) and
  leaves adopt-vs-reap to #241. Operational consequence: a runner started out-of-band on a worker
  is now stopped within two reconciliation intervals (60 s at the default). The registry read is
  bounded (1 MiB) and validated against the contract before the sweep acts on it — a hostile or
  broken worker yields an inconclusive probe, not a control-plane OOM or an aborted sweep — reaps
  are capped per reconciliation cycle, and the refusal publishes one event per worker per
  divergence episode instead of one per tick.

- **Automated dependency updates start: `.github/dependabot.yml` (issue #233).**
  GitHub now opens weekly version-update PRs (Mondays) across 14 entries — npm
  (root lockfile, all workspaces), cargo (`proxy/`), pip (docs requirements +
  the three runner shims), GitHub Actions workflows, and Docker base images
  (×7: the six Dockerfile/Containerfile directories under `containers/` plus
  the shipped `proxy/` image; current runner versions only) — with minor+patch
  updates grouped into one PR per entry (`open-pull-requests-limit: 10`);
  major bumps and security updates stay individual. Complements the M14-style
  manual alert chasing (#224–#229).

- **Phase 5 Gate 9b run recorded on-cluster (2026-11-17) —
  `docs/project/phase5-gate9b-run.md`.** Two `allowCoLocation: true` vLLM models were placed on
  one L4 by the control plane: both ACTIVE on device 0, both `/memory-report` `kvCache` blocks
  satisfying the `KVCachePoolStats` partition invariant with the same pool, elastic admission of
  a 20 GiB requirement against 18.01 GiB of available device memory, the same requirement
  refused (`503`) with the opt-in off, and NVML peaking at 5,934 of 23,034 MiB while both models
  served. The note states what the run does _not_ prove (the virtual `freeBytes` headroom was
  never pressured) and records four defects it surfaced: #286 (instance record dropped without
  stopping its runner), #287 (published runner modules predate #275 — no `attribution`), #288
  (duplicate `POST /runners` per instance), #289 (stock `deployment/` cannot advertise
  `kvCacheElasticSharing`). `docs/project/status.md` flips its Gate 9b and migration-008
  deploy-only entries accordingly.

- **vLLM 0.26 runner image (`containers/runners/vllm/0.26.0/`).** A second current vLLM line,
  built from `quay.io/vllm/vllm-cuda:0.26.0_rhaiv.9` pinned to the OCI index digest
  `sha256:a16d7271…` (amd64 runtime plus attestation, as with 0.24), with Python 3.12, CUDA
  toolkit 13.0.2 and torch 2.11.0+cu130. kvcached is pinned to v0.1.6 (`2235a9ec…`), the first
  release that supports vLLM 0.26 and later. This base no longer ships kvcached's `posix_ipc` and
  `wrapt` dependencies (the 0.24 base did), so the builder also emits their wheels
  (`posix_ipc 1.3.2`, `wrapt 2.4.0`) and the runtime stage keeps installing `--no-index` from
  `/wheels`. Build-time assertions cover `cuda-toolkit 13.0.2`, vLLM `0.26.0`, torch's CUDA 13.0
  build, the compiler/Ninja toolchain and `Python.h`; the driver-stub RPM pin is unchanged
  (`cuda-driver-devel-13-0-13.0.96-1`). `VLLM_USE_V2_MODEL_RUNNER=0` is baked into the SIF, and the
  worker now forces Model Runner V1 for every kvcached module in the 0.24+ range (`vllm-0.24`,
  `vllm-0.26`) because kvcached only patches Model Runner V2 from vLLM 0.28. The catalog entry is
  pinned to the published `vllm:0.26-rc1` SIF (`sha256:075b3057…`).
- **CI gate for Dependabot coverage and prereq image pins (#339).**
  `tests/container-images/verify-dependabot-coverage.mjs` (node builtins only;
  `make verify-dependabot-coverage`; a step of the CI `quality` job) keys the check on the
  `runners.yaml` catalog rather than on a blanket directory rule: each catalog entry resolves to its
  build directories via `runnerType.toLowerCase()` plus a version prefix (`0.26` → `0.26.0`), and
  each of those directories must have a `docker` entry in `.github/dependabot.yml` or be one of the
  two documented #233 skips (`vllm` 0.21.0/0.24.0, decision named in the script comment — a stale
  skip fails too). It also fails when a `docker` entry points at a directory that no longer exists
  or at a runner directory with no build file, on duplicate docker directories, on a shipped catalog
  entry with no build directory, and on any `deployment/prereq/` image that is not
  `name:dated-tag@sha256:<64 hex>` (a `:latest` or digest-less reference). The four platform bases
  that keep `:latest` by policy are out of scope. `.github/dependabot.yml`, the runner-publishing and
  republish runbooks, `containers/README.md`, `deployment/AGENTS.md` and
  `deployment/prereq/README.md` document the entry as a required step and the manual prereq bump.
- **Secret scanning blocks PRs and advisories are tracked in an issue (#338).** A `secrets` job
  in CI runs gitleaks 8.30.1 (downloaded by checksum-pinned release, `--redact`) over the pushed
  commit range on every PR and direct push, with a reviewed `.gitleaks.toml` allowlist scoped to
  the two credential _templates_ (`targetRules`, so a real AWS key in the same file still fails).
  A new nightly `advisories.yml` sweeps `npm audit`, `cargo audit` and `pip-audit` (the latter
  over `#182`'s constrained CI install, never the SIF runtime trees) and files or updates a
  single `area/security` tracking issue — findings leave the run green, a check that could not
  execute turns it red. `tests/security/report-advisories.mjs` renders the issue body with
  committed rehearsal fixtures, neutralising markdown in upstream advisory fields. A new
  `.github/CODEOWNERS` routes the gates' own configuration (`.gitleaks.toml`, the workflows,
  Dependabot, the CI constraints and the runner/prereq image inputs) to the maintainer, since a PR
  can otherwise edit the gate in the same diff as what it catches; it blocks only once
  **Require review from Code Owners** is enabled on `dev` (repo-owner action).
- **Four decision records from M22 (#344).** `ADR-032` (pickle-based weights refused at runner
  startup, shim-enforced, with a persisted per-model opt-in), `ADR-033` (untrusted text rendered
  into a rendered surface is sanitised by per-field whitelist, never escaped — the rule the advisory
  renderer converged on after three escaping rounds each found another survivable character),
  `ADR-034` (CI configuration is code-owned via CODEOWNERS, including the file itself, with the
  branch-protection prerequisite and the self-deletion ceiling stated), and `ADR-035` (the audit line
  records an asserted actor, never an authenticated one; attribution for investigation, never an
  authorization input).

- **The proxy's inference port can carry an optional static API key (#332).** Setting
  `SARDEENZ_PROXY_INFERENCE_API_KEY` (sourced from `sardeenz-service-tokens` with `optional: true`,
  so existing installs are unaffected) makes every `/openai/*` and `/oip/*` request carry
  `Authorization: Bearer <key>` or receive `401` in the proxy's JSON envelope
  (`type: "authentication_error"`), evaluated before the body is read and before any parking or
  wake trigger. Keys are compared in constant time against every comma-separated value, so
  rotation needs no downtime; a blank segment fails startup, and the client's `Authorization`
  header is never forwarded to the runner while the key is enabled. The admin port stays
  unauthenticated, and the dashboard BFF reads the same Secret key server-side
  (`SARDEENZ_INFERENCE_API_KEY`), presenting the first key of the list, so the playground keeps
  working through a rotation without the browser ever seeing it. This is a single shared secret
  for quick protection of a test or demo Route — no per-client identity, quotas or rate limiting;
  a gateway remains the production answer.
- **The proxy bounds the aggregate of concurrently buffered inference bodies (#300).**
  `SARDEENZ_PROXY_MAX_BUFFERED_BYTES` (default `268435456`, 256 MiB; `0` = unlimited, a WARN-logged
  opt-out) counts every byte the `/openai/*` and `/oip/*` surfaces hold buffered — through parking
  and forwarding — against one per-process budget (each replica enforces its own), released on
  completion or cancellation, and rejects a request that would cross it with the existing `503`
  envelope (`type: "overloaded"`, message naming the variable) before or during the read.
  Per-request over-limit behaviour (413 `request_too_large`) is unchanged and takes precedence; the
  count is frame-based, so a lying or absent `Content-Length` cannot bypass it. The manifest sets
  256 MiB against the proxy's 1 GiB memory limit (a parked body counts against both this budget and
  `SARDEENZ_PARKING_MAX_BYTES`), and a new `sardeenz_proxy_buffered_body_bytes` gauge exposes the
  in-use bytes.

- **ADR-031 records that in-namespace traffic is plaintext by design (#333).** The new ADR
  (`docs/architecture/adrs/adr-031-in-namespace-plaintext-traffic.md`) tabulates every hop that
  carries a credential or user payload — the service tokens on the proxy→control-plane,
  BFF→control-plane and control-plane→worker calls, the opt-in inference key (#332), the Valkey
  `requirepass` password and the PostgreSQL password embedded in their connection URLs, and the
  unauthenticated runner engine and management ports — together with the trust assumptions the
  posture rests on (dedicated namespace, a CNI that enforces NetworkPolicy, no untrusted workloads
  in it) and what an in-namespace attacker gets from it. Its mitigation inventory is the post-M21
  one — default-deny plus per-flow allows (ADR-025), fail-closed service tokens (ADR-022), the
  inference-port key (#332) and the buffered-body bound (#300), none of which encrypts — and it
  pins the TLS-client facts for Backlog #334: ioredis turns a `rediss://` URL into `tls: true` and
  `pg` honours `sslmode=` in the connection string, both with no code change, while the Rust
  proxy's `redis` dependency enables no TLS feature and rejects `rediss://`, so a cluster-wide
  Redis TLS migration waits on the proxy.
- **The routing proxy is actually highly available, and drains instead of being killed (#330).** The
  Deployment defaults to two replicas with a PodDisruptionBudget (`minAvailable: 1`) and soft
  hostname topology spread (`ScheduleAnyway`, so a single-node cluster still schedules both), which
  makes a node drain evict one replica while the survivor serves. Shutdown is bounded instead of
  unbounded: a 5 s `preStop` httpGet on the admin port serves the endpoint-propagation delay (the
  image is distroless — no shell, no `sleep`) and a 180 s `terminationGracePeriodSeconds` covers a
  **derived** in-process deadline, `SARDEENZ_PARKING_TIMEOUT_SECS + SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS`
  (165 s at the defaults; the manifest comment records the
  `terminationGracePeriodSeconds ≥ preStop + parking timeout + drain secs` invariant). SIGTERM
  flips `/readyz` to `503` so the pod leaves the Service's endpoints and new work is declined, then
  in-flight requests finish; past the deadline the proxy warns with the parked count and exits, so
  only streams longer than the deadline are cut (client sees a reset). Parked requests always
  resolve first — served, or their ordinary parking 503. Two-replica behaviour is now proven rather
  than assumed: the control plane deduplicates concurrent wake triggers from both replicas into one
  wake (both get 2xx, `wakeModel` runs once), each replica still fires exactly one trigger for its
  own parked herd, parking limits stay per replica, and both replicas hold distinct presence leases
  and acknowledge a routing propagation barrier.
- **Scripted failure scenarios in both integration harnesses (#340).** Nothing in the suites killed
  a dependency while the platform was working, so the M21 resilience fixes were proven by review
  instead of by a test. The control-plane half
  (`control-plane/src/__tests__/integration/failure-scenarios.integration.test.ts`, blocking
  `integration` job) flushes the test keyspace and asserts the #328 guard on all three of its
  surfaces (Postgres rows retained, one `mass-divergence` event, the `refused` counter) plus a
  clean re-announce afterwards; strands a wake across a rebuilt service graph and asserts recovery
  to terminal `ERROR` with the sibling still ACTIVE (the "reported, not swallowed" half of #303);
  kills a worker mid-launch and asserts terminal `ERROR`, released capacity and a successful
  retry; and races two wake triggers, asserting both 2xx (a lost CAS is the benign 202) while
  exactly one wake executes (runner-side `/wake` count and the metric agree). The proxy half
  (`proxy/tests/integration/test_failure_scenarios.rs`, `make test`) asserts a routing-state loss
  fails inference with the clean `model_unavailable` 503 before the first load and after a
  mid-flight disconnect, and recovers; a parked caller fast-fails with the error-state message; two
  replicas on one cache each fire their own trigger and both herds resolve; and a killed replica
  leaves the shared cache serving through the survivor. The harness gained the in-process
  control-plane-loss seam (`rebuildHarnessGraph` over the same Redis/Postgres, never re-truncating),
  the mock runner a wake counter and a hang knob (a wake parked on the socket models a restart
  stranding it), the mock worker the `GET /runners/:runnerId` liveness probe (without it
  reconciliation reaps a live sibling on a harness gap), and `TestProxy` readiness toggles plus a
  replica-drop `shutdown()`.
- **Alert rules, the metrics they needed, and a `promtool` gate (#341).** `deployment/monitoring/`
  gains `prometheusrule.yaml` — 24 alerts in a `sardeenz.proxy` and a `sardeenz.control-plane`
  group (scrape failure, Redis loss, stale routing map, open circuit breakers, wake failures and
  fast-fails, parking saturation and every rejection reason, leader loss, reconciliation stalls and
  step errors, stalled Redis-loss recovery, the ledger guard's refusals, offline workers, stuck
  transitional states, kvcached pool pressure, slow wakes) — with every description linking one of
  the operator runbook's fixed anchors, and every leader-only gauge read gated on
  `sardeenz_control_plane_leader_is_leader`. The metrics those rules needed: the proxy's
  `sardeenz_proxy_request_rejections_total{reason}` (a dedicated counter, so each 503 cause is
  attributable without relabelling `sardeenz_proxy_requests_total`; the buffered-body budget gets
  its own `ProxyError` variant with a byte-identical response), `sardeenz_proxy_redis_connected`,
  `sardeenz_proxy_routing_map_sync_age_seconds` and the configured parking limits — the routing map
  now also resyncs in full every 60 s off the presence heartbeat, so an idle cluster's age stays
  bounded and a dropped pub/sub update heals; and the control plane's
  `sardeenz_control_plane_pool_bytes{worker_id,device_index,state}` and
  `sardeenz_control_plane_instance_state_age_seconds{state}`, with the same emit-and-remove
  discipline as the device-memory series (`models_total`'s help text now says what it always
  measured: instances, not logical models). A new `monitoring` CI job installs a pinned,
  checksum-verified `promtool` (the gitleaks pattern) and runs `promtool check rules` over the
  groups extracted by `tests/deployment/verify-prometheus-rules.mjs`, which resolves every metric an
  expression names against `proxy/src`/`control-plane/src` (cluster-provided `up`/`kube_*` only on
  an explicit allowlist), checks anchors against the runbook page and enforces the leader gate.
  `deployment/README.md` documents the set, the add-an-alert recipe and the cluster-gated
  user-workload-monitoring load test.

### Changed

- **A dismissed recommendation records who dismissed it (#430).** The Rebalancing page's row now
  reads "Dismissed by <actor>" in the Initiated-by cell instead of an em dash, and
  `GET /api/v1/rebalancing` returns the value as `dismissedBy`. The actor is the request's asserted
  `X-Sardeenz-Actor` header, never a value supplied in the request body, and a dismiss with no
  usable asserted actor records `service`. Recommendations dismissed before this version carry no
  actor and keep showing the em dash.
- **Documentation site look and home page.** The MkDocs site uses a Sardeenz theme drawn from the
  logo and the cannery film (`docs/stylesheets/sardeenz.css`: navy, logo blue, cream, coral; self-hosted
  Archivo and Big Shoulders Display fonts, OFL), a new landing page, and a navigation that leads with
  "How it works" and "Install & use". The Flow Visualizer is unchanged and linked from both
  "How it works" and "Architecture".

- **Documentation rewritten for people installing and using Sardeenz.** The README now leads with
  what Sardeenz does, a quick start and a task-oriented documentation map (its project-status
  paragraph was several milestones stale); `docs/usage/README.md` and the site navigation are
  grouped by task and list the previously unlinked Model Export / Import page;
  `deployment/README.md` presents the three install paths, states OpenShift 4.17+ as the floor
  (the admission policies need it; it said 4.15+), numbers the Kustomize steps, and its
  other-namespace overlay example now carries the `SARDEENZ_CONTROL_PLANE_URL` patches without
  which the proxy and dashboard could not verify the control plane's certificate. The "Kustomize,
  no Helm" rule in `deployment/AGENTS.md` is replaced by the base-first, chart-mirrors rule.

- **Starting an instance move is now callable from inside the control plane (M29, #416).** The move
  route's start logic sits behind an internal `MoveInitiationService` seam, with a read-only
  `isBusy` check over the in-flight claims, so the M29 rebalancer can reuse it. HTTP behaviour,
  errors and the audit line are unchanged apart from the actor normalisation below; a move whose post-start cleanup fails can no longer leave
  the model marked busy.
- **A client can no longer assert a `system:` actor.** An `X-Sardeenz-Actor` value that starts with
  `system:` (case-insensitive, after Unicode NFKC normalisation and removal of control, format and
  default-ignorable characters) is ignored and audited as `service`; the prefix is reserved for
  control-plane-initiated actions. Persisted import actors replayed into audit lines go through the
  same filter. Kubernetes/OpenShift `system:*` usernames forwarded by the BFF therefore lose
  attribution (fail-closed). Every asserted actor, not only `system:` ones, is now stored
  NFKC-normalised with control, format and default-ignorable characters removed, so a fullwidth or
  zero-width-laden name is recorded in its plain form (`ｂｏｂ` becomes `bob`); an empty persisted
  import actor now replays as `service`.

- **GPU memory bars draw every segment as its own rounded pill.** Model, Other, Free and KVCache
  segments (cards and compact views) now round both ends instead of only the bar's outer edges,
  with a small gap between them; widths stay proportional to the measured bytes.

- **Navigation and list pages got a usability pass.** The masthead wordmark links home, a
  keyboard skip link jumps straight to the page content, and the sidebar footer no longer clips
  its GitHub link or star/fork counters. Models and Workers gain search (Workers also a status
  filter), single-page tables show one paginator, Models table headers no longer truncate, and
  counts use proper singular/plural forms throughout (the remaining dead i18next v3 `_plural`
  keys are migrated). Placement model names and model/worker references in Recent Events are
  links, and periodic memory-update heartbeats no longer bury the event feed.

- **The Cluster Overview's two-column split now starts at 1200 px, not 992 px.** Between 992 and
  1200 px it stacks to one column instead of squeezing the placement card. The inference-URL
  one-line hints hide below 1280 px (kept as the row's hover text) and are wide enough to render
  in full above it; the placement refresh interval shows just its value with a tooltip, keeping
  the card header on one line at 1280 px.

- **Metrics shows a single empty state when Prometheus has no data**, instead of eight tall
  placeholder cards; charts with data keep their 300 px height.

- **Model bars share the donut's gradient treatment.** Every coloured VRAM segment now runs from a
  16 %-toward-white leading edge to its full model colour (CSS gradient in the compact view,
  generated SVG gradients in the card view), with a matching sheen in both themes. PatternFly's
  1 px white chart-bar stroke is disabled (`--pf-v6-chart-bar--data--stroke: transparent`), which
  also removed the hairlines that appeared between segments on dark cards. Other/Free stay flat.

- **The sidebar navigation is denser.** Section gaps drop from 24 px to 8 px, item gaps from 8 px
  to 2 px, links use 6 px block padding and group titles 8/2 px margins, so the menu occupies the
  top third of the sidebar instead of stretching toward the footer.

- **Surfaces are layered like the design reference.** Light cards are off-white `#f5f9fc` and the
  inner elements — worker strip, GPU panels, URL inputs, model-state rows — are pure white with a
  hairline `--sdz-shadow-inner`, so they read as raised instead of merging into the panel; form
  controls got their own surface token (`#ffffff` light, `#0e1626` dark). Dark keeps the same
  hierarchy (`#121a2c` cards, `#1b2538` inner elements). Model-state rows are now rounded white
  cards inside the VRAM panel.

- **Masthead wordmark and nav selection match the design reference.** The Sardeenz wordmark is now
  set in the heading face (25 px bold, themed text colour) beside the unchanged fish icon, instead
  of the red wordmark SVG; PatternFly's item-level nav indicator is suppressed so the active item
  carries a single centered 3 px accent bar. Both tweaks are recorded in the design-system doc.

- **The dashboard has a design system and a modern light/dark skin.** A single token layer
  (`dashboard/src/styles/theme.css`, imported after PatternFly) now drives both themes: blue-tinted
  page and navy card surfaces, soft 12–16 px geometry, tinted status pills, 8 px controls, framed
  tables, a rounded active nav item with an accent bar, a cyan→blue gradient VRAM donut, CSS-variable
  bar colours and a vivid model palette. `--sdz-accent-fill` is split from `--sdz-accent` so primary
  buttons keep AA contrast in dark mode. The full specification — token tables, PatternFly mapping,
  component recipes, measured contrast ratios and the add-a-component checklist — is in
  [`docs/development/design-system.md`](docs/development/design-system.md), with the reference
  mockups in `docs/assets/design/`.

- **GPU Memory is no longer a separate nav destination (item 1 of the UI reorganization).** The
  page rendered the exact Models placement panel already embedded in Cluster Overview, with its
  own refresh timer. The overview now embeds that panel compact by default with an "Open full
  view" link, and the sidebar loses the duplicate entry.

- **Workers and GPU placement are one Fleet page (items 2 and 4).** `/workers` now carries
  Workers / Placement tabs, backed by `?tab=placement` so the view is shareable and refresh-safe;
  the Placement tab hosts the full-width measured placement panel, and `/gpu-memory` redirects
  there. The sidebar is grouped into Runtime (Overview, Models, Playground), Fleet (Workers &
  GPUs), Insight (Metrics) and Admin (Runner Catalog, Weights); Runner Catalog is now gated like
  Weights, so non-admins no longer see either entry.

- **The Cluster Overview is a health rail beside a placement canvas.** The rail at `lg` 5/12 opens
  with three summary tiles (Workers, Models, Alerts) and then a compact VRAM card (180 px donut);
  the duplicate GPU Memory tile is gone, so the VRAM card is the single memory surface and absorbs
  the model-state breakdown as clickable rows instead of a near-empty card of its own. The remaining 7/12 is the
  measured placement panel in card view, so a worker spans the canvas and its GPUs sit side by
  side. The placement grids use `auto-fit` (a lone worker no longer collapses into one 360 px
  column) and Recent events stays full width below both columns. The inference base URLs remain
  two always-visible compact rows — bold label, copyable URL, one-line hint — instead of the tall
  grid banner.

- **The overview summary cards navigate (item 3).** Workers, Models, GPU Memory and Alerts are
  whole-card links to `/workers`, `/models`, `/workers?tab=placement` and the matching alert view
  (`/models?state=ERROR` for model errors, else `/workers`, else `/models`).

- **The `zlib1g` `CVE-2023-45853` accepted risk is re-triaged and retained (#356).** The newest full
  publish's unfiltered inventory SARIF (run 47925425288, 2026-12-07, on `b78101d`; the 2026-11-28
  run 46184344639 said the same) still reports it CRITICAL on `zlib1g 1:1.2.13.dfsg-1` with an empty
  fixed version in both `trivy-dashboard-full-sarif` and `trivy-control-plane-full-sarif`; Debian's
  tracker (2026-12-07, re-fetched 2026-12-08) still marks bookworm and bookworm-security `zlib`
  vulnerable — fixed only in trixie/sid at `1:1.3.dfsg-2` — while recording bookworm `<ignored>`
  because `contrib/minizip` is not built. `node:22-slim` and distroless `static-debian12:nonroot`
  still resolve to their pinned digests, so the scans match the shipped bases. The threat model gains
  dated re-triage-log entries; #351/#352 were re-probed on 2026-12-08 and remain upstream-blocked.

- **A crash inside either runner shim now returns a 500 that keeps the request id (#388).** An
  unhandled exception in the vLLM or MLServer runner used to escape the request-id middleware, so
  the caller got a bare 500 with no `x-request-id` and the shim logged nothing about it. Both shims
  now answer `500` with `Content-Type: application/json` and
  `{"error":"Internal Server Error","code":"INTERNAL_ERROR"}` — the same envelope the handled
  errors use — echo the adopted-or-generated `x-request-id`, and log exactly one `ERROR` line with
  the id and the traceback. Handled-error responses, their bodies and their codes are unchanged.

- **The Prometheus rule gate recognises every Rust test form (#389).** The deployment check that
  proves each alert's metric is really emitted now blanks Rust items gated by
  `#[cfg(all(test, …))]` and `#[cfg(any(test, …))]` (single- and multi-line), bare `#[test]` and
  `#[tokio::test]`; previously only the exact text `#[cfg(test)]` was understood, so a test-only
  metric in those forms could green-light a rule that never fires. The same text inside a comment or
  a raw string no longer blanks the production code that follows, while `not(test)` and
  `feature = "test"` items stay counted. The rule set and its 24 alerts are unchanged.

- **The proxy's forwarding overhead is measured, not assumed (#186).** An `#[ignore]`d release-mode
  integration benchmark (`proxy/tests/integration/bench_forwarding_overhead.rs`, driven by
  `scripts/bench-proxy-overhead.sh`) compares client → runner against client → proxy → runner on
  loopback for both protocol families. Over five rounds the p99 added latency is 354 µs (OpenAI) and
  357 µs (OIP) — inside the Phase 1 "< 1 ms p99" criterion, now ticked in `docs/project/phase1.md`
  and `docs/project/overall-plan.md` with the numbers and hardware in the proxy component doc.

- **Parking wakeups no longer cost a routing-map read per parked request per unrelated update
  (#10).** Every placement change used to wake every parked connection, and each woke request
  re-read its own entry under the routing-map lock — O(parked × updates) lock acquisitions and
  `RoutingEntry` clones. The cache now keeps a monotonic per-model generation
  (`changed_generation`) under its write lock, advanced only for models whose state or endpoints
  actually changed (added and removed keys included); `do_park` samples its model's generation
  before its first read and skips the re-read when the wake came from another model. The shared
  watch channel is unchanged, and generations live in the map, so a burst of updates cannot lose
  the transition that matters.

- **The threat model's accepted image-CVE list is re-triaged (#356).** The
  `cyrus-sasl-lib` / `CVE-2026-129483` row is gone: the unfiltered all-severity inventory SARIF of
  the last full publish no longer reports that CVE, and RHEL gives RHEL 9 `cyrus-sasl`
  `fix_state: Not affected` (the flaw is in the SRP server mechanism). The `zlib1g` /
  `CVE-2023-45853` row stays — Debian still ships no fixed bookworm package and the same scans
  still report it — and the page gains a dated **Re-triage log** with the evidence for both
  outcomes, so the next quarterly check has a baseline. #351 and #352 were re-checked the same day
  and remain upstream-blocked (both tag digests unchanged).

- **Documentation synchronized with the M23 code (M23 wrap-up).** The architecture overview,
  component docs and the visualizer now describe the two-replica control plane (ADR-037), the
  Redis-loss recovery model, the end-to-end `x-request-id` and the new proxy metrics; the threat
  model gains the admin-listener boundary row; `setup.md` documents the `monitoring` CI job; and
  `docs/project/status.md` records M23 as implemented and awaiting merge.

- **The control plane's `/metrics` moved off the API listener onto a dedicated admin listener
  (#135).** `SARDEENZ_CONTROL_PLANE_ADMIN_ADDR` (default `0.0.0.0:3001`, an address knob like the
  proxy's `SARDEENZ_ADMIN_ADDR`) binds a second Fastify app that serves `/metrics` — now 404 on
  port 3000 — plus the `/healthz` and `/readyz` the kubelet probes use; those two stay on the API
  listener as well, with the same leader-election verdict, because the dashboard BFF reads them
  there. A port collision between the listeners fails at boot. The Deployment gains the `admin`
  container port and moves all three probes onto it, the Service gains the `admin` port, and the
  control-plane ServiceMonitor scrapes `port: admin`; the NetworkPolicy now admits the
  `openshift-user-workload-monitoring` namespace on 3001 only, so a client admitted to the API
  port can no longer scrape operational detail. The documented install path (root
  `deployment/kustomization.yaml` and the README's overlay snippet, both already listing
  `monitoring/`) applies the ServiceMonitor on the admin port.
- **Dashboard render and bundle cost cut on three axes (#255).** The EventStream context is split
  into a stable status context (a `ConnectionStatus` primitive) and a separate events context, so
  the polling data hooks, the degraded banner and the metrics page no longer re-render on every SSE
  message — only `RecentEvents` reads the appended array, and a render-count test pins the
  isolation. The Metrics page and the Playground are route-level `React.lazy` chunks behind one
  `Suspense` fallback (inside the existing `ErrorBoundary`), taking the `@patternfly/chatbot`
  library plus its CSS and the metrics page code off the entry chunk (the chart core stays eager:
  the ClusterOverview donut uses it). And the placement panel's two stacked VRAM
  bars are re-rendered with PatternFly charts (`ChartStack`/`ChartBar`, the app's single charting
  stack) instead of `@nivo/bar`, which is removed along with its `@react-spring`/d3 tree and the
  now-dead direct `victory` dependency (PatternFly's `victory-*` optional peers come from the
  lockfile); the sleeping-model hatch becomes the compact view's 55 % opacity. Built entry bundle:
  1,634 kB → 1,158 kB (497 kB → 345 kB gzip) and CSS 1,572 kB → 1,344 kB (137 kB → 114 kB gzip).
- **The control-plane integration suite is gated in CI (#251).** `.github/workflows/ci.yml` gains an
  `integration` job — `postgres:16` + `valkey:8` service containers, the same `triage` gate and
  pinned-action preamble as the other gates — running what `make test-integration` runs locally, so
  the real Postgres/Redis paths (reservations, reconciliation, delete/stop claim fencing) fail a PR
  instead of regressing unnoticed. Because the suite skips itself when it cannot connect and its
  vitest config sets `passWithNoTests: true`, the job finishes with
  `control-plane/scripts/verify-integration-report.mjs`, which fails unless the run's JSON report
  shows executed tests and none skipped. The job is blocking: it landed staged
  (`continue-on-error: true`) and was flipped after its first green run (PR #324, 32/32 tests) once
  #322 was fixed in #325; `docs/development/setup.md` documents the job and adds
  `make test-integration` to its command table.
- **Dashboard unit tests can render PatternFly, router, i18n and react-query components (#176).**
  `dashboard/vitest.config.ts` now resolves the test graph ESM-first (`resolve.mainFields`), pins the
  remaining CJS entrypoints (`react-router-dom`, `react-router`, `react-router/dom`,
  `react-virtualized-auto-sizer`, `use-sync-external-store`) to their ESM builds, and inlines every
  React-consuming package family so its `react` imports flow through the React-18 alias table and
  resolve the dashboard's own React 18.3.1 instead of the hoisted root copy. That cover is
  per-package: a dependency left out of `inline` still binds the hoisted React 19, which only leaks at
  first render, so a new `src/__tests__/render-probes.test.tsx` guards the boundary with one case per
  family (PatternFly core/icons/table/charts,
  nivo, react-markdown, router, i18next, react-query, plus the app's own `StateLabel`), and the
  `NotificationProvider` auth-gate tests render the real `ProtectedRoute` — moved from `App.tsx` into
  `src/components/ProtectedRoute.tsx` — inside a `MemoryRouter` instead of a hand-mirrored gate. No
  dependency, lockfile or production-build change.
- **Release records reconciled: 0.2.1 cut, versions aligned, project status refreshed (#249).**
  `CHANGELOG.md` gains the missing `[0.2.1]` section — the entries that had accumulated in
  `[Unreleased]` when the version was bumped to 0.2.1 (`3c92d45`, 2026-10-29) — and each
  `[Unreleased]` type now has exactly one heading (`### Changed`, `### Added`, `### Fixed`,
  `### Security`). `proxy/Cargo.toml` and its `Cargo.lock` entry move to 0.2.1, matching the
  `package.json`/`package-lock.json` version the bump set. `docs/project/status.md` gains M16
  (complete), M18 and M20 (open) in its milestone table, records the `v0.2.0` (2026-09-15) and
  0.2.1 (2026-10-29) releases, and lists what remains in M19 after #266/#267 shipped via
  #316/#318; the root `AGENTS.md` and `README.md` status paragraphs now match. No tag is created
  here: `v0.2.1` is still outstanding.
- **SCC posture documented as it ships: two deliberate deltas from `restricted-v2` (#267).**
  ADR-016, the `sardeenz-sif-runner` SCC header and its `kubernetes.io/description` (shown by
  `oc describe scc`), the `deployment/sif-runner` README and the deployment-security guide now all
  name the same two relaxations — seccomp `Unconfined` (the userns unlock) and `fsGroup: RunAsAny`
  (gid-0 writes to group-writable `/scratch` under the arbitrary UID). All five also record
  `supplementalGroups: RunAsAny` as what it is — the stock `restricted-v2` value, which no
  Sardeenz pod sets and nothing here overrides — correcting the earlier framing that counted it as
  one of the deltas. Documentation and SCC comments only: no SCC field, manifest or runtime
  behaviour changes, and tightening `supplementalGroups` below stock would be a deliberate
  deviation from `restricted-v2` needing cluster validation, tracked in #315.
- **409 conflict reasons are now a contract enum (#248).** The 409 responses are typed by a
  new `ConflictErrorResponse` schema whose `details.reason` is the `ConflictReason` enum in
  the control-plane spec, covering all eight emitted values including the four the spec never
  named (`configuration-update-in-progress`, `operation-in-progress`, `move-ownership-lost`,
  `deployment-cancelled`); the shared `ErrorResponse.details` stays free-form, the
  `operationInProgress` seam is typed against the generated enum and a unit test fails on
  any emitted reason outside it. Types and docs only — no runtime behaviour change.
- **Control-plane cleanup: dead parking knob removed, listen port validated at boot (#258).** The
  control plane no longer parses `SARDEENZ_PARKING_TIMEOUT_SECS`: the value was never read, no
  deployment manifest or `.env.example` entry set it for this service, and the Phase-2 doc no longer
  lists it — the proxy's own, identically named parking deadline is unaffected.
  `SARDEENZ_CONTROL_PLANE_LISTEN_ADDR` (and the legacy `SARDEENZ_LISTEN_ADDR`) must now carry an
  integer port between 1 and 65535, so `0.0.0.0:abc`, `0.0.0.0:`, `:0` and `:65536` fail in
  `loadConfig` with a message naming both variables instead of reaching `app.listen` as `NaN` or an
  out-of-range port; a colon-less address still defaults to port 3000. The unused `createSubscriber`
  export is removed from the control plane's Redis client helper (no runtime behaviour; the dashboard
  BFF's same-named class method is unrelated).
- **Proxy hot-path cleanups: one endpoint key per pick, projected model listings, unused `tower`
  dependency dropped (#258).** Endpoint identity (`host:port`, the circuit-breaker key and the
  `endpoint` metrics label) is now built by a single `endpoint_key` helper, and the key used to claim
  a half-open probe is carried out of the selection loop and reused for the breaker call, the
  histogram label and the log line instead of being formatted a second time per request.
  `/v1/models` and `/oip/v2/models` now project the routing map under the existing read guard
  (`RoutingMapCache::project`) instead of deep-cloning every `RoutingEntry`; the `get_all` snapshot
  survives for Redis reconciliation. The direct `tower` dependency is removed (`tower_http` is the
  only user; `tower` stays as a transitive dependency of `axum`). Responses and breaker identity are
  byte-identical — behaviour-preserving.
- **Proxy request-body cap raised to 32 MiB and made self-explaining (#211).** The
  `SARDEENZ_PROXY_MAX_BODY_BYTES` default rises from 1 MiB to `33554432`, and an over-limit body now
  returns the proxy's own JSON `413` with `type: "request_too_large"`, whose message names the
  configured limit and the variable (previously a chunked overflow surfaced as
  `400 invalid_request_error` "length limit exceeded"). The prod-only
  `tower_http::limit::RequestBodyLimitLayer` is removed, so the handlers' buffered read is the single
  enforcement point and production behaves exactly like the integration harness; each rejection is
  logged at `warn` with structured `surface`, `limit` and, when the client declared one,
  `content_length`. The variable is surfaced in `deployment/proxy/deployment.yaml` (next to the
  parking byte budget and the 1Gi container memory limit it protects), `.env.example`,
  `deployment/proxy/README.md`, the proxy architecture doc, and the usage docs — including the
  MLServer/ONNX section whose multi-MiB tensor payloads motivated the raise. The deployment README
  also spells out the concurrent-buffer exposure that the raise widens: in-flight bodies are
  unaccounted, concurrent forwards are uncapped by default, so roughly 32 simultaneous
  maximum-size requests can reach the 1Gi container ceiling.
- **Platform images re-resolve their tag at every pod start (#247).** The four platform Deployments
  in `deployment/` (proxy, control plane, dashboard, worker) now set `imagePullPolicy: Always`, so a
  republished mutable tag (`:latest`, or a re-pushed sha tag) actually rolls out instead of silently
  serving the node-cached image — a restart alone was not enough under the old `IfNotPresent`.
  `deployment/README.md` gains the operator runbook for the intended manual flow: dispatch the
  publish workflow, pin a tag or digest through the overlay's Kustomize `images:` block, retrieve the
  manifest-list digest, restart and verify the running image reference, plan for the worker
  restart's model disruption, and seed `worker-base:latest` before relying on worker-only per-merge
  publishes.
  `containers/README.md`, `deployment/control-plane/README.md`, and the runner-SIF runbooks are
  cross-linked rather than duplicated.
- **Agent config triaged and adapted from another project.** The `.omp/` agents, skills and
  pre-tool safety hook imported from the agents-jukebox project kept their orchestration method
  (Direct/Light/Full pipelines, role agents, report-scratchpad custody) but every
  repository-specific reference was rewritten for sardeenz: role models resolve through
  `modelRoles` aliases (`plan`/`slow`) instead of nonexistent explicit IDs, npm instead of pnpm,
  Kustomize instead of Helm (helm block rule dropped from the safety hook), JWT auth on
  `dashboard/server/plugins/auth.ts` instead of Keycloak, Playwright e2e specs in
  `dashboard/e2e/` instead of `dev-tools/e2e-scenarios/`, and `.omp/RULES.md` pointing at
  `docs/development/setup.md`. The boundary reviewer and `domain-rules`/`test-ui`/`verify`
  skills were rewritten wholesale (OpenAPI contract drift, proxy↔control-plane↔BFF shapes,
  DB migrations, runner contract); the duplicate `work-item-template.md` under
  `plan-milestone/references/` was deleted in favour of the `implement/` copy. The previously
  missing `docs/development/agent-profile.md` (required by the milestone skills) was created
  from the shipped template. `.gitignore` gains the `.omp/` scratchpad paths
  (`reports/`, `plans/`, `worktrees/`, `profiles`).
- **The engine-runner contract now documents `POST /wake` as idempotent (#323).** The
  never-implemented `409 "Runner is not sleeping"` is removed from
  `packages/contracts/specs/engine-runner.yaml` (types regenerated via `make codegen`; no consumer
  referenced the removed response type) — a runner that is not sleeping answers `200` and reports
  its post-wake state. Both Python shims already behaved this way, so **no SIF republish is
  needed** and no shim runtime code changed. The control plane keeps a spurious wake visible on its
  own side: `wakeModel` now takes the caller's claim outcome, and a wake against an instance the
  caller did not win `SLEEPING → STARTING` for is a logged, counted no-op
  (`sardeenz_control_plane_wake_unclaimed_total{state}`) instead of a failed `STARTING → ACTIVE`
  that marked a healthy instance ERROR; it also no longer counts as a wake trigger. The
  dev-worker runner stub and the conformance suite are aligned, the `/wake` divergence entry in
  `runners/conformance/README.md` is replaced by a "Recorded assumptions" note (calling the
  engine's own wake while loading/serving is assumed, not proven — decision D12), and the
  runner-contract doc states the idempotent semantics.
- **Redis-transported schemas are now governed by a written additive-only rule (#331).** The
  JSON blobs that cross the proxy↔control-plane seam through Redis (routing map, routing
  pub/sub payloads, instance state, worker registration/detail, cluster memory, proxy
  protocols) may only gain optional fields — no renames, removals or type changes — and new
  enum values additionally require every reader to tolerate them (`Protocol`/`ModelState` stay
  closed on the proxy). The rule lives in `docs/development/contracts.md` — naming which
  payloads are mirrored from a spec and which two are code-defined only (instance state, worker
  detail) — with a condensed form in `packages/contracts/AGENTS.md` (whose stale pointer to a
  nonexistent `contract-reviewer` agent now names the real reviewer/boundary-reviewer seats), is
  enforced by the reviewer and boundary-reviewer checklists, and is pinned by tests in both
  directions: proxy unit + ungated integration tests prove an entry with unknown extra fields
  deserialises and routes while an unknown enum value stays a counted whole-entry parse failure
  with carry-forward, and a control-plane integration test proves the reverse direction (it reads
  blobs carrying unknown extra fields). `deployment/README.md` documents the supported upgrade
  order — control plane first, with the enum-value exception as a coordinated proxy-first
  release that has to finish before a model using the new value is imported. No schema version
  field is added; that is deferred to the first change the rule cannot express.
- **The CI Python job installs test deps under a generated constraints file (#182).** The
  `python` job's `make test-python-deps` now passes `-c runners/ci-constraints.txt` — a generated,
  sorted `name==version` pin of exactly the two shims' `[test]`-extra dependency closure
  (`make python-constraints` regenerates it, on Python 3.12 per `.python-version`) — so the job
  stops floating on PyPI. Version-exact, not hash-pinned: `-c` constraints cannot carry hashes, so
  this buys version reproducibility, not integrity; the advisory half (#338's `pip-audit` over the
  same constrained set) is the forcing function that keeps the file fresh — a pinned version with
  a known CVE fails that sweep and forces a regeneration. The file covers **only the CI/dev
  install**: the shims' runtime `dependencies` stay deliberately unpinned because they are
  installed atop the vLLM/MLServer base images inside the SIFs, which already ship
  fastapi/uvicorn/httpx.
- **The two `deployment/prereq/` backing services are pinned instead of `:latest` (#339).** Valkey
  moves to `quay.io/sclorg/valkey-8-c10s:20261125@sha256:5ab722e9…` and PostgreSQL to
  `quay.io/sclorg/postgresql-16-c9s:20261125@sha256:e8f74f91…` — the ADR-030 decision 1 manual-bump
  form (`name:dated-tag@sha256:<64 hex>`, the multi-arch index digest resolved from the Quay API at
  bump time). With `imagePullPolicy: IfNotPresent` a moving `:latest` let two nodes that had cached
  different pulls run different PostgreSQL/Valkey builds from identical manifests; with an immutable
  digest the running bytes are the pinned ones. The four platform bases keep `:latest` by policy —
  overlays pin them (#247). Bumping the prereq images stays a documented manual step
  (`deployment/prereq/README.md`): Dependabot has no ecosystem for raw Kubernetes manifests.
- **Docs synchronized for M22.** The M22 features carried their core documentation in each issue,
  and the sync commit closes the remaining gaps: both shim READMEs and the runner-contract doc
  document the mandatory weights-policy module (`weights.py`) and its cross-copy drift tests; the
  MLServer guide's sklearn layout names the opt-in `pytorch_model.bin`/`.joblib` need; the
  republish runbook intro covers `runners/mlserver`; the architecture overview names the startup
  weights refusal and the audit line; ADR-023's URL-fragment residual is marked closed by #136 and
  ADR-016's consequences point at the weights trust boundary; `setup.md`'s command table regains
  its `make verify-image-pins` row.
- **The control plane runs two Ready replicas and survives a leader loss (#329).** Readiness is now
  "Redis + Postgres reachable" — leadership is informational (`checks.leader`,
  `sardeenz_control_plane_leader_is_leader`) instead of a 503, so a follower stays in the Service's
  Endpoints. The Deployment ships `replicas: 2` with `RollingUpdate` (`maxSurge: 1`,
  `maxUnavailable: 0`) plus a PodDisruptionBudget (`minAvailable: 1`); a rollout no longer needs an
  operator, and a node drain costs a leader handover rather than a request. Leader-gated routes keep
  answering `503 NOT_LEADER` before doing any work, and both clients that mutate through the Service
  now retry that refusal, a transport failure, 502 and 504 on a fresh connection with a per-attempt
  timeout inside the budget they already had (proxy: parking budget; BFF: `upstreamTimeoutMs`) —
  schedule `0/2/5/10/20 s`, five attempts, applied to every retryable class so a leaderless pair
  (up to 30 s lease expiry + 10 s renew tick) is retried through instead of failed. Failover is
  proved in-process in CI (two control-plane graphs over the same stores plus
  `LeaderElectionService` handover tests) and the real two-pod kill is a documented cluster-gated
  procedure with the time-to-recover measured. ADR-037 records why a leader-only Service and a
  redirect were rejected.

- **The `node:22-slim` base moves to Node 22.24.0 (#351).** Both service images' shared line-1 pin
  moves from `sha256:be979e55…` to `sha256:bb1bfa8e…` (the 2026-12-09 `node:22-slim` index build).
  That base is package-identical to the one it replaces — 88 packages, all versions unchanged, the
  four `libpam*` packages still `1.5.2-6+deb12u2` — so the bump ships the Node 22.23.5 → 22.24.0
  runtime patch and clears none of the images' fixable findings. #351's `libpam` re-entry condition
  is unchanged: bookworm main still ships `deb12u2`.

- **The `zlib1g` `CVE-2023-45853` accepted risk is re-triaged and retained, and its threat-model row wording
  corrected (#356).** The 2026-12-14 five-role inventory sweep (run 49320966323, `3da6fb3`) still reports one
  CRITICAL `CVE-2023-45853` on `zlib1g 1:1.2.13.dfsg-1` with an empty fixed version in both the dashboard and
  control-plane images, and that run's headSha pinned the `node:22-slim` digest those images shipped with
  (`sha256:be979e55…`); #351 has since moved the pin to the package-identical `sha256:bb1bfa8e…` (88 packages,
  empty diff), so the scan still describes the shipped package set. Debian's tracker (fetched 2026-12-15) still
  marks bookworm `zlib` vulnerable in both `bookworm` and `bookworm-security` (`nodsa_reason=ignored`; fixed in
  trixie/sid only). The row no longer claims "no fixed `zlib1g` exists for bookworm": bookworm-security's
  `1:1.2.13.dfsg-1+deb12u1` fixes a different pair of CVEs on the same package (`CVE-2026-85091`, HIGH, and
  `CVE-2026-27171`, MEDIUM) but not `CVE-2023-45853`. A dated re-triage-log row records the evidence; the row
  stays until the vendor fixes it or the images leave bookworm.

- **`scripts/load-test.sh` asks for the request shape and has `--help`.** The interactive generator
  now prompts for prompt size (`WORDS`), `max_tokens` and the per-request timeout (`TIMEOUT`) —
  previously only the parallelism was asked and the rest came from the environment — with the
  environment value (or 2000/1024/300) as the default answer, and repeats all three in the start
  banner. `--help`/`-h` prints the environment defaults, prompts, log format and examples; any
  other argument exits 2. Non-2xx response bodies are now appended to each log line (truncated to
  400 characters) and echoed once to the terminal, so an engine error such as the context-length
  400 is visible where the request fails.

- **All vLLM runner images share one kvcached pin (`92c512d`).** The 0.21, 0.24 and 0.26 images
  previously pinned different kvcached commits; they now build the same one, which supports vLLM
  ≥0.20 (tested to 0.34) and writes the `KVCOFD01` control-segment protocol. Its 24-byte payload
  is unchanged and the shim reads both the 24-byte and 32-byte forms. A runner whose
  `KVCACHED_IPC_NAME` is set by the operator now reports its pool unscoped: that name may be
  shared by co-located runners, so the worker counts it once instead of summing it. The
  per-runner pools only take effect once the runner SIFs are republished and the kvcached
  co-tenancy gate (spike Gate 9d) is re-run.

- **One command to publish a runner SIF.** `scripts/publish-runner-sif.sh <runner> <version>`
  (`vllm 0.21|0.24|0.26`, `mlserver 1.7.1`) resolves the Containerfile and Quay destinations,
  submits the librarian Job for the current commit, follows it, and prints the SIF digest plus the
  `runners.yaml` `image`/`shimSource` pair. `--dry-run` renders the Job offline; `--ref`, `--tag`,
  `--sign`, `--builder-image`, `--namespace` and `--no-follow` cover the rest. Tests in
  `tests/deployment/test-publish-runner-sif.sh` run with a fake `oc` (no cluster, no network).

### Documentation

- **Rebalancing notices can repeat once per leadership epoch of an episode (#468, ADR-045 amended).** The no-target warning and the advisory proposal notice are at most once per epoch — a lease flap between the tick's leader sample and the ledger's live write-authority check discards the dirty draft instead of publishing stale state, and the next epoch can re-announce the same episode once. Bounded to one extra notice per flap per episode; no state corrupted, no move duplicated. Intentional trade kept out of scope for a durable outbox; stated in `docs/usage/operations.md#known-behaviour-duplicate-notice-per-epoch` and ADR-045 Decision 6.

### Fixed

- **Deterministic Models placement order (#484).** Workers (Pods) are now sorted alphabetically by `workerId` and GPUs within a worker by `deviceIndex`, so the Models placement panel no longer shuffles on every poll. Frontend-only fix in `ModelsPlacementPanel.tsx`; no API change.

- **STARTING auto-heal via health poller (#486).** The leader reconciliation tick now re-polls any `STARTING` instance older than 30 s whose runner already reports `READY`/`BUSY` and promotes it to `ACTIVE` (adding the routing endpoint, releasing the reservation and marking startup logs). This closes the gap where a deploy-task's one-shot health poll missed the transition and left a healthy runner stuck until the 15-minute timeout fired a spurious "stuck in STARTING" `ERROR`.

- **Publish cache-bypass guard (#461).** Static check ensuring both publish workflows carry `noCacheFilters: runtime` for the Debian service roles (`control-plane`, `dashboard`) so the ADR-048 security refresh re-runs on every publish. Fail-closed on new roles.

- **Semver 7.8.6+ closes CVE-2026-137201 (#462).** `semver@7.7.4` via `fastify@5.12.8` updated to `7.8.6` in the shipped production tree, closing the MEDIUM fixable npm finding in both service images with no base digest change.

- **jsdom 31.3.0 closes GHSA-wp8c-jm64-5g84 (#347).** `jsdom@25.0.1` pulled `parse5@7.3.0` (vulnerable `7.0.0–8.1.0`, `preprocessor#_processSurrogate` DoS on `low+low` surrogates, `CVSS 7.5`); bump to `31.3.0` (`parse5@8.1.1`) was the `30→31` semver-major chain. Test-only (`dashboard` `jsdom` env), no runtime surface — `npm audit` now `0 high / 0 critical`.

- **Models Placement freshness (#448).** `GET /api/v1/cluster/memory` now reads worker memory directly from Redis at request time with correct holds provenance, so the dashboard panel reflects operator actions within ~1 s instead of waiting for the 30 s reconciliation tick. A missing or unparseable report preserves the existing served budget and never clears placement reservations. Throttle MODEL_* invalidations to avoid refetch storms on multi-instance operations.

- **Measured-memory sampling no longer misattributes a concurrent start to the wrong weights (#471).** A model edit that lands while another request has already created a `PENDING` instance for a start now keeps the sampler honest: the new `launchWeightsPath` on `InstanceState` pins the instance to the pre-edit weights path, preferred by `sampleMemoryProfiles` with a live path-match guard, and a `PUT /api/v1/models/{name}` that would have silently reparented the in-flight launch is refused instead.

- **A concurrent model edit no longer leaks the update claim (#471).** The `configurationUpdateInFlight` guard for `PUT /api/v1/models/{name}` now releases inside the same `try/finally` that runs the post-claim liveness checks, so a refusal that throws after the claim is taken cannot leave the claim held and block future edits or moves.

- **The two Rebalancing tables no longer wrap identifiers or clip their headers (#430).** At 1440 px
  a long model name or worker id used to break mid-hyphen while the squeezed columns ellipsized
  their headers, and the reason text could end up one character per line. Identifiers now stay on
  one line, the Footprint and Initiated-by headers keep the width of their label, the reason wraps
  in a bounded block, and a table wider than its card scrolls instead of disappearing behind the
  card's edge.

- **The "Some GPUs are not monitored" notice no longer says those workers are never considered
  (#430).** That was untrue with simulated telemetry enabled for development: the notice now says
  their devices are watched only when the deployment turns simulated telemetry on, and still lists
  the workers it is talking about.

- **The Rebalancing recommendations table stacks a proposed row's actions (#446).** Apply and
  Dismiss now sit in a column flex — Apply above Dismiss, centered in the cell and separated by a
  small gap — instead of two inline siblings joined by a space, so a narrow Actions column no longer
  wraps them onto touching lines that read as one malformed control. Layout only: same buttons, same
  action cell, and every other status still renders no buttons.

- **A transient leader refusal no longer reaches the operator on the two leader-gated rebalancing
  mutations (#447, ADR-037 amendment).** The BFF gives the `not-leader` retry class its own budget
  (`SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS`, default 50 000 ms; still `max`-clamped against
  `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS`) on apply and dismiss only, so the scheduled attempts at
  0/2/7/17/37 s are admitted instead of stopping at 17 s, and when the schedule is spent or its
  next delay no longer fits, a `not-leader` refusal gets one clamped final attempt
  inside whatever budget remains (44 s with a full 5 s when the schedule ends at 37 s, ~4.75 s for a
  refusal at 44.25 s), so the total wait never exceeds the leader budget (50 s by default) and each
  attempt's ceiling is `max(50 ms, min(5 s, remaining − 1 s))`. The row stays pending for the whole
  window; a refusal the loop still ends on (the budget spent, or a final attempt cut off by its own
  ceiling) reaches the operator as an alert — a residual `503 NOT_LEADER` offers **Retry**, which
  re-issues the same mutation, while a timeout surfaces as the timeout message with no Retry; a
  lost race degrades to the existing `409 recommendation-not-proposed`
  warning. Every other route and every other retry class keeps the 20 s upstream budget; the
  proxy's wake client is unchanged (its 120 s parking budget already covers the window and needs
  no final attempt).

- **Dashboard progress bars draw a neutral track with a fill proportional to `value` (#444).**
  The theme painted PatternFly's progress **track** — `.pf-v6-c-progress__bar`, the full-width
  element — with the accent colour, while the fill (`.pf-v6-c-progress__indicator`) is painted in
  the same accent, so every bar in the dashboard read as complete at 0 %: a runner import at 33 %
  was indistinguishable from a finished one, and the worker GPU memory card looked 100 % used. The
  track is now `--sdz-bar-free` and the fill `--sdz-accent`, set through PatternFly's own
  `--pf-v6-c-progress__bar--BackgroundColor` / `--pf-v6-c-progress__indicator--BackgroundColor`
  properties on `.pf-v6-c-progress` (a `:root` declaration would only be inherited and would lose
  to PF's own rule on that element). One rule fixes all six bars — runner import, model upload,
  model start, weights placement, pressured devices, GPU memory — in both themes, with no call-site
  change.

- **kvcached: every runner owns its pool, and the GPU card shows physical KV memory (ADR-047).**
  Sardeenz pinned one kvcached segment name per GPU so that co-located runners "shared a pool".
  kvcached's segment is one engine instance's control block, so two runners on one name overwrote
  each other's usage figures, resized each other's pools (each instance treats the segment's total
  as its own limit) and lost the segment when either stopped; the worker then relayed the first
  runner's block, whose total is a virtual limit sized against the whole device (10.6 GiB of
  "pool" on a 15 GiB T4 with 5.5 GiB free). Now the vLLM shim names its segment
  `kvcached_vllm_GPU<indices>_p<management port>`, reports only its own pool
  (`kvCache.scope: "runner"`, additive in `engine-runner.yaml`) and removes its segment after a
  killed engine; the worker sums the runners' pools per device and bounds the sum by the device's
  memory, so `kvCache.totalBytes` is the KV memory the pools hold plus what they can still grow
  into (free memory less kvcached's 5% reserve) and `usedBytes/totalBytes` reaches 100% when
  kvcached can map no further page. The dashboard's KVCache line reads
  _used · preallocated · room to grow_ and never shows more room than the GPU has free. The four
  `kvCache` fields are unchanged in `worker-agent.yaml` and `control-plane.yaml`; their
  descriptions now say physical. **Behaviour to review:** the co-location headroom
  (`SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT`) is now a percentage of the reachable pool, so
  it admits less; with `SARDEENZ_POOL_PRESSURE_ENABLED=true` or rebalancing on, the pool ratio
  now rises as the GPU fills and can trigger where it never could (both default off), and the
  `SardeenzControlPlanePoolPressure` alert follows the same ratio. **Runner images must be
  republished** for per-runner segments to take effect (re-run the co-tenancy gate first); older
  images keep working, their shared segment counted once. Not yet verified on a GPU.

- **The throughput chart names its model-less series.** `sum by (model)` turns every failed
  inference request into one `model=""` series (the proxy only sets the label on a successful
  outcome), which the chart labelled "series" next to real model names. That legend entry now reads
  **failed requests**; inspect `sardeenz_proxy_requests_total{model=""}` by `status` to see why they
  failed.

- **The Metrics charts name their lines.** Every multi-series line and area panel now renders a
  legend below the plot whose swatches use the same PatternFly scale as the series, so a two-model
  throughput chart says which line is which model. Request Throughput is aggregated per served model
  (`sum by (model)`), so one model can no longer appear as several lines carrying the same label, and
  the device-memory-over-time series are labelled `worker · device (state)` instead of the generic
  "series". Axis ticks drop the duplicated unit (`yLabel` already carries it), which stops the
  y-axis title from being drawn over the tick values on narrow cards.

- **The VRAM donut's center label follows the theme.** PatternFly's
  `--pf-v6-chart-donut--label--title--Fill` is a fixed dark value, so the "64%" disappeared on the
  dark card. The theme now maps the donut title/subtitle and global chart label fills to
  `--sdz-text`/`--sdz-text-muted`. Link-style buttons also use the link tone (`#1d5ecf`), restoring
  AA contrast on the off-white card (brand `#2f6fdb` sat at 4.49:1).

- **The Runner Catalog page no longer alternates between the import view and the pre-import view
  on a two-replica control plane (#404).** The catalog snapshot and the leader's in-flight import
  state (including a failure) are kept in the shared Redis store instead of per-process memory, so
  any replica answers with the same `fetchedAt`, the same import percentage and the same `FAILED`,
  and a **Refresh** on one replica is seen by all. Imports are owned by the leader process: a
  process-local in-flight map, keyed by the destination SIF path, makes a duplicate **Import** of
  that module report the running import instead of launching a second one — including a request
  carrying a different catalog id that a refresh mapped to the same SIF stem, which reports
  `IMPORTING` at the live percentage and starts nothing — and the entry lives until the terminal
  status write has settled, so a retry during that write still sees the import instead of racing a
  second importer onto the same files. An **Uninstall** issued while that import runs, and an
  **Import** issued while the module is being removed, both answer `409 MODULE_IN_USE` ("import is
  in progress" / "an uninstall is in progress"), so a publish and a removal never interleave inside
  one process; retry once the operation finishes. A replica that has stopped leading answers
  `503 NOT_LEADER` to **Import** and **Uninstall** instead of dispatching a launch, deleting files
  or writing catalog state — including the failure path, whose `FAILED` can no longer overwrite the
  new leader's `IMPORTING` marker. The shared mirror is keyed by the destination SIF path rather
  than by catalog id — the path is the import resource — and each catalog entry's view binds that
  path's status to the entry's current id, so an id a catalog refresh remapped cannot show another
  entry's percentage or block the new path; a removal clears the mirror of its own path only, so it
  cannot erase a newer import's status, and removing one of two paths that share an id is never
  refused because the other path is importing. Admission, single-flight, reservation, the initial
  mirror write and the decision to dispatch are one synchronous block; the dispatch then awaits the
  module-directory `mkdir`, so leadership is re-checked across that await and again in the same
  synchronous block as the pull — a demotion observed there abandons the import before any temp
  bytes exist, releasing its reservation and writing neither files nor status. Every filesystem or
  mirror mutation reached after an await (each rename and unlink on the import and uninstall paths,
  each status write) is preceded by a fresh leadership check — as are the terminal cluster events
  and notifications, so a replica demoted while a terminal write is in flight announces nothing and
  mutates nothing further. A replica demoted before the publish rename abandons the import and
  leaves its temp files for the startup sweep (a demotion inside that final check can still publish
  the same digest-pinned artifact, since the process is being stopped anyway). The shared status key
  is display data only — an `IMPORTING` marker lives five minutes, refreshed on every progress
  write and by a best-effort heartbeat while the importing process still leads, so a slow layer
  pull or the 80 % → 100 % signature-verification step cannot let it lapse mid-import; a failure
  stays visible with no expiry; and an import interrupted by a leader restart stops showing as in
  progress after five minutes instead of forever. An import now always pins the digest the catalog
  last published rather than one replica's stale copy. Changing `SARDEENZ_RUNNER_CATALOG_URL` is
  picked up on the next load even though the shared snapshot has no expiry: a snapshot recorded from
  a different source is refetched from the configured one instead of being served indefinitely, and
  a snapshot fetched over plaintext `http://` while `SARDEENZ_ALLOW_INSECURE_CATALOG` was set is
  rejected on every load and refresh once that opt-out is turned off.
- **Instances of a worker that vanished before discovery are reaped (#403).** A worker that
  deregistered, or whose `info` key lapsed while no control plane was running, is in no pool, so
  every pool-gated reconciliation step skipped its ACTIVE, STARTING and ERROR instances forever:
  stop and a non-forced delete answered `worker <id> is unknown` and the ledger row never cleared.
  A new leader-only step treats a worker absent from _both_ the pool and the tick's completed
  `info`-key scan for `SARDEENZ_WORKER_VANISHED_AFTER_TICKS` consecutive ticks (default 3, about
  60–90 s) as gone: the instance becomes ERROR (`Worker <id> is no longer registered`), its
  endpoint and VRAM reservations are released, and its Postgres row is deleted. ERROR instances are
  retired only when the step itself selected them — one it transitioned before a cleanup failed, or
  an overdue start deferred into the step instead of timed out — and never a pre-existing ERROR row
  such as the ones the dead-worker path retains (#241). Ownership travels with the teardown: a
  retry interrupted by a follower tick, a failed scan or a transiently unreadable instance record
  resumes immediately instead of re-earning the window — an owned record missing from an inventory
  read keeps its ownership for up to `max(3, SARDEENZ_WORKER_VANISHED_AFTER_TICKS)` consecutive
  reads, because a tolerant read that skips an unreadable key is not evidence that another path
  retired it — and a worker the tick can see registered invalidates the proof before the instance
  inventory is read. The confirmation window, the in-flight teardown ownership and the
  once-per-absence announcement are held per control-plane process, so a leader handoff re-arms the
  window (it can only delay a reap, never hasten one) and a departure the handoff straddles can be
  announced once per replica. One `WORKER_LEFT` and one notification are published per continuous
  absence across both cleanup paths, and only once every instance was retired — a partial failure
  keeps retrying without claiming an episode, and an instance the dead-worker path failed to retire
  and this step finishes later adds no second event.
  A thrown or uncompleted scan is never evidence, the proof set comes from the scanned keys (a
  malformed info payload still proves registration), and in-pool OFFLINE workers keep going through
  the dead-worker path with their rows retained (#241).

- **A slow or queued model start no longer fails with `fetch failed` after about five minutes.** The
  control plane's built-in 300 s request timeout ended the wait for the worker's reply long before
  the 15-minute deploy budget, so a model still loading — or waiting behind another cold start on a
  single GPU — was marked `ERROR` while the worker kept loading, and reconciliation later stopped the
  engine it found running. The start request now waits for the configured deploy budget. If the reply
  is genuinely lost, the instance's error says how long it waited and that the runner may still be
  starting, instead of a bare `fetch failed`; reconciliation still resolves it by instance id.

- **Every control-plane replica now refreshes the read models each reconciliation tick.** With two
  Ready replicas behind one Service, a read could land on the follower, whose worker pool and memory
  budgets were only populated once at boot — so the dashboard's Models placement panel and Workers
  panel alternated between populated and "No GPU reported yet" / "No workers registered" despite
  `200` responses. The follower now runs `discoverWorkers`, `checkHeartbeats` and
  `refreshMemoryBudgets` every tick and prunes dead workers from its own read model (its budget
  refresh is restricted to the workers it currently lists, so a lingering memory report for a worker
  it no longer lists neither re-adds its budget nor reaches the BFF fallback snapshot), while every
  mutating step, cluster event, instance transition and the reconciliation-tick metrics stay
  leader-only. Leader step order is unchanged.

- **The Weights directory table now shows the `Config` hint for a directory whose
  `manifestHints.hasConfig` is true (#385).** The listing column previously rendered only format,
  sharded and tokenizer, so config presence was visible only after opening Details; the hint order
  now matches the modal and the label group shows all four hints instead of collapsing the last one.

- **The control plane no longer crash-loops on a fresh TLS data-store install: it waits once,
  bounded at 120 s, for the injected service-CA bundle before it opens a TLS data-store client
  (#384).** When `SARDEENZ_SERVICE_CA_PATH` was configured with a `rediss://` Redis URL or an
  `sslmode`-opted PostgreSQL URL and the service-ca operator had not injected the bundle yet, the
  eager read at client construction killed the pod and recovery depended on Kubernetes restart
  backoff. Startup now proves all the material it will read — the CA bundle when either data-store
  client opts into TLS, and the serving cert/key when TLS serving is configured — in one
  `waitForFile` call before construction, so the total stays inside the 150 s startup probe.
  Plaintext runs with TLS serving unset, and runs with the knob set but plaintext data-store URLs
  and no serving TLS, still start with no wait; expiry remains a loud error naming the missing
  path.

- **`ApptainerLauncher.stopChild` resolves a child that emits `exit` synchronously inside
  `kill('SIGTERM')` (#387).** Both stop timers are now armed before the listeners are wired and
  the signal is sent, so a synchronous `exit` clears two initialized timers instead of throwing a
  temporal-dead-zone `ReferenceError` that rejected the teardown; the resolved stop leaves no
  timer behind (the un-`unref`'d backstop included). A `kill` that throws now rejects `stop()`
  after clearing both timers, since the signal was never delivered.

- **A DELETE of a model whose deploy has committed its Postgres row but not yet created its first
  Redis instance no longer removes the row out from under the launch (#171).** `POST
/api/v1/models` now holds a process-local per-model deploy claim — symmetric to the #140 delete
  claim — from just before `modelRepository.create` until `deployFromRecord` settles, and the
  DELETE record-only fast path (zero visible instances plus a row) answers `409 INVALID_STATE` with
  `details.reason: operation-in-progress` while that claim, or an add-instance/start launch claim,
  is held. This closes the last interleaving of the orphaned-runner class #140 targeted (a live
  runner with no model row); the claim is released on every exit path — success, synchronous
  placement failure and row rollback.

- **The `monitoring` CI job's `promtool check rules` step now reads the file the extractor wrote
  (#341).** `tests/deployment/verify-prometheus-rules.mjs` honours `RULES_OUT` — an explicit
  `--out` still wins — instead of relying on `os.tmpdir()`, which is `/tmp` on a GitHub runner and
  not the `$RUNNER_TEMP` the verify step reads, so the job died with
  `path '.../sardeenz-prometheus-rules.yaml' does not exist`. The extractor step sets
  `RULES_OUT: ${{ runner.temp }}/sardeenz-prometheus-rules.yaml`, so both steps name one file —
  on the step, because the `runner` context is not available in a job-level `env:` and using it
  there fails the workflow at validation time with zero jobs. The local default stays
  `/tmp/sardeenz-prometheus-rules.yaml`.

- **A Redis loss no longer destroys the durable record of live runners: the leader re-adopts them
  from the Postgres ledger (#241).** A new `StateRecoveryService` runs on every leader tick after
  the missing-runner probe and before the instance-table step, unions the ledger's `worker_id`s
  with the worker pool, takes one `GET /runners` snapshot per reachable worker and classifies every
  row Redis no longer holds a record for: a READY runner is re-adopted through a new `SET NX`
  lifecycle primitive (the CAS map has no `PENDING → ACTIVE/SLEEPING` edge) with its memory holds
  and, when awake, its routing endpoint rebuilt via `refreshModelRoutingState`; a worker that
  cannot be reached or a runner that is not READY is inconclusive and the row is kept. Row pruning
  and runner reaping are now permanently evidence-based: `reconcileInstanceTable` deletes a row
  only when its worker is reachable and does not list the instance, `handleDeadWorkers` no longer
  deletes ledger rows at all, and the reverse sweep's claimed set is Redis records ∪ ledger rows
  (with the mass-divergence refusal now keyed on "nothing claimed"). Protocol comes from
  `models.runner_type` through a strict catalog lookup that defers adoption instead of defaulting
  to `openai`. A worker that never returns leaves its rows in place with a new
  `RECOVERY_STALLED` cluster event after `SARDEENZ_RECOVERY_STALLED_TICKS` consecutive ticks
  (default 10) plus `sardeenz_control_plane_recovery_stalled` and
  `sardeenz_control_plane_recovery_verdicts_total{verdict}`; the operator remedy is the existing
  leader-gated model delete. A row the per-tick adoption budget leaves unclassified keeps its
  stall episode untouched rather than being cleared. The unclaimed-runner counter's `refused` label
  is split into `refused_row_guard` and `refused_runner_sweep`.

- **The BFF ends every hijacked stream on shutdown, so `app.close()` no longer waits for a client
  that never hangs up (#256 follow-up).** The three routes that take over the raw socket —
  `/api/events` (Redis-backed SSE relay), `/api/models/:name/logs` +
  `/api/models/:name/instances/:instanceId/startup-logs` (control-plane log tail) and
  `/api/inference/chat/completions` (streaming chat proxy) — are invisible to Fastify's request
  lifecycle: `server.close()` waited for the client to disconnect, which an open dashboard tab never
  does, so a rolling restart would sit on `SIGTERM` until the pod's grace period expired.
  `dashboard/server/routes/hijacked-streams.ts` now exposes one per-instance closers set that each
  of the three routes registers its existing cleanup in (and removes it again when the stream ends);
  a single `preClose` hook runs them — unsubscribing the Redis subscriber, destroying the upstream
  pipe, releasing the inference concurrency slot and ending the response — before the listener
  stops, each closer in its own try/catch so one failure cannot skip the rest and hang the close.
  Clients see the stream end and reconnect to whichever replica takes over. This was also the
  deterministic e2e failure: `dashboard/e2e` tears the fixture BFF down with `SIGTERM` and waits 2 s,
  so a BFF that never exited stayed alive holding the connection the new disconnect-abort path
  leaves in undici's pool — a socket dialled for a cancelled request that never carried one, which a
  server cannot reap — and `MockControlPlane.close()` then blocked on it until the 30 s test deadline
  (`models.spec.ts:379`, `Tearing down "mockControlPlane" exceeded the test timeout`). Shutdown now
  completes in ~15 ms per stream type; regression coverage in `server/__tests__/server.test.ts`.
- **BFF buffered upstream calls now time out and abort on client disconnect, and the
  ErrorBoundary covers the auth pages and providers (#256).** Every buffered-JSON BFF upstream
  call — control plane, Prometheus, the inference health probe — is bounded by the new
  `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` (default `20000`, deliberately above the control plane's
  own 15 s catalog-source fetch bound so a slow-but-valid catalog refresh is not aborted at the
  BFF after the control plane already succeeded) and by the browser request's own
  disconnection: `dashboard/server/clients/upstream-signal.ts` composes both with
  `AbortSignal.any` (the disconnect half hangs off `reply.raw` 'close'/'error', because
  `request.raw` 'close' fires when a POST body finishes being consumed), and every buffered
  handler in `routes/models|cluster|workers|catalog|notifications|weights|metrics` threads the
  signal through its client call. A timeout maps to the existing 504 `UPSTREAM_TIMEOUT` (and so
  now triggers the read routes' Redis fallback instead of hanging for undici's ~300 s default),
  a client disconnect rethrows without a 5xx, and genuine network faults keep their 502. The
  inference/SSE streaming routes — including `model-logs`' `proxyRequest` passthrough — stay
  untimed on purpose. The dashboard's `ErrorBoundary` also moves to
  `src/components/ErrorBoundary.tsx` and gains a second, hoisted instance around the whole
  `<Routes>` tree: a render exception in `/login`, `/oauth/callback`, `ProtectedRoute`, the
  Degraded/EventStream/Notification/InferenceWorkspace providers or `AppLayout` now shows the
  fallback instead of a blank screen, while the page-level boundary inside `AppLayout` is kept
  for page-crash containment.
- **Runner-contract conformance covers the conflict and crash paths, and both shims'
  `_health_poller` lifecycle is unit-tested (#252).** The shared suite grows from 8 to 13 named
  cases (25 tests): `/sleep` and `/memory-report` `409` while `STARTING`, vLLM's in-flight-request
  `/sleep` guard — declared by a per-adapter capability flag, so no case is keyed on a shim name —
  `ERROR` surfaced in `/health` after the engine dies, and `/wake` from a non-sleeping runner
  pinned at today's `200`, a deliberate divergence from `engine-runner.yaml` recorded in
  `runners/conformance/README.md` with the follow-up. Both shims gain three `_health_poller` cases
  (startup death, post-`READY` death, death while `SLEEPING`) driven directly with the poller's
  ticks elided, and both engines' real sleep/wake calls are asserted over `httpx.MockTransport`
  (`POST /sleep?level=1` / `/wake_up`; repository `unload` / `load`). Tests, test-only adapters and
  docs only — no runner runtime behaviour change.
- **The lint gate no longer lints the gitignored mkdocs output (#314).** `make docs-build` writes the
  rendered site to `site/` (`.gitignore:82`), which `eslint .` then descended into: the generated
  JavaScript produced ~1454 errors unrelated to any change, poisoning the next `make lint`. `site/`
  is now in the flat config's global `ignores`; nothing else was added, so ordinary build output
  stays linted. Found during #266 verification.
- **Cutover barrier now honours an expired proxy presence lease (#322).** Both presence reads in
  `RoutingMapService.cutoverEndpointAndWait` coerced Redis's `null` (a key whose TTL elapsed) with
  `Number(null)` → `0`, a finite timestamp "connected at the epoch", so a proxy that had already
  disconnected still counted as serving: the `SCAN`-then-`GET` snapshot demanded an
  acknowledgement from a departed process, and the poll loop never dropped it from `outstanding`.
  A lapsed keepalive therefore turned a healthy move into a 30 s stall ending in a spurious
  `traffic cutover barrier timed out`. A single `presenceTimestamp()` coercion now maps a missing
  or empty value to `NaN`, so the barrier returns `true` as soon as the last unacknowledged
  proxy's lease expires. No timeout, poll cadence, Lua mutation or ack cleanup change.
- **Cross-family inference and readiness now 404 before any parking, wake or forward (#246).** The
  proxy compared a request's path-prefix family with nothing: an `oip`-tagged model invoked through
  `/openai/v1/...` (or the reverse) was parked, woken and then forwarded to an engine that cannot
  serve the canonical path. Resolution now rejects an entry whose `protocol` tag is the other
  family's with the proxy's own `404` (`type: "model_not_found"`, message
  `model not found under this protocol family: <model>`), and the lease-time re-check closes the
  protocol-only-change window for an active entry; the `/oip/v2/models/{model}/ready` probe applies
  the same rule. A wrong-prefix request no longer reaches an engine, no longer fires a wake, and no
  longer extends the model's inference-recency clock. No contract, config, metric or `error_type`
  vocabulary change.

- **Phantom device-memory series are dropped from `/metrics` (#254).** Reconciliation only ever
  `.set()` the three `sardeenz_control_plane_device_memory_bytes{worker_id,device_index,state}`
  series per device, so a worker that left the cluster — or whose memory report stopped arriving
  — kept its last VRAM values forever. Each pass now diffs the worker/device pairs it wants
  against the pairs it emitted last time and removes the difference, treating a stale budget (no
  report within `SARDEENZ_WORKER_HEARTBEAT_TIMEOUT_SECS + SARDEENZ_RECONCILIATION_INTERVAL_SECS`,
  60 s at the defaults) exactly like absent telemetry: a departed worker or a stale report leaves a
  gap in `/api/metrics/memory` and `memory-history` instead of a frozen plateau, and the series set
  no longer grows with the worker flap.

- **Crashed workers no longer flap between joined and lost (#240).** Only a worker's `heartbeat`
  key was volatile; `workers:{id}:info` and `workers:{id}:memory` lived forever, so every
  reconciliation tick re-discovered the corpse from `info`, published `WORKER_JOINED` + "Worker
  joined", immediately reaped it again with `WORKER_LEFT` + "Worker lost", and repeated every
  interval — also keeping a phantom memory budget for the dead worker alive for the dashboard. The
  worker agent now writes all three keys with the same TTL (four heartbeat intervals,
  `PEXPIRE`-refreshed on every successful heartbeat tick) and re-registers when its `info` key has
  vanished, so a worker that recovers from a liveness timeout rejoins instead of staying invisible;
  the leader additionally deletes a reaped worker's `info`, `heartbeat` and `memory` keys
  (`WorkerPoolService.deleteWorkerState`), logging a warning and still completing the reap when
  Redis rejects the delete (the deletion is retried when the next reconciliation tick rediscovers
  the worker from its `info` key). `worker:{id}:detail` keeps its own
  120 s TTL. Rolling upgrade: a worker image older than this change cannot re-register after being
  reaped and needs a restart; an older control plane works unchanged with a new worker. No contract,
  API, config or metric change; the phantom Prometheus gauge series for departed workers (#254) are
  untouched.
- **Piggybacked parkers fast-fail when the wake trigger fails (#245).** The first parker for a
  sleeping model still returns its 503 "wake trigger failed: …" immediately, but it now also
  publishes the failure to the herd: `pending_wakes` entries carry a `watch::Sender<WakeState>`
  (new terminal state `Failed`), acquired in the same critical section as the membership test, so
  requests that joined during the in-flight trigger window abort at once with
  `503 model_unavailable` ("wake trigger failed for <model>", generic wording — no control-plane
  detail) instead of hanging until `SARDEENZ_PARKING_TIMEOUT_SECS` (default 120 s). The entry is
  still removed so the next arrival retries, and a new counter
  `sardeenz_proxy_wake_herd_fastfail_total{model}` records aborted piggybackers. A dropped wake
  sender is deliberately not terminal: routing-state transitions and the parking deadline still
  own those outcomes. Documented residual race: a `Resolution::Starting` request landing after the
  failure-side removal subscribes to nothing and keeps the old deadline-bound behavior. No
  contract, config or error-status change.

- **Model wake answers `202` before victim eviction (#242).** `POST /api/v1/models/{modelName}/wake`
  no longer awaits victim teardown inside the request: after the
  `SLEEPING → STARTING` transitions, the routing-map refresh and the wake notification, the record
  lookup, the per-instance shortfall/eviction loop and the `wakeModel` dispatch run in one detached
  task and the existing `202` is returned immediately. Previously each victim could hold the request
  for up to `SARDEENZ_SLEEP_TIMEOUT_SECS` (default 300 s) of drain, so clients — including the
  proxy's 5 s wake-on-request path — timed out and retried into a `409 operation-in-progress`. The
  loop stays sequential per instance (instance N+1's victim selection reads snapshots taken after
  instance N's eviction settled), the `202` body and the `STARTING` timing are unchanged, and the
  model claim is released in the detached task's `finally` — closing a pre-existing leak where a
  failing record or instance query left the model claimed until process restart. The existing
  eviction-failure and `Background wake failed` logs are kept, plus a new
  `Background wake orchestration failed` log; no contract or response-shape change.

- **Worker start is idempotent per `instanceId` (issue #288).** A repeat `POST /runners` for an
  instance that already has a runner now answers `200` with that runner's endpoint and
  `reused: true` instead of launching a second `apptainer exec`; a start that arrives while the
  first is still cold-starting joins it (one spawn, both callers get the endpoint). `201` now means
  "this request spawned the process". A repeat with a _different_ launch spec — or a previous launch
  whose process could not be confirmed dead — answers `409` naming the colliding `runnerId`, and the
  retained ("zombie") launch can be cleared with `DELETE /runners/{runnerId}` or is stopped
  automatically before a retry proceeds. Every `Started runner …` line now carries `pid=`, so a
  duplicated log block (same pid twice) can no longer be mistaken for a duplicated process
  (different pids for one `instanceId`). A retained failed launch is also contract-visible now:
  `GET /runners/by-instance/{instanceId}/status` answers `200` with
  `{ instanceId, runnerId, state: 'FAILED' }` (no endpoint) instead of `202 STARTING`/`404`, so the
  control plane learns the `runnerId`; reconciliation then stops it and reaps the instance as
  `runner-stopped` without waiting out the absent grace, and a move stops it before failing the
  replacement. Worker-agent contract `0.1.5` (the `FAILED` lookup state is part of the same
  unreleased change); retained launches stay out of the `GET /runners` registry.

- **Instance teardown can no longer drop the record of a possibly-live runner silently (#286).**
  `ModelLifecycleService.removeInstance` now requires a `RunnerDisposition`
  (`runner-stopped` | `runner-absent` | `not-dispatched` | `worker-unreachable` | `operator-forced`),
  so the compiler enumerates every teardown path instead of relying on review discipline. The two
  unconfirmed dispositions (`worker-unreachable`, `operator-forced`) log one structured error and
  publish a `RUNNER_ORPHANED` cluster event when the record actually claims a worker/runner; the
  `?force=true` stop/delete paths are therefore audited in the dashboard's Recent events instead of
  being visible only as a `warn` log line. Publishing is fire-and-forget and can never fail a
  removal, and it happens only after the record's `DEL` succeeded — a failed delete reports
  nothing, because nothing was dropped. The leaks this closes are the ones the Gate 9b run
  observed: a runner left holding VRAM with no control-plane record naming it.

- **Worker honors `SARDEENZ_RUNNER_CATALOG_URL` (#289).** A stock `deployment/` worker could
  never advertise `kvCacheElasticSharing: true` — the env var was unset and the loader accepted
  local paths only — so Phase 5 co-location was unreachable on a fresh install, silently. The
  worker now shares the control plane's catalog semantics: the same variable, the same official
  `runners.yaml` default, http(s) fetch with the `https`-only gate
  (`SARDEENZ_ALLOW_INSECURE_CATALOG`, default `false`), a 10 s timeout, no redirect following,
  and a 1 MiB response cap; local paths and `file://` are unchanged. Load failures stay
  non-fatal, and startup now warns once per unresolved runner type (empty URL, catalog without
  an entry, or a catalog that did not load) instead of failing quiet. The loader moved to
  `runners/dev-worker/src/runner-catalog.ts` so it is unit-tested. Docs:
  `docs/usage/runner-catalog.md`, `deployment/sif-runner/README.md`.

- **Single-replica rollouts deadlock for `sardeenz-control-plane` (leader
  election) and `sardeenz-worker` (exclusive GPU).** `/readyz` intentionally
  reports 503 for a follower (`control-plane/src/health/probes.ts`), so with
  the default `RollingUpdate` the surge pod can never become Ready while the
  old pod holds the Lease and the rollout wedges until an operator kills the
  old ReplicaSet; the worker deadlocks the same way on its GPU reservation
  (a crash-looping old pod keeps holding the device). Both Deployments now use
  `strategy: Recreate` (like PostgreSQL/Valkey); the worker keeps its 60s
  termination grace, so in-flight runners still drain before the pod exits.
  Deployments applying these manifests should expect one Recreate-style
  rollout (brief availability gap per update, instead of a wedged rollout).

- **Worker image build fails on the (now always-empty) nested `node_modules`
  COPY.** `npm ci --omit=dev --include-workspace-root=false` hoists every prod
  dependency of `@sardeenz/dev-worker` into root `node_modules` under the
  current lockfile, leaving `runners/dev-worker/node_modules` empty; BuildKit
  refuses a `COPY` of an empty stage directory, which broke the first worker
  image build since 2026-09-08 (dependency-tree drift from #229/#231/#272
  removed the last nesting conflict). The dead `COPY` line is dropped — the
  runtime resolves `@sardeenz/types` through root `node_modules`' workspace
  symlink plus the copied `package.runtime.json`.

- **M17's architecture decisions are recorded as ADR-027 and ADR-028.**
  [ADR-027](docs/architecture/adrs/adr-027-shim-memory-device-scope.md): shim
  `/memory-report` figures are device-scope observations, not attributions — consumers must
  branch on `attribution` before aggregating (implements #244's decision; the per-runner
  display rule is Phase 5's). [ADR-028](docs/architecture/adrs/adr-028-drain-signal-semantics.md):
  the drain signal is two-valued (count | unknown), fail-open on unknown at the shim guard and
  the control-plane drain loop, and the 409-in-the-drain-window ERROR landing is deliberate
  (implements #239's recorded semantics). The launcher's per-probe health budget
  (#243, `healthProbeTimeoutMs`) is documented in
  [runner-contract.md](docs/architecture/components/runner-contract.md).
- **Phase 5's architecture decisions are recorded as ADR-029, with ADR-027/ADR-011 follow-ups.**
  [ADR-029](docs/architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md): co-location
  never changes the sleep contract — sleeping instances keep their VRAM holds and stay full
  members of their device's co-location group, the wake pre-check is per-device and excludes
  the waker's own hold, oversubscription is capped as a percent of the device's KV-pool total
  (`SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT`, default 50, `0` disables) with the
  `freeBytes`-is-virtual-capacity residual gated on the Gate 9b NVML reality check, and
  pool-pressure victims are **STOPPED — never slept** — via a deliberately drain-free stop
  (sleep keeps holds, so it cannot relieve pressure; ADR-028's drain semantics untouched,
  operator-initiated stops still drain). The pressure trigger is the system's first non-demand
  eviction trigger and ships disabled. ADR-027's Status/Decision 5 now record the #278 display
  rule as shipped (no longer deferred); ADR-011's Status notes the ADR-029 amendment and its
  Decision section documents the elastic co-location branch inside step 3's capacity filter.

- **Phase 5: co-location placement policy (issue #276).** A model may now opt in to kvcached
  elastic co-location (`allowCoLocation` on the deploy request / model configuration, dashboard
  deploy-form switch): the placement pipeline may place its instances on a device past naive
  byte-sum capacity when every instance already resident on that device (including sleeping
  ones — they keep their holds) belongs to a runner type declaring `kvCacheElasticSharing` on
  the target worker, and the device reports a kvcached pool. Headroom is
  `min(freeBytes + preallocBytes, (SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT / 100) × poolTotal)`
  (integer percent, default **50**, `0` disables elastic headroom; new control-plane env wired
  through `deployment/`). The capability guard is fail-closed — an unresolvable co-resident
  (deleted model record, worker no longer reporting the runner type) counts as non-elastic and
  blocks co-location, so non-kvcached runners are never silently co-located (the phase-4 OOM
  guard). `placeFixed` (move) applies the same rules and still never evicts. The wake
  pre-check is now per-device and excludes the waking instance's own hold (sleep never
  released it, so the old worker-wide sum produced a phantom shortfall), and wake eviction
  victims are scoped to the waker's device co-location group (`coLocationGroup` in
  `placement.ts` — the single derivation, also the #277 import surface), sized per device
  (`requiredMemory / tensorParallel`) and bounded by `SARDEENZ_EVICTION_MAX_PER_CYCLE`;
  legacy instances without `deviceIndices` keep the worker-wide fallback. The cap env is
  validated at boot (integer percent 0–100, otherwise the control plane refuses to start —
  `SARDEENZ_SIF_IMPORTER` posture), any unknown-placement (null/empty `deviceIndices`)
  resident on the worker — including an ERROR instance that retains a reservation hold —
  fails the elastic guard closed, and `freeBytes + preallocBytes` is clamped to the pool
  `totalBytes` at consumption (belt-and-braces: unreachable while the boot validation keeps
  the cap at ≤ 100, pinned for direct constructions with a wider cap). New migration
  `control-plane/migrations/008-add-allow-co-location.sql`; `DeviceInfo.kvCache` telemetry now
  documents its two placement consumers (the #276 elastic co-location headroom branch and the
  #277 shared-pool pressure evaluator) — all other consumers, and all non-elastic placement
  math, still treat it as telemetry only.

- **Phase 5 plan document: `docs/project/phase5.md` (issue #279).** The phase doc linked from
  `overall-plan.md`'s Phase 5 section: the phase's objective and
  design notes (#276 co-location placement policy, #277 shared-pool pressure response, #278
  consumer-side attribution rule), and the **Gate 9b recipe** — the deploy-only,
  control-plane-driven co-location verification procedure that complements the worker-driven
  Gate 9 (which asserts `deviceIndex` only): deploy two `allowCoLocation: true` vLLM models
  pinned to one device through the CP, assert both instances ACTIVE and both runners'
  `/memory-report` carrying `kvCache` blocks satisfying the `KVCachePoolStats` partition
  invariant (`totalBytes = usedBytes + preallocBytes + freeBytes`), an optional
  concurrent-inference smoke, and a required NVML reality check (freeBytes is unbacked virtual
  capacity, so the ratified headroom formula can count it twice — acceptance measures actual
  device usage under concurrent inference, not only placement success). Also:
  `overall-plan.md`'s Phase 5 section now points at the phase doc, and `phase4.md`'s
  deferred-OOM-guard sentence is closed (the guard lands as Phase 5: #276, #277 and #278 are
  all merged onto this phase branch); `docs/project/status.md` is synchronized by the phase
  docs commit (Phase 5 flips from Next to implemented-on-branch, the deploy-only list gains the
  Gate 9b run + live pool-pressure + migration-008 entries, and the #244 residual follow-up is
  closed). A description-only contract reword rides along:
  `WorkerModelInfo.memoryUsedBytes`'s absence clause now also covers a co-located device-scope
  row deliberately dropped post-#278.
- **Phase 5: shared-pool pressure response (issue #277).** The reconciliation tick gains an
  `evaluatePoolPressure` step (directly after `refreshMemoryBudgets`): when a device's
  kvcached pool stays at/above `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT` (integer percent,
  default **90**) of `kvCache.totalBytes` for `SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS`
  (default **3**) consecutive ticks, the control plane reclaims capacity through the existing
  `EvictionEngine` — the system's first memory-pressure eviction trigger (eviction is
  otherwise demand-only). Victims are drawn ONLY from the pressure device's co-location group
  (`coLocationGroup` in `placement.ts` — the single derivation, imported; a pressure event on
  device D never tears down a co-tenant on device E), with a solo-device guard (a device with
  a single resident cannot be relieved by evicting it).
  Victim action = **stop** (decision 2026-11-13): the existing reconciliation-native teardown
  — `stopModel` (deliberately **drain-free**: the null runner client skips `waitForDrain`, so
  pressure relief cuts in-flight requests instead of waiting on the traffic causing the
  pressure; the shim-side stop still gives the runner its SIGTERM grace), then best-effort
  `stopRunner` process reap (404-tolerant; a non-404 failure reclassifies the stranded STOPPED
  record as observable ERROR), instance record removed, holds released by `stopModel` itself
  — sized by configured `requiredMemory` (the sizing overshoot for a pool-sized problem is
  accepted); the wave's `requiredBytes` targets the excess above
  `SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT` (integer percent, default **75**, must stay
  below the threshold — both percents resolve to their defaults before the boot cross-check).
  The fired devices of one tick share one `SARDEENZ_EVICTION_MAX_PER_CYCLE` budget (N fired
  devices can no longer evict N× the cap), the wave instruments `evictionDuration` like the
  other eviction paths, and the engine's circuit breaker is shared with the deploy/wake paths,
  never bypassed; each stopped victim logs a wave record, sends a danger notification, and
  publishes the first `EVICTION_TRIGGERED` cluster event (existing enum, no contract change).
  Telemetry-tolerance is structural: stale budgets, devices without a `kvCache` block, and
  zero pool totals never trigger. The whole evaluator is off until
  `SARDEENZ_POOL_PRESSURE_ENABLED=true` (shipped `'false'` in `deployment/`; leader failover
  resets the in-memory debounce counters — the conservative direction).

- **vLLM runner shim: the active-request scrape now matches real `/metrics` text (issue #239).**
  It matched `"vllm:num_requests_running "` with a trailing space, but vLLM exports these gauges
  with labels (`vllm:num_requests_running{model_name="…",engine="0"} 8.0`), so the line never
  matched: `GET /health` reported `activeRequests: 0` whenever metrics were reachable, and the
  `POST /sleep` guard (`active > 0` → 409) never tripped — a sleep offloaded weights out from
  under in-flight generations. A new pure parser (`metrics.py`) matches the metric name followed
  by `{` or whitespace (never a `_`-suffixed sibling such as `_total`/`_bucket`), sums every
  label series (TP/DP emit several), requires **both** the running and waiting series to be
  present (a half-parsed scrape is not a drain signal), maps any non-finite sample to `None`
  before the final `int()`, and leaves the existing fail-open rule untouched: an unreadable
  scrape is still `None`, which skips the guard and lets the sleep proceed. Two consequences are
  user-visible and accepted: a request that starts in the control plane's drain→sleep window now
  turns a previously "successful" sleep into a 409 → instance ERROR (a loud failure instead of
  destroyed generations; no CP-side drain retry is in scope), and a scrape that returns 200 with
  an unrecognized body now behaves like a failed scrape — the control plane drains until
  `sleepTimeoutMs` expires and the sleep then fails with a 504, landing the instance in ERROR.
  **Release gate:** capture a live vLLM 0.26 `/metrics` body on a GPU runner and confirm the
  parser's shape assumptions before relying on the drain behaviour in production.

- **Dev worker: a runner that accepts the `/health` connection but never answers can no longer
  hang the serialized cold-start chain (issue #243).**
  `defaultHealthCheck` now forwards an `AbortSignal` into its `fetch`, and `waitUntilHealthy`
  races every probe against an abortable per-probe timer (`healthProbeTimeoutMs`, default 5 s on
  the launcher config — no new `SARDEENZ_*` env var) before treating it as a null (not-yet)
  result, so a wedged probe can never exceed the budget and the 15-minute health deadline keeps
  being re-evaluated (deadline granularity degrades to ≤ `healthProbeTimeoutMs` +
  `healthIntervalMs`, ~6 s — immaterial at 15 minutes). A `hasExited()` re-check after each null
  probe fails fast on an exit observed while a probe was wedged. Previously the first hung probe
  bypassed both the exit check and the deadline forever, and with `serializeColdStarts = true`
  one wedged start blocked every subsequent launch on the worker.

- **Dev worker: `startRunner` reserves the instance slot before its first await, the fire-and-
  forget memory-report push no longer risks an `unhandledRejection`, and multi-device
  start/stop/exit pushes one coalesced memory report per tick (issue #257).**
  The "reserve up-front" comment was not true: the `has()` conflict check was followed by the
  awaited port allocation before the slot was written, so two concurrent `POST /runners` calls
  for one `instanceId` both passed, both launched, and the second overwrote the first — leaking
  its record, ports and ledger memory. The reservation (and the model-set registration) now
  happens synchronously before `allocatePorts()`, inside a `try` extended to cover the
  allocation phase, so a port-allocation failure rolls the just-reserved slot back instead of
  stranding the `instanceId` behind a permanent `ConflictError`; the catch's `usedPorts` delete
  is guarded on nullable pre-declared port bindings so it cannot mask the original error.
  `allocateMemory`/`freeMemory` are ledger-only now; the publish moved to a new
  `WorkerRegistration.pushMemoryReportOnce()` — a microtask-coalesced (never a timer, keeping
  the staleness-check freshness) single push per tick with a logged `.catch` instead of an
  unhandled rejection. A tensor-parallel start across N devices builds and pushes one report
  carrying the final ledger state (per-device `floor(requiredMemory / devices.length)`
  arithmetic unchanged) instead of N near-identical reports.

- **Fail-closed token gate rejects whitespace-only tokens (issue #268).** The #234 startup
  checks used plain truthiness, so `SARDEENZ_API_TOKEN=" "` (a Secret created with a blank
  value) booted a service whose bearer auth was effectively a one-character guess. Both gates —
  the control plane's `SARDEENZ_API_TOKEN`/`SARDEENZ_WORKER_TOKEN` pair and the dev worker's
  `SARDEENZ_WORKER_TOKEN` — now test `token.trim()`. The stored value is deliberately not
  trimmed, so a token configured with surrounding whitespace keeps matching byte-for-byte.

- **Dashboard: models placement — single model list per GPU card.** The card previously
  listed every model twice: once as the legend chips under the stacked bar, again as the
  per-model action rows. The legend chips row is removed; the action-row list is the single
  list and renders for every user (the sleep/wake/move/stop dropdown is admin-only). "Other"
  and "Free" ride at the bottom of that list as legend rows without a kebab, styled like the
  model rows. The now-unused `legend.segments`/`legend.viewModel` i18n keys are dropped.

- **Dashboard: Models placement tooltips — model name only, no instance id (#206).** The card
  view's stacked bar now uses a custom tooltip that strips the `#instanceId` suffix from the
  nivo segment key, so hovering a colored segment shows the model name and measured bytes only.
  The compact view's inline bar gains the same hover tooltip as the cards: every model with its
  color, sleeping moon and bytes, plus Other/Free when present. Compact segments carry the
  served display name (`WorkerModelInfo.displayName`) instead of the raw model key.

- **Models placement legend tooltip (cards view).** Hovering the model legend showed the raw
  i18n key `overview.modelsPlacement.legend.segments` as its title: `cluster.json` carried two
  duplicate `"legend"` blocks and JSON parsing keeps the last duplicate, which lacked the
  `"segments"` entry. The duplicate block is removed (the survivor keeps all keys). The tooltip
  is also anchored per legend chip now — one Tooltip per chip/Other/Free entry — so the full
  VRAM breakdown appears right above the hovered chip, matching the stacked-bar tooltip
  behavior, instead of top-center of the legend row.

- **Runner shims: `/memory-report` reports the whole-device used memory with a machine-readable
  scope (issue #244).**
  The shim process never allocates CUDA memory through torch's caching allocator (the engine is a
  child subprocess), so `torch.cuda.memory_reserved()` was effectively always 0 and the
  "prefer this process's reserved pool" branch was dead by construction in the two-process
  topology — the figure was silently the whole-device read, double-counting co-located runners.
  The dead branch is deleted; both shims report `max(0, total − free)` from `mem_get_info` with
  the new optional `attribution: "runner" | "device"` field on `DeviceMemoryUsage`
  (engine-runner contract), emitting `"device"`. The runner-stub emits `"runner"` for its
  own-ledger figure. No in-repo consumer reads `attribution` yet — an absent value means unknown
  scope (legacy images), and the per-runner display rule it enables belongs to Phase 5; the
  worker's NVML path remains the process-attributed authority and is unchanged.

- **Runner shims: blocking torch/kvcached memory reads move off the event loop (issue #253).**
  Both shims' `GET /memory-report` and `POST /sleep` handlers called the synchronous
  `memory_report()` inline from `async` code, so a slow `torch.cuda.mem_get_info` query under
  device contention, or a contended kvcached shared-memory
  `flock`, froze the event loop — stalling `/health` for the launcher probe and the shim's own
  liveness poller (a stalled shim could read as wedged and trip restart logic). The four call
  sites now hand it to the default executor —
  `await loop.run_in_executor(None, functools.partial(memory_report, args.device_type))` — the
  same pattern as the ONNX `session.run` offload. `memory_report` itself stays synchronous and is still
  called exactly once per request; the 409 paths, response shapes and `deviceMemoryFreedBytes`
  value are unchanged. The shims' app-level test coverage is also tightened (`tests/test_app.py`:
  the real `create_app` over the conformance doubles, `httpx.ASGITransport` on the test's own
  loop, no new dependency). Both shims already had app-level coverage — `runners/conformance/`
  builds each real `create_app` over the same doubles under `TestClient` — so what is new is
  narrower and stated as such: `ASGITransport` runs the loop on the test's own thread, where
  `TestClient`'s anyio portal thread hides it, making the executing thread observable for the
  first time; vLLM's `test_core.py` has driven the guards through `TestClient` since #239. The harness pins the off-loop thread
  identity, the single `/sleep` read, and `/health` staying responsive behind a 150 ms report
  read.

- **Per-model VRAM display no longer double-counts device-scope memory under co-location
  (issue #278 — closes the #244 residual).** `attribution` (M17, ADR-027) gains its first
  executable consumers, and none of them sums a device-scope memory row into a per-instance
  figure. The worker-agent contract's `InstanceMemoryMeasurement` gains the same optional
  `attribution: "runner" | "device"` field the engine-runner contract has had since M17, so a
  per-instance row can state its own scope; the worker's no-NVML ledger path
  (`getLedgerInstanceShares`) promotes a whole-device figure into an instance row only while its
  runner is the device's sole record and drops it once anything co-resident claims the device
  (residency decided from runner records, never bytes — a sleeping co-tenant still blocks
  promotion), and NVML rows are stamped `"runner"` at report assembly. The control plane
  scope-checks every per-instance summation site through one shared helper
  (`sumInstanceMeasurementsByInstance`): `runner`-scope rows sum; a `device`- or unknown-scope
  row is kept only while it is its device's sole >0-byte row, else dropped — so the two route
  loops (`/api/v1/cluster/memory`, `/api/v1/workers/:workerId`) and `getMeasuredByInstance`
  (which feeds the models routes' `currentMemory`) emit figures that can never double-count, and
  a malformed `attribution` drops the field (row kept, treated unknown → device-conservative)
  instead of rejecting the report, and the worker clamps a malformed runner-supplied
  `attribution` to absent so its outbound report stays schema-valid. The dashboard renders the
  already-deduped figures: dropped
  bytes surface in "Other", whose clamp keeps the bar honest. User-visible effect: two
  co-located models on a worker without NVML used to render two ~whole-device bars on one card
  (e.g. 20 GB of "model" on a 16 GB GPU with Other clamped to 0); the shared device now shows
  only the genuinely per-runner figures plus the residual in "Other". Legacy workers that do not
  label a scope lose per-model display for unlabeled co-located rows until they upgrade (the
  conservative direction); unlabeled sole-resident rows keep displaying.
- **`make lint` no longer fails on scratch files in the gitignored `logs/` directory (#306).**
  ESLint's ignores list (`eslint.config.js`) and `.prettierignore` now exclude `logs/`, matching the
  `.gitignore` entry — `eslint .` walks the whole tree (ESLint 9 does not read `.gitignore`) and
  previously linted throwaway verification scripts parked there, so a pre-commit gate could fail for
  reasons unrelated to the change under review. TypeScript and Vitest cannot see `logs/` by
  construction (reference-scoped `tsc --build`, workspace-project Vitest), so only the two globbing
  tools needed the ignore; `docs/development/setup.md` records why.
- **control-plane:** the remote-catalog fetch streams the response body and refuses anything
  over 1 MiB (matching the worker loader from #289), on the success and error paths, so a
  hostile or broken catalog origin can no longer decide how much memory the leader allocates;
  the over-cap failure surfaces as the existing `CATALOG_FETCH_FAILED` 502.
- **Defaulted protocol writes can no longer flip a live model's routing tag (#309).**
  `RoutingMapService.setModelState`/`addEndpoint` keep an existing routing entry's `protocol`
  when the caller has no authoritative value (the empty-string ARGV sentinel), and keep it —
  logging once and counting `sardeenz_control_plane_routing_protocol_conflicts_total` — when an
  authoritative caller value disagrees with the entry, so a single instance record with a
  missing/legacy protocol cannot make a live model 404 under its real proxy surface. New entries
  still get the `openai` creation default. `refreshModelRoutingState` now derives the model tag
  from all tagged instances agreeing instead of the first instance with a value, passing no value
  (keeping the entry's tag) and counting `instance-vs-instance` when they disagree.
- **Wake claim loops no longer conflate a lost CAS with real transition failures (#303).**
  `ModelLifecycleService.transition` now throws a typed `StateConflictError` on an
  `INVALID_TRANSITION` (wire-identical: 409 `INVALID_STATE`, same message and `details`), and the
  two claim loops skip only that subtype. The model-level wake loop logs `Wake claim failed` with
  `{ modelName, instanceId }`, increments
  `sardeenz_control_plane_wake_claim_failures_total` and publishes a `MODEL_STATE_CHANGED` cluster
  event with `data.reason: 'wake-claim-failed'` for anything else — a Redis outage or corrupt
  record now surfaces instead of being silently swallowed as a race, while the 202 body still
  reports the claimed-instance count unchanged. The internal wake route the proxies call answers a
  lost CAS with the benign already-waking 202 (the endpoint is documented as idempotent) instead of
  a 409 that made the losing proxy replica abort its whole parked herd; non-conflict errors still
  propagate.
- **Reconciliation refuses to wholesale-delete instance rows when Redis holds no instance
  records (#328).** A Redis flush, a restart without persistence or a failover to an empty
  replica used to make `reconcileInstanceTable` see every Postgres `instances` row as orphaned
  and delete them all in one tick — destroying the only durable record of which runners exist
  while the runner processes kept holding VRAM. The step now refuses to prune anything while
  Redis holds zero instance records but the ledger has rows, keeping the rows and surfacing the
  refusal through the existing #286 mass-divergence telemetry — the same
  `sardeenz_control_plane_reconciliation_unclaimed_runners_total{action="refused"}` counter,
  the same `RUNNER_ORPHANED` event with `data.reason: "mass-divergence"` (now documented to
  carry plural `instanceIds`/`modelNames` with no `workerId` for this half), and one
  structured error log per tick, with the event published once per divergence episode. A
  legitimately empty cluster (no rows either) is never blocked, single genuinely-orphaned rows
  are still pruned, and the guard clears by itself once instance records reappear.
  Rediscovering or reaping the live runners afterwards remains #241.

- **The Weights page's placements table is the same on both control-plane pods (#406).** The status
  store used to live in the leader's memory, so while a placement ran the table alternated between
  the progress row and "No placements yet" — and the recent-placements history disappeared whenever
  a request landed on the other pod. Placements are now a shared value in Redis that every replica
  serves identically, the history survives a restart, and a placement interrupted by a leader change
  is reported as FAILED ("interrupted by leader change") instead of vanishing. Start and cancel stay
  leader-only.

- **A worker's available memory is one number, whichever control-plane pod answers (#405).** While a
  model was cold-starting, the pod that placed it served "available" net of that in-flight placement
  while the other pod served raw measured memory, so the Workers page figure changed by the model's
  size on every refetch that landed on the other pod — and stayed split after a Redis loss
  re-adopted running instances. Placement holds are now a shared value in Redis that the leader
  refreshes every reconciliation tick and on every reserve/release; both pods subtract the same
  holds, so the worker detail page, `/cluster/memory`, `/cluster/status` and the BFF's fallback
  snapshot carry the same hold-adjusted figures; the leader writes the hold projection and the
  fallback snapshot as one atomic pair built from one hold view, and a follower whose refresh finds
  the shared hold view changed under it skips the fallback snapshot write instead of overwriting a
  newer one, so the fallback is never published from superseded holds, nor does a replica that lost
  leadership publish its former ledger view. A refresh whose role changes while it is running applies
  nothing — no budget figures, no snapshot — and the next tick redoes it under the correct role; and
  each refresh computes its figures from the hold view it read or rebuilt itself, so a delayed
  follower read landing after a promotion can never shift the serving pod's available-memory figure.
  A killed leader's holds stop being subtracted once that value expires (about 90 s) or the next
  leader overwrites it at promotion.
  Placement admission, eviction, and the documented meaning of available memory (capacity net of
  in-flight holds) are unchanged, and the API contract gains no field.

- **The control-plane unit suite no longer flakes on the 10 001-entry weights-extract case (#427).**
  That case builds an archive of 10 001 entries to prove the extractor's 10 000-entry bound, which
  takes a few seconds on a loaded machine and used to hit Vitest's 5-second default during a
  parallel `make test`; it now declares a 30-second timeout of its own. The test, its fixture, the
  bound and its message are unchanged.

- **A migration file whose version is missing below the highest recorded one is now applied (#428).**
  The runner used to apply only versions above `schema_migrations`' maximum, so a database that had
  recorded a later migration first — a shared development or test database that ran a feature
  branch's file — skipped the lower file forever and created, in M29, a `settings` table without
  `updated_by`. It now reads every recorded version, selects every file whose version is absent,
  sorts numerically and applies each in its own transaction under the same advisory lock, warning
  once per gap-filled file with the file name, its version and the highest recorded version. A
  migration is now a `.sql` file whose name starts with its version and a hyphen (`NNN-slug.sql`): a `.sql` file without that prefix
  (`012b-foo.sql`) was applied by accident under its leading digits (`parseInt('012b')` is `12`) and
  is now ignored with a warning; a non-`.sql` file is ignored silently, as before. Two _pending_
  files sharing a version stop startup with both names and the version before either runs, where a
  pending duplicate used to fail on the `schema_migrations` primary key mid-transaction; a stray
  second file for an already-recorded version stays inert, and recorded versions with no file stay
  ignored. A gap fill runs an older file against a
  newer schema, so migration files must be idempotent (`docs/usage/operations.md`, "Upgrade and
  migration order").

- **A request body the content-type parser rejects is answered as a client error (#426).** An empty
  or malformed JSON body, a `__proto__`/`constructor`-poisoned body, a `Content-Length` mismatch and
  an unsupported media type all fell through the global error handler to `500 INTERNAL_ERROR` with
  an "Unhandled error" line, on every JSON route — including `POST /api/v1/models`, whose contract
  already promised a `400`. The handler now answers the parser's own 4xx status in the project
  envelope: `400`, or `415` for a media type no parser accepts, with the parser's fixed message in
  `error`, `code: INVALID_REQUEST` and no `details`, logged at `warn` under the request id.
  `POST /api/v1/model-imports` keeps its own `400 IMPORT_DOCUMENT_INVALID`/`too-large` for an
  over-size document; the parser's 500s (`FST_ERR_CTP_INVALID_PARSE_TYPE`,
  `FST_ERR_CTP_INVALID_HANDLER`) still reach the "Unhandled error" branch. `ErrorResponse`'s
  contract description records the rule and the import exception.

- **The Models placement panel lists a model only on the GPU that holds it.** GpuCard appended
  every worker model without measured bytes on _that_ device as a 0-byte action row, so a
  multi-GPU worker repeated each model on every GPU card — GPU 1 showed the models placed on
  GPU 0, each at 0 B. Rows (and the bar/legend behind them) now share one ownership predicate
  with `attributeModelsToDevice`: a model appears only on the devices its `deviceIndices` name,
  with the single-device fallback unchanged; an instance with no attribution on a multi-device
  worker is listed once at worker level as "Placement unknown" instead of on every card. An
  empty GPU now renders only its Free legend (and Other when the device reports unattributed
  usage), and 0-byte rows keep their model's assigned color instead of an unstyled dot.

- **The Models placement compact view shows one line per GPU instead of one worker-wide bar.**
  The single aggregate bar could not show which GPU held which model. The compact view now keeps
  a per-worker header (status, worker link, GPU/model/VRAM summary, aggregate actions) and adds one
  line per device with that device's own inline bar, tooltip and measured used/total — the same
  per-device attribution as the card view, so an empty GPU renders just its Free bar. The
  worker-level bar builder and its tests are gone with the aggregate row.

- **A worker-agent change now republishes the worker image.** The per-merge `publish-images.yml`
  impact map watched `containers/worker/**` and `containers/worker-base/**` only, while the worker
  image compiles `runners/dev-worker/**` against `packages/types` and the root npm/tsconfig files.
  The #437 worker commits (the runner pod-log mirror and `GET /runners/by-instance/{id}/runtime-logs`)
  therefore produced no worker tag: the merge published only the dashboard and control plane, so
  existing worker pods kept the old agent — runner output stayed out of `oc logs` and the dashboard's
  Live logs reached a worker route that did not exist. Those paths now map to the worker image.

- **The Playground keeps a chat pane open while its model wakes (#465).** Open sessions are now
  reconciled against every model the control plane reports instead of only the chattable ones, so
  a wake (which passes through `STARTING`) no longer closes the pane and cancels the reply mid
  flight, and a reload during a wake restores the pane. A pane whose model is present but cannot
  answer now says so — "(starting…)", "(stopping…)", "(stopped — no response possible)",
  "(error — see the model's page)" — and disables Send while staying stoppable; the sidebar still
  offers only `ACTIVE`/`SLEEPING` models, and a pane still closes when its model is deleted.
- **The rebalancer stops repeating itself, and a dismissal stays a dismissal (#429).** A refused
  automatic start now backs off per episode instead of retrying every tick — 30 s doubling to a
  15 min cap, so at most 8 attempts and 8 `system:rebalancer` audit lines in the first hour against
  120 before — and the administrator gets one `Automatic move refused` warning per episode instead
  of none (it is raised only for a backoff that reached the shared ledger, and a successful start
  restarts the retry delay — re-arming the notice if it had not been announced yet); the backoff
  rides the shared episode, so a promoted leader does not reset it, and a ledger written before the
  episode marker existed keeps an existing dismissal in force on upgrade instead of proposing again.
  Step 5 no longer reuses a step-4 decision: a `no-target` computed under an exclusion the same tick
  lifted is not reused, so there is no false "no model could be relocated" warning, no false
  `no_target` count, and no burnt once-per-episode notice, at the cost of one `policy.decide` per
  open episode per tick (two when step 4 expired that episode's proposal). A frozen tick (settings
  store unreachable) no longer announces or publishes a breaker transition and no longer consumes
  it: the edge is announced on the first non-frozen tick by a leader that evaluated the previous
  state before the freeze, and both the breaker and pressured-devices gauges hold their last
  evaluated value across it (a leadership change during the freeze resets both until the first
  non-frozen tick). A settings outage logs `Settings store unreachable` once at onset and
  `Settings store reachable again` once at recovery per read path (the API and the tick are tracked
  separately, by design) instead of two lines per tick.
  `DISMISSED` is terminal: the record keeps its status, is counted once as `dismissed` and never as
  `expired`, and the suppression it stands for is an internal marker on the shared episode, so it
  ends exactly when that episode closes (and `off` ends it by closing the episodes).
  [ADR-045](docs/architecture/adrs/adr-045-pressure-driven-automatic-moves.md) is amended in place:
  decision 6 gains the refusal backoff and its notice, decision 7's dismissal lifetime is rewritten
  and its frozen clause gains the deferred breaker edge.

### Security

- **The worker/librarian SCC no longer permits arbitrary supplemental groups (#315).**
  `sardeenz-sif-runner` shipped `restricted-v2`'s `supplementalGroups: RunAsAny`; it is now
  `MustRunAs`, so OpenShift assigns the namespace's allocated supplemental group
  (`openshift.io/sa.scc.supplemental-groups`) and refuses any other request — a pod can no longer
  choose a supplementary group of its own. Validated on a live OKD cluster: the worker and a
  librarian Job are admitted under the SCC (as a `serviceaccount` subject) with the assigned
  group, Apptainer still execs an engine SIF and converts/publishes, one engine reached READY and
  served a completion, and `/scratch` stayed writable under the arbitrary UID. The two deliberate
  relaxations — seccomp `Unconfined` and `fsGroup: RunAsAny` — are unchanged.

- **The dashboard BFF's Prometheus CA read now rejects an empty bundle instead of trusting Node's
  default store (#396).** When `SARDEENZ_PROMETHEUS_CA_PATH` is set, `PrometheusClient` now throws
  `Empty SARDEENZ_PROMETHEUS_CA_PATH (<path>): the service-CA bundle must not be empty` at
  construction when the file reads zero bytes. A zero-byte read was forwarded to `undici`/`tls` as
  `ca: ''`, which `tls` treats as absent and replaces with Node's default trust store — the exact
  opposite of the opt-in. A whitespace-only read is truthy, so `tls` does not fall back for it, but
  it is not a usable bundle either; the guard refuses it as extra strictness. A blank knob (no
  dispatcher, no file read), an unreadable path (same `Failed to read …` error) and a valid bundle
  (dispatcher as before) are unchanged.

- **An empty service-CA bundle is now a startup error in every Node data-store client (#390).**
  The TLS helpers proved the `SARDEENZ_SERVICE_CA_PATH` file was non-empty before construction but
  read it without re-checking, so a zero-byte bundle reached Node's `tls` as `ca: ''` — which
  `tls` treats as absent and replaces with Node's default trust store — and reached `pg` as
  `ssl.ca: ''` via `sslrootcert`. A whitespace-only read is truthy, so `tls` does not fall back to
  Node's default trust store for it, but it is not a usable bundle either; the guard refuses it as
  extra strictness. A persistently missing or zero-byte file is normally caught earlier by
  `waitForFile`'s path-naming timeout, so the guard closes the remaining stat→read window (and, for
  `pg`, an empty CA file at construction: the URL names the path and `pg` reads it per connection).
  The control plane's Redis and PostgreSQL helpers, the dashboard BFF's Redis helper and the worker
  agent's Redis helper now throw `Empty SARDEENZ_SERVICE_CA_PATH (<path>)` when the read is blank,
  before the affected client (or pool) is constructed; blank-knob, plaintext-URL, unreadable-path
  and valid-bundle behaviour is unchanged. ADR-041 §8 records the strengthened reading of "fail
  closed".

- **The proxy's JSON parser moves to `serde_json` 1.0.157, clearing the two RustSec advisories the
  2026-12-07 sweep surfaced (RUSTSEC-2026-0649, RUSTSEC-2026-0650).** In 1.0.150, deserializing a
  `RawValue` from a map skipped JSON validation, and parsing a `Value` from untrusted input could
  overflow the stack; the proxy parses request bodies from untrusted clients, so the second path was
  reachable. `cargo update -p serde_json` in `proxy/` moves the lockfile to 1.0.157 (the advisory's
  fixed range is `>= 1.0.157`); the manifest already allowed it, so `Cargo.toml` is unchanged and no
  other crate moved.

- **The npm advisories from the 2026-12-06 nightly sweep are cleared (#347).** The root override
  pinning `monaco-editor`'s `dompurify` now selects 3.5.1 (was 3.4.17), clearing the high
  `SAFE_FOR_TEMPLATES` bypass GHSA-hrxw-jjj6-2g2j (`< 3.5.0`: a nested `<form>` makes a template
  expression reassemble when the sanitized output is reparsed) and the moderate
  GHSA-qm7q-q8h9-jg8q (`< 3.4.18`), both reachable in the dashboard through
  `@patternfly/chatbot` → `monaco-editor` and `posthog-js`; the override follows the sanitizer in
  both trees, so no other manifest changes. `npm audit fix` separately moved the dev-only nested
  `minimatch` under `@typescript-eslint/typescript-estree` 11.0.9 → 11.0.10
  (GHSA-3924-r96c-gp9w). `npm audit` on the new lockfile reports zero findings.

- **The npm advisories from the 2026-12-01 nightly sweep are cleared in the root lockfile
  (#347).** `npm update cross-spawn ws glob --package-lock-only` moved `cross-spawn`
  7.0.6 → 7.1.2 (GHSA-ghv9-86vm-4v8m, command injection on Windows when spawning batch files;
  dev-only via `eslint`), `ws` 8.22.2 → 8.23.1 (GHSA-37g9-w4hg-h9qr, memory exhaustion from
  unbounded automatic pong responses; dev-only via `jsdom`) and `glob` 14.0.5 → 14.0.7 (the
  `ignore` patterns bypassed the `braceExpandMax` limit `pattern` already honoured; runtime via
  the dashboard BFF's `@fastify/static`). Every fix is inside the range the existing manifests
  already allow, so no `package.json` changes: npm hoisted `glob` from under `@fastify/static`
  to the root `node_modules` and moved its private tree with it (`brace-expansion`
  5.0.13 → 5.1.2, `minimatch` 11.0.8 → 11.0.10, `balanced-match` unchanged), which is the only
  other lockfile movement. `npm audit` on the new lockfile reports zero findings and the two
  Dependabot rows (`#166` glob, `#167` cross-spawn) clear with it; the cargo sweep's two
  unmaintained warnings (`chrono`, `rustls-pemfile`) have no fixed upgrade and stay.

- **The librarian verifies a source image's own signature before it signs the SIF (#138).**
  `scripts/build-sif.sh` gained `--cosign-identity-regexp` / `--cosign-oidc-issuer` and
  `--cosign-key`; when either is given, `cosign verify` runs against the digest-pinned OCI image
  **before** `apptainer build`, and every failure — unsigned, wrong identity, tampered, or no
  `cosign` on `PATH` — aborts with nothing converted, signed or published. `worker-base` now ships
  cosign 3.1.5 (version + SHA-256 pinned) because the librarian's conversion container _is_
  worker-base; the OpenShift Job gained `COSIGN_VERIFY`, `COSIGN_IDENTITY_REGEXP`,
  `COSIGN_OIDC_ISSUER` and `COSIGN_KEY`, defaulting to this repository's keyless CI identity, and
  `build-runner-sif.sh` refuses a half-configured or doubly-configured trust anchor instead of
  skipping. [ADR-040](docs/architecture/adrs/adr-040-librarian-source-image-verification.md)
  records both decisions — the binary lives in worker-base, the platform's own keyless identity is
  the trust anchor with a configured key as the air-gap alternative — and the residual: an image
  the Job built itself carries no Sigstore identity, so verification is opt-in for that path.
  Tested with a fake `cosign` in `tests/deployment/test-build-sif.sh` (verified source builds,
  tampered source does not) and the pass-through in `test-build-runner-sif.sh`.

- **The proxy's cargo advisories are cleared: five RUSTSEC fixes land in `proxy/Cargo.lock`
  (nightly advisory sweep, #347).** `cargo update -p <crate> --precise` moved `h2` 0.4.14 → 0.4.16
  (RUSTSEC-2026-0258, unbounded empty DATA frames), `url` 2.5.8 → 2.5.9 (RUSTSEC-2026-0592, stack
  overflow in `Url::origin`), `crossbeam-epoch` 0.9.18 → 0.9.20 (RUSTSEC-2026-0204),
  `webpki-roots` 1.0.7 → 1.0.10 (RUSTSEC-2026-0381, distrusted roots) and `quinn-udp`
  0.5.14 → 0.5.16 (RUSTSEC-2026-0538) — every one inside the range the existing manifests already
  allow, so no `Cargo.toml` change. The only other movement is `form_urlencoded` 1.2.2 → 1.2.3
  (pulled by `url`) and the drop of the duplicate Windows-only `windows-sys` 0.60 /
  `windows-targets` 0.53 tree that the new `quinn-udp` no longer pins; `cargo check`, clippy
  (`-D warnings`) and the full test suite pass against the new lockfile. `cargo audit` on it
  reports no vulnerabilities; of the three warnings it still printed — unmaintained `chrono`,
  unsound `anyhow` 1.0.102 and `tokio` 1.52.3 — the last two are cleared by the entry below, and
  only `chrono` (no fixed upgrade) stays.
- **The proxy's two unsound-dependency warnings are cleared too: `anyhow` and `tokio` bump
  (nightly advisory sweep, #347 "Other warnings").** `anyhow` 1.0.102 → 1.0.105 closes
  RUSTSEC-2026-0190 (`Error::downcast_mut()` unsoundness) and `tokio` 1.52.3 → 1.54.1 closes
  RUSTSEC-2026-0386 (`AsyncFd::new` I/O safety, fixed in ≥1.51.6/<1.52.0 or ≥1.53.3); both are
  inside the `1`/`2` requirements the manifests already declare, so `Cargo.toml` is untouched and
  the change is lockfile-only. Re-resolving the graph also re-unified two wide-range dependencies:
  `hyper-util`, `quinn` and `quinn-udp` (all three declare `socket2 >=0.5,<0.7`) now share the
  `socket2` 0.5.10 that `redis` already pinned, and `quinn-udp`, `errno` and `ring` (`windows-sys
  > =0.52,<=0.61`) share 0.52.0 — `tokio`itself keeps`socket2`0.6.4 and`windows-sys`0.61.2,
so both versions stay in the lock and the Windows-only entries are not compiled on Linux.`cargo check`, clippy (`-D warnings`) and the full test suite pass, and `cargo audit`now reports
no vulnerabilities and a single warning: unmaintained`chrono`, which has no fixed upgrade.
- **The security posture is published: a reporting policy and a one-page threat model (#337).**
  `SECURITY.md` states which line receives fixes (`dev`, released from `main`, latest tag `v0.2.0`,
  older tags not backported) and routes reports through GitHub private vulnerability reporting —
  no contact address; the feature is enabled on the repository. `docs/architecture/threat-model.md`
  lists the actors, the ten trust boundaries each with its enforcing control and owning ADR or
  issue, the seven accepted risks, and the explicit non-goals; it is in the docs nav and linked
  from the architecture overview and the deployment-security guide. Every accepted risk links the
  record that owns it (`ADR-031`, `ADR-032`, `ADR-035`, ADR-022 non-goals, ADR-027/ADR-029, #284,
  #332, #334).
- **Platform images are built from digest-pinned bases, Trivy-scanned, and cosign-signed (#266).**
  All seven base-image `FROM` lines of the images this repository builds now carry the human tag plus
  a `sha256:` digest — `rust:1.86-bookworm`, `gcr.io/distroless/static-debian12:nonroot`,
  `node:22-slim` in both service Dockerfiles, `ubi9/ubi:latest`, `nvidia/cuda:12.6.3-runtime-ubi9`,
  and the previously tag-only `quay.io/vllm/vllm-cuda:0.21.0_rhaiv.8` — so a rebuild can no longer
  silently inherit a moved tag. Deployable references stay pinned per environment in overlays and
  Dependabot's existing `docker` entries own freshness. A new
  `tests/container-images/verify-image-pins.mjs` (`make verify-image-pins`, run in the CI `quality`
  job) fails on any `FROM` that is unpinned or lacks the human tag. Both publish workflows now scan
  the pushed digest with Trivy by digest — a CRITICAL finding that has a fix fails the publish,
  CRITICAL-unfixed and HIGH findings go to GitHub code scanning, and suppressions live in
  `.trivyignore.yaml`, where every entry must declare the `expired_at` date Trivy enforces (the
  packaging guard rejects an entry without one) — and only then sign it keyless with
  cosign, so an image can be verified against the publishing workflow's OIDC identity (ADR-030). The
  manual workflow promotes by digest: every push lands on `<tag>-staging`, and the requested tag is
  moved onto the scanned, signed digest with `docker buildx imagetools create` only after the gate
  and the signature, so a rejected run never leaves the deployed tag on an unsigned image. Both
  workflows' worker job verifies the worker-base digest's signature (this repository's publish
  workflows on `dev`) before building from it, so a moved tag cannot launder an unsigned base into a
  signed worker. The worker images also stop running as root: `worker-base` creates uid 1001 / gid 0
  and ends with `USER 1001:0`, while the worker's discarded build stages pin `USER 0` and its final
  stage runs as `1001:0` with the agent's `/opt/sardeenz` root-owned mode `0755` (readable, not
  writable, by that identity; nothing writes there at runtime) — the posture the worker
  Deployment's `runAsNonRoot: true` already claimed (OpenShift SCCs still assign their
  namespace-range uid).
- **Dev tooling: `@redocly/cli` 1.x → 2.78.0 clears the last alert reachable from `dev`.**
  The 1.x CLI pins `@faker-js/faker` exactly at 7.6.0 (via `@redocly/respect-core`), inside
  the `GHSA-qxc2-j82w-r537` / CVE-2026-73231 range `<= 10.4.0` (high; `faker.helpers.fake`
  arbitrary code execution, alert #119). The fix is not forceable by an override: the first
  patched version is 10.5.0, and `respect-core` 1.x calls the `faker.name` / `faker.address` /
  `faker.datatype` namespaces that v8–v10 removed, so an override would break Redocly's
  `respect` command. The v2 CLI instead drops the whole dependency chain — the lockfile loses
  148 entries (faker, `handlebars`, `redocly`, `mobx`/`styled-components`, the OpenTelemetry
  stack, `glob` 7, `undici` 6.29.1, `yaml` 1.10.x, `swagger2openapi`, …) and adds none;
  `redocly lint` output on all four specs is byte-identical to 1.x (valid, 7 problems ignored
  per `.redocly.lint-ignore.yaml`) and the `build-docs` renderer still produces the prerendered
  Redoc page. `preview-docs` is gone in v2, so `docs/usage/api-reference.md` now documents the
  `build-docs` + open-the-file recipe. `dashboard/AGENTS.md`'s dual-React caveat (#148) is
  restated: the root still hoists React 19 (now a peer fill, no longer via Redocly).
  **Alert bookkeeping:** Dependabot scans the default branch (`main`), which is still at
  `34d28a0` — 142/142 open alerts match `main`'s lockfiles, 1/142 matched `dev@c0150d4` (this
  one) and 0/142 match the new lockfile. The remaining 141 clear when `dev` is next released to
  `main`; they are not actionable on `dev`.
- **Dashboard BFF: the request logger redacts `token` query values (issue #269).** With the
  SSE-only `?token=` fallback (#237) the JWT still travelled in a URL, and Fastify's default
  `req` serializer logged that URL at info level on every request — a connect-time credential
  in the access log, the same leak class #237 closed for routing. The BFF now installs its own
  `req` serializer (`dashboard/server/log-redaction.ts`): the `token` parameter is written as
  `token=[REDACTED]`, other query parameters are preserved byte for byte, and a URL without a
  token is logged unchanged. Verified live against the built BFF: before the change
  `"url":"/api/events?token=…"` appeared in the log, after it `"url":"/api/events?token=%5BREDACTED%5D"`.

- **Dashboard BFF: the deprecated `?token=` query fallback is now accepted on the
  three SSE routes only (issue #237).**
  The token extractor's query-parameter fallback fired on every protected route,
  so a JWT pasted into any URL authenticated state-changing POST/DELETE calls
  even though the fallback exists for `EventSource`, which cannot set headers —
  and URL tokens leak into access logs, browser history and `Referer` headers.
  The fallback is now path-gated to `GET /api/events`, `GET /api/models/:name/logs`
  and `GET /api/models/:name/instances/:instanceId/startup-logs`; on every other
  route a query token is ignored and the request 401s through the ordinary
  missing-token path. The `sardeenz_sse` HttpOnly cookie remains the SSE
  mechanism and the deprecation warning now logs only when a query token is
  actually accepted.

- **Deployment: Valkey requires AUTH from an operator-created Secret, and the `sardeenz`
  namespace ships default-deny ingress with explicit allow NetworkPolicies (issue #230).**
  The sclorg Valkey container now receives `VALKEY_PASSWORD` (secret key `REDIS_PASSWORD` of
  `sardeenz-redis-credentials`) and enables `requirepass`; its startup/readiness exec probes
  pass the password to `valkey-cli` via `REDISCLI_AUTH` (shell form — K8s exec probes run
  without a shell; no secret in the probe argv), and the auth-independent `tcpSocket` liveness
  probe is unchanged. All four `SARDEENZ_REDIS_URL` consumers (control plane, proxy, dashboard
  BFF, worker) move from an inline passwordless URL to `secretKeyRef` on that Secret; local
  dev stays passwordless.
  Three new NetworkPolicy manifests: `prereq/networkpolicy.yaml` (namespace default-deny
  ingress + redis 6379 ← CP/proxy/dashboard/worker + postgres 5432 ← CP),
  `proxy/networkpolicy.yaml` (8080 ← router + dashboard BFF chat forwarding, 9099 ←
  `openshift-user-workload-monitoring`) and `dashboard/networkpolicy.yaml` (4000 ← router);
  flow table in `docs/usage/deployment-security.md`, secret runbooks in the deployment and
  prereq READMEs. **Upgrade:** create `sardeenz-redis-credentials` (runbook in
  `deployment/prereq/README.md`) before rolling out these manifests — pods referencing the
  missing Secret fail to create (`CreateContainerConfigError`); rotating the password requires
  restarting all five deployments (every consumer reads `SARDEENZ_REDIS_URL` at process start).

- **Deployment: module-PVC write protection ships armed — `deployment/prereq/` now renders
  a `Namespace` labelled `sardeenz.io/module-guard: enforce`, so a stock
  `oc apply -k deployment/` activates the ValidatingAdmissionPolicyBinding on first apply.**
  The manual `oc label namespace` step is retired from the runbooks in favor of a
  verify-the-label step; removing the label is the explicit opt-out (#232).

- **Deployment: container securityContexts hardened across the production workloads, and the
  `sardeenz-sif-runner` SCC no longer grants `NET_BIND_SERVICE` (issue #235 — the manifest
  half; the image/supply-chain half moved to #266 in M19).**
  The control-plane and proxy containers gain `readOnlyRootFilesystem: true` with an
  `emptyDir` mounted at `/tmp` (the control plane's `HOME=/tmp/sardeenz` and all temporary
  writes land there; persistent data stays on the modules/weights PVCs). The proxy pod sets
  `automountServiceAccountToken: false` — it never calls the Kubernetes API. The control
  plane, dashboard, and librarian keep their ServiceAccount tokens, and the worker keeps
  its ServiceAccount for the SCC binding without calling the Kubernetes API. The worker
  container gains
  `runAsNonRoot: true` (admission-level enforcement on top of the SCC's `MustRunAsRange`, so a
  root-`USER` image fails fast). The librarian's `build-oci` init container matches the
  `publish-sif` sibling (no privilege escalation, all capabilities dropped). The SCC drops its
  unused `NET_BIND_SERVICE` — every runner port (9100–9228) is above 1024 — aligning it with
  ADR-016's "no added capabilities" posture. Operator notes in
  `docs/usage/deployment-security.md`.

- **Control plane: every `:instanceId` path parameter is now validated before it reaches
  Redis key composition (issue #236).**
  A new `assertValidInstanceId` guard (`control-plane/src/utils/instance-id.ts`, mirroring the
  #120 `assertValidModelName` gate) rejects ids outside `^[A-Za-z0-9._-]{1,64}$` — excluding `:`
  (extra `redisKey` join segments), the glob metacharacters `* ? [ ]`, `/` and whitespace — with
  a 400 `INVALID_REQUEST`. Applied beside the existing `assertValidModelName` call on all five
  instance-scoped routes: instance delete, sleep, wake, move and startup-logs. The pattern is
  deliberately looser than the `inst-<12hex>` mint format so legacy and manually created ids
  keep working; valid ids see an unchanged Redis key shape.

- **Dashboard BFF: `@fastify/static` upgraded to v10 (10.1.10), clearing the two
  remaining `@fastify/static` manifest alerts and the dev-tooling `glob` 13.x copy.**
  The direct dependency moves from `^9.1.3` to `^10.1.10` — the v10 major that pins
  `glob ^14`, so the nested `glob` copy under `@fastify/static` moves 13.0.7 → 14.0.5,
  clearing alert #156 (the remaining open `glob` alert fires on the 13.x line; the root
  `glob` 7.2.3 copy is dev-tooling-only and not affected). The two manifest alerts on
  `dashboard/package.json` — #46 (`@fastify/static <= 10.1.0`) and #47 (`<= 10.1.1`,
  authorization bypass via non-canonical URL paths and route-guard bypass via path
  traversal) — clear on version. The only 10.x-behavioral surface this BFF uses is
  unchanged: `dashboard/server/server.ts` registers with `wildcard: false` (v10 keeps
  per-file route registration for that mode, now via a `glob('**/**')` walk instead of
  the v9 recursion) and serves the SPA fallback through `setNotFoundHandler` +
  `reply.sendFile('index.html')` (still decorated in v10, same signature). Collateral
  in-range moves, disclosed: `content-disposition` 2.0.2 → 3.0.0, and inside the nested
  glob chain `minimatch` 10.2.6 → 11.0.8, `path-scurry` 2.0.2 → 3.0.0,
  `brace-expansion` 5.0.12 → 5.0.13, `balanced-match` 1.1.0 → 3.0.0, plus new leaf
  `@isaacs/nonrecursive-glob-match` 1.1.0. Verified in-container with the v10 runtime
  staged from registry tarballs: dashboard client build passes and the full workspace
  `vitest run` is 98/98 files, 1502 passed + 1 skipped (includes the BFF suites that
  exercise the static/SPA-fallback path); the Playwright e2e specs run in CI.
- **Dashboard: `react-router-dom` upgraded to v7 (7.18.5), clearing the two remaining
  medium `react-router` alerts.** The direct dependency moves from `^6.30.6` to `^7.18.5`
  — the first version of the v7 line that patches Dependabot alerts #92 (GHSA-337j-9hxr-rhxg
  / CVE-2026-53666: constructor injection via `deserializeErrors()` in SSR hydration;
  inapplicable to this declarative-mode `BrowserRouter` SPA) and #93 (GHSA-wrjc-x8rr-h8h6 /
  CVE-2026-53669: open redirect via backslash in `<Link>`/`useNavigate`; residual surface
  confirmed unreachable — navigation targets are app paths and the `state.from` round-trip
  carries `location.pathname` only). The v6 line is EOL (6.30.6 was its final release), so
  the major upgrade is the only path to a clean alert state. `react-router-dom` v7 remains
  an official package — a thin ESM re-export shim of `react-router` 7.18.5 plus
  `RouterProvider`/`HydratedRouter` from its `react-router/dom` deep import (unused here;
  the app uses only `<BrowserRouter>`) — so all 12 consumer files keep their
  `react-router-dom` imports unchanged; the dependency closure shrinks by dropping
  `@remix-run/router` and gains `cookie` 1.1.1 (nested under `react-router`, distinct from
  the root `cookie` 2.0.2 copy) and `set-cookie-parser` 2.7.1 (already in the tree, now
  production). v7's behavioral deltas adopted as defaults — `v7_startTransition` (router
  state updates move to `React.useTransition`) and `v7_relativeSplatPath` (relative-link
  resolution inside multi-segment splats) — are both no-ops for this app: it has no
  `React.lazy` inside components, and all `<Link>`/`navigate()` targets plus the
  `state.from` value are absolute app paths (no multi-segment splats, no relative links).
  The stale `react-router-dom`-is-CJS comment in `NotificationProvider.test.tsx` (issue
  #148's root-hoisting render-split rationale) is updated: v7's shim is ESM and resolves
  the same React instance. One v7 signature change required source edits: `useNavigate`
  now returns `Promise<void>` (data-router alignment), so the seven `NavItem` handlers in
  `AppLayout.tsx` and the redirect in `OAuthCallback.tsx` adopt the `void navigate(...)`
  idiom the codebase already uses elsewhere, satisfying `no-misused-promises` /
  `no-floating-promises`. Verified in-container with the v7 runtime staged from registry
  tarballs: dashboard client build (`vite build`) passes, and the full workspace
  `vitest run` is 98/98 files, 1502 passed + 1 skipped; the Playwright auth/navigation e2e
  specs run in CI.
- **Proxy: Rust advisory bump clears the five open Rust Dependabot alerts.** A pure
  `Cargo.lock` refresh (`cargo update -p rustls -p quinn-proto`; no manifest change — both
  crates are transitive under `reqwest` 0.12 with the `rustls-tls` feature and HTTP/3):
  `rustls` 0.23.40 → 0.23.46 clears alerts #159–#162 (2 medium + 2 low; 0.23.45 patches
  two, 0.23.46 the other two) and `quinn-proto` 0.11.14 → 0.11.19 clears #158 (high,
  HTTP/3 DoS, GHSA-c96f family, first fixed in 0.11.15). Collateral in-range moves,
  disclosed: `rustls-webpki` 0.103.13 → 0.103.16, `zeroize` 1.17.0 → 1.19.0 /
  `zeroize_derive` 0.41.0 → 0.47.0, and new leaf dependencies of `quinn-proto` 0.11.19
  (`chacha20` 0.10.2, `cpufeatures` 0.3.1, `pkg-config` 0.3.34 build dep,
  `rand`/`rand_core`/`rand_pcg` 0.10.x). Verified with `cargo check` (clean) and
  `cargo test` (48/48 passed).

- **Dashboard BFF: JWT library bumped to clear the 6 open Dependabot alerts on the
  transitive `fast-jwt` verifier.** `@fastify/jwt` moves from `^10.1.0` to `^10.2.7`
  (same major, explicit security floor), which lifts `fast-jwt` from the pinned 6.2.4
  to 6.3.6 — outside every vulnerable range. The alerts (Dependabot #20–#25): 1 critical
  (incomplete CVE-2026-34950 patch, non-whitespace key-prefix re-enabling HS confusion),
  3 high (raw public JWK JSON treated as HMAC secret, unsigned-JWT acceptance, silent
  claim-validator bypass on array payloads), 2 medium (`clockTolerance: Infinity`
  bypassing exp/nbf, verifier cache accepting expired JWTs without iat). The sole
  importer is `dashboard/server/plugins/auth.ts` (register opts +
  `request.jwtVerify<JwtPayload>()`; `dashboard/server/routes/auth.ts` also signs via
  `app.jwt.sign`). `@fastify/jwt` 10.2.x introduces no breaking change on that surface
  (verified against the 10.1.0/10.2.7 tarballs — the runtime deltas are stricter option
  validation and a double-callback guard, neither reachable from the plugin's usage).

- **Control plane and dashboard BFF: `undici` bumped to clear the 29 open Dependabot alerts
  on the 7.x line.** The direct `undici` dependency in both workspaces moves from `^7.10.0`
  to `^7.30.1` (same major, explicit security floor), lifting the resolved 7.27.2 to
  7.30.1 — the highest published 7.x and the only release outside every vulnerable range on
  this line (10 high, 14 medium, 5 low). 7.29.1 is not sufficient: Dependabot alert #40
  (DoS via an unhandled error on excessive content-encodings, `>= 7.18.0 < 7.30.1`) is
  first patched in 7.30.1, which also restores TLS options dropped by `Agent`'s constructor
  clone (Dependabot alert #8 class) and fixes the TLS 1.2 renegotiation DoS. Consumers are
  the control-plane SIF importer (`control-plane/src/services/sif-importer.ts`, undici
  `fetch`/`Headers`) and the dashboard BFF Prometheus client
  (`dashboard/server/clients/prometheus.ts`, an `Agent` with `connect: { ca }` injected as
  the `dispatcher` fetch option); 7.30.1 changes no runtime dependency, engine constraint
  or type declaration on either surface, so no source edits are needed. The remaining open
  `undici` Dependabot alerts apply to the dev-tooling 6.24.1 copy pinned by
  `@redocly/respect-core` and are tracked in #227.

- **Dashboard: `react-router-dom` bumped to clear the open redirect alert on the 6.x
  line.** The direct dependency moves from `^6.28.0` to `^6.30.6` (same major, explicit
  security floor), lifting the resolved 6.30.4 to 6.30.6 — the final 6.x release and the
  patched version for Dependabot alert #1 (GHSA-jjmj-jmhj-qwj2 / CVE-2026-53668,
  moderate: protocol-relative open redirect — a
  `//evil.com` target given to `<Link>`, `<Navigate>` or `useNavigate` was resolved as an
  external URL, enabling an attacker-controlled redirect; vulnerable `>= 6.30.2 <= 6.30.5`,
  fixed 6.30.6). The sole behavioral change is a `resolvePath()` hardening in
  `@remix-run/router` 1.23.4: every resolved path is now double-slash-normalized, so
  external/protocol-relative navigations are treated as in-app paths — the dashboard's
  own `Link`/`Navigate`/`useNavigate` targets are app paths, but its login redirect
  derives `state.from` from `location.pathname` (reachable with a crafted SPA-fallback
  URL pre-patch), so the hardening closes that path too; no source edits are needed. No
  public API or type changes; 6.30.5 is a broken publish (its router dependency stayed
  1.23.3) and is never resolved under this range. Two Dependabot alerts remain open on
  `react-router` itself (#92 GHSA-337j-9hxr-rhxg — constructor injection via
  `deserializeErrors()` in SSR hydration, not applicable to this BrowserRouter SPA; #93
  GHSA-wrjc-x8rr-h8h6 — open redirect via backslash in `<Link>`/`useNavigate`, residual
  but not reachable here): they are fixed only in 7.18.0, v6 is EOL, and clearing them
  requires the v7 major upgrade tracked as a separate follow-up — this bump does NOT fix
  them.

- **Dev tooling and runtime bundles: transitive dependency sweep clears 87 of the 100
  Dependabot alerts firing against the base lockfile (GitHub shows 141 open rows — 136
  npm + 5 rust — because alerts already fixed by #224/#225/#226 stay open until
  re-scan; the 5 Rust rows are untouched here).** A root
  `npm update --package-lock-only` refresh (npm workspaces, no pnpm) lifts every
  alerted dependency reachable in-range to its Dependabot fix or beyond — 13 alerts
  remain on the refreshed tree: the residuals enumerated below plus the two
  `react-router` 6.x alerts (#92/#93) carried by the #226 entry above and tracked in
  #229. The one `dompurify` copy npm update cannot reach — `monaco-editor`'s nested
  copy — is collapsed via a scoped override, and the existing root `"dotenv": "^17.0.0"`
  override (the dotenv unification override) is preserved; the combined `overrides`
  object in root `package.json` is:

  ```json
  "overrides": {
    "dotenv": "^17.0.0",
    "monaco-editor": {
      "dompurify": "3.4.17"
    }
  }
  ```

  No direct dependency range changes and no source files change.
  Per-package outcomes (locked before → after; Dependabot floor where applicable):
  `@redocly/cli` 1.34.15 → 1.34.24, `handlebars` 4.7.9 → 4.7.10 (critical alert #28),
  `js-yaml` 4.2.0 (+3×4.1.1 nested) → 4.3.2 single copy, `undici` (the
  `@redocly/respect-core` 6.x copy) 6.24.1 → 6.29.1, `undici` (direct, hoisted to root)
  7.30.1 → 7.30.2, `vite` 7.3.5 (×3: dashboard + `vitest`/`vite-node` nested) → 7.3.8
  single copy, `esbuild` 0.27.7 (+ `tsx`-nested 0.28.1) → 0.28.2 single copy,
  `postcss` 8.5.15 → 8.5.32, `browserslist` 4.28.2 → 4.29.5,
  `baseline-browser-mapping` 2.10.37 → 2.11.35, `source-map-js` 1.2.1 → 1.2.2,
  `form-data` 4.0.4 → 4.0.6, `shell-quote` 1.8.4 → 1.12.0, `fast-uri` 3.1.2 → 3.1.9 root
  copy (new 4.2.3 nested under `@fastify/ajv-compiler` / `fast-json-stringify`, outside
  every alert range), `brace-expansion` 1.1.15 → 1.1.21, 2.1.1 → 2.1.7, 5.0.6 → 5.0.12,
  `dompurify` 3.4.15 (+ `monaco-editor`'s nested 3.1.7) → 3.4.17 single copy,
  `monaco-editor` 0.54.0 → 0.56.0. Three land above the issue's stated minimum: `vite`
  7.3.8 > 7.3.7, `baseline-browser-mapping` 2.11.35 > 2.11.0, and `@redocly/cli`
  1.34.24 > 1.34.17 — 1.34.17's `@redocly/respect-core` pins `undici` exactly at
  6.27.0, still inside the 6.x vulnerable ranges; only 1.34.24 pins 6.29.1, so all 11
  undici-6.x alerts clear together with the handlebars fix (1.34.17 still pins 4.7.9).
  This closes the loop on the #225 entry, which left the 6.x `undici` copy
  "tracked in #227": the 6.x copy is now 6.29.1 and all 11 undici-6.x alerts close.
  Two side-effect clearances ride the sweep: `fastify` 5.8.5 → 5.12.8 (first patched
  5.12.5 — 7 alerts: 4 high #135–#138, 3 medium #120/#121/#139) and `find-my-way`
  9.6.0 → 9.10.0 (first patched 9.7.0 — 1 alert, #91 high), shrinking the planned
  fastify-stack follow-up (#231) to `@fastify/static` + `glob`.
  The dompurify collapse clears every open dompurify alert, including #63 (low;
  `<= 3.4.6` — GitHub shows no first-patched version on that advisory, but 3.4.17 sits
  outside its range and the alert closes on re-scan). One residual rides inside that
  outcome: `monaco-editor` 0.56.0 also vendors its own DOMPurify 3.4.8 copy inside its
  published dist (`domSanitize` imports it), so the override fixes the dependency-graph
  alert only — the vendored in-bundle copy remains inside the #36 critical / #39 high
  windows but is not demonstrably exploitable through monaco's sanitizer configuration;
  the true fix is upstream (monaco unbundling DOMPurify), documented as a residual
  below.
  Scope disclosure: `npm update --package-lock-only` refreshes the whole in-range tree
  (~313 changed lock paths), not only the alerted packages. Several majors land only
  because their pullers bumped their own dependency ranges in the same refresh —
  `fastify` 5.12.x now declares `fast-json-stringify` `^7`, `react-i18next` 17.1.13
  now declares `html-parse-stringify` `^4`, and `style-to-object` rides a puller swap
  (`style-to-js` dropped for `hast-util-to-jsx-runtime`'s new `style-to-object ^2.0.0`)
  — and npm resolves the rest in-range under the pullers' declared ranges,
  npm-canonical, exercised by the deferred host gates below: `cookie` 1.1.1 → 2.0.2 (via
  `@fastify/cookie` 11.1.5, which now declares `cookie ^2.0.0`; consumed on the BFF
  `sardeenz_sse` cookie path), `fast-json-stringify` 6.4.0 → 7.3.4 (`fastify` response
  serialization), `style-to-object` 1.0.14 → 2.0.2 (markdown rendering in the chat path
  via `react-markdown`); `html-parse-stringify` 3.0.1 → 4.0.1 (dashboard i18n —
  `react-i18next` 17.0.8 → 17.1.13 now declares `^4.0.1`; `i18next` 26.3.1 → 26.7.2
  rides along), `@patternfly/chatbot` 6.7.1 → 6.9.0
  (this is what carried `monaco-editor` 0.54.0 → 0.56.0 via its `^0.56.0` peer),
  `@patternfly/react-{core,icons,styles,table,tokens,code-editor}` 6.6.1 → 6.7.0,
  `@patternfly/react-charts` 8.5.1 → 8.7.0 (the `@patternfly/react-*` wildcard
  doesn't cover it), `victory` 37.3.6 → 37.4.1, `posthog-js` 1.433.2 → 1.447.4,
  `set-cookie-parser` 2.7.1 → 3.2.2 (via `light-my-request`, now declaring
  `^3.0.1`, under `fastify`; the dev-chain root copy 2.7.1 stays pinned exactly
  by `@redocly/respect-core` 1.34.24), `sonic-boom` 4.2.1 → 5.0.2 (dev-chain
  `pino-pretty`, now declaring `^5.0.0`; the prod `pino` keeps the root 4.2.1),
  `@fastify/static` 9.1.3 → 9.3.0 (dashboard BFF static server; runtime).
  npm's dedupe also relocated or stepped down a few packages
  (`d3-format`, `d3-time-format`, `semver`, `react-dropzone`, `mobx-react`) — each
  resolves inside every puller's declared range and reopens no advisory.
  Residuals, documented not forced: `tinypool` 1.1.1 (2 critical alerts #140/#141) and
  the `vitest` 3.2.7 / `@vitest/mocker` alerts #2/#4/#33 (all medium) ride the same
  `vitest` 4 major in #228 — the fix ≥2.1.2 sits outside `vitest` 3's declared range,
  and `vitest` 4 drops `tinypool` entirely; `glob` 13.0.6 → 13.0.7 / 10.5.0
  unchanged (alert #156, medium) unreachable this sweep — their pullers
  `test-exclude` / `@fastify/static@9` cap below `glob` 14, so the fix is upstream
  plus #231; `@faker-js/faker` 7.6.0 (alert #119, high; fix ≥10.5.0 — deferred: only
  reachable via a 7→10 major-crossing override, confined to the dev chain's
  `redocly contract` fake-telemetry generation);
  `@fastify/static` 9.3.0 (alerts #46/#95, high; #47/#96, medium; fix ≥10.1.10 — the
  first-patched floor for these four is 10.1.2, but ≥10.1.10 also carries `glob` 14 and
  so closes #156, matching the #231 follow-up, a step this sweep has already shrunk: its
  `fastify` and `find-my-way` rows clear here); `monaco-editor` 0.56.0's vendored
  DOMPurify 3.4.8 (see above — the in-bundle copy inside the #36 critical / #39 high
  windows; this is a residual risk, not one of the 13; fix is upstream).
  `@redocly/cli` 1.34.24 is the terminal v1 release (`v1-archive`); the redocly v2 major
  migration is future work. Runtime verification (npm ci → dashboard client build →
  control-plane/dashboard/dev-worker suites → e2e → typecheck → scoped eslint → `npm ls`
  / `npm audit`) runs on the host by the user; nothing was executed in-container beyond
  the lockfile refresh and static assertions.

- **Dev tooling: vitest major bump clears the vitest, @vitest/mocker and tinypool
  alerts.** The root devDependencies `vitest` and `@vitest/coverage-v8` move from `^3.2.1`
  to `^4.1.12` in lockstep (`@vitest/coverage-v8@4.1.12` declares an exact `vitest: 4.1.12`
  peer, so the two cannot be bumped independently). This clears Dependabot alert #2
  (`@vitest/mocker` ≥2.1.0 <4.1.11), #4 (vitest, same range) and #33 (`@vitest/mocker`
  ≥2.1.0-beta.7 <4.1.12) via version, plus the two tinypool criticals #140/#141
  structurally: vitest 4 removed the tinypool-based worker pool, the new lock contains
  zero tinypool entries, and nothing in the tree depends on tinypool anymore.
  `@vitest/mocker` 4.1.12 no longer carries the vulnerable path (its dependencies are only
  `@vitest/spy`, `estree-walker`, `magic-string`). The lockfile change is bump-specific and
  its command must run under npm 11 (`npx -y npm@11 install --package-lock-only`; 11.21.2
  validated): npm 10.9.9 crashes in arborist strict mode on this exact resolution ("Cannot
  read properties of null (reading 'edgesOut')" in `#loadPeerSet`) — the crash is not
  caused by the repo's overrides block and is not expected to affect `npm ci`, but CI's
  npm 10 runs the first real execution of the new lock. A `--legacy-peer-deps` fallback
  was validated broken (silently drops required peers `@testing-library/dom` and
  `monaco-editor`, breaking the `monaco-editor.dompurify` override target, and jumps vite
  to 8.3.7 with a rolldown swap). Collateral, disclosed: `chai` 5.3.3 → 6.3.0 rides the
  bump as vitest's internal expect stack (the repo imports no chai directly); `vite` stays
  7.3.8 as a single copy (vitest 4.1.12's peer range `^6 || ^7 || ^8` keeps the existing
  hoisted 7.3.8); 23 top-level packages (37 lock entries) leave the lock — `tinypool`,
  `tinyspy`, `vite-node`, `test-exclude` and the vitest 3 pool/CLI chain, plus the
  istanbul/remapping coverage chain and the chai 5 support tree — replaced by `obug@2.2.1`
  and `@standard-schema/spec@1.1.0` (a new `@vitest/expect@4.1.12` dependency), with
  further version moves on the vitest chain (`ast-v8-to-istanbul` 0.3.12→1.0.8,
  `es-module-lexer` 1.7.0→2.3.2, `magicast` 0.3.5→0.5.5, `std-env` 3.10.0→4.3.0, `tinyexec`
  0.3.2→1.3.1, `tinyrainbow` 2.0.0→3.2.0). The lockfile shrinks 973 → 938 entries. One
  behavioral hardening rides along: vitest 4's default test excludes shrink to
  `node_modules` and `.git`, no longer skipping `dist/` — and CI runs `tsc --build` (which
  emits compiled `__tests__/*.test.js` into each composite project's `dist/`) before
  `make test`. The control-plane and dev-worker vitest configs gain an explicit
  `**/dist/**` exclusion so compiled copies of their test files are never discovered; a
  project-level exclusion is the effective mechanism because the root config's
  `test.exclude` is not merged into project configs when `test.projects` is set (root
  options only drive global behavior). The dashboard config already excluded `dist/**`
  explicitly and is unchanged; the control-plane integration config's src-scoped `include`
  glob cannot match dist. Residual: vitest 5.1.0 is the latest line (engines
  `^22.12 || ^24 || >=26` and vite ≥6.4.0 — both satisfied here) but is deliberately out
  of scope for this dev-chain-only bump; 4.1.12 is the terminal 4.1.x release and clears
  every open alert on the 3.x line. First real execution under vitest 4 (CI run 42711031269)
  surfaced three classes of runtime fallout, all fixed in test code only — no dependency or
  runtime-source changes: (1) `tsc --build` fails on 6 test files: `ReturnType<typeof vi.fn>`
  now resolves to `Mock<Procedure | Constructable>` (constraint instantiation; the untyped
  `vi.fn()` mock is neither callable as a concrete signature nor assignable to one), so the
  121 mock-type annotations across internal/model-logs/models/deploy-orchestration/
  reconciliation tests now use vitest's exported bare `Mock` type (= `Mock<Procedure>`, the
  exact v3 semantics) with `import type { Mock } from 'vitest'`; (2) `vi.restoreAllMocks()`
  no longer resets plain `vi.fn()` mocks (jest-aligned — it only restores spies), so the
  module-level `mockFetch` in worker.test.ts accumulates call history across tests and
  `mock.calls[0]` assertions read a previous test's request — fixed with an explicit
  `mockFetch.mockReset()` in `beforeEach`; (3) spy implementations are invoked via
  `Reflect.construct` when the spied site calls `new` (jest-aligned), so the
  `vi.spyOn(global, 'Date').mockImplementation(() => mockDate)` arrow replacement in
  notification.test.ts throws "not a constructor" on `new Date()` — replaced with
  `vi.useFakeTimers({ now })` (+ `vi.useRealTimers()` teardown), which also survives
  mid-test failure without leaking the mock into subsequent tests. A second CI wave (run
  43060242462 on the fix commit) surfaced a fourth: the type-aware eslint config flags
  `ReturnType<typeof vi.spyOn>` as `any` under v4 (same constraint-instantiation — v4's
  `spyOn` is generic over the spied property, so the resolved type is not the specific
  `MockInstance`), making `warnSpy.mockRestore()` an unsafe `any` call in memory-budget
  and worker-pool tests; those five declarations are now typed
  `MockInstance<(...args: unknown[]) => void>` with
  `import type { MockInstance } from 'vitest'`. Verified in-container by staging the
  vitest 4.1.12 type/runtime closure from registry tarballs (no npm tree
  operations): `npx tsc --build` clean for all affected suites, scoped eslint clean, and
  the full `npx vitest run` at 98/98 files, 1502 passed + 1 skipped. The host gates remain
  the authority for `npm ci`-materialized trees (`npm ci`, integration suite,
  `npm ls vitest`, `npm audit`).

- **Control plane and dev worker fail closed on missing auth tokens (issue #234).**
  `loadConfig()` now throws at startup when `SARDEENZ_API_TOKEN` or
  `SARDEENZ_WORKER_TOKEN` (control plane, both required) or `SARDEENZ_WORKER_TOKEN`
  (dev worker) is unset or empty, instead of booting with authentication silently
  disabled. The startup error names the missing variable(s) so an operator with a
  half-populated Secret can tell at a glance which key is missing. Local development
  opts out with `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true` (truthy `1/true/yes/on`;
  `=false` still fails) — documented in `.env.example` and the setup guide. No manifest
  change: in-cluster tokens keep coming from `secretKeyRef`.
- **Dev worker: `POST /runners` entrypoint argv is now allowlisted (issue #238).**
  The worker validates the incoming `entrypoint` against its configured
  `SARDEENZ_RUNNER_ENTRYPOINT` (verbatim match) and — only when that vector has the canonical
  3-element `<exec> -m <module>` shape — the `-m` module family: `<exec> -m <m>` is admitted for
  `m` in {`sardeenz_vllm_runner`, `sardeenz_mlserver_runner`, the configured module}, with the
  exec required to match the configured exec0. Anything else is rejected with `400 BAD_REQUEST`
  before any process is spawned. Consequences for operators: a non-`-m` configured override
  disables the `-m` family (only the override vector itself is accepted — running both vLLM and
  MLServer catalog entries requires a `-m` vector such as the shipped default); a brand-new shim
  module beyond the known two needs it added to `KNOWN_SHIM_MODULES` in a worker release, and
  entrypoint-less catalog entries inherit the configured default. Absent/empty `entrypoint`
  still falls back to the configured default, and a `SARDEENZ_RUNNER_ENTRYPOINT` that resolves
  to an empty argv now fails worker startup loudly instead of producing per-request 400s. The
  worker-agent contract's `entrypoint` description gained the constraint sentence (generated
  types regenerated — description-only, no shape change).
- **The OAuth callback no longer puts the JWT in the URL (#136).** `GET /api/auth/callback` used
  to redirect to `/oauth/callback#token=<jwt>`, where the bearer token — full admin authority for
  up to `JWT_EXPIRATION_HOURS` (8 h default) — was visible in the address bar and readable by any
  script or extension with DOM access until the SPA cleared it. It now mints a single-use, opaque
  60-second exchange code (256-bit hex) and redirects to `/oauth/callback?code=…`; the SPA posts
  that code to the new public `POST /api/auth/exchange`, which is registered only in `oauth` mode,
  rate-limited per IP (same window as login), and returns `{ token, expiresIn }` in the response
  body. The code is deleted on first use, so a replay answers `400 INVALID_REQUEST` and issues no
  token; an expired code does too. The SSE cookie stays on the callback and the exchange sets no
  cookie. The BFF `req` serializer now also redacts `code` (`code=[REDACTED]`) alongside `token`,
  because both the upstream authorization code and the exchange code reach the access log through
  URLs. The exchange store is process-local (`replicas: 1`, documented in code).
- **Every mutating control-plane action now records who asked for it (#335).** The dashboard BFF
  forwards the JWT-verified username and roles to the control plane in optional
  `X-Sardeenz-Actor` / `X-Sardeenz-Actor-Roles` headers (specified on all 19 mutating operations in
  `control-plane.yaml`, honoured only on a `SARDEENZ_API_TOKEN`-authenticated request — a spoofed
  header on an unauthenticated request is never read, and absent means `actor: "service"`). The
  control plane emits exactly one structured JSON audit line per mutating request — `audit: true`,
  `requestId`, `actor`, `action`, `target`, allowlisted `params` and `outcome` (status, plus
  `details.reason` on failure) — from hooks, so no route file changes and a new mutating `/api/v1`
  route without an action name fails the server build. Request bodies, engine args and tokens are
  never logged. Since all services share one token, the actor is an assertion for investigation,
  not authorization; a new _Audit Log_ section in the security guide documents the format, that
  trust assumption (ADR-022) and how to collect and retain the lines. Every caller-supplied value
  in the line (actor, body strings, device-index list, `x-request-id`) is length-capped, and the
  BFF forwards `x-request-id` for correlation even when it asserts no actor (`AUTH_MODE=none`).
- **Pickle-based model weights are refused by default, with an explicit opt-in (#336).** Both
  runner shims scan the model directory at startup and refuse `.bin`, `.pt`, `.pth`, `.ckpt`,
  `.pkl`, `.pickle` and `.joblib` weights — formats that deserialize with pickle and can
  execute arbitrary code on a GPU worker — naming the offending files and the opt-in in the
  error. Safetensors, ONNX, GGUF and `.bst` are unaffected. The opt-in (`allowUnsafeWeights`,
  off by default) travels dashboard → control plane → model record (new `allow_unsafe_weights`
  column) → worker launch identity → `SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1` in the runner
  environment, and surfaces as a warning-labelled switch in the deploy form. The control plane
  additionally refuses pickle deploys early at `POST`/`PUT /api/v1/models` (advisory — the shim
  is the enforcement point), and a new "Model weights trust boundary" section in the security
  guide documents that write access to the weights volume is code execution on workers. Takes
  effect on the cluster once the MLServer `1.7.1-rc5` SIF is republished.
- **The dashboard and control-plane runtime images no longer ship a package manager (#350).** Both
  services start `node <entrypoint>` and never invoke `npm`, yet `node:22-slim` bundles npm, npx and
  corepack — dead weight whose transitive tree (`brace-expansion`, `ip-address`, `picomatch`,
  `pacote`, `sigstore`, `glob`, `minimatch` …) was every one of the `trivy-dashboard`
  language-package code-scanning findings. Each runtime stage now deletes
  `/usr/local/lib/node_modules/{npm,corepack}` and `/usr/local/bin/{npm,npx,corepack}` as root,
  before the `USER` switch; `node` and the application's `/app/node_modules` are untouched, no
  `.trivyignore.yaml` entry was added (ADR-030 decision 3), and
  `tests/container-images/verify-runtime-packaging.mjs` gained a per-stage regression check.
- **The dashboard and control-plane images ship production dependencies only, and
  `typescript-eslint` moves off the vulnerable `minimatch` (#353).** Both Dockerfiles gained a
  `production-dependencies` stage — `npm ci --omit=dev --ignore-scripts
--include-workspace-root=false --workspace=@sardeenz/<service>` — and each runtime stage now
  copies that tree instead of the `deps` tree, so the dashboard image no longer carries Vite,
  Playwright, testing-library, `tsx`, `pino-pretty` or the `@typescript-eslint` family. The
  workspace filter is what keeps the other workspaces' prod trees (the dev worker's native NVML
  binding, the control plane's server dependencies) out of the dashboard image, and
  `NODE_ENV=production` still bypasses `pino-pretty`. `typescript-eslint` `^8.22.0` → `^8.74.0`
  lifts `@typescript-eslint/typescript-estree` to 8.74.0 and its `minimatch` to 11.0.9, closing
  `CVE-2026-118764` / GHSA-g3hv-75wg-m249 at the source instead of suppressing it.
- **The two unfixed CRITICAL image findings are recorded as accepted risks (#356).** The threat
  model's accepted-risk list gains `CVE-2026-129483` — `cyrus-sasl-lib` in the worker images, no
  RHEL fix published, and the SRP mechanism is unreachable through the token-guarded worker API —
  and `CVE-2023-45853` — `zlib1g` in the service images, which Debian marks `<ignored>` because
  `contrib/minizip` is not built, so the shipped package lacks the vulnerable code. Each row links
  the re-triage issue; the fixable findings stay with the base-digest issues (#351, #352).
- **Code scanning now reports only findings that have an upstream fix (#354, ADR-036).** Both publish
  workflows' Trivy report scans gain `ignore-unfixed: 'true'` and `limit-severities-for-sarif: 'true'`
  — the latter because `trivy-action` discards the severity filter for SARIF uploads by default, which
  is how the board reached 2,354 open alerts. The same run now keeps the full unfiltered all-severity
  scan of the published digest as a 30-day workflow artifact (`trivy-<role>-full-sarif`), so the
  vendor-owned inventory stays retrievable without becoming 2,300 alerts. The publish gate, the
  signing/promotion path and `.trivyignore.yaml`'s role are unchanged; ADR-030 decision 2 is amended
  by ADR-036, and `containers/README.md` and the workflow comments match.
- **The two platform-token Service hops to the control plane are HTTPS (#369, ADR-041).** The
  control plane's API listener (`:3000`) now serves OpenShift's service serving certificate —
  `deployment/control-plane/service.yaml` carries `service.beta.openshift.io/serving-cert-secret-name:
sardeenz-control-plane-serving-cert` and `appProtocol: https`, and the pod mounts that required
  Secret at `/etc/sardeenz/tls` — while the `:3001` admin listener stays plaintext and
  NetworkPolicy-restricted. The dashboard BFF's control-plane client and the proxy's wake client
  dial `https://sardeenz-control-plane.sardeenz.svc:3000` and trust one explicit bundle,
  `SARDEENZ_SERVICE_CA_PATH` (mounted from `sardeenz-dashboard-service-ca`), read once at startup:
  rotation is a rollout restart, and an `https://` URL without a bundle is a config-load error with
  no plaintext or system-root fallback. The same CA knob is declared in all four configs (control
  plane, BFF, worker agent, proxy) and the service-CA ConfigMap is mounted in the control-plane,
  proxy and worker pods now, with no consumer in the control plane or worker until #371 — deliberate
  groundwork so data-store TLS needs no manifest change. CP→worker, BFF→proxy inference,
  proxy→runner and the data stores keep ADR-031's plaintext posture; ADR-031 is marked amended, and
  the threat-model accepted-risk row plus the deployment-security posture text are narrowed
  accordingly. `NODE_EXTRA_CA_CERTS` is deliberately not used for the service CA (it already
  carries the Kubernetes API CA on both Node pods).
- **The control plane is now the only writer of the weights claim, through a digest-pinned
  single-layer tar (#372, ADR-042).** `POST /api/v1/weights/placements` (leader-only, BFF-proxied,
  authorised by a third fail-closed token `SARDEENZ_WEIGHTS_API_TOKEN` that joins ADR-022's throw
  list) pulls one OCI artifact whose reference must carry `@sha256:`, streams its single
  tar/`tar+gzip` layer with the descriptor's length and digest enforced, and extracts it into
  `<weights>/.staging/<name>.<random>` with a hardened reader — path traversal, absolute paths,
  link/device/FIFO entries, duplicate names, >10 000 entries and >4x the declared layer size (or
  `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES`) all reject the artifact. The reader is `tar-stream`
  pinned exactly `3.3.0` and used parser-only behind our own sink (the spike's verdict: 5 packages,
  0 advisories ever, vs `node-tar`'s 21 historical traversal/symlink advisories); gzip is detected
  by its magic bytes, never the declared media type. A `.sardeenz-weights.json` sidecar
  (`reference`, layer `digest`, asserted `actor`, `placedAt`) is written and fsynced inside staging
  before exactly one `rename(2)` promotes the directory — it records, it never verifies — and
  `GET /api/v1/weights/provenance?path=` returns it (`404` = placed before platform placement).
  Workers now mount `/weights` `readOnly`, the control plane mounts it read-write, and a new
  `sardeenz-weights` ValidatingAdmissionPolicy (same `failurePolicy: Fail` and
  `sardeenz.io/module-guard: enforce` label as the module guard) admits only the
  `sardeenz-control-plane` ServiceAccount as a writer; the air-gapped runner catalog moves off the
  claim to a ConfigMap-mounted `/etc/sardeenz/catalog/runners.yaml`. The shared token keeps
  read-only access to every weights route. A second submit for a name that is already in flight is
  refused `409` before any pull; the reference is bounded by the contract's 2048 characters; the
  manifest and token-service bodies are streamed under fixed byte caps (a registry that omits
  `content-length` cannot make the leader buffer an unbounded body); a failed job stores its
  registry-supplied message truncated; and the audit line for a submit carries the placed `name`
  and `reference`. Residuals recorded in ADR-042: a BFF compromise is still a weights writer, the
  reference's registry is request-supplied (an SSRF/probing surface inherent to a pull), and
  integrity is the OCI digest only (no signature, ADR-032 unchanged).

- **Data-store connections can be encrypted with the same service CA (#371, ADR-041).** The
  proxy's Redis client gains the `tokio-rustls-comp` feature and one `build_redis_client` helper
  used by both the routing-map sync and the inference tracker (`Client::build_with_tls`, the
  bundle replacing the trust anchors); the control plane, dashboard BFF and worker agent pass
  `tls: { ca }` from `SARDEENZ_SERVICE_CA_PATH` for a `rediss://` URL, and the control plane
  injects the same bundle into `SARDEENZ_DATABASE_URL` as `sslrootcert` when the URL carries
  `sslmode`. TLS is opted in by the URL only: a plain `redis://` or a PostgreSQL URL without
  `sslmode` never reads the bundle, and an opted-in URL with no bundle trusts the host store
  (managed public CA) and fails closed for a private one. The bundle is read at startup
  (rotation is a rollout restart). The shipped PoC Valkey and PostgreSQL stay plaintext by
  decision (D2, `deployment/prereq/**` untouched); the managed, self-managed and cert-manager
  operator paths are documented.

- **A `rediss`-only BFF or worker now waits for the service-CA bundle instead of crash-looping
  (#377).** With data-store TLS (#371) the BFF's Redis client and the worker agent read
  `SARDEENZ_SERVICE_CA_PATH` at startup, but their bounded injection wait covered only the
  control-plane hop, so a fresh install whose service-ca ConfigMap landed late restarted on the
  fail-closed read. Both now wait up to 120 s (500 ms poll, a warning every 10 s) when their Redis
  URL is `rediss://` and the knob is set; a plaintext run never waits. ADR-041 §6 records the
  worker's wait, and ADR-031 §3 carries the pointer to ADR-041 §8, which supersedes its
  pre-#371 data-store text.

- **Both service images apply Debian security updates when they are built (#454).** The
  `sardeenz-control-plane` and `sardeenz-dashboard` images now run one `apt-get upgrade` in their
  `runtime` stage, as root and before their `USER`, against the `bookworm-security` suite the pinned
  `node:22-slim` base already configures — the baseline inventory carried **51 fixable findings per
  image** (16 HIGH / 25 MEDIUM / 10 LOW) on five package families the archive already fixes, which a
  base bump cannot deliver (the M30 bump moved no package version), so the next published
  inventories are expected to read 0 fixable rows. The base digest is unchanged; the upgrade passes
  `--force-confdef --force-confold` with an inline `DEBIAN_FRONTEND=noninteractive`
  because the move set carries conffiles and debconf postinsts, chains with `&&` only, and purges the
  apt cache and lists. `apt-get update --error-on=any` keeps the refresh fail-closed: a partial index
  fetch would otherwise only warn and the upgrade would run on stale lists. Never `dist-upgrade`.
  [ADR-048](docs/architecture/adrs/adr-048-build-time-security-updates.md) amends ADR-030's
  provenance statement: the digest pins the base, the published digest records the package set that
  shipped. `tests/container-images/verify-runtime-packaging.mjs` asserts the refresh idiom — inline
  frontend, both dpkg options, upgrade before any install, before the effective `USER` — with two
  positive and eight negative fixtures. Both publish workflows pass `no-cache-filters: runtime` for
  the two service roles, so every publish re-runs the `runtime` stage — the apt transaction and the
  instructions after it, with the earlier stages cached — instead of being served from the layer
  cache. ADR-048 also amends ADR-030 beyond its text: decision 1 pinned the `FROM` digests and was
  silent on build inputs, and the Non-goals line left base-refresh automation to Dependabot.

## [0.2.1] - 2026-10-29

Records what had accumulated in `[Unreleased]` when the application version was bumped to 0.2.1
(`3c92d45`, 2026-10-29) — a deliberate end-to-end exercise of the pull-request → image-publish
pipeline. This section was reconstructed from that commit's `CHANGELOG.md`; no tag exists for it.

### Added

- **MLServer runner: ONNX models.** The MLServer 1.7.1 image now installs
  `onnxruntime-gpu[cuda,cudnn]==1.26.0` (last PyPI build for CUDA 12) and the shim ships its own
  MLServer runtime, `sardeenz_mlserver_runner.onnx_runtime.ONNXRuntimeModel`, since Seldon
  publishes no `mlserver-onnx`. A model directory holding a `*.onnx` export (and no sklearn or
  Hugging Face markers) is auto-detected; explicit `model-settings.json` can pin the artifact,
  execution providers (`parameters.extra.providers`, CUDA preferred with CPU fallback), provider
  options and session options. Tensors map to KServe V2 inputs/outputs by name; structured
  outputs (e.g. ZipMap classifier probabilities) come back as `BYTES` JSON. The `mlserver-1.7.1`
  catalog entry gains the `onnx` tag and is pinned to the rebuilt `mlserver:1.7.1-rc4` SIF
  (`sha256:c9c6f049…`), the first published build with the runtime, the #206 drain fix and the
  CUDA-library fix below.
  The runtime now checks the session's active providers after load: an explicit
  `parameters.extra.providers` list that onnxruntime could not initialise fails the load, and
  the default CUDA-then-CPU preference logs a `falling back to` warning instead of serving
  silently on CPU.

### Fixed

- **MLServer SIF: ONNX models silently ran on CPU.** The `1.7.1-rc3` image installed the
  `nvidia-*-cu12` wheels for `onnxruntime-gpu`, but RHEL-family Python places those pure wheels
  under `/usr/local/lib/...` while `onnxruntime-gpu` sits under `/usr/local/lib64/...`, so
  `onnxruntime.preload_dlls` never found `libcudnn.so.9` and the CUDA provider degraded to CPU
  (0 B measured VRAM). The Containerfile now puts the cu12 `lib/` directories on
  `LD_LIBRARY_PATH`, `dlopen()`s every CUDA/cuDNN library at build time (the previous
  `preload_dlls` check only printed), and pins `torch==2.10.0` — the last CUDA 12 torch — since an
  unpinned torch pulled `nvidia-cudnn-cu13`, whose files clobber the cu12 cuDNN. Verified
  on-cluster: an ONNX model now loads with `CUDAExecutionProvider` and reports measured VRAM.
- **Dashboard: Models placement panel redesigned (#163 round two).** Worker cards now sit side
  by side in a responsive grid instead of one full-width collapsible section per worker — with
  one GPU per worker, the old layout left most of each row empty. The per-card model legend
  collapses into hover tooltips and model rows become one-line chips, cutting ~80px per card.
  A header toggle switches between the card view (default) and a compact one-row-per-worker
  view (~48px/worker, aggregate sleep-all/wake-all/stop-all kebab); the choice persists in
  localStorage. Models sort by measured size, largest first.
- **CI: PRs run quality gates only; merges to dev publish impacted images.** PR CI
  (`ci.yml`) now runs typecheck/lint/tests/e2e without building container images. A new
  `publish-images.yml` runs on every merge to `dev`: it maps the merge's changed paths to the
  platform images they impact (`proxy/` → proxy; `control-plane/`, `dashboard/`, and their
  container dirs → their images; `packages/**` and root manifests → both service images;
  `containers/worker-base|worker/` → the digest-paired worker images), builds only those,
  tags them with the merge commit's short sha (`git log --oneline` form), and pushes to
  `quay.io/rh-aiservices-bu`. Worker always builds FROM the worker-base digest built in the
  same run (or the last published one for worker-only changes). Docs/CI-only merges publish
  nothing. The manual multi-image `publish-platform-images.yml` stays for explicit republishes.
  Fix: the first `publish-images.yml` runs failed at validation because `jobs.<job_id>.if`
  cannot reference the `matrix` context (github, needs, vars, inputs only); the build decision
  now gates each step's `if`, where `matrix` IS available.
- **MLServer runner draining stalls (#206):** the MLServer shim omitted `activeRequests` from
  `/health`, so the control plane's drain loop could never observe drain completion and every
  stop/sleep of an MLServer model burned the full sleep timeout (300s default) before timing out.
  The shim now scrapes MLServer's metrics listener for the REST server's
  `rest_server_requests_in_progress` gauge and reports it as `activeRequests` (unknown/omitted
  only when the scrape fails, never a fake 0), matching the vLLM shim's behavior.

## [0.2.0] - 2026-09-15

First release of Sardeenz v2, the production-grade successor to the
[v1 prototype](https://github.com/rh-aiservices-bu/sardeenz). This section summarizes what the
platform delivers as of this release; the per-change history that accumulated during
development (Phases 0-4 and milestones M1-M14) is preserved in the git history of this file.

### Platform

- **Four decoupled components talking only through OpenAPI contracts** (ADR-002, ADR-005):
  a Rust routing proxy, a TypeScript control plane (Fastify, PostgreSQL, Redis/Valkey), a React +
  PatternFly 6 admin dashboard with a Fastify BFF, and engine runners. TypeScript types are
  generated from the specs in `packages/contracts/`; Rust types are hand-maintained.
- **Application-layer VRAM multiplexing.** Models are logical configurations with one or more
  instances (ADR-019); the control plane places them on workers and GPUs, sleeps idle models,
  wakes them on demand, and evicts to make room. Configuration name, served model name, and
  display name are distinct (ADR-020).
- **Measured-only GPU memory doctrine.** Every memory figure shown to users comes from NVML
  telemetry; `requiredMemory` is a placement input, never a user-facing "reserved" figure.
  kvcached pool statistics (prealloc / used / free) are reported end to end.

### Routing proxy

- OpenAI-compatible and Open Inference Protocol traffic on separate path families (`/openai`,
  `/oip`, ADR-021), weighted round-robin across instances with per-endpoint circuit breakers.
- **Wake-on-request parking.** Requests for a sleeping model are parked, a wake is triggered, and
  the request is forwarded once the model is ready; parked herds fail fast on wake rollback and
  never suppress the next wake trigger.
- Live routing map from Redis pub/sub with reconnect and backoff; request-ID tracing; hop-by-hop
  header filtering; configurable body cap, parking byte budget, forwarding concurrency limits, and
  upstream timeout.
- Prometheus metrics on a separate admin port: request counts and latency histograms, active and
  parked connections, parking duration, wake triggers, circuit-breaker state.

### Control plane

- Model lifecycle API: deploy, sleep, wake, stop, start, delete, and force-delete for stalled
  configurations; in-progress deployments can be cancelled; stopped configurations can be
  modified in place.
- **Resumable move-model operation** across workers and GPUs with weight-zero cutover, resumed
  after leader changes.
- Placement pipeline with capability filtering, VRAM budgeting with in-flight reservations, LRU
  eviction wired into deploy and wake, and a reconciliation loop that repairs ghost instances after
  worker restarts.
- Kubernetes Lease-based leader election; atomic Redis state transitions via Lua scripts;
  PostgreSQL migrations at startup.
- Durable, instance-scoped startup logs replayable from the dashboard.
- Runner catalog: digest-pinned ORAS imports of official runner SIFs with byte-accurate
  verification, digest-drift detection, and optional Apptainer signature checks.
- Server-sent events for model, worker, and memory changes; Prometheus metrics for models,
  workers, device memory, state transitions, evictions, and operation durations.

### Admin dashboard

- Cluster overview with a GPU placement board, per-GPU stacked per-model VRAM bars, and the
  cluster inference URL; model list with sorting, multi-instance worker links, and runner
  identification; model detail with startup-log replay; worker pages.
- Deploy form driven by live worker capabilities, with runtime-module (SIF) selection and a
  weights folder picker; compact per-model action menus (sleep, wake, move, stop) on GPU cards.
- **Chatbot Playground** built on `@patternfly/chatbot`: model sidebar grouped by GPU, session
  tabs, single / split / 2x2 layouts, streaming and non-streaming turns, latency / TTFT / tok/s
  per reply, persisted layout and sessions, and a per-user inference concurrency cap.
- **Metrics page** backed by Prometheus: request latency and throughput, active and parked
  connections, parking duration, wake triggers, state transitions, evictions, memory over time,
  and average operation durations, with preset and custom time ranges and auto-refresh. Works
  against OpenShift user-workload monitoring out of the box (Thanos Querier tenancy port with
  ServiceAccount token, service CA, and namespace tenancy).
- Notification drawer fed by SSE with degraded polling fallback; Redis fallback for all read
  routes when the control plane is unavailable.
- Authentication modes `none`, `simple`, and OpenShift OAuth with namespace-scoped
  `sardeenz-admin` / `sardeenz-admin-readonly` marker Roles; read-only users get a read-only UI.
- Accessibility audit fixes, i18n infrastructure, and a Playwright e2e suite against mock
  services, enforced in CI.

### Engine runners

- **Apptainer SIF runtime** (ADR-015 to ADR-018): engine images are converted to SIF files on a
  shared volume and executed by a slim worker image; official SIFs are distributed via ORAS from
  the `runners.yaml` catalog.
- Worker agent with NVML GPU detection, per-runner port blocks, runner lifecycle management with
  log streaming, multiple runner families per worker, and heartbeat memory reports.
- **vLLM runner shim** (vLLM 0.21 and 0.24 images, kvcached-enabled) and **MLServer runner
  shim** (MLServer 1.7.1) implementing the engine-runner contract: health, memory report, sleep
  and wake, and engine-parameter passthrough. A shared conformance suite runs against both.
- Runner container definitions organized by engine and exact upstream version under
  `containers/runners/<engine>/<version>/`.

### Deployment and operations

- Kustomize bases for the control plane, proxy, dashboard, worker (SCC, RBAC, PVCs, NetworkPolicy,
  PVC write protection), PoC PostgreSQL and Valkey backing services, OpenShift monitoring
  (ServiceMonitors, service-CA ConfigMap, metrics-reader Role), and a parameterized Librarian Job
  that builds, converts, and publishes runner SIFs on OpenShift.
- Canonical Quay repository layout and a manual GitHub workflow that builds and pushes all
  platform images.
- Defense in depth: bearer-token authentication on the control plane and worker agent, allow-list
  NetworkPolicies per flow, restrictive BFF security headers, proxy-aware rate limiting, SIF
  supply-chain checks, and secrets sourced from environment variables (ADR-013). Operator guides
  cover deployment security, OpenShift OAuth RBAC, MLServer model layouts, and the runner catalog.

### Development

- npm workspaces monorepo with a Makefile front door; `make lint typecheck test` gate; Podman
  Compose dev services; logged dev servers; integration tests on a dedicated `_test` database.
- CI: quality (lint, typecheck, unit and integration tests), dashboard e2e, Python runner and
  conformance suites, and service container build and smoke tests on every pull request.
- Architecture overview, 21 ADRs, per-component specs, and per-component `AGENTS.md` guides for
  AI-assisted development.
- Published documentation site (mkdocs-material, GitHub Pages) built from `docs/` by a
  `deploy-docs` workflow. Application docs only: project planning and ADRs stay in the repo, and
  links to them or to source files are rewritten to GitHub URLs at build time so
  `mkdocs build --strict` validates in-site links. Includes an interactive Architecture Flow
  Visualizer (`docs/architecture-visualizer.html`) animating eight flows: cluster bootstrap, model
  deployment, inference hot path, park-and-wake, LRU eviction, instance move, control plane
  failover, and runner catalog import.

### Notable fixes folded into this release

Development surfaced and fixed a long tail of correctness issues before release, including:
runner processes not terminated on delete, stop, or eviction; VRAM reservations cleared
prematurely or leaked; move and delete races; parked-connection and circuit-breaker leaks in the
proxy; routing entries corrupted on sleep; integration tests wiping the dev database; MLServer
failing on read-only images; OAuth identity and RBAC lookups on OpenShift; and proxy histograms
rendered as summaries, which left latency panels empty; sidebar GitHub star and fork counts
blocked by the Content Security Policy in production (now proxied through a cached BFF route);
and a flaky dashboard e2e accessibility test whose readiness check matched both the sidebar nav
link and the Workers summary card.
