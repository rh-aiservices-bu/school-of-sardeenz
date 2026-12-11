# M29 — Automatic GPU rebalancing: verification gates

M29 adds pressure-driven moves ([ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md)):
a control-plane tick detects a GPU under measured memory pressure and either **recommends** a move
(`advisory`) or makes it itself (`automatic`). This document is the verification record for issue
#424 and proves the feature at three levels:

| Level                 | Where it runs             | Blocking?                    |
| --------------------- | ------------------------- | ---------------------------- |
| 1. In-process gate    | CI (integration suite)    | Yes                          |
| 2. Dev recipe on stub | Any dev machine, no GPU   | No (documented, run once)    |
| 3. Cluster gate       | GPU cluster, by the owner | No (`needs-cluster`, manual) |

## Gate 1 — In-process failover gate (CI, blocking)

`control-plane/src/__tests__/integration/rebalancing-failover.integration.test.ts` drives **two
control-plane graphs over one Postgres/Valkey** (the ADR-037 decision 6 two-graph harness: a leader
graph and a replica graph, each with its own flippable leader verdict). Every scenario runs real
`ReconciliationService.tick()` calls, so the mode read, the promotion/demotion edge, `resumeMoves`
and the tick order are exercised, not just the bare rebalancer.

| #   | Scenario                                   | What it asserts                                                                                                                                                                                                                                                                                                               | Proves                                         |
| --- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 1   | Automatic move survives a leader change    | A opens the episode and starts the move (`APPLYING`, `system:rebalancer`); the Lease flips mid-transaction; the demoted graph writes nothing; B resumes the durable `MoveOperation` without a second launch and settles the record `APPLIED`. One replacement runner, source reaped, one routing-map endpoint (the target's). | ADR-045 D5, ADR-037 decision 6                 |
| 2   | Dismissal survives a leader change         | A dismisses; B (new leader) does not re-propose across three ticks; the episode keeps its original `since`; after the episode closes the record is `EXPIRED` and a fresh episode is proposed anew.                                                                                                                            | ADR-045 D7, decision 6                         |
| 3   | Mode is replica-consistent                 | `PUT …/mode` on the **follower** is obeyed by the leader's next tick for `advisory`, `off` (proposal expires) and `automatic` (move executes and settles); GET on the follower and the mode gauge agree.                                                                                                                      | ADR-045 D7, decision 5                         |
| 4   | Off means inert                            | With a stored `off` and a pressured device, six ticks on both graphs (leadership flipped half-way) leave no ledger key, no `rebalancing*` key, no `MoveOperation`, no start request.                                                                                                                                          | decision 5 (zero steady-state writes)          |
| 5   | Balancer vs pool-pressure stop in one tick | Both thresholds exceeded on one device: the balancer starts its move first, the ADR-029 stop then removes the move's source instance; the record settles (`APPLIED` here; `FAILED` would also be accepted), never `APPLYING`, and no `MoveOperation` is left.                                                                 | ADR-045 D6 order, "never hang" (issue #424 §1) |

How it is counted: `.github/workflows/ci.yml` runs the integration suite with the JSON reporter and
`control-plane/scripts/verify-integration-report.mjs`, which fails on `total == 0`, `pending > 0`,
`failed > 0` or `passed == 0`. There is no fixed number in the gate; the evidence is the printed
line. `make test-integration` exits 0 when Postgres/Valkey are absent (everything is skipped), so a
local green exit proves nothing — only the executed-count line does.

Local run against private Postgres + Valkey (2026-12-11, branch `feat/424-rebalancing-verification`
on top of `milestone-M29` `78c901b`):

```
 Test Files  13 passed (13)
      Tests  92 passed (92)
integration report: total=92 passed=92 pending=0 failed=0
Integration suite executed and passed every test.
```

The new file alone, three consecutive runs: `Tests  5 passed (5)` each time.

## Gate 2 — Dev recipe on stub workers

### What this proves and what it does not

Two stub workers (`SARDEENZ_WORKER_MODE=stub`) report **simulated** memory: each model's
`requiredMemory` divided across its devices. That is ledger accounting, not NVML. Rebalancing
only considers `memorySource: nvml` devices unless the dev-only opt-in
`SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true` is set (ADR-045 D1); that variable must never
appear in `deployment/**`. This recipe therefore proves the **decision and execution path**
(episode → recommendation → apply or automatic start → move → settle) end to end through the real
HTTP API, ledger, move transaction and dashboard. It does not prove anything about NVML figures,
kvcached pools or real cold-start times — that is Gate 3.

`SARDEENZ_ALLOW_UNAUTHENTICATED_API=true` and the BFF's `AUTH_MODE=none` are dev-only postures; the
cluster procedure (Gate 3) uses bearer tokens.

### Prerequisites

- Postgres 16 and Valkey/Redis, `npm ci`, `jq`, `curl`, `redis-cli`. Step A starts **private**
  instances (their own data directory, ports and database under `$RUN`) and step H shuts down only
  those; it must run as **root** (`chown postgres`, `su postgres`) and uses the Debian/Ubuntu
  PostgreSQL 16 path `/usr/lib/postgresql/16/bin`. That is the cloud-container setup and the only
  supported one. Do **not** point this recipe at the shared dev services from `make services`: the
  recipe leaves models and a rebalancing ledger behind and its cleanup shuts services down. On a
  machine without root, run the recipe inside a throwaway container instead.
- For the dashboard step: `npm run build -w @sardeenz/dashboard` (writes `dashboard/dist/client`)
  and a Chromium for Playwright.

### Environment

Every port is a shell variable set once at the top of step A (`PG_PORT`, `REDIS_PORT`, `CP_PORT`,
`ADMIN_PORT`, `BFF_PORT`, `WA_PORT`, `WB_PORT`); change them there and nowhere else. The values in
the table are the ones used in the recorded run (private ports, to avoid colliding with other
sessions). Check that your ports are free first.

| Process       | Variable                                                                   | Value                                                   | Why                                                              |
| ------------- | -------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- |
| control plane | `SARDEENZ_ALLOW_UNAUTHENTICATED_API`                                       | `true`                                                  | dev only (no token)                                              |
| control plane | `SARDEENZ_SINGLE_INSTANCE`                                                 | `true`                                                  | self-elect leader outside Kubernetes                             |
| control plane | `SARDEENZ_CONTROL_PLANE_LISTEN_ADDR` / `…ADMIN…`                           | `127.0.0.1:3410` / `:3411`                              | recorded-run ports                                               |
| control plane | `SARDEENZ_RECONCILIATION_INTERVAL_SECS`                                    | `5`                                                     | a tick every 5 s                                                 |
| control plane | `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`                             | `true`                                                  | dev-only opt-in (see above)                                      |
| control plane | `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`                              | `50`                                                    | two 5 GiB models on a 16 GiB device = 62.5 % ≥ 50                |
| control plane | `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT`                         | `40`                                                    | excess over 6.4 GiB = 3.6 GiB ≤ the 5 GiB footprint (sufficient) |
| control plane | `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`                                        | `1`                                                     | act on the first pressured tick                                  |
| control plane | `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`                                       | `0`                                                     | candidates need no minimum time ACTIVE                           |
| control plane | `SARDEENZ_RUNNER_CATALOG_URL`, `SARDEENZ_SIF_IMPORTER`                     | `$WT/runners.yaml`, `stub`                              | local catalog, no SIF import                                     |
| worker        | `SARDEENZ_WORKER_MODE`                                                     | `stub`                                                  | simulated runners                                                |
| worker        | `SARDEENZ_DEVICE_COUNT` / `SARDEENZ_DEVICE_MEMORY_GB`                      | `1` / `16`                                              | one 16 GiB device per worker                                     |
| worker        | `SARDEENZ_REDIS_URL`                                                       | the Valkey URL                                          | workers register through Redis                                   |
| worker        | `SARDEENZ_WORKER_ID`, `SARDEENZ_WORKER_PORT`, `SARDEENZ_RUNNER_PORT_START` | `m29-worker-a`/`b`, `9500`/`9600`, port+1               | one worker per run                                               |
| BFF           | `SARDEENZ_BFF_LISTEN_ADDR`, `SARDEENZ_CONTROL_PLANE_URL`                   | `127.0.0.1:4410`, `$CP`                                 | dashboard                                                        |
| BFF           | `AUTH_MODE`, `NODE_ENV`, `SARDEENZ_SERVE_STATIC`, `SARDEENZ_CLIENT_DIR`    | `none`, `development`, `1`, `$WT/dashboard/dist/client` | dev-only, static client                                          |

With 16 GiB devices and 5 GiB models the default placement strategy (most available capacity)
would spread two deploys across two workers. The recipe therefore deploys both models while only
worker A is up, and starts worker B afterwards.

### Steps

Recorded run: 2026-12-11, `milestone-M29` `78c901b` plus this change. Private services on Postgres
`55439`, Valkey `56386`; control plane `3410`/`3411`, BFF `4410`, workers `9500`/`9600`.

#### A. Services and processes

```bash
WT=$(pwd)                         # the repository root
# Ports: change them here only (recorded run: 55439 56386 3410 3411 4410 9500 9600)
PG_PORT=55439; REDIS_PORT=56386; CP_PORT=3410; ADMIN_PORT=3411; BFF_PORT=4410; WA_PORT=9500; WB_PORT=9600
RUN=$(mktemp -d /tmp/m29gate.XXXX); chmod 755 $RUN; chown postgres $RUN
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D $RUN/pg -A trust -U sardeenz && \
  /usr/lib/postgresql/16/bin/pg_ctl -D $RUN/pg -o '-p $PG_PORT -k $RUN' -l $RUN/pg.log start && sleep 2 && \
  /usr/lib/postgresql/16/bin/createdb -h $RUN -p $PG_PORT -U sardeenz sardeenz"
redis-server --port $REDIS_PORT --daemonize yes --logfile $RUN/redis.log --dir $RUN
export SARDEENZ_DATABASE_URL=postgresql://sardeenz@127.0.0.1:$PG_PORT/sardeenz
export SARDEENZ_REDIS_URL=redis://127.0.0.1:$REDIS_PORT
CP=http://127.0.0.1:$CP_PORT; ADMIN=http://127.0.0.1:$ADMIN_PORT

env SARDEENZ_ALLOW_UNAUTHENTICATED_API=true SARDEENZ_SINGLE_INSTANCE=true \
  SARDEENZ_CONTROL_PLANE_LISTEN_ADDR=127.0.0.1:$CP_PORT SARDEENZ_CONTROL_PLANE_ADMIN_ADDR=127.0.0.1:$ADMIN_PORT \
  SARDEENZ_RUNNER_CATALOG_URL=$WT/runners.yaml SARDEENZ_SIF_IMPORTER=stub \
  SARDEENZ_RECONCILIATION_INTERVAL_SECS=5 \
  SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true \
  SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT=50 SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT=40 \
  SARDEENZ_REBALANCE_DEBOUNCE_TICKS=1 SARDEENZ_REBALANCE_MIN_ACTIVE_SECS=0 \
  node --import tsx control-plane/src/index.ts > $RUN/cp.log 2>&1 &
echo $! > $RUN/cp.pid
for i in $(seq 60); do curl -sf $CP/api/v1/cluster/status >/dev/null && break; sleep 1; done

# `exec` makes $! the node process itself, so `kill -TERM $(cat worker-X.pid)` really stops it
start_worker() {  # $1 = a|b, $2 = worker port
  ( cd $WT && exec env SARDEENZ_ALLOW_UNAUTHENTICATED_API=true SARDEENZ_WORKER_MODE=stub \
    SARDEENZ_DEVICE_COUNT=1 SARDEENZ_DEVICE_MEMORY_GB=16 SARDEENZ_STARTUP_DELAY_MS=500 \
    SARDEENZ_HEARTBEAT_INTERVAL_MS=2000 SARDEENZ_MAX_RUNNERS=8 SARDEENZ_RUNNER_CATALOG_URL=$WT/runners.yaml \
    SARDEENZ_WEIGHTS_DIR=$RUN/w SARDEENZ_SCRATCH_DIR=$RUN/s \
    SARDEENZ_WORKER_ID=m29-worker-$1 SARDEENZ_WORKER_PORT=$2 SARDEENZ_RUNNER_PORT_START=$(($2+1)) \
    node --import tsx runners/dev-worker/src/index.ts ) >> $RUN/worker-$1.log 2>&1 &
  echo $! > $RUN/worker-$1.pid
}
deploy() {  # $1 = model name; 5 GiB
  curl -s -X POST $CP/api/v1/models -H 'content-type: application/json' \
    -d "{\"modelName\":\"$1\",\"runnerType\":\"vllm\",\"modelPath\":\"/weights/$1\",\"requiredMemory\":5368709120,\"deviceType\":\"CUDA\"}" -w ' [%{http_code}]\n'
}

# helpers used by the later steps
put_mode() { curl -s -X PUT $CP/api/v1/rebalancing/mode -H 'content-type: application/json' -d "{\"mode\":\"$1\"}" -w ' [%{http_code}]\n'; }
del_model() { curl -s -X DELETE $CP/api/v1/models/$1 -w ' [%{http_code}]\n'; }
show_model() { curl -s $CP/api/v1/models/$1 | jq -c '{model:.modelName,instances:[.instances[]|{instanceId,state,workerId,deviceIndices}]}'; }
show_mem() { curl -s $CP/api/v1/cluster/memory | jq -c '.workers[]|{workerId,memorySource,devices}'; }
REC_FILTER='{mode: .settings.mode,
  pressured: [.pressuredDevices[]|{workerId,deviceIndex,signal,usedBytes,totalBytes,since,remedy}],
  recs: [.recommendations[]|{id,status,mode,modelName,footprintBytes,sufficient,target,initiatedBy,replacementInstanceId}]}'
show_rec() { curl -s $CP/api/v1/rebalancing | jq "$REC_FILTER"; }
# bounded polling: waitfor <max seconds> <predicate...>; retries every 0.5 s, prints the poll count
waitfor() { local max=$(( $1 * 2 )) i; shift
  for i in $(seq 1 $max); do "$@" >/dev/null 2>&1 && { echo "ok after +${i}x0.5s"; return 0; }; sleep 0.5; done
  echo "TIMED OUT after $max polls: $*"; return 1; }
inst_active() { [ "$(curl -s $CP/api/v1/models/$1 | jq '[.instances[]|select(.state=="ACTIVE")]|length')" = 1 ]; }
model_gone() { [ "$(curl -s -o /dev/null -w '%{http_code}' $CP/api/v1/models/$1)" = 404 ]; }
n_workers() { [ "$(curl -s $CP/api/v1/cluster/memory | jq '.workers|length')" = "$1" ]; }
rec_is() { curl -s $CP/api/v1/rebalancing | jq -e --arg s "$1" '[.recommendations[]|select(.status==$s)]|length==1'; }

start_worker a $WA_PORT
waitfor 30 n_workers 1      # deploys fail with PLACEMENT_FAILED until worker A has registered
```

`modelPath` must be under the control plane's weights root (`/weights` by default). On a machine
without `/weights` the control plane logs one `weights path validation skipped` warning **per
deploy** (each audit block also carries `err: "ENOENT ... realpath '/weights'"`) and fail-opens;
this is expected here, not an error.

#### B. Co-locate two models on worker A, then bring up worker B

```bash
deploy m29-alpha; deploy m29-beta
waitfor 60 inst_active m29-alpha; waitfor 60 inst_active m29-beta
show_model m29-alpha; show_model m29-beta
show_mem
start_worker b $WB_PORT
waitfor 30 n_workers 2
show_mem
```

Observed (the `waitfor` lines are abbreviated):

```
{"modelName":"m29-alpha","instanceId":"inst-a0aacc640918","state":"STARTING","message":"Placed on worker m29-worker-a"} [202]
{"modelName":"m29-beta","instanceId":"inst-629ee0e6eb83","state":"STARTING","message":"Placed on worker m29-worker-a"} [202]
ok after +…x0.5s            (one line per waitfor; the poll count varies)
{"model":"m29-alpha","instances":[{"instanceId":"inst-a0aacc640918","state":"ACTIVE","workerId":"m29-worker-a","deviceIndices":[0]}]}
{"model":"m29-beta","instances":[{"instanceId":"inst-629ee0e6eb83","state":"ACTIVE","workerId":"m29-worker-a","deviceIndices":[0]}]}
{"workerId":"m29-worker-a","memorySource":"simulated","devices":[{"deviceIndex":0,"deviceType":"CUDA","memoryTotalBytes":17179869184,"memoryUsedBytes":10737418240,"memoryAvailableBytes":6442450944}]}
ok after +…x0.5s
(second show_mem, after worker B registered:)
{"workerId":"m29-worker-a","memorySource":"simulated","devices":[{"deviceIndex":0,"deviceType":"CUDA","memoryTotalBytes":17179869184,"memoryUsedBytes":10737418240,"memoryAvailableBytes":6442450944}]}
{"workerId":"m29-worker-b","memorySource":"simulated","devices":[{"deviceIndex":0,"deviceType":"CUDA","memoryTotalBytes":17179869184,"memoryUsedBytes":0,"memoryAvailableBytes":17179869184}]}
```

Both models share worker A device 0 (10 of 16 GiB, 62.5 %); worker B is empty.

#### C. Off is inert

```bash
sleep 11   # two ticks
curl -s $CP/api/v1/rebalancing | jq -c '{settings,pressuredDevices,recommendations}'
redis-cli -p $REDIS_PORT EXISTS sardeenz:rebalancing:state
```

Observed:

```
{"settings":{"mode":"off","source":"default"},"pressuredDevices":[],"recommendations":[]}
0
```

The device is over threshold, yet nothing is detected or written in mode `off`.

#### D. Advisory: proposal, apply, moved

```bash
put_mode advisory
waitfor 60 rec_is PROPOSED      # a tick runs every 5 s
show_rec
ID=$(curl -s $CP/api/v1/rebalancing | jq -r '.recommendations[]|select(.status=="PROPOSED")|.id'); echo "ID=$ID"
```

`show_rec` uses `REC_FILTER` (defined in step A) and so also prints `replacementInstanceId`, which is
`null` before the apply. Observed (condensed: `replacementInstanceId: null` omitted; the proposal
appeared within 2 s):

```
{"mode":"advisory","source":"stored","updatedAt":"2026-12-11T03:54:26.447Z","updatedBy":"service"} [200]
{
  "mode": "advisory",
  "pressured": [
    {
      "workerId": "m29-worker-a",
      "deviceIndex": 0,
      "signal": "device-memory",
      "usedBytes": 10737418240,
      "totalBytes": 17179869184,
      "since": "2026-12-11T03:54:27.008Z",
      "remedy": "recommended"
    }
  ],
  "recs": [
    {
      "id": "28f48ad3-aad9-4858-b912-f5435ff1b5ae",
      "status": "PROPOSED",
      "mode": "advisory",
      "modelName": "m29-beta",
      "footprintBytes": 5368709120,
      "sufficient": true,
      "target": {
        "workerId": "m29-worker-b",
        "deviceIndices": [
          0
        ]
      },
      "initiatedBy": null
    }
  ]
}
```

Apply it (the dashboard's Apply button calls the same endpoint):

```bash
curl -s -X POST $CP/api/v1/rebalancing/recommendations/$ID/apply -w ' [%{http_code}]\n'
waitfor 90 rec_is APPLIED
show_rec
# The balancer picks the candidate itself (least-recently-used first among equally good ones,
# rebalance-policy.ts), so either model may move: derive it from the record, do not assume beta.
MOVED=$(curl -s $CP/api/v1/rebalancing | jq -r --arg id $ID '.recommendations[]|select(.id==$id)|.modelName'); echo "moved: $MOVED"
show_model $MOVED
curl -s $CP/api/v1/cluster/memory | jq -c '.workers[]|{workerId,used:.devices[0].memoryUsedBytes}'
```

The two models are identical, so which one moves depends on timing: in a later re-run of this
recipe `m29-alpha` moved. Everything below holds for whichever is `$MOVED`. Observed in the
recorded run, where `m29-beta` moved (condensed: the `show_rec` record also lists `footprintBytes`,
`sufficient` and `target`; `APPLIED` 4 s after the apply):

```
{"id":"28f48ad3-aad9-4858-b912-f5435ff1b5ae","status":"APPLYING","createdAt":"2026-12-11T03:54:27.008Z","updatedAt":"2026-12-11T03:54:46.642Z","mode":"advisory","trigger":{"signal":"device-memory","workerId":"m29-worker-a","deviceIndex":0,"usedBytes":10737418240,"totalBytes":17179869184,"thresholdPercent":50,"releaseTargetPercent":40},"modelName":"m29-beta","sourceInstanceId":"inst-629ee0e6eb83","footprintBytes":5368709120,"sufficient":true,"target":{"workerId":"m29-worker-b","deviceIndices":[0]},"initiatedBy":"service","replacementInstanceId":"inst-bd6d612e8507"} [202]
-- after the move --
{
  "mode": "advisory",
  "pressured": [],
  "recs": [
    {
      "id": "28f48ad3-aad9-4858-b912-f5435ff1b5ae",
      "status": "APPLIED",
      "mode": "advisory",
      "modelName": "m29-beta",
      "initiatedBy": "service",
      "replacementInstanceId": "inst-bd6d612e8507"
    }
  ]
}
{"model":"m29-beta","instances":[{"instanceId":"inst-bd6d612e8507","state":"ACTIVE","workerId":"m29-worker-b","deviceIndices":[0]}]}
{"workerId":"m29-worker-a","used":5368709120}
{"workerId":"m29-worker-b","used":5368709120}
```

The episode closed (`pressured: []`): worker A now holds 5 GiB (31.25 %), below the 40 % release
target.

#### E. No target (ADR-045 decision 6)

Mode `off`; delete both models; stop worker B (SIGTERM deregisters it); deploy two new models, which
can only land on worker A; switch to `advisory`.

```bash
put_mode off
del_model m29-alpha; del_model m29-beta
waitfor 60 model_gone m29-alpha; waitfor 60 model_gone m29-beta
kill -TERM $(cat $RUN/worker-b.pid)       # SIGTERM deregisters worker B
waitfor 60 n_workers 1                    # about 6 s
deploy m29-gamma; deploy m29-delta
waitfor 60 inst_active m29-gamma; waitfor 60 inst_active m29-delta
put_mode advisory
sleep 16                                   # three ticks
show_rec
echo -n "no-target notification count: "
curl -s $CP/api/v1/notifications | jq '[.notifications[]|select(.title|test("no model could be relocated"))]|length'
curl -s $ADMIN/metrics | grep -E '^sardeenz_control_plane_rebalance_recommendations_total\{.*no_target"\} [1-9]'   # non-zero series only
put_mode off
```

Observed (condensed with `…`: the `waitfor` lines are omitted and `show_rec` also lists the earlier
`APPLIED` record and the `footprintBytes`/`sufficient`/`target` fields):

```
{"mode":"off","source":"stored","updatedAt":"2026-12-11T03:54:57.298Z","updatedBy":"service"} [200]
{"modelName":"m29-alpha","state":"STOPPING","previousState":"ACTIVE","message":"Model removal initiated"} [202]
{"modelName":"m29-beta","state":"STOPPING","previousState":"ACTIVE","message":"Model removal initiated"} [202]
{"modelName":"m29-gamma","instanceId":"inst-ad9d197a4746","state":"STARTING","message":"Placed on worker m29-worker-a"} [202]
{"modelName":"m29-delta","instanceId":"inst-20b0917d2185","state":"STARTING","message":"Placed on worker m29-worker-a"} [202]
{"mode":"advisory","source":"stored","updatedAt":"2026-12-11T03:55:57.515Z","updatedBy":"service"} [200]
  "pressured": [
    {
      "workerId": "m29-worker-a",
      "deviceIndex": 0,
      "signal": "device-memory",
      "usedBytes": 10737418240,
      "totalBytes": 17179869184,
      "since": "2026-12-11T03:56:02.008Z",
      "remedy": "no-target"
    }
  ],
  …  (no PROPOSED record; only the earlier APPLIED one)
no-target notification count: 1
sardeenz_control_plane_rebalance_recommendations_total{signal="device-memory",outcome="no_target"} 1
```

The one notification, as served: `"GPU under memory pressure — no model could be relocated"`,
`"Worker m29-worker-a GPU 0: device-memory at 63% and no candidate could be placed"`. Nothing was
stopped; both models stayed `ACTIVE` on worker A.

#### F. Automatic: moved without intervention

```bash
start_worker b $WB_PORT
waitfor 30 n_workers 2                      # about 6 s
put_mode automatic
# no apply call is made: poll every 0.5 s (max 60 s), print each change of the automatic record
last=
for i in $(seq 1 120); do
  cur=$(curl -s $CP/api/v1/rebalancing | jq -c '[.recommendations[]|select(.mode=="automatic")|{status,initiatedBy,modelName}]')
  [ "$cur" != "$last" ] && echo "+${i}x0.5s $cur"; last=$cur
  [ "$(echo "$cur" | jq 'any(.[]; .status=="APPLIED")')" = true ] && break
  sleep 0.5
done
grep -c 'actor: "system:rebalancer"' $RUN/cp.log     # expect 1
```

Observed state changes (`+Nx0.5s` is the poll count; the poll before the first change is empty):

```
{"mode":"automatic","source":"stored","updatedAt":"2026-12-11T03:56:28.913Z","updatedBy":"service"} [200]
+1x0.5s []
+8x0.5s [{"status":"APPLYING","initiatedBy":"system:rebalancer","modelName":"m29-delta"}]
+17x0.5s [{"status":"APPLIED","initiatedBy":"system:rebalancer","modelName":"m29-delta"}]
```

The audit line for the move (the `grep -c` above prints `1`: exactly one occurrence of
`actor: "system:rebalancer"` in the control plane log; the log is pretty-printed, not JSON; view it
with `grep -B3 -A14 'actor: "system:rebalancer"' $RUN/cp.log`, shown here truncated with `…`):

```
[03:56:32 UTC] INFO (27271): audit
    audit: true
    requestId: "c9696dd1-a5a7-4b9a-b867-ac3ce1e50684"
    actor: "system:rebalancer"
    action: "moveModelInstance"
    target: {
      "modelName": "m29-delta",
      "instanceId": "inst-20b0917d2185"
    }
    params: {
      "targetWorkerId": "m29-worker-b",
      "targetDeviceIndices": [
        0
      …
```

Final state, from this block (the recorded output is condensed: `instanceId` is omitted from the
model lines, `show_rec` also prints `footprintBytes`/`sufficient` and, besides the automatic
record shown, the earlier advisory `APPLIED` record from step D, and only the non-zero rebalance
series are shown). Which of the two identical models moves depends on timing (delta moved in the
recorded run, gamma in a re-run): derive it from the record as step D does, and read the output
below with that model in place of `m29-delta`:

```bash
show_model m29-gamma; show_model m29-delta
MOVED=$(curl -s $CP/api/v1/rebalancing | jq -r '[.recommendations[]|select(.mode=="automatic")][0].modelName'); echo "moved: $MOVED"
curl -s $CP/api/v1/cluster/memory | jq -c '.workers[]|{workerId,used:.devices[0].memoryUsedBytes}'
show_rec
curl -s $ADMIN/metrics | grep -E '^sardeenz_control_plane_rebalance_(mode|recommendations_total)\{' | grep -v ' 0$'
```

```
{"model":"m29-gamma","instances":[{"state":"ACTIVE","workerId":"m29-worker-a","deviceIndices":[0]}]}
{"model":"m29-delta","instances":[{"state":"ACTIVE","workerId":"m29-worker-b","deviceIndices":[0]}]}
moved: m29-delta
{"workerId":"m29-worker-a","used":5368709120}
{"workerId":"m29-worker-b","used":5368709120}
{
  "mode": "automatic",
  "pressured": [],
  "recs": [
    {
      "id": "c9696dd1-a5a7-4b9a-b867-ac3ce1e50684",
      "status": "APPLIED",
      "mode": "automatic",
      "modelName": "m29-delta",
      "initiatedBy": "system:rebalancer",
      "replacementInstanceId": "inst-48f0ff3c5377",
      "target": {
        "workerId": "m29-worker-b",
        "deviceIndices": [
          0
        ]
      }
    }
  ]
}
sardeenz_control_plane_rebalance_mode{mode="automatic"} 1
sardeenz_control_plane_rebalance_recommendations_total{signal="device-memory",outcome="proposed"} 2
sardeenz_control_plane_rebalance_recommendations_total{signal="device-memory",outcome="applied"} 2
sardeenz_control_plane_rebalance_recommendations_total{signal="device-memory",outcome="no_target"} 1
```

(Zero-valued rebalance series are omitted. `proposed`/`applied` are 2 because the counters cover
the advisory move of step D too.)

#### G. Dashboard

Build once (`npm run build -w @sardeenz/dashboard`) and start the BFF against the control plane:

```bash
env SARDEENZ_BFF_LISTEN_ADDR=127.0.0.1:$BFF_PORT SARDEENZ_CONTROL_PLANE_URL=$CP \
  SARDEENZ_PROMETHEUS_URL=http://127.0.0.1:9 SARDEENZ_REPO_STATS_URL= AUTH_MODE=none NODE_ENV=development \
  SARDEENZ_SERVE_STATIC=1 SARDEENZ_CLIENT_DIR=$WT/dashboard/dist/client SARDEENZ_LOG_LEVEL=warn \
  node --import tsx dashboard/server/index.ts > $RUN/bff.log 2>&1 &
echo $! > $RUN/bff.pid
```

Check that the BFF serves the rebalancing API (bounded retry, expects `200`):

```bash
bff_ok() { [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$BFF_PORT/api/rebalancing)" = 200 ]; }
waitfor 30 bff_ok
```

Then open `http://127.0.0.1:$BFF_PORT/rebalancing` (the screenshots were taken with Playwright,
1280 px wide at device scale factor 2).

Advisory, after step D's proposal and before the apply — the pressured device, the `Recommended`
remedy and the PROPOSED row with Apply / Dismiss:

![Rebalancing page in advisory mode with a proposal](assets/m29-rebalancing-advisory.png)

Automatic, after step F — mode `Automatic`, no pressured device, the move recorded as `Applied`,
initiated by `Automatic (control plane)`, above the earlier advisory move:

![Rebalancing page in automatic mode after the move](assets/m29-rebalancing-automatic.png)

Note: the "Some GPUs are not monitored" notice on both screenshots says simulated workers "are
never considered". That is the production behaviour. With the dev opt-in
`SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY=true` they **are** considered (as the recorded run
shows); the notice does not know about the opt-in.

#### H. Cleanup

```bash
PIDS=$(cat $RUN/bff.pid $RUN/worker-a.pid $RUN/worker-b.pid $RUN/cp.pid 2>/dev/null)
kill -TERM $PIDS 2>/dev/null
su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D $RUN/pg stop"
redis-cli -p $REDIS_PORT shutdown nosave
sleep 3
for p in $PIDS; do kill -0 $p 2>/dev/null && echo "still running: $p"; done   # expect no output
rm -rf $RUN
```

## Gate 3 — Cluster gate (owner-run, `needs-cluster`)

Executed by the project owner on a GPU cluster, in the style of
[`phase5.md`](phase5.md) §Gate 9b. It measures what the stub recipe cannot: NVML pressure from
real load, the pool-versus-device ratio race, per-process attribution for both runner types, the
real cutover cost, and the figures to tune the defaults. **Nothing in this section has been
executed.** Issue #424 stays open until the run note
`docs/project/m29-rebalancing-run.md` exists.

### Prerequisites

- A GPU cluster running a build that contains M29.
- Workers in Apptainer mode; `GET /api/v1/cluster/memory` shows `memorySource: "nvml"` for every
  worker.
- `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY` **unset**.
- The kvcached catalog flag reachable (the #289 precedent) so two vLLM models can elastically share
  a device.
- A bearer token for the control plane (Gate 9b); mode changes through
  `PUT /api/v1/rebalancing/mode` or the dashboard Rebalancing page, as an admin.
- Thresholds at their defaults (device memory 80/70, pool 80/70, debounce 3, min-active 300 s) and
  the move guards at theirs: `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS` (900: a model that was just
  moved is excluded as a candidate for 15 min), `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS` (1800:
  a FAILED move excludes its model/target pair), and the circuit breaker
  (`SARDEENZ_REBALANCE_BREAKER_THRESHOLD` 3 consecutive FAILED automatic moves, open for
  `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS` 1800). Record any override.
- The ADR-029 pool-pressure stop (`SARDEENZ_POOL_PRESSURE_ENABLED`, default off) stays **off** for
  steps 1–6. Step 3 only _measures_ the ratio race and does not enable it; enabling it is a
  separate experiment that would have to be recorded as such (the control plane refuses to boot
  with it on unless `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT` is below
  `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT`, which the defaults 80 < 90 satisfy).
- A sampler that runs for the whole session and writes a timestamped line every 5 s
  (`T` is the bearer token, `CP` the control-plane URL):

  ```bash
  while :; do date -u +%FT%TZ
    curl -s -H "Authorization: Bearer $T" $CP/api/v1/cluster/memory \
      | jq -c '.workers[]|{workerId,memorySource,devices:[.devices[]|{deviceIndex,memoryUsedBytes,memoryTotalBytes,kvCache}]}'
    curl -s -H "Authorization: Bearer $T" $CP/api/v1/rebalancing \
      | jq -c '{pressuredDevices,recommendations:[.recommendations[]|{id,status,modelName,target,updatedAt}]}'
    sleep 5
  done > sampler.log
  ```

  The field names above (`memoryUsedBytes`, `memoryTotalBytes`, `kvCache`) are `DeviceInfo` in
  `packages/contracts/specs/control-plane.yaml` and were checked against the recorded stub output.

### The procedure

1. **Mixed fleet.**
   - Device X: two kvcached vLLM models (`allowCoLocation: true`, Gate 9b steps 1–2).
   - Device Y: one vLLM and one MLServer model. On a multi-GPU worker use the move API to pin them,
     as in Gate 9b step 2.
   - At least one roomier target GPU, left empty.
   - Record the instance table and `memorySource: nvml` for every worker.
   - **Pass:** `memorySource: "nvml"` on every worker, both devices' models `ACTIVE`, and every
     model on the intended device.
2. **Physical trigger (advisory, then automatic).**
   - With mode `advisory`, drive long-context, high-concurrency load at one vLLM model on X (for
     example N parallel max-context streams of `POST /openai/v1/chat/completions` **through the
     proxy**, recording every request's status code and latency to a file).
   - Run until NVML used/total passes the threshold for the debounce. Record: NVML used/total, the
     `kvCache` block, the episode (`pressuredDevices` entry with `since` and `signal`), and the
     recommendation (model, `footprintBytes`, `sufficient`, target, and why). The why is the
     ADR-045 candidate rule; cross-check it against the per-instance runner-scope rows.
   - **Advisory pass:** after the debounce an episode opens (`pressuredDevices` entry on X) and a
     `PROPOSED` recommendation appears naming a model on X with a valid target other than X;
     nothing is applied or moved without an Apply call. Record `sufficient` and `trigger.signal`:
     ADR-045 D3 allows an insufficient best candidate (the largest placeable one), and a
     pool-triggered recommendation is always `sufficient: false`, so neither value is a pass or
     fail criterion. The model should agree with the D3 rule for the signal and the runner-scope
     rows. Keep the load on: `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS` only filters candidate models by how
     long they have been ACTIVE, so an episode that opens early may be recorded as `no-target`
     until the models have been ACTIVE that long; the rebalancer re-decides every tick, so a
     proposal follows once a candidate qualifies.
   - Apply the advisory proposal **before** the automatic run only if you want to test Apply on
     real GPUs; that model is then excluded for `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS` (900 s),
     so either wait that long (and let the episode close), choose another model, or run the
     automatic repeat first. Otherwise leave it unapplied.
   - Repeat with mode `automatic` after resetting the load. Record the move timeline: start (the
     record's `createdAt` / the `system:rebalancer` audit line), replacement ACTIVE (instance
     `stateChangedAt`), cutover (cluster event / move-operation phase changes), source reaped
     (record `APPLIED` `updatedAt`, source gone), and how many requests failed during cutover
     (non-2xx count in the load file between start and reaped).
   - **Automatic pass:** the record reaches `APPLIED` with `initiatedBy: "system:rebalancer"`;
     exactly one replacement instance exists, `ACTIVE`, on the target; the source instance is
     gone (reaped); the audit log has exactly one `actor: "system:rebalancer"` line per
     automatic move (more than one move can occur in a session). **Failed requests:**
     neither issue #424 nor ADR-045 states a bound, so none is invented here. Record every non-2xx
     response and connection error with its timestamp and model. Step 2 **fails** only on a
     5xx or connection error for the _moved_ model outside the cutover window (the record's
     `createdAt` to its `APPLIED` `updatedAt`), or on any such error after the source is reaped.
     Errors on other models, and load-induced 4xx/429 responses, are recorded but not judged.
     Errors inside the window are recorded for the owner, who may state a stricter bound (for
     example zero failed requests during cutover) in the run note; this recipe makes no such
     claim.
3. **Pool trigger.** From `sampler.log`, record which ratio crossed its threshold first under the
   step 2 load: the pool ratio `kvCache.usedBytes/totalBytes` or NVML `used/total`. Record both
   ratios at that moment and the time between the first crossing and the other. This is the
   measurement ADR-029 still lacks (does the pool ratio approach its threshold before physical
   exhaustion?). Record the figures; changing ADR-029 is out of scope.
   **Pass:** the figures are recorded for the crossing and the ratio that crossed first is
   named, with the lead time (or "simultaneous"). There is no numeric threshold. If the ratio
   data is missing or `sampler.log` has gaps around the crossing, the step is `INCONCLUSIVE`
   (see the verdict rule), not passed.
4. **Predictive mix.** Pressure device Y (load on its vLLM model). Confirm the candidate was chosen
   from per-process NVML runner-scope rows for **both** runner types: show the `instances[]` rows
   with `attribution: "runner"` for the vLLM and the MLServer instance (read the Redis key
   `sardeenz:workers:<workerId>:memory`; `attribution` is carried by the worker-agent reports,
   not by the control-plane API), and record the chosen model and the footprint figures.
   **Pass:** `attribution: "runner"` rows are present for both the vLLM and the MLServer
   instance, and the recommendation's `footprintBytes` is a per-process (runner-attributed) figure
   of the same order of magnitude as the chosen instance's attributed usage. Sample the Redis key
   in the same polling loop that first sees the `PROPOSED` record and keep sampling while it stays
   proposed; the figure is judged against the range observed, not against a single later read (the
   row is overwritten every heartbeat and the usage drifts under load), so exact equality is not
   required.
5. **No target.** Deploy filler models until no other GPU passes the release-target projection.
   Pressure X again. Expected: `remedy: "no-target"`; exactly one rebalancing notification per
   episode across at least 5 ticks; `…_rebalance_recommendations_total{outcome="no_target"}` up by
   1; no model stopped (instance count unchanged and
   `sardeenz_control_plane_evictions_total{reason="pressure"}` unchanged).
6. **Threshold tuning.** From steps 2–3 compute the cold start (replacement `STARTING` → `ACTIVE`)
   and the runway (time from the device crossing the move threshold to exhaustion, or to the
   highest observed usage if exhaustion was not reached). Propose production defaults such that
   runway ≥ cold start + debounce × interval + margin. Record them as a proposal; changing the
   defaults is a follow-up issue. **Pass:** cold start and runway are both computed from recorded
   timestamps and the proposed defaults satisfy the inequality; if the runway was not measurable
   (no exhaustion and no clear crossing), record the step as inconclusive, not passed.
7. **Record.** Write `docs/project/m29-rebalancing-run.md` with: the environment (GPU models,
   worker count, NVML totals, image/commit, thresholds); one section per step 1–6 holding the
   figures above; the sampler excerpt around each crossing; the failed-request count; a verdict
   per step; the proposed defaults.
   **Verdict rule:** a step is `PASS` when every pass criterion above holds, `FAIL` when any is
   violated, and `INCONCLUSIVE` when the measurement could not be taken (say why). Gate 3 passes
   only if steps 1–6 are all `PASS` (the failed-request figure is judged under step 2's rule).
   Link the note from this document and from issue #424.
8. **Cleanup.** Mode `off`, delete the gate models and fillers, stop the load generators.

### Caveats

- Simulated telemetry never triggers in production (ADR-045 D1).
- An automatic move needs the full `requiredMemory` free on the target.
- The balancer never stops anything. The ADR-029 pool-pressure stop is separate and off by default;
  it stays off throughout this procedure (step 3 only measures the pool ratio and does not enable
  it; see the prerequisites). Step 5 (no target) checks that, while the
  balancer reports `no-target`, no model is stopped: the instance count and
  `sardeenz_control_plane_evictions_total{reason="pressure"}` must both be unchanged, otherwise
  step 5 fails.
- No byte-value assertions: record the figures.
- The load generator must target the proxy, not the runner, so cutover failures are visible.

## References

- [ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md) — pressure-driven automatic moves
- [ADR-029](../architecture/adrs/adr-029-colocation-hold-and-pressure-stop.md) — co-location hold and pressure stop
- [ADR-037](../architecture/adrs/adr-037-standby-mutation-routing.md) — standby mutation routing (decision 6: the two-graph harness)
- [ADR-027](../architecture/adrs/adr-027-shim-memory-device-scope.md) — shim memory device scope
- Issues #421 (ledger, tick step), #422 (dashboard), #423 (docs), #424 (this gate)
- [`phase5.md`](phase5.md) Gate 9b; [`phase5-gate9b-run.md`](phase5-gate9b-run.md) — the run-note precedent
