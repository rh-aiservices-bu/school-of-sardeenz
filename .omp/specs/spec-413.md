**Spec (2026-12-21)**

## Summary

Add opt-in `SARDEENZ_WORKER_MODE=sim` to the dev worker: per runner the in-process Sardeenz runner-contract stub stays on the management port (`spec.port`) and a host-local `llm-d-inference-sim` child serves OpenAI-compatible inference on the runner's engine port (`spec.enginePort`) — as described in #413 body Proposed design. `stub` stays the default; `sim` is a GPU-less realism upgrade (variable-length responses, `/v1/completions`/`/v1/embeddings`/`/v1/responses`, configurable TTFT/inter-token latency, failure injection, vLLM-shaped `/metrics`) while keeping the existing loading phases, logs, sleep/wake and routing contract.

## Why

Gives CPU-only/local development a realistic inference surface without GPUs or weights. The current `stub` mode at `runners/dev-worker/src/runner-stub/routes/inference.ts:1-63` streams a fixed 18-token canned sentence (`STREAMING_TOKENS`) and cannot exercise Playground multi-turn markdown, long/variable streaming, slow-TTFT, or deterministic failure paths that `llm-d-inference-sim` (`ghcr.io/llm-d/llm-d-inference-sim:v0.9.0`) provides. Serves M34 goal "Runner engine lines and GPU-less simulation" (Milestone #38, `docs/project/overall-plan.md` Milestone Track M33→M34, `docs/project/status.md` next is M34). Plan reference: `/workspace/.omp/plans/m34-plan.md` §1 Goal and §4.1 #413 design brief.

## Where

All paths verified at `dev@39ee22f`:

- **Modify** `runners/dev-worker/src/config.ts` — add `WorkerMode` member `sim`, extend `resolveMode()` and invalid-mode error, add `sim` config block (`SARDEENZ_INFERENCE_SIM_BIN`, `SARDEENZ_INFERENCE_SIM_ARGS` via `envList`).
- **Modify** `runners/dev-worker/src/runner-stub/server.ts` — add `serveInference?: boolean` option (default `true`) to `RunnerStubConfig` so `sim` keeps contract routes (`/health`, `/memory`, `/sleep`, `/wake`, `/progress`, `/capabilities`) but does not serve `/v1/*` or `/v2/*` on the management port.
- **Create** `runners/dev-worker/src/sim-launcher.ts` — new launcher mirroring `runners/dev-worker/src/stub-launcher.ts:15-68` shape plus `runners/dev-worker/src/apptainer-launcher.ts:17-90` readiness/reap shape. Implements `RunnerLauncher` from `runners/dev-worker/src/launcher.ts:1-65` (takes `LaunchSpec` with `port`/`enginePort`/`grpcPort`/`metricsPort`, returns `LaunchHandle` with `port`/`enginePort`/`stop()`).
- **Modify** `runners/dev-worker/src/index.ts` — select `SimLauncher` when `config.mode === 'sim'` (follows `runners/dev-worker/src/index.ts:33-41` `createLauncher()` `if (config.mode === 'apptainer') … else` pattern), log mode + bin + args at startup.
- **Modify** `runners/dev-worker/src/__tests__/config.test.ts` — extend existing `loadConfig` suite (exemplar `runners/dev-worker/src/__tests__/config.test.ts:1-84` `describe('loadConfig')` with `savedEnv`/`envKeys`/`beforeEach`/`afterEach` restore) to cover `sim` mode parsing/defaults/args.
- **Create** `runners/dev-worker/src/__tests__/sim-launcher.test.ts` — new suite mirroring `runners/dev-worker/src/__tests__/runner-manager.test.ts:1-83` fake launcher + `makeConfig`/`makeRegistration` helpers and `runners/dev-worker/src/__tests__/apptainer-launcher.test.ts` spawn/health harness.
- **Modify** `.env.example` — document `SARDEENZ_WORKER_MODE=sim` + `SARDEENZ_INFERENCE_SIM_BIN`/`SARDEENZ_INFERENCE_SIM_ARGS` with example latency args (`--mode=random,--time-to-first-token=300ms,--inter-token-latency=25ms,--failure-injection-rate=0`).
- **Modify** `docs/development/setup.md` — new "GPU-less simulation" subsection next to existing apptainer/stub worker docs, describing `sim` prerequisites, env vars, inference routing, and limitations.
- **Touched only indirectly** `runners/dev-worker/src/runner-manager.ts:206-990` (`PORTS_PER_RUNNER=4`, `allocatePorts()` 4-port block, `LaunchHandle.port`/`enginePort`) — reused, not edited; `runners/dev-worker/src/launcher.ts` interface consumed, not edited.
- **Not touched** `packages/contracts/**`, `proxy/**`, `control-plane/**`, `containers/**`, `deployment/**`, `runners.yaml` catalog — per issue Scope separation and plan §4.1 Constraints.

## Constraints

- `stub` stays the default `WorkerMode` return; no existing dev setup or test may break when `sim` is not selected. `resolveMode()` argv-wins-over-env precedence preserved (`runners/dev-worker/src/config.ts:65-75` loop `--mode`/`--mode=` then `process.env.SARDEENZ_WORKER_MODE`).
- No contracts, proxy, control-plane, catalog, Containerfile/SIF/ORAS changes. Issue Out of scope: catalog entry, Containerfile, librarian pipeline, Prometheus scrape of sim `/metrics`, sim-native sleep semantics, multi-worker fleets, container-image fallback (`podman run --network=host` is a future follow-up; v1 is binary-only).
- `SARDEENZ_WEIGHTS_DIR` stays absolute (`.env` not shell-expanded; control plane `cwd control-plane/` vs worker `cwd repo root` differ; `modelPath must be inside the weights directory` lexical check fails on bare relative).
- All runners share the same `loadRootEnv()`/env-prefix convention (`SARDEENZ_*`); apptainer fields (`healthTimeoutMs`/`healthIntervalMs`/`stopGraceMs`/`advertiseHost`) remain configurable and are reused for `sim` readiness/grace — no new `deployment/` manifest in this issue.
- `make lint typecheck test` green; existing `runner-manager.test.ts` 4-port allocation and `config.test.ts` token/allowlist tests remain green.

## Design

Follows the existing `StubLauncher` + `ApptainerLauncher` split that already proves the `port`/`enginePort` architecture.

### 1) `config.ts` — `WorkerMode` and `sim` block

Exemplar `runners/dev-worker/src/config.ts:4` `export type WorkerMode = 'stub' | 'apptainer'` and `runners/dev-worker/src/config.ts:65-75` `resolveMode(argv=process.argv.slice(2))`.

- Change `WorkerMode` to `'stub' | 'apptainer' | 'sim'`.
- Extend `resolveMode()` to accept `'sim'` and update the invalid-mode error string from `expected 'stub' or 'apptainer'` to `expected 'stub', 'apptainer' or 'sim'` (existing test at `runners/dev-worker/src/__tests__/config.test.ts` asserts the message — update it).
- Add `sim` block to `DevWorkerConfig` (new interface `SimConfig { simBin: string; simArgs: string[] }` or fields on `DevWorkerConfig` directly — either is fine as long as `loadConfig()` reads them):
  - `SARDEENZ_INFERENCE_SIM_BIN` via `envStr('SARDEENZ_INFERENCE_SIM_BIN', 'llm-d-inference-sim')` (exemplar `runners/dev-worker/src/config.ts:40-42` `envStr`).
  - `SARDEENZ_INFERENCE_SIM_ARGS` via `envList('SARDEENZ_INFERENCE_SIM_ARGS', [])` (exemplar `runners/dev-worker/src/config.ts:53-63` `envList` splitting `raw.split(/[,\s]+/)`). Document the limitation: `envList` splits on `[,\s]+`, so a value containing a comma such as `--failure-types=timeout,rate_limit` would become two argv entries if written as one comma-joined token. **Correct call site** (plan G1/M4) is separate list elements: `SARDEENZ_INFERENCE_SIM_ARGS=--failure-types=timeout,--failure-injection-rate=0.05` → `['--failure-types=timeout','--failure-injection-rate=0.05']`. A single flag whose *value* embeds a comma (e.g. `--failure-types=timeout,rate_limit`) **must not** be used in v1; it fails closed / splits rather than silently partial. Future multi-value values will use a JSON-array env var (`SARDEENZ_INFERENCE_SIM_ARGS_JSON='["--failure-types=timeout,rate_limit"]'`), out of scope for this issue — note it in `config.ts` comment and `docs/development/setup.md`.
- Reuse `startupDelayMs`/`sleepDelayMs`/`wakeDelayMs` from existing `loadConfig()` (`runners/dev-worker/src/config.ts:134-160` `envInt('SARDEENZ_STARTUP_DELAY_MS', 3000)` etc.) for the lifecycle stub's simulated phases; `sim` does not add its own delay knobs.

### 2) `runner-stub/server.ts` — `serveInference` flag

Exemplar `runners/dev-worker/src/runner-stub/server.ts:30-70` `RunnerStubConfig` with `port/modelName/workerId/runnerType/deviceType/…/inferenceDelayMs` and `runners/dev-worker/src/runner-stub/server.ts:66-83` `registerHealthRoutes`/`registerMemoryRoutes`/`registerSleepRoutes`/`registerProgressRoutes`/`registerCapabilitiesRoutes` then `if (isOipRunnerType) registerV2InferenceRoutes else registerInferenceRoutes`.

- Add `serveInference?: boolean` to `RunnerStubConfig`; `createRunnerStub()` defaults it to `true` for backwards compatibility.
- Guard the final inference registration (`registerInferenceRoutes` + `registerV2InferenceRoutes`) behind `if (config.serveInference !== false) …`. When `false`, the Fastify instance still registers health/memory/sleep/progress/capabilities but never handles `/v1/*` or `/v2/models/…/infer`. This keeps `/health`/`/memory`/`/sleep`/`/wake`/`/progress`/`/capabilities` on `spec.port` while `sim` owns inference on `spec.enginePort`. Path guard must cover both OpenAI prefix (`/v1/`) and OIP regex (`^/v2/models/[^/]+/infer$`) — same split `inference.ts:1-63` already uses.

### 3) `sim-launcher.ts` — lifecycle (new file, mirror of `stub-launcher.ts` + `apptainer-launcher.ts`)

Exemplar `runners/dev-worker/src/stub-launcher.ts:15-68` `class StubLauncher implements RunnerLauncher { serializeColdStarts=false; start(spec, onLog, onStartupComplete, onLaunchHandle, onRuntimeLog): Promise<LaunchHandle> }` starting `createRunnerStub({ port: spec.port, … })` and returning `{ host, port: spec.port, enginePort: spec.port, stop: ()=>stub.stop() }`. Exemplar `runners/dev-worker/src/apptainer-launcher.ts:17-90` `RESERVED_ENGINE_FLAGS`, `VLLM_MODEL_RUNNER_V1_MODULES`, `ApptainerLauncherConfig` with `healthTimeoutMs/healthIntervalMs/stopGraceMs`, `SpawnFn`/`HealthCheckFn`/`SleepFn`/`NowFn`, `defaultHealthCheck` polling `http://127.0.0.1:<port>/health`.

Shape:

```ts
// runners/dev-worker/src/sim-launcher.ts
export class SimLauncher implements RunnerLauncher {
  readonly serializeColdStarts = false;
  constructor(private readonly config: DevWorkerConfig, private readonly simBin: string, private readonly simArgs: string[], private readonly deps?: SimLauncherDeps) {}
  async start(spec: LaunchSpec, onLog?: LogSink, onStartupComplete?: () => void, onExit?: () => void, onLaunchHandle?: LaunchHandleSink, onRuntimeLog?: RuntimeLogSink): Promise<LaunchHandle>
}
```

- Start stub on `spec.port` via `createRunnerStub({ port: spec.port, modelName: spec.modelName, workerId: this.config.workerId, runnerType: spec.runnerType, deviceType: spec.deviceType, requiredMemory: spec.requiredMemory, devices: spec.devices, deviceMemoryTotalBytes: this.config.deviceMemoryBytes, startupDelayMs: this.config.startupDelayMs, sleepDelayMs: this.config.sleepDelayMs, wakeDelayMs: this.config.wakeDelayMs, inferenceDelayMs: this.config.inferenceDelayMs, serveInference: false })`. Wire `onLog`/`onStartupComplete`/`onRuntimeLog` through `RunnerLineSplitter`/`podLogSink` exactly as `stub-launcher.ts:40-68` does so launch logs still reach SSE and pod-log mirror.
- Spawn sim child on `spec.enginePort` with argv `['--model', spec.modelName, '--port', String(spec.enginePort), ...this.config.sim.simArgs]` plus any `engineArgs` passthrough? No — `engineArgs` is for real engine `extra-args`; `sim` reuses only `SARDEENZ_INFERENCE_SIM_ARGS` (the issue says "plus parsed `SARDEENZ_INFERENCE_SIM_ARGS`"; no flag-by-flag config). Keep extra args pass-through (`envList` result) verbatim, no shell quoting — `spawn(bin, args, { env, stdio: ['ignore','pipe','pipe'] })` as `apptainer-launcher.ts:70-75` does.
- Handle for `RunnerManager` records as `{ host: this.config.advertiseHost, port: spec.port, enginePort: spec.enginePort, grpcPort: spec.grpcPort, metricsPort: spec.metricsPort, stop }` so `deploy-orchestration.ts` routing map gets `enginePort` while `runnerPort` stays the contract port. Proxy then routes via `runnerEnginePort ?? runnerPort` (existing `control-plane`/`proxy` logic, no change).
- Readiness: poll `http://127.0.0.1:${spec.enginePort}/health` (sim's `/health`, not Sardeenz `/health`) bounded by `config.apptainer.healthTimeoutMs`/`healthIntervalMs` (reused knobs; default `900000`/`1000` from `runners/dev-worker/src/config.ts:150-155`). Poll every `healthIntervalMs` until 2xx or timeout. Keep stub's simulated `STARTING` phases so dashboard progress logs still appear (stub drives state machine `RunnerStateMachine` at `runners/dev-worker/src/runner-stub/state.ts`).
- Missing binary: if `spawn` fails with `ENOENT`, fail **the start request** (reject `start()` with `Error('Failed to start inference simulator (SARDEENZ_INFERENCE_SIM_BIN="…"): …: No such file …')`) — same posture as missing `apptainer` in `runners/dev-worker/src/apptainer-launcher.ts:120-160`. The worker process itself must still boot; only `POST /runners` for that `modelName` fails. Test must assert message names the env var.
- Stop/reap: `handle.stop()` does `SIGTERM` to sim child, waits `stopGraceMs` (reused from `config.apptainer.stopGraceMs`, default `30000`), then `SIGKILL` if still alive, then `await stub.stop()`. Reuse `runners/dev-worker/src/proc-tree.ts` helpers (`killProcTree`/`waitForExit`) if they fit; otherwise inline same logic as `apptainer-launcher.ts`. Must also reap on worker `SIGTERM`/`SIGINT` (existing `runners/dev-worker/src/index.ts:70-80` `shutdown()` already calls `runnerManager.stopAll()` which calls each handle's `stop`).
- Log plumbing: pipe sim `stdout`/`stderr` through `RunnerLineSplitter` into both `onLog` (launch SSE) and after-startup `onRuntimeLog` (live log view) same as stub/apptainer launchers.

### 4) `index.ts` — selection and startup log

Exemplar `runners/dev-worker/src/index.ts:33-41` `function createLauncher(): RunnerLauncher { if (config.mode==='apptainer') { mkdirSync(home); return new ApptainerLauncher(config.apptainer) } return new StubLauncher(config) }`.

Add `if (config.mode === 'sim') return new SimLauncher(config)` before the apptainer branch. At startup log (existing `console.log` in `start()` at `runners/dev-worker/src/index.ts:55-65` "worker listening … fleet …"), add `sim` line: `mode=sim bin=${config.sim?.simBin ?? 'llm-d-inference-sim'} args=[${(config.sim?.simArgs ?? []).join(', ')}]` and a `sim version` probe if cheap (`spawnSync(bin, ['--version'])` best-effort, ignore failure).

### 5) gRPC / metrics / sleep-wake scope (explicit non-goals)

- `grpcPort` (`spec.grpcPort = base+2`) and `metricsPort` (`base+3`) from `runners/dev-worker/src/runner-manager.ts:206-990` `allocatePorts()` remain reserved but unused in `sim` v1. Sim's gRPC is on the engine port (same port as HTTP per upstream docs); do not bind a separate gRPC server. Stub `/metrics` remains the sole Prometheus scrape target; sim's vLLM-shaped `/metrics` is ignored (document in `sim-launcher.ts` header + `setup.md`). This matches plan §4.1 "gRPC/metrics out of scope".
- Sleep/wake is Sardeenz-level only: stub + routing map transitions (`Runners sleep levels`, `control-plane` orchestration) keep working; sim process stays up and its own `/sleep`|`/wake_up` (if any) is unused. Memory figures stay stub-fabricated (`runner-stub/routes/memory.ts`).

### 6) Docs

- `.env.example` block under "Dev workers" / "Worker apptainer mode" — add commented `SARDEENZ_WORKER_MODE=sim` + `SARDEENZ_INFERENCE_SIM_BIN=/usr/local/bin/llm-d-inference-sim` + `SARDEENZ_INFERENCE_SIM_ARGS=--mode=random,--time-to-first-token=300ms,--inter-token-latency=25ms,--failure-injection-rate=0` with pin note `ghcr.io/llm-d/llm-d-inference-sim:v0.9.0` (digest pinned when implementing; upstream docs `docs/configuration.md`, `docs/api.md`).
- `docs/development/setup.md` new subsection "GPU-less simulation (stub vs sim)" covering: `stub` default, `sim` prerequisites (Go binary via `make build` or `ghcr.io/…:v0.9.0`), absolute `SARDEENZ_WEIGHTS_DIR` rule, `SARDEENZ_INFERENCE_SIM_ARGS` comma-list limitation and JSON-array follow-up, port split diagram (`control plane → stub:port health/sleep/wake`, `proxy → sim:enginePort /openai/v1/*`), local path note, and limitations paragraph (sleep/wake/metrics/gRPC out of scope, binary-only, no catalog/SIF).

## Dependencies

- **Wave 1 of M34** (`milestone/m34-runner-sim-0-31` from `dev@39ee22f`). No intra-milestone prerequisite; this is the first wave per `/workspace/.omp/plans/m34-plan.md` §3 Order and §5 Shared groundwork.
- **Unblocks** #475 V1-pin test re-run: `runners/dev-worker/src/config.ts` `WorkerMode` enum is shared groundwork built once here and reused by #475's conditional `apptainer-launcher.ts:29-32` `VLLM_MODEL_RUNNER_V1_MODULES` edit. Every later wave must re-run `npm run test -w @sardeenz/dev-worker` + `typecheck -w @sardeenz/dev-worker` even when its diff is `containers/**`-only (plan M1).
- **Shared groundwork built here:** `WorkerMode`/`resolveMode()`/`envList()` in `runners/dev-worker/src/config.ts`, `runner-manager.allocatePorts()` 4-port block (`port`/`enginePort`/`grpcPort`/`metricsPort`) in `runners/dev-worker/src/runner-manager.ts:206-990`, `runner-stub/server.ts` `serveInference` contract/inference split. Future waves reuse but do not re-define.
- No `control-plane/migrations/**` consumed; next free migration stays `013` (plan G7/L3).

## Validation

### Tests to add

- `runners/dev-worker/src/__tests__/config.test.ts` — extend `describe('loadConfig')` (exemplar existing cases: token opt-out, `runnerEntrypoint` allowlist, catalog URL, `mirrorRunnerLogs`, `runtimeLogLines`):
  - happy: `SARDEENZ_WORKER_MODE=sim` → `loadConfig().mode==='sim'`; default `simBin==='llm-d-inference-sim'` when env absent; `SARDEENZ_INFERENCE_SIM_ARGS=--mode=random,--seed=42` → `['--mode=random','--seed=42']`; comma+space mixed `a, b  c` → `['a','b','c']` proving `envList` `/[,\s]+/`.
  - edge: empty `SARDEENZ_INFERENCE_SIM_ARGS=` → `[]`; unknown mode `SARDEENZ_WORKER_MODE=bad` throws `Invalid worker mode: bad (expected 'stub', 'apptainer' or 'sim')`; `--mode=sim` argv wins over env `stub`.
  - failure: `SARDEENZ_INFERENCE_SIM_ARGS` with comma-embedded value `--failure-types=timeout,rate_limit` splits into `['--failure-types=timeout','rate_limit']` — assert the split (documents v1 limitation; JSON-array is follow-up).

- `runners/dev-worker/src/__tests__/sim-launcher.test.ts` — new file, pattern `runners/dev-worker/src/__tests__/apptainer-launcher.test.ts` fake `SpawnFn`/`HealthCheckFn`/`SleepFn` + `runners/dev-worker/src/__tests__/runner-manager.test.ts:1-83` `makeConfig()`/`makeFakeLauncher()`:
  - **happy**: spawn argv equals `['--model', modelName, '--port', String(enginePort), ...simArgs]` for `simArgs=['--mode=random','--time-to-first-token=300ms']`; returned handle has `port===spec.port` (stub) and `enginePort===spec.enginePort` (sim) differing; readiness poll called with `http://127.0.0.1:<enginePort>/health` at least once before resolve; `onLaunchHandle` fired before stub start.
  - **edge**: readiness retries `healthTimeoutMs/healthIntervalMs` bounded (simulate two null probes then success); stub phases (`startupDelayMs`) still emit progress `onLog` lines before readiness completes.
  - **failure**: missing binary (`spawn` throws `ENOENT` or `spawn ENOENT`) rejects with message containing `SARDEENZ_INFERENCE_SIM_BIN` and the bin path; `spec.port` server is torn down (no leak); `stop()` after failure is no-op.
  - **lifecycle**: `handle.stop()` sends `SIGTERM` to sim child, escalates to `SIGKILL` after grace when child ignores TERM, reaps (no `kill -0` pid after), and calls `stub.stop()`; second `stop()` is idempotent.

Reuse existing `runner-manager.test.ts` 4-port allocation cases implicitly — `RunnerManager` already covers `port`/`enginePort` differing for apptainer; sim launcher must pass those tests too.

### Commands to run

- `npm run typecheck -w @sardeenz/dev-worker` — must pass.
- `npm run test -w @sardeenz/dev-worker` — must pass (covers `config.test.ts` + `sim-launcher.test.ts` + existing `runner-manager.test.ts`).
- `make lint typecheck test` scoped to `runners/dev-worker` (root gate; `make lint` is safe for doc-only touches per `docs/development/agent-profile.md` Verification).
- `npx prettier --check .env.example docs/development/setup.md containers/runners/vllm/0.31.0/README.md` if touched — only changed markdown; baseline is dirty repo-wide per `AGENTS.md`.

### Acceptance checklist

- [ ] `SARDEENZ_WORKER_MODE=sim` + binary on `PATH` (`llm-d-inference-sim`): deploy any `modelPath` under absolute `SARDEENZ_WEIGHTS_DIR`, observe `STARTING` phases/logs → `ACTIVE` (dashboard still shows loading progress from stub), and `POST /v1/chat/completions` with `stream:true` via proxy streams **variable-length text produced by sim**, not stub's canned `This is a simulated response …` (prove by two consecutive responses differ in token count when `--mode=random`).
- [ ] Proxy targets engine port: `GET /runners` or `GET /cluster/memory` shows `enginePort`; `curl http://127.0.0.1:<runnerPort>/health` returns Sardeenz `state`/`progress` (stub contract); `curl http://127.0.0.1:<enginePort>/v1/models` returns sim's model list; sleep/wake (`POST /runners/:id/sleep`, `/wake`) still transitions state and stops/starts routing (routing map `enginePort` becomes unreachable when sleeping).
- [ ] **no-orphan**: `DELETE /runners/:runnerId` (model stop) kills sim child — `lsof -i :<enginePort>` / `ps -p <simPid>` shows no orphan; worker `SIGTERM` kills all sim children (verify with one runner up, `kill $workerPid`, then `lsof -i :<enginePort>` empty).
- [ ] **missing-bin**: worker boots with `SARDEENZ_WORKER_MODE=sim` and absent bin; `POST /runners` for a model fails with `500`/`400` JSON whose `message` contains `SARDEENZ_INFERENCE_SIM_BIN` and the bin name, not a generic `ENOENT`; worker process stays up.
- [ ] **canned-vs-variable**: with `SARDEENZ_INFERENCE_SIM_ARGS=--mode=random,--failure-injection-rate=0`, two `POST /v1/completions` return different `text` lengths and not equal to `STREAMING_TOKENS` sentence; with `--mode=echo` the response echoes prompt prefix.
- [ ] No change to control-plane/proxy/contracts/catalog: `make lint typecheck test` green; existing `runner-manager.test.ts` 4-port cases still green; `git diff --stat` shows no `packages/contracts/**`, `proxy/**`, `control-plane/**`, `containers/**`.
- [ ] Docs: `.env.example` contains commented `sim` block with pin `ghcr.io/llm-d/llm-d-inference-sim:v0.9.0` + latency example; `docs/development/setup.md` "GPU-less simulation" subsection exists and states comma-split limitation + JSON-array follow-up + gRPC/metrics/sleep out of scope.

### Not locally verifiable (state as such)

- Full `llm-d-inference-sim` integration with a real binary is owner-verified on a dev box with the binary installed — CI has no binary and no GPU. The `sim-launcher.test.ts` fakes cover spawn/ports/health/lifecycle; the human gate is the Playground variable-length proof above.
- Trivy/publish inventories are not part of this issue (they belong to #462 after #461 guard).

## References

- #413 body (this issue) — defines `sim` mode, split `stub(port)`+`sim(enginePort)`, env vars, out-of-scope, acceptance — the contract this spec refines.
- `/workspace/.omp/plans/m34-plan.md` §4.1 #413 design brief — authoritative plan for `WorkerMode`, `envList` comma limitation + call site + JSON follow-up, `serveInference` flag, `sim-launcher.ts` shape, `index.ts` selection, gRPC/metrics out of scope — fixes H1/M4.
- `/workspace/.omp/reports/grouper-m34.md` §2.2 logical ordering + §4 Risks Q1-Q4 — why `sim` is wave 1 and shared `config.ts`/`__tests__/` groundwork.
- `/workspace/.omp/reports/plan-review-m34.md` H1 (Hard trigger `**/config.ts` → Full), H2 (lockfile-free #461), M1 (every wave re-runs dev-worker tests), M3 (guard allow-list), M4 (`envList` comma limitation) — adversarial review that forced plan v2.
- `runners/dev-worker/src/config.ts:4,53-75,134-216` — existing `WorkerMode`/`envList`/`resolveMode()`/`loadConfig()` exemplar for `sim` block.
- `runners/dev-worker/src/runner-manager.ts:206-990` — `PORTS_PER_RUNNER=4` and `allocatePorts()` 4-port block proving `port`/`enginePort`/`grpcPort`/`metricsPort` already exists.
- `runners/dev-worker/src/stub-launcher.ts:15-68` — launcher interface and stub lifecycle exemplar copied by `sim-launcher.ts`.
- `runners/dev-worker/src/apptainer-launcher.ts:17-90` — `healthTimeoutMs`/`healthIntervalMs`/`stopGraceMs`/`SpawnFn`/`HealthCheckFn` readiness/reap pattern reused by sim.
- `runners/dev-worker/src/launcher.ts:1-65` — `LaunchSpec`/`LaunchHandle`/`RunnerLauncher` contract.
- `runners/dev-worker/src/runner-stub/server.ts:30-83` — Fastify single-server proving where `serveInference` flag gates `/v1/*` vs contract routes.
- `runners/dev-worker/src/index.ts:33-41` — `createLauncher()` selection exemplar.
- `docs/development/agent-profile.md` Hard triggers (`**/config.ts` → Full), Verification gates (Light vs Full), Branching (`milestone/m<n>-<slug>`, `wt/<slug>`) — pipeline and branching rules.
- `docs/development/setup.md` — target for "GPU-less simulation" docs.
- `.env.example` — target for `sim` commented vars and pin.
- Upstream `llm-d-inference-sim` README + `docs/configuration.md`/`docs/api.md` + `ghcr.io/llm-d/llm-d-inference-sim:v0.9.0` — flags (`--model/--port/--mode/--time-to-first-token/--inter-token-latency/--failure-injection-rate/--failure-types/--max-model-len/--seed`) and endpoints (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/responses`, `/health`, `/metrics`).
- `docs/project/overall-plan.md` + `docs/project/status.md` — M34 in roadmap, base `dev@39ee22f`.
- `AGENTS.md` Branching (base `dev`) + CHANGELOG `[Unreleased]` + npm never pnpm — workflow invariants.

## Open questions

None — plan §7 table Q1-Q4 resolved: Q1 `envList` comma-split limitation + call site + JSON-array follow-up (§4.1), Q2 gRPC port out of scope (reserved but unused, stub `/metrics` is scrape target), Q3 metrics scraping out of scope (sim `/metrics` ignored), Q4 container fallback out of scope v1 binary-only. Any remaining gap would be recorded as `**Decision (YYYY-MM-DD): …**` on #413 before wave 1; none remains.

## Proposed pipeline

`full` — hard trigger `**/config.ts` (`runners/dev-worker/src/config.ts` adds `WorkerMode` member and `SARDEENZ_INFERENCE_SIM_*` env wiring; `docs/development/agent-profile.md` Hard triggers lists `**/config.ts` as unconditional Full). No `area/security` executable-behaviour change and no external-input parsing, so no boundary/spike add-on; `containers/**` already makes the milestone Full via #475, but this issue independently requires Full via the `**/config.ts` trigger alone (H1). Label: `pipeline/full`.
