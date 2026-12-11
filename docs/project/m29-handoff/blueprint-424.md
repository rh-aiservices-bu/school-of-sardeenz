# Implementation Blueprint: #424 M29 verification (failover gate in CI, dev stub recipe, owner-run cluster gate)

Worktree: `/home/user/school-of-sardeenz/.claude/worktrees/issue-424`. Branch
`feat/424-rebalancing-verification` is at `aaffa95` (#415–#421). Paths below are relative to the
worktree unless absolute. `$WT` means the worktree path.

Authority order: decisions.md (1–14, O1–O29, overnight rules) > ADR-045 > issue-424.md. No choice
below contradicts an Accepted ADR, weakens security, or breaks a contract. ADR-045 is still
`Proposed`; #423 flips it.

## O-candidates (orchestrator: record as O30+)

- **O-candidate A (branch base).** `milestone-M29` (`f4b66b8`) already contains #422
  (`a1d5b59`) and `aaffa95` is its ancestor. Between them nothing changes under `control-plane/`,
  `packages/` or `runners/`, so step 0 fast-forwards the issue branch to that tip with
  `git merge --ff-only milestone-M29`. The diff base is `milestone-M29`, as the implement prompt
  says, so the PR diff stays clean, and the dashboard page exists for the screenshots.
- **O-candidate B (one new test file).** Part 1 goes in one new file,
  `control-plane/src/__tests__/integration/rebalancing-failover.integration.test.ts`, with exactly
  five `it(...)` cases. It does not extend `failure-scenarios` or `rebalancer.integration`. The
  suite grows from 12 files / 87 tests to **13 files / 92 tests**.
- **O-candidate C (real ticks).** Scenarios run through a real `ReconciliationService.tick()` on
  each graph, not through bare `rebalancer.evaluate()`. The tick is what reads the mode from
  Postgres, detects promotion and demotion (`resetForLeadershipChange`), and runs `resumeMoves`. It
  is also what puts `evaluateRebalancing` before `evaluatePoolPressure`. Each scenario names one of
  these as its subject.
- **O-candidate D (scenario 5 interleaving).** The replacement start is parked with
  `tgt.setHangStart(true)`. The pool-pressure stop therefore removes the move's source while the
  move is in `REPLACEMENT_STARTING`, and this is the only deterministic interleaving. The expected
  outcome is `APPLIED`: the replacement reaches ACTIVE and the source is missing, so
  `move-orchestration.ts:131-133` calls `finish(true)`.

  The test asserts the issue's weaker contract: the status is in `{APPLIED, FAILED}`, no record is
  `APPLYING`, and no MoveOperation remains. It also asserts outcome-specific invariants (see the
  test plan). A stop that lands during `CUTTING_OVER` depends on a race and is not tested (see
  non-goals).

- **O-candidate E (no harness change).** Every helper (stack builder, report writer, leader route
  dependency) is local to the new file. `helpers/harness.ts` is not modified.
- **O-candidate F (dev-recipe topology).** The default placement strategy is
  `MostAvailableCapacityStrategy` (`placement.ts:124`), which spreads deploys. Two stub models land
  on one device only if worker A is the only worker when they are deployed. So worker B starts
  after both deploys.

  The automatic phase needs a fresh co-location. The recipe deletes the advisory models, stops
  worker B with SIGTERM (`deregister()` deletes its info, heartbeat and memory keys,
  `registration.ts:207-213`), deploys two new models, restarts worker B, and only then switches to
  `automatic`.

- **O-candidate G (dev thresholds).** Each worker has 1 device of 16 GiB
  (`SARDEENZ_DEVICE_MEMORY_GB=16`, GiB per `dev-worker/src/config.ts:94`). Each model is 5 GiB
  (`requiredMemory: 5368709120`). Settings:

  | Variable                                           | Value |
  | -------------------------------------------------- | ----- |
  | `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`      | `50`  |
  | `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT` | `40`  |
  | `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`                | `1`   |
  | `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`               | `0`   |
  | `SARDEENZ_RECONCILIATION_INTERVAL_SECS`            | `5`   |

  Ledger figures:
  - Two models on one device: 10/16 GiB = 62.5% ≥ 50.
  - Release target: 40% × 16 GiB = 6.4 GiB, so excess = 3.6 GiB ≤ the 5 GiB footprint (sufficient).
  - Target projection: 0 + 5 GiB = 31.25% ≤ 40.
  - After the move the source holds 31.25%, below the release target, so the episode closes.

- **O-candidate H (no-target step in the recipe).** The recipe adds one Decision-6 observation: the
  advisory `no-target` state with exactly one notification. Mode then goes `off`, which drops the
  episode, before worker B is restarted. This avoids the known one-tick cached no-target (followups
  #421 r2 N1).
- **O-candidate I (screenshots).** PNGs go under `docs/project/assets/` (`docs/project/` is
  excluded from mkdocs, `mkdocs.yml:67-68`). They are taken by a throwaway Playwright script in the
  scratchpad, using `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`, against the BFF serving
  a built `dashboard/dist/client`. If `dashboard/src/pages/Rebalancing/RebalancingPage.tsx` is
  absent after step 0, the recipe runs curl-only and the doc carries an explicit "screenshots
  pending #422" note.
- **O-candidate J (run note).** `docs/project/m29-rebalancing-run.md` is **not** created. The
  procedure lists the headings the owner's run note must have, and the issue stays open until the
  note exists.
- **O-candidate K (index).** `docs/project/README.md` gains one index line for the new document. It
  is our file; this is not a #423 cross-link. `status.md` is not touched.

## 0. Step zero (before any edit)

```bash
cd /home/user/school-of-sardeenz/.claude/worktrees/issue-424
git merge --ff-only milestone-M29          # O-candidate A; must fast-forward
test -f dashboard/src/pages/Rebalancing/RebalancingPage.tsx && echo DASHBOARD_PRESENT
[ -d node_modules ] || (mkdir -p /workspace/logs && flock -w 1800 /workspace/logs/cpu.lock nice -n 15 npm ci)
```

If the fast-forward fails because the branch diverged, STOP and report.

## 1. File-by-file change list

### 1.1 `control-plane/src/__tests__/integration/rebalancing-failover.integration.test.ts` (create)

Top-level: `const AVAILABLE = await canConnect();` and
`describe.skipIf(!AVAILABLE)('Rebalancing failover gate (#424: two replica graphs, ADR-045)', …)`.
Exemplar: `rebalancer.integration.test.ts:1-141`.

**Imports:**

- vitest `afterEach, beforeEach, describe, expect, it`;
- `FastifyInstance`;
- `@sardeenz/types`: `DeviceType, ModelLifecycleState, Protocol, RebalancingMode, RunnerState`,
  plus type `ControlPlaneComponents`;
- `redisKey` (`../../clients/redis.js`);
- `WorkerClient` (`../../clients/worker.js`);
- `MoveInitiationService`;
- `Rebalancer` (type);
- `RebalancingSettingsService`, `SettingsRepository`;
- `ReconciliationService`, types `ReconciliationConfig` and `ReconciliationLogger`;
- `registry` (`../../health/metrics.js`);
- `RouteDeps` (type);
- from `./helpers/harness.js`: `buildApiApp, buildRebalancer, canConnect, createHarness,
createReplicaHarness, leaderDependency`, plus types `LeaderCell` and `TestHarness`;
- `createMockRunner`, `createMockWorker` and their types.

**Constants:** `GB = 1_000_000_000`, `SRC = 'w-src'`, `TGT = 'w-tgt'`,
`SMALL = { model: 'small', instanceId: 'inst-small', bytes: 4 * GB }`,
`BIG = { model: 'big', instanceId: 'inst-big', bytes: 6 * GB }`. These are copied from
`rebalancer.integration.test.ts:31-35`.

`TICK_CONFIG: ReconciliationConfig` copies `failure-scenarios.integration.test.ts:58-69`, with
**`deployTimeoutSecs: 30`** so a parked replacement is never reaped as stuck (the reason given at
`failure-scenarios:1489-1491`). `REBALANCE_CONFIG = { rebalanceDebounceTicks: 1,
rebalanceMinActiveSecs: 0 }`. `SILENT: ReconciliationLogger`: four no-op methods.

**Fixture (`beforeEach`).** Copy `rebalancer.integration.test.ts:65-113` verbatim in shape:

- the harness;
- three READY mock runners;
- `src = createMockWorker([ra, rb])` and `tgt = createMockWorker(rc)`;
- both workers registered with one 16 GB CUDA device;
- both models created, with `createInstance` → `transition(STARTING, { workerId: SRC,
deviceIndices: [0] })` → `deployModel` (the D6 note from impl-421: `deviceIndices` must be set
  for `coLocationGroup`);
- then `await setReports({ srcUsed: 14 * GB })`.

No graph stacks are built in `beforeEach`; each test calls `buildStacks(cfg?)`, because scenario 5
needs a different tick config.

**`afterEach`:**

1. `tgt.releaseStart()` first, so a failed test never leaves a held Fastify request that blocks
   `close()`;
2. close the apps;
3. tear down the replicas;
4. close the workers, then the runners;
5. `harness.teardown()`.

Pattern: `rebalancer.integration.test.ts:133-141`.

**Local helpers** (exact signatures):

```ts
interface Row {
  instanceId: string;
  model: string;
  bytes: number;
}
interface KvBlock {
  totalBytes: number;
  usedBytes: number;
  preallocBytes: number;
  freeBytes: number;
}

/** Write both workers' NVML reports (source 'nvml', fresh reportedAt) and refresh the harness budget.
 *  Each tick re-reads these keys itself (refreshMemoryBudgets), on every graph. */
async function setReports(opts: {
  srcUsed: number;
  srcRows?: Row[];
  srcKv?: KvBlock;
  tgtUsed?: number;
}): Promise<void>;
// defaults: srcRows = [SMALL, BIG] mapped to {instanceId, model, bytes}; tgtUsed = 1 * GB; tgt rows [].
// shape = rebalancer.integration.test.ts:144-177, plus `...(kv ? { kvCache: kv } : {})` on src device 0.

/** RouteDeps.leaderElection that follows a cell (the route leader gate reads it per request). */
function routeLeader(cell: LeaderCell): RouteDeps['leaderElection'];
// => ({ get isLeader() { return cell.value; }, consecutiveLeaseFailures: 0 }) as unknown as RouteDeps['leaderElection']

interface Stack {
  h: TestHarness;
  cell: LeaderCell;
  rebalancer: Rebalancer;
  app: FastifyInstance;
  tick(): Promise<void>;
}
async function buildStack(
  h: TestHarness,
  cell: LeaderCell,
  tick: Partial<ReconciliationConfig> = {},
): Promise<Stack>;
async function buildStacks(
  tick: Partial<ReconciliationConfig> = {},
): Promise<{ a: Stack; b: Stack }>;
// a = buildStack(harness, harness.leader); b = buildStack(await createReplicaHarness(harness, { value: false }), <that cell>)
// push replica into `replicas`, apps into `apps`.

const ledgerKey = () => redisKey(harness.keyPrefix, 'rebalancing', 'state');
async function ledgerRev(): Promise<number | null>; // JSON.parse(raw).rev, null when key absent
async function status(app: FastifyInstance): Promise<RebalancingStatus>; // GET /api/v1/rebalancing
async function putMode(app: FastifyInstance, mode: RebalancingMode): Promise<void>; // PUT /api/v1/rebalancing/mode, expect 200
async function counterTotal(name: string, labels?: Record<string, string>): Promise<number>; // copy failure-scenarios:237-248
async function gaugeValue(name: string, labels: Record<string, string>): Promise<number>; // same shape, single series
async function until(what, predicate, timeoutMs = 8000); // copy rebalancer.integration.test.ts:37-49
```

**`buildStack` body**, in this order (one `ReconciliationService` per stack, created once and
reused, because `wasLeader` and the detector state must persist across ticks):

```ts
const moveInitiation = new MoveInitiationService();
const rebalancer = buildRebalancer(h, { moveInitiation, leader: cell, config: REBALANCE_CONFIG });
h.moveOrchestration.addFinishListener((e) => rebalancer.recordMoveFinish(e));
const settings = new RebalancingSettingsService(new SettingsRepository(h.db), RebalancingMode.off, {
  warn: () => undefined,
  error: () => undefined,
});
const app = await buildApiApp(h, {
  moveOrchestration: h.moveOrchestration,
  moveInitiation,
  rebalancer,
  rebalancingSettings: settings,
  leaderElection: routeLeader(cell),
}); // registerModelRoutes binds moveInitiation (routes/models.ts:1997)
const reconciliation = new ReconciliationService(
  h.lifecycle,
  h.workerPool,
  h.memoryBudget,
  h.routingMap,
  leaderDependency(cell),
  { ...TICK_CONFIG, ...tick },
  SILENT,
  h.redis,
  h.keyPrefix,
  undefined, // notifications
  h.instanceRepository,
  h.modelRepository,
  (baseUrl: string) => new WorkerClient({ baseUrl, timeoutMs: 5000 }),
  h.moveOrchestration,
  undefined, // startupLogCapture
  h.eviction,
  h.sleepWake,
  undefined, // stateRecovery (#241 is not the subject; failure-scenarios:1492)
  undefined,
  undefined, // weightsPlacement, modelImport
  moveInitiation,
  settings,
  rebalancer,
);
return { h, cell, rebalancer, app, tick: () => reconciliation.tick() };
```

The positional order follows `reconciliation.ts:220-269`, and the production exemplar is
`src/index.ts:332-382`.

Five cases (the bodies are specified in §4): `scenario 1` through `scenario 5`. Each is written
`it('<name>', { timeout: 20_000 }, async () => { … })`, the form used at `failure-scenarios:1384-1386`.

### 1.2 `docs/project/m29-rebalancing-gate.md` (create)

Structure (copy the register and numbering style of `docs/project/phase5.md:119-231`):

1. `# M29 — Automatic GPU rebalancing: verification gates`. A short intro: three levels;
   ADR-045 link `../architecture/adrs/adr-045-pressure-driven-automatic-moves.md`; issue #424.
2. `## Gate 1 — In-process failover gate (CI, blocking)`. Name the file. Give a five-row table
   (scenario → what it asserts → the ADR-045 decision or decisions.md item it proves). Explain how
   the gate counts: `.github/workflows/ci.yml:315-365` runs the suite with the JSON reporter, and
   `control-plane/scripts/verify-integration-report.mjs` fails on `total == 0`, `pending > 0`,
   `failed > 0` or `passed == 0`. There is no fixed number; the evidence is the printed line. Paste
   the real local line, `integration report: total=92 passed=92 pending=0 failed=0`, with the date
   and commit. Add the note that `make test-integration` exits 0 when services are absent.
3. `## Gate 2 — Dev recipe on stub workers`:
   - `### What this proves and what it does not`. Simulated (ledger) telemetry; the opt-in
     `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true` is dev-only and never in `deployment/**`
     (ADR-045 D1). Stub figures are `requiredMemory / devices`, so the run proves the decision and
     execution path, not NVML behaviour.
   - `### Prerequisites`. Postgres + Valkey (`make services`, or the private-instance commands from
     `docs/project/m29-handoff/README.md`), `npm ci`, `jq`, `curl`.
   - `### Environment`. A table of every variable set on the CP, both workers and the BFF (§2
     below).
   - `### Steps`, numbered A–H as in §2. Each step has its command block followed by an
     "Observed (YYYY-MM-DD run, commit `<sha>`)" fenced block holding the **real** jq-filtered
     output. Nothing in an observed block may be invented or hand-edited, except trimming lines
     marked `…`.
   - `### Dashboard`. The two screenshots
     (`![…](assets/m29-rebalancing-advisory.png)` and `assets/m29-rebalancing-automatic.png`), or
     the pending note (O-candidate I).
4. `## Gate 3 — Cluster gate (owner-run, needs-cluster)`. §3 below.
5. `## References`. ADR-045, ADR-029, ADR-037 (decision 6, two-graph harness), ADR-027, #421,
   #422, #423, phase5.md Gate 9b, `phase5-gate9b-run.md`.

### 1.3 `docs/project/assets/m29-rebalancing-advisory.png`, `docs/project/assets/m29-rebalancing-automatic.png` (create; only if the dashboard is present)

Viewport 1280×900, `fullPage: true`, PNG. Generated by the scratch script (§2 step G). Not
committed if the dashboard is absent.

### 1.4 `docs/project/README.md` (modify)

Insert one line after the `phase5.md` line (`README.md:14`):

```
- [`m29-rebalancing-gate.md`](m29-rebalancing-gate.md) — M29 verification: CI failover gate, stub dev recipe (run record), owner-run cluster gate
```

### 1.5 `CHANGELOG.md`

**Do not edit** (implement prompt). Put the proposed entry (§7) in the report.

No other files. No `SARDEENZ_*` variables, migrations, contract or i18n changes.

## 2. Dev recipe (Part 2): exact runnable sequence for this container

Run it for real and paste the outputs. Use private ports so concurrent sessions don't collide. The
doc shows generic variables first (`CP=http://127.0.0.1:3000` etc. for a `make services` stack),
then states the values used in this run.

**A. Services and processes.** As root. The data dir must be traversable by `postgres`, per
`m29-handoff/README.md`.

```bash
WT=/home/user/school-of-sardeenz/.claude/worktrees/issue-424
RUN=$(mktemp -d /tmp/m29gate.XXXX); chmod 755 $RUN; chown postgres $RUN
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D $RUN/pg -A trust -U sardeenz && \
  /usr/lib/postgresql/16/bin/pg_ctl -D $RUN/pg -o '-p 55441 -k $RUN' -l $RUN/pg.log start && sleep 2 && \
  /usr/lib/postgresql/16/bin/createdb -h $RUN -p 55441 -U sardeenz sardeenz"
redis-server --port 56391 --daemonize yes --logfile $RUN/redis.log
export SARDEENZ_DATABASE_URL=postgresql://sardeenz@127.0.0.1:55441/sardeenz
export SARDEENZ_REDIS_URL=redis://127.0.0.1:56391
CP=http://127.0.0.1:3410; ADMIN=http://127.0.0.1:3411
cd $WT
env SARDEENZ_ALLOW_UNAUTHENTICATED_API=true \
  SARDEENZ_CONTROL_PLANE_LISTEN_ADDR=127.0.0.1:3410 SARDEENZ_CONTROL_PLANE_ADMIN_ADDR=127.0.0.1:3411 \
  SARDEENZ_RUNNER_CATALOG_URL=$WT/runners.yaml SARDEENZ_SIF_IMPORTER=stub \
  SARDEENZ_WEIGHTS_DIR=$RUN/weights SARDEENZ_RECONCILIATION_INTERVAL_SECS=5 \
  SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true \
  SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT=50 SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT=40 \
  SARDEENZ_REBALANCE_DEBOUNCE_TICKS=1 SARDEENZ_REBALANCE_MIN_ACTIVE_SECS=0 \
  node --import tsx control-plane/src/index.ts > $RUN/cp.log 2>&1 & echo $! > $RUN/cp.pid
WENV="SARDEENZ_ALLOW_UNAUTHENTICATED_API=true SARDEENZ_WORKER_MODE=stub SARDEENZ_DEVICE_COUNT=1 \
  SARDEENZ_DEVICE_MEMORY_GB=16 SARDEENZ_STARTUP_DELAY_MS=500 SARDEENZ_HEARTBEAT_INTERVAL_MS=2000 \
  SARDEENZ_MAX_RUNNERS=8 SARDEENZ_RUNNER_CATALOG_URL=$WT/runners.yaml"
start_worker() {  # $1 = a|b, $2 = worker port
  env $WENV SARDEENZ_WORKER_ID=m29-worker-$1 SARDEENZ_WORKER_PORT=$2 SARDEENZ_RUNNER_PORT_START=$(($2+1)) \
    node --import tsx runners/dev-worker/src/index.ts >> $RUN/worker-$1.log 2>&1 & echo $! > $RUN/worker-$1.pid
}
start_worker a 9500
```

Notes:

- `$RUN/weights` deliberately does not exist. Weights validation is then skipped (fail-open, with
  one warning in the CP log), and the containment check is a string check (`isContainedIn`). If the
  deploy is refused anyway, STOP and report; do not work around it.
- Wait for readiness with a bounded loop:
  `for i in $(seq 60); do curl -sf $CP/api/v1/cluster/status >/dev/null && break; sleep 1; done`.
- Leadership: outside Kubernetes the CP self-elects in single-instance mode
  (`leader-election.ts:77-89`).

**B. Co-locate two models on worker A.** Deploy `m29-alpha` and `m29-beta` with
`{"modelName":…,"runnerType":"vllm","modelPath":"$RUN/weights/<m>","requiredMemory":5368709120,"deviceType":"CUDA"}`
through `POST $CP/api/v1/models`. Poll with a bounded loop until
`jq -e '[.instances[]|select(.state=="ACTIVE")]|length==1'`.

Observe `GET $CP/api/v1/models/<m> | jq '.instances[]|{instanceId,state,workerId,deviceIndices}'`
for both models: same worker, `deviceIndices: [0]`. Also observe
`GET $CP/api/v1/cluster/memory | jq '.workers[]|{workerId,memorySource,devices}'`: `memorySource`
is `"simulated"` and used is 10737418240 of 17179869184.

Then `start_worker b 9600` and wait until `cluster/memory` lists both workers.

**C. Off is inert.** Wait two ticks (`sleep 11`). Then run
`GET $CP/api/v1/rebalancing | jq '{settings, pressuredDevices, recommendations}'`. Expected:
`mode: "off"`, `source: "default"`, both arrays empty. Also check that
`redis-cli -p 56391 EXISTS sardeenz:rebalancing:state` returns `0`.

**D. Advisory.** Run `PUT $CP/api/v1/rebalancing/mode` with `{"mode":"advisory"}`, and record the
200 body. Poll (≤ 30 s) until one recommendation has `status=="PROPOSED"`. Record the result
through this filter:

```
jq '{mode: .settings.mode,
  pressured: [.pressuredDevices[]|{workerId,deviceIndex,signal,usedBytes,totalBytes,since,remedy}],
  recs: [.recommendations[]|{id,status,mode,modelName,footprintBytes,sufficient,target,initiatedBy}]}'
```

Expected: one pressured device `m29-worker-a`/0 with `signal: "device-memory"` and
`remedy: "recommended"`, and one PROPOSED record whose target is `m29-worker-b` `[0]`.

**Screenshot 1** is taken here (step G), before the apply.

Then `POST $CP/api/v1/rebalancing/recommendations/$ID/apply` and record the 202 body
(`status: "APPLYING"`). Poll until the record is `APPLIED`. Record the same filter plus
`replacementInstanceId`. Show the moved model's instances on `m29-worker-b`, and that
`pressuredDevices` is `[]` once the episode closes.

**E. No target (Decision 6).**

1. `PUT mode off`.
2. `DELETE $CP/api/v1/models/m29-alpha` and `…/m29-beta`, then poll until `GET /api/v1/models`
   lists neither.
3. Stop worker B: `kill -TERM $(cat $RUN/worker-b.pid)`. Poll until `cluster/memory` lists only
   `m29-worker-a`.
4. Deploy `m29-gamma` and `m29-delta` (5 GiB each). Both land on A/0.
5. `PUT mode advisory`, then wait 3 ticks.
6. Expected: `pressuredDevices[0].remedy == "no-target"`, no PROPOSED record, and
   `GET $CP/api/v1/notifications | jq '[.[]? // .notifications[]? | select((.title+.description)|test("rebalanc|relocat|target";"i"))]|length'`
   equals 1. Use whichever list shape the route returns; check `routes/notifications.ts` and adapt
   the jq to it.
7. `curl -s $ADMIN/metrics | grep '^sardeenz_control_plane_rebalance_recommendations_total'`
   shows `outcome="no_target"`. Record this as well.
8. `PUT mode off`.

**F. Automatic, without intervention.**

1. `start_worker b 9600` and wait until it is listed.
2. `PUT mode automatic`.
3. Poll (≤ 60 s) and capture intermediate states: one record with `mode: "automatic"` and
   `initiatedBy: "system:rebalancer"`, going through `APPLYING` and then reaching `APPLIED`. No
   apply call is made.
4. Record:
   - the audit line,
     `grep '"actor":"system:rebalancer"' $RUN/cp.log | jq -c '{actor,action,target,requestId}'`
     (exactly one line, action `moveModelInstance`);
   - the moved model's instances (now on worker B);
   - `cluster/memory`: each worker at 5 GiB;
   - `GET /api/v1/rebalancing`;
   - the metrics lines `^sardeenz_control_plane_rebalance_`.

**Screenshot 2** is taken here.

**G. Dashboard (only if `DASHBOARD_PRESENT`).** Build once:

```
mkdir -p /workspace/logs && flock -w 1800 /workspace/logs/cpu.lock nice -n 15 npm run build -w @sardeenz/dashboard
```

Start the BFF:

```bash
env SARDEENZ_BFF_LISTEN_ADDR=127.0.0.1:4410 SARDEENZ_CONTROL_PLANE_URL=$CP \
  SARDEENZ_PROMETHEUS_URL=http://127.0.0.1:9 SARDEENZ_REPO_STATS_URL= AUTH_MODE=none NODE_ENV=development \
  SARDEENZ_SERVE_STATIC=1 SARDEENZ_CLIENT_DIR=$WT/dashboard/dist/client SARDEENZ_LOG_LEVEL=warn \
  node --import tsx dashboard/server/index.ts > $RUN/bff.log 2>&1 & echo $! > $RUN/bff.pid
```

The env set mirrors `dashboard/e2e/fixtures.ts:80-94`.

Write the script `/tmp/claude-0/s/150878307713/scratchpad/m29/shot424.mjs`. It takes argv
`<outPath>` and does:

1. `import { chromium } from '/home/user/school-of-sardeenz/.claude/worktrees/issue-424/node_modules/@playwright/test/index.mjs'`;
2. `chromium.launch({ executablePath: '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome', args: ['--no-sandbox'] })`;
3. open a page with viewport 1280×900;
4. `goto('http://127.0.0.1:4410/rebalancing')`;
5. wait for the heading role `heading` named `Rebalancing`, plus `networkidle`;
6. `screenshot({ path: argv[2], fullPage: true })`.

The script is not committed; it follows the shape of `pw422.config.mjs`. Run it at D (before the
apply) with output `$WT/docs/project/assets/m29-rebalancing-advisory.png`, and at F (after
APPLIED) with output `…-automatic.png`. Look at both PNGs with the Read tool before committing.
They must show the mode, the pressured-device or recommendation tables and the non-NVML notice. If
the page shows an error state, STOP and report.

**H. Cleanup.** Kill the BFF, both workers and the CP by pid. Then
`su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D $RUN/pg stop"`,
`redis-cli -p 56391 shutdown nosave`, and `rm -rf $RUN`. Also document the cleanup commands in the
doc.

The doc's Gate 2 section records every command from A–H and the observed outputs of B (memory),
C, D (before and after apply), E, F, and the metrics/audit lines. Trim with `…` only. Bytes stay
as reported; don't round them in observed blocks. Explanatory prose may convert them to GiB.

## 3. Cluster gate (Part 3): content of the procedure section (owner-run; nothing executed)

This section is written as a numbered procedure in the Gate 9b style (`phase5.md:136-231`):
Prerequisites, then The procedure, then the Run note, then Caveats.

**Prerequisites:**

- A GPU cluster on a build containing M29.
- Workers in Apptainer mode. Every worker must show `memorySource: "nvml"` in
  `GET /api/v1/cluster/memory`.
- `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` **unset**.
- The kvcached catalog flag reachable (#289 precedent).
- Bearer token per Gate 9b.
- Mode changes through `PUT /api/v1/rebalancing/mode` or the dashboard Rebalancing page, as an
  admin.
- Thresholds at their defaults (80/70, debounce 3, min-active 300). Record any override.
- A sampler that runs for the whole session and writes a timestamped line every 5 s:

  ```
  while :; do date -u +%FT%TZ; curl -s -H "Authorization: Bearer $T" $CP/api/v1/cluster/memory \
    | jq -c '.workers[]|{workerId,memorySource,devices:[.devices[]|{deviceIndex,memoryUsedBytes,memoryTotalBytes,kvCache}]}'; \
    curl -s -H "Authorization: Bearer $T" $CP/api/v1/rebalancing | jq -c '{pressuredDevices,recommendations:[.recommendations[]|{id,status,modelName,target,updatedAt}]}'; sleep 5; done > sampler.log
  ```

  The implementer must check that the field names match `DeviceInfo` in
  `packages/contracts/specs/control-plane.yaml` and correct the jq if not.

**The procedure:**

1. **Mixed fleet.**
   - Device X: two kvcached vLLM models (`allowCoLocation: true`, Gate 9b steps 1–2).
   - Device Y: one vLLM and one MLServer model. A multi-GPU worker uses the move API to pin them,
     as in Gate 9b step 2.
   - At least one roomier target GPU, left empty.
   - Record the instance table and `memorySource: nvml` for all workers.
2. **Physical trigger (advisory, then automatic).**
   - With mode `advisory`, drive long-context, high-concurrency load at one vLLM model on X. For
     example, N parallel streams of max-context `POST /openai/v1/chat/completions` through the
     proxy, recording per-request status codes and latencies to a file.
   - Run until NVML used/total ≥ threshold for the debounce. Record:
     - NVML used/total;
     - the `kvCache` block;
     - the episode (`pressuredDevices` entry with `since` and `signal`);
     - the recommendation: model, `footprintBytes`, `sufficient`, target, and why. The why is the
       Decision 3 rule; cross-check it against the per-instance runner-scope rows.
   - Repeat with mode `automatic` after resetting the load. Record the move timeline:
     - start (the record's `createdAt` / the `system:rebalancer` audit line);
     - replacement ACTIVE (instance `stateChangedAt`);
     - cutover (the cluster event / the move operation's phase changes);
     - source reaped (record `APPLIED` `updatedAt`, source gone);
     - plus how many requests failed during cutover (non-2xx count in the load file, within
       [start, reaped]).
3. **Pool trigger.** From `sampler.log`, record which ratio crossed its threshold first during step
   2: the pool ratio `kvCache.usedBytes/totalBytes`, or NVML `used/total`. Record both ratios at
   that moment, and the time from first crossing to the other's. This is the ADR-029 measurement.
   Record it; changing ADR-029 is out of scope.
4. **Predictive mix.** Pressure device Y (load on its vLLM model). Confirm the candidate was chosen
   from per-process NVML runner-scope rows for **both** runner types. Show the `instances[]` rows
   with `attribution: "runner"` for the vLLM and the MLServer instance, from the worker memory
   report (Redis `workers:<id>:memory`) or the cluster memory view. Record the chosen model and the
   footprint figures.
5. **No target.**
   - Deploy filler models until no other GPU passes the release-target projection. Pressure X
     again.
   - Expected: `remedy: "no-target"`; exactly one rebalancing notification per episode across ≥ 5
     ticks; `…_rebalance_recommendations_total{outcome="no_target"}` up by 1.
   - No model was stopped: the instance count is unchanged and
     `sardeenz_control_plane_evictions_total{reason="pressure"}` is unchanged.
6. **Threshold tuning.** From steps 2–3, compute:
   - cold start = replacement STARTING → ACTIVE;
   - runway = time from the device crossing the move threshold to reaching exhaustion (or the
     highest observed usage, if it was not reached).

   Propose production defaults such that runway ≥ cold start + debounce × interval + margin.
   Record them as a proposal; changing the defaults is a follow-up issue.

7. **Record.** Write `docs/project/m29-rebalancing-run.md` with:
   - environment: GPU models, worker count, NVML totals, image/commit, thresholds;
   - one section per step 1–6, holding the figures above;
   - the sampler excerpt around each crossing;
   - the failed-request count;
   - a verdict per step;
   - the proposed defaults.

   Link it from this document and from issue #424. #424 stays open until the note exists.

8. **Cleanup.** Mode `off`, delete the gate models and the fillers, stop the load generators.

**Caveats:**

- Simulated telemetry never triggers in production (D1).
- An automatic move needs the full `requiredMemory` free on the target (Consequences).
- The balancer never stops anything. A failed step 5 shows up as any stop with
  `evictions_total{reason="pressure"}` unchanged. Note that the ADR-029 stop is separate and off by
  default; keep it off unless step 3 explicitly enables it, and record that.
- No byte-value assertions; record the figures.
- The load generator must target the proxy, not the runner, so cutover failures are visible.

## 4. Test plan (Part 1): `rebalancing-failover.integration.test.ts`

Each case states its body and its assertions. "RecStatus" means
`ControlPlaneComponents['schemas']['RebalancingStatus']`.

### Scenario 1: `automatic move survives a leader change: the standby resumes the durable move and settles the record APPLIED`

Subject: ADR-045 D5, ADR-037 decision 6, decision 6. Exemplar: `failure-scenarios:1384-1531`.

1. `const { a, b } = await buildStacks()`, then `await putMode(a.app, RebalancingMode.automatic)`,
   then `tgt.setHangStart(true)`.
2. `await a.tick()`. Then `await until(…, () => tgt.startRequests.length === 1)`.
   - `status(a.app)`: exactly one record, `status: 'APPLYING'`,
     `initiatedBy: 'system:rebalancer'`, `modelName: 'small'`.
   - Save `rec.id` and `rec.replacementInstanceId`.
   - `getMoveOperation('small')`: `phase === 'REPLACEMENT_STARTING'` and
     `replacementInstanceId === rec.replacementInstanceId`.
3. Flip: `harness.leader.value = false; b.cell.value = true`. Then `const rev = await ledgerRev()`
   and `await a.tick()` (a demoted follower). Assert `ledgerRev()` still equals `rev`.
4. `await b.tick()` (promotion). Assert:
   - `tgt.startRequests` length 1 (no re-launch);
   - the record is still APPLYING with the same id;
   - `getMoveOperation('small')` is not null.
5. `tgt.releaseStart()`, then `until(() => tgt.startReplies === 1)`, then `await b.tick()`, then
   `until(moveOperation === null)`.
6. Run `setReports({ srcUsed: 7 * GB, srcRows: [BIG], tgtUsed: 5 * GB })` (relieved), then
   `await b.tick()` (settle).
7. Assert:
   - `status(a.app)` (follower view): the record with `rec.id` is `APPLIED` and no record is
     `APPLYING`;
   - `ledgerRev()` > `rev` (B wrote it);
   - `getInstancesForModel('small')` has length 1, `instanceId === rec.replacementInstanceId`,
     state ACTIVE, `workerId === TGT`;
   - `getInstance('small', SMALL.instanceId)` is null;
   - `src.stopRequests` length 1;
   - `tgt.startRequests` length 1 ("exactly one replacement runner").

### Scenario 2: `dismissal survives a leader change: the new leader does not re-propose until the episode closes`

Subject: ADR-045 D7, decision 6, O2.

1. `buildStacks()`, then `putMode(a.app, advisory)`, then `a.tick()`. Exactly one PROPOSED
   record; save `id` and `pressuredDevices[0].since`.
2. `POST /api/v1/rebalancing/recommendations/${id}/dismiss` on `a.app` → 200, `status: 'DISMISSED'`.
3. Flip leadership. Then three times: `setReports({ srcUsed: 14 * GB })` followed by `b.tick()`;
   after each, `a.tick()` (follower). After the loop assert:
   - exactly one record, `DISMISSED`, same id;
   - `pressuredDevices[0].remedy === 'dismissed'`;
   - `pressuredDevices[0].since === savedSince` (episode seeded from the ledger, decision 6);
   - `tgt.startRequests` length 0.
4. `setReports({ srcUsed: 8 * GB })` (50% ≤ 70) and `b.tick()`. Assert `pressuredDevices` is `[]`
   and the record is `EXPIRED`.
5. `setReports({ srcUsed: 14 * GB })` and `b.tick()`. Assert exactly one `PROPOSED` record whose id
   ≠ the dismissed id (the live leader proposes again only after closure).

### Scenario 3: `mode is replica-consistent: a PUT on the follower is obeyed by the leader's next tick`

Subject: ADR-045 D7, decision 11 GET on any replica, `rebalancing-settings.ts` (no cache).

1. `buildStacks()`. A is the leader. Before any PUT: `a.tick()` writes no ledger
   (`ledgerRev()` null).
2. `putMode(b.app, advisory)` (follower; PUT has no leader gate). Then `a.tick()`. Assert:
   - `status(b.app).settings` is `{ mode: 'advisory', source: 'stored' }`;
   - one PROPOSED record;
   - `gaugeValue('sardeenz_control_plane_rebalance_mode', { mode: 'advisory' }) === 1`.
3. `putMode(b.app, off)`, then `a.tick()`. Assert the record is `EXPIRED`, `pressuredDevices` is
   `[]`, and no PROPOSED record remains.
4. `putMode(b.app, automatic)`, then `a.tick()`. Assert one record `APPLYING` with
   `initiatedBy: 'system:rebalancer'`. Then `until(moveOperation('small') === null)`, then
   `setReports` relieved (as in scenario 1, step 6), then `a.tick()`. Assert the record is
   `APPLIED` and `tgt.startRequests` length 1.

### Scenario 4: `off means inert: neither graph writes the ledger or starts a move across leader ticks on both sides`

Subject: decision 5 (zero steady-state writes).

1. `buildStacks()`, then `putMode(b.app, off)` (a stored `off`). Then three times: `a.tick()`,
   `b.tick()`, with `setReports({ srcUsed: 14 * GB })` before each pair.
2. Flip leadership, then three more `b.tick()`/`a.tick()` pairs, the same way.
3. After each pair, and finally, assert:
   - `redis.get(ledgerKey())` is null;
   - `redis.keys(`${harness.keyPrefix}:rebalancing*`)` is `[]`;
   - `getAllMoveOperations()` is `[]`;
   - `tgt.startRequests` length 0.
4. Finally, for both apps: `recommendations` and `pressuredDevices` are `[]`, the mode is
   `off`/`stored`, and `gaugeValue(…mode, { mode: 'off' }) === 1`.

### Scenario 5: `balancer vs pool-pressure stop in one tick: the balancer starts first and the record settles, never hangs`

Subject: ADR-045 D6 order, the issue's "never hang".

1. Set lastInferenceAt so that LRU picks `small` deterministically:
   `harness.redis.set(redisKey(prefix,'inference','last','small'), '2026-01-01T00:00:00.000Z')` and
   `…'big'` to `new Date().toISOString()`.
2. `buildStacks({ poolPressureEnabled: true, poolPressureThresholdPercent: 90,
poolPressureReleaseTargetPercent: 75, poolPressureDebounceTicks: 1 })`, then
   `putMode(a.app, automatic)`, then `tgt.setHangStart(true)`.
3. `setReports({ srcUsed: 14 * GB, srcKv: { totalBytes: 10 * GB, usedBytes: 9.5 * GB,
preallocBytes: 0, freeBytes: 0.5 * GB } })`. That is NVML 87.5% ≥ 80 and pool 95% ≥ 90 (the stop)
   and ≥ 80 (the rebalancer pool trigger). Device-memory wins.
4. Take the baseline `ev0 = counterTotal('sardeenz_control_plane_evictions_total', { reason:
'pressure' })`. Then `a.tick()`, then `until(tgt.startRequests.length === 1)`. Assert:
   - one record, `APPLYING`, `modelName: 'small'` (the balancer ran first: its start happened in
     the same tick as the stop);
   - `counterTotal(…) - ev0 === 1`;
   - `getInstance('small', SMALL.instanceId)` is null (the stop removed the move's source);
   - `getMoveOperation('small')` is not null.
5. `tgt.releaseStart()`, then `setReports({ srcUsed: 7 * GB, srcRows: [BIG], srcKv: { totalBytes:
10 * GB, usedBytes: 5 * GB, preallocBytes: 0, freeBytes: 5 * GB } })`. Then up to 20 iterations
   of `a.tick()` plus a 100 ms sleep, until `getMoveOperation('small')` is null; fail with a clear
   message if it is still there (a hang is a product bug, see the STOP rule). Then one more
   `a.tick()` (settle), then `b.tick()` (the follower refresh).
6. Assert:
   - `status(b.app)`: the record's status is in `['APPLIED', 'FAILED']`, and no record is
     `APPLYING`;
   - `getAllMoveOperations()` is `[]`.
   - Outcome invariants:
     - `const live = getInstancesForModel('small')`;
     - if the status is `APPLIED`: `live` has length 1, is ACTIVE on `TGT`, and its id equals
       `replacementInstanceId`;
     - if `FAILED`: `failureReason` is a non-empty string and `live` holds no instance on `TGT`
       in a non-terminal state.
   - `big` untouched: `getInstance('big', BIG.instanceId)?.state === ACTIVE`.

   Expected path: `APPLIED` (O-candidate D). If the outcome is `FAILED`, report it in the
   implementation report. It is not a test failure.

**Harness reuse:** `createHarness`, `createReplicaHarness`, `buildRebalancer`, `buildApiApp`,
`leaderDependency`, `createMockRunner`, `createMockWorker` (`setHangStart`, `releaseStart`,
`startRequests`, `startReplies`, `stopRequests`), and `registry`. Metric deltas, never absolutes:
the registry is process-global (`failure-scenarios:232-236`).

**STOP-and-report rule (implementer).** A scenario may fail because of product behaviour rather
than the fixture. Examples:

- a record stays `APPLYING`;
- B re-proposes while a dismissal is open;
- the leader ignores a follower PUT;
- `off` writes the ledger;
- a second replacement launch;
- a move hangs after the pool stop.

In that case do **not** change product code and do not weaken or delete the assertion. Keep the
failing test, capture:

- the ledger value (`redis-cli GET <prefix>:rebalancing:state`);
- the MoveOperation;
- the instance records;

and STOP and report with the failing assertion. Fixture mistakes (a wrong positional argument, a
missing `deviceIndices`, timing waits) may be fixed; flag them.

## 5. Contracts and principles

- ADR-005: no spec change, so no codegen and no Rust mirror.
- Proxy statelessness: untouched.
- The control plane owns lifecycle: the tests drive only the CP's own services.
- Measured-only VRAM: the tests write `source: 'nvml'` reports. The dev recipe uses the explicit
  dev opt-in, and the doc says it is never set in `deployment/**`.
- ADR-037: route leader gate first (dismiss/apply run on the leader app), and two graphs over one
  store with flippable cells (decision 6).
- ADR-045 D5/D6/D7 and decisions 5, 6, 9, O27–O29 are the asserted behaviours.
- M15 security: the recipe's `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true` and `AUTH_MODE=none` are
  dev-only. The doc says so; the cluster procedure uses bearer tokens.
- Parallel sessions: every heavy command runs under the CPU lock (§6).

## 6. Non-goals (must NOT change)

- Everything under `control-plane/src/` except the one new test file. In particular, not
  `helpers/harness.ts`, existing integration and unit tests, `rebalancer.ts`,
  `rebalancing-ledger.ts`, `reconciliation.ts`, `move-orchestration.ts`, `eviction.ts`, or routes.
- `runners/**`, `dashboard/**`, `packages/**`, `deployment/**`, `.github/workflows/**` (the
  verifier stays as is), `.env.example`, `Makefile`.
- #423's territory: ADR texts, `docs/usage/*`, `docs/architecture/*`, `AGENTS.md` files,
  `status.md`, the alert rules.
- `CHANGELOG.md` (the orchestrator adds the entry).
- `docs/project/m29-rebalancing-run.md` (owner-created). Part 3 is not executed.
- Not tested: the pool stop landing during `CUTTING_OVER` (race-only), the breaker across failover
  (derived from records; covered by #421 unit tests), Postgres outage freezing (O27; covered by
  `rebalancing-settings.integration` and the unit tests).
- `wip-*.patch` files are never applied; step 0's fast-forward is the only way #422 enters.

## 7. Proposed CHANGELOG entry ([Unreleased] → Added)

```
- **Rebalancing verification gates (M29, #424).** A new blocking integration file,
  `rebalancing-failover.integration.test.ts`, runs five scenarios over two control-plane graphs
  sharing one Postgres/Valkey (ADR-037 two-graph harness): an automatic move resumed and settled
  `APPLIED` by the new leader after a mid-transaction leader change, a dismissal that survives a
  leader change until its episode closes, a mode change on a follower obeyed by the leader's next
  tick, mode `off` writing nothing on either graph, and the balancer running before the ADR-029
  pool-pressure stop in one tick with the record settling instead of hanging. The CI
  executed-count gate now covers 92 integration tests. New `docs/project/m29-rebalancing-gate.md`:
  the CI gate, a stub-worker dev recipe (advisory apply, no-target, automatic) with captured output
  and dashboard screenshots, and the owner-run GPU cluster procedure (physical and pool triggers,
  mixed vLLM/MLServer fleet, no target, threshold tuning).
```

Adjust "92" and "dashboard screenshots" to the actual run.

## 8. Self-check list (exact commands, each mapped to an acceptance item)

Every heavy command is prefixed with
`mkdir -p /workspace/logs && flock -w 1800 /workspace/logs/cpu.lock nice -n 15`, written `LOCK`
below. Services come from §2 A; the same Postgres/Redis pair serves both the integration suite
(database `sardeenz_test`, Redis DB 1) and the dev recipe (DB `sardeenz`, Redis DB 0). Run the
integration suite **before** starting the dev processes, or after stopping them.

0. Step 0 (fast-forward, `npm ci`). Covers: base correctness.
1. `cd $WT && LOCK make typecheck`, which must exit 0. Then `LOCK make lint`, which must exit 0
   (eslint over the new test file; prettier is not in `make lint`). Then run
   `npx prettier --check control-plane/src/__tests__/integration/rebalancing-failover.integration.test.ts docs/project/m29-rebalancing-gate.md docs/project/README.md`,
   which must report clean. Covers: the hygiene gate.
2. New file alone, three consecutive runs (flake check):
   `cd $WT/control-plane && for i in 1 2 3; do LOCK env SARDEENZ_DATABASE_URL=$SARDEENZ_DATABASE_URL SARDEENZ_REDIS_URL=$SARDEENZ_REDIS_URL npx vitest run --config vitest.integration.config.ts src/__tests__/integration/rebalancing-failover.integration.test.ts; done`.
   Expect `Tests 5 passed (5)` each time and 0 skipped. Covers: Part 1 scenarios.
3. Full suite, exactly as CI does it:

   ```
   cd $WT && LOCK npm run test:integration -w @sardeenz/control-plane -- --reporter=default --reporter=json --outputFile.json=$RUN/integration-results.json
   node control-plane/scripts/verify-integration-report.mjs $RUN/integration-results.json
   ```

   Expect `Test Files 13 passed (13)`, `Tests 92 passed (92)`, and
   `integration report: total=92 passed=92 pending=0 failed=0`, then
   `Integration suite executed and passed every test.` Paste both into the report and into Gate 1
   of the doc. Covers: acceptance 1 (the executed-count evidence for the PR).

4. `cd $WT && LOCK make test`, which must exit 0. The overnight flake rule applies: if
   weights-extract is the only failure and passes on an isolated re-run, it counts as a pass;
   state that explicitly. Covers: no regressions.
5. Dev recipe §2 A–H executed for real. The doc's observed blocks are pasted from it, and the
   screenshots were viewed. Covers: acceptance 2.
6. Doc review: Gate 3 has numbered steps 1–8, covering issue items 1–6 plus record and cleanup, and
   names `docs/project/m29-rebalancing-run.md`. Covers: acceptance 3.
7. Scope proof: `git diff --stat milestone-M29 -- . ':!control-plane/src/__tests__/integration/rebalancing-failover.integration.test.ts' ':!docs/project/m29-rebalancing-gate.md' ':!docs/project/README.md' ':!docs/project/assets'`
   prints nothing. Covers: the non-goals.
8. Services stopped, `$RUN` deleted, no stray `node` processes from this run
   (`pgrep -af 'm29-worker|control-plane/src/index.ts|dashboard/server/index.ts'` is empty).
9. Commit, staging specific files: `test(control-plane): M29 rebalancing failover gate and
verification recipe (#424)` with the attribution lines from the implement prompt. Report the
   proposed CHANGELOG text (§7) with the real counts.
