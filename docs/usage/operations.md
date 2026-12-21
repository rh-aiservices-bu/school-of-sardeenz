# Operations

This page covers the two jobs an operator does against a live Sardeenz stack: **upgrade it** and
**get it unstuck**. Installation, image publishing, tag or digest pinning and the rollout commands
live in [`deployment/README.md`](../../deployment/README.md); the service tokens and the
network-policy boundary in [`deployment-security.md`](deployment-security.md); the runner-image
republish procedure in
[`runner-catalog.md`](runner-catalog.md#republishing-a-runner-and-recording-its-shim-source); and
the correlation contract behind the last section in [`request-ids.md`](request-ids.md).

PostgreSQL and Valkey are expected to be managed or operator-managed. The checked-in
single-replica prerequisites have no automated backup, failover or upgrade orchestration
([`deployment/prereq/README.md`](../../deployment/prereq/README.md)); backup and restore guidance
is deferred (2026-11-27 decision on the reduced scope of this page) and nothing below substitutes
for it.

## Upgrade and migration order

Schema changes are forward-only SQL files that the control plane applies to Postgres itself at
startup. `runMigrations`
([`control-plane/src/clients/migrations.ts`](../../control-plane/src/clients/migrations.ts)) runs
before the server listens, with `control-plane/migrations` as its directory. There is no separate
migration job, no version-pinning of the schema, and no down migration: a schema change that needs
to be undone is a new forward file.

Concurrent starters are serialised by a Postgres session advisory lock
(`SELECT pg_advisory_lock(8675309)`), which is why a two-replica control plane may start both pods
against the same database by design: one waits on the lock, then finds `schema_migrations` current
and applies nothing. Each file runs in its own transaction; a failing file rolls back and the
process exits instead of serving on a half-migrated schema.

A database that is missing a version **below** its highest recorded one — a shared development or
test database that ran a feature branch's later file first, for example — has that file applied at
the next startup, and the control plane logs a warning naming the file, its version and the highest
recorded version. Because a gap fill re-runs an older file against a newer schema, migration files
must be idempotent: `IF NOT EXISTS` on every `CREATE`/`ALTER` statement and never a bare `CREATE`,
`ALTER` or DDL that would fail on the second run.

A migration file starts with its version: leading digits, then a hyphen, then the rest of the name —
`NNN-slug.sql`, zero-padded to three digits by convention. A `.sql` file whose name does not start
with digits and a hyphen (for example `012b-foo.sql`) is ignored with a warning naming it; a
non-`.sql` file in the directory is ignored silently. Two **pending** files that declare the same
version stop startup with an error naming both files and the version, before either runs; a stray
second file for an already-recorded version is inert and ignored.

The evidence that a pod started on a current schema. Both replicas run the migration step, so read
all of them — a label selector with `--prefix`, never `deploy/…`, which resolves to one pod per
call:

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz
oc logs -l app.kubernetes.io/name=sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" --prefix \
  | grep 'Applied'
```

`--prefix` names the pod each line came from. `Applied N database migration(s)` is logged only when
N is greater than zero, so a startup with no `Applied` line on any replica means "no pending files"
— the success signal for an already-current schema, not a missing step.

The eleven files and what each adds:

| File                               | Adds                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `001-initial-schema.sql`           | `models`, the configuration catalog                                            |
| `002-add-runtime-module.sql`       | `runtime_module`: the runner SIF a worker execs                                |
| `003-instances.sql`                | `instances`, the per-instance ledger and its `ON DELETE CASCADE` on the model  |
| `004-add-engine-args.sql`          | `engine_args`: verbatim CLI tokens after the shim's `--` separator             |
| `005-add-served-model-name.sql`    | `served_model_name`, distinct from the configuration name (ADR-020)            |
| `006-add-display-name.sql`         | `display_name`: the dashboard's presentation label                             |
| `007-startup-logs.sql`             | `startup_log_sessions`: durable, instance-scoped startup output                |
| `008-add-allow-co-location.sql`    | `allow_co_location`: opt-in elastic co-location (Phase 5)                      |
| `009-add-allow-unsafe-weights.sql` | `allow_unsafe_weights`: opt-in pickle-format loading                           |
| `010-settings.sql`                 | `settings.updated_by`: who last wrote a runtime setting (ADR-045)              |
| `011-add-allow-auto-move.sql`      | `allow_auto_move`: per-model consent to automatic rebalancing (default `true`) |

None of them contains a `DROP`, an `ALTER COLUMN` or a `TRUNCATE`, so an old pod keeps working
against a migrated schema for the length of a mixed-version window. That property is what makes
the rollout order below safe.

### What a version bump requires

1. Publish or pull the release images, then pin the tag or digest in the environment overlay — see
   "Publish a release" and "Pin a tag or digest" in
   [`deployment/README.md`](../../deployment/README.md#platform-image-publishing-and-rollout).
2. Apply the overlay **wholesale**, never individual resources. The admin listener, its Service
   port, the NetworkPolicy rule on `3001`, the ServiceMonitor and the overlay's `monitoring/`
   inclusion are one change and must land in one apply:

   ```bash
   SARDEENZ_NAMESPACE=school-of-sardeenz
   oc apply -k deployment/overlays/<env>/
   ```

3. Roll the control plane and wait for it. Its startup applies the pending migration files:

   ```bash
   oc rollout status deployment/sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" --timeout=5m
   oc logs -l app.kubernetes.io/name=sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" --prefix \
     | grep 'Applied'
   ```

4. Verify readiness per pod (§ [Readiness](#readiness)) before touching the proxy or the workers.

### The supported order

Roll the **control plane first, then the proxy.** The Redis-transported payloads the control plane
writes and the proxy reads are additive-only
([`docs/development/contracts.md`](../development/contracts.md#redis-transported-schemas)): a
still-running old proxy ignores any new optional field. An entry it cannot parse is carried forward
as that model's last-known-good route and counted in `sardeenz_proxy_routing_parse_errors_total`,
never a crash. A rollout of the control plane is an unattended `RollingUpdate`
(`maxSurge: 1`, `maxUnavailable: 0`, PodDisruptionBudget `minAvailable: 1`): the surge pod becomes
Ready when its probes pass and takes the Lease when the old pod exits. Both replicas may run the
migration step concurrently — the advisory lock makes that a wait, not a race.

### Enum values are a coordinated release

The additive rule has one sharp exception. `Protocol` and `ModelState` are closed on the proxy — an
unknown value fails the whole entry parse — so a new protocol or state value is not a
rolling-upgrade-safe addition. The proxy release that can parse a new value must complete **before**
the control plane writes it, and "complete" means the rollout finished, not "one new pod is up".

The catalog-import guard is why. A proxy advertises the protocol families it supports at
`{prefix}:proxy:protocols` when it connects, and the control plane refuses an import whose protocol
the advertised set does not contain
([`control-plane/src/routes/catalog.ts`](../../control-plane/src/routes/catalog.ts)). One new proxy
therefore clears the guard while an old replica is still serving — and that replica drops the new
model's routing entry. Wait for the proxy rollout to complete before importing or deploying a model
that uses the new value.

### Worker and proxy rollouts

A worker rollout terminates **every runner on that worker**. The 60 s
`terminationGracePeriodSeconds` drains in-flight runners, but it does not preserve the models: stop
them through the control plane first, or restart the worker when model disruption is acceptable.

The proxy has a grace invariant to keep whenever you raise its parking budget:
`terminationGracePeriodSeconds` (180 s) must stay ≥ the preStop hold (5 s) +
`SARDEENZ_PARKING_TIMEOUT_SECS` (120) + `SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS` (45) plus process-exit
slack. The in-process deadline is derived from the last two, so raise the three numbers together
([`deployment/proxy/deployment.yaml`](../../deployment/proxy/deployment.yaml)). The dashboard keeps
the default one-replica `RollingUpdate`: the replacement pod starts alongside the old one, passes
readiness, then the old pod goes.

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

## Readiness

A replica is Ready when its **dependencies are reachable** — Redis answers `PING` and Postgres
answers `SELECT 1` ([`control-plane/src/health/probes.ts`](../../control-plane/src/health/probes.ts)).
Leadership is informational, not a readiness condition: `/readyz` carries `checks.leader`
(`leader` or `follower`) and `checks.lease_failures`, and Prometheus carries
`sardeenz_control_plane_leader_is_leader` and
`sardeenz_control_plane_leader_lease_failures_total{reason}`.

A follower is Ready and serves every non-leader-gated route; it is inert only for mutations. The
tick's read side still runs on every replica — worker discovery (the `info`-key scan that also feeds
the vanished-worker window), heartbeat checks, read-model pruning, budget refresh and the
departure-announcement reset — and only the leader acts on what it sees. The leader also publishes
its placement holds to `{prefix}:memory:holds` on every reserve/release and at the start and after
the budget refresh of each tick, so a follower subtracts the same in-flight holds and both replicas
answer the same available memory. A leader-gated route
answers `503` with `code: "NOT_LEADER"` before doing any work, and the proxy's wake trigger and the
dashboard BFF retry that on a fresh connection (§ [Leader loss](#leader-loss)). `/healthz` is
liveness only — `{ "status": "ok" }` — and the `/readyz` body keeps the same `checks` map shape it
always had, so existing scripts keep parsing it.

The kubelet probes point at the **admin** listener: startup `/healthz`, readiness `/readyz`,
liveness `/healthz`, all on `port: admin`. Both listeners serve the probes; the admin port is the
kubelet-facing one. Read each pod's verdict when triaging:

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz
for p in $(oc get pods -l app.kubernetes.io/name=sardeenz-control-plane -o name); do
  echo "$p $(oc exec "$p" -n "$SARDEENZ_NAMESPACE" -- wget -qO- localhost:3001/readyz)"; done
```

A pod that is not Ready is failing on a named dependency: `checks.redis` or `checks.postgres` says
which one. Neither is a Sardeenz bug — it is the store being unreachable from that pod. The
standby/replication design and the routing rules behind a follower's `NOT_LEADER` answer are in
[ADR-037](../architecture/adrs/adr-037-standby-mutation-routing.md).

## Leader loss

A mutation sent to a follower answers `503` with `{ "code": "NOT_LEADER" }`
([`control-plane/src/errors.ts`](../../control-plane/src/errors.ts)), thrown before any work by
every leader-gated route — which is exactly what makes retrying it safe. Both internal clients
retry it on a fresh connection over a closed predicate: `503 NOT_LEADER`, a transport failure, a
`502` and a `504`. The proxy does it in
[`proxy/src/parking/wake.rs`](../../proxy/src/parking/wake.rs), the dashboard BFF in
[`dashboard/server/clients/control-plane.ts`](../../dashboard/server/clients/control-plane.ts), with
the schedule written once per language.

The schedule: five attempts in total, the first immediate, then 2 s, 5 s, 10 s and 20 s later — so
attempts at **0, 2, 7, 17 and 37 s**, each capped at 5 s. A wake is retried for up to ≈62 s in the
worst case, inside the 120 s default parking budget. The same schedule is a code constant in both
clients; each caller's own budget clamps it, so the dashboard BFF rides out a shorter window than
the proxy — `upstreamTimeoutMs` (20 s by default) versus the parking timeout.

The residual window after a **hard** kill (SIGKILL: no Lease release) is up to 30 s of lease expiry
plus up to one 10 s renew tick before the survivor acquires the Lease. The last retry attempt starts
at 37 s and is still in flight past 42 s, which is why it exists. Inference to an `ACTIVE` model
does not go through the control plane and is unaffected. If the leaderless gap exceeds the retry
window, the parked herd fast-fails with `model_unavailable` and the caller's next request retries.

A killed leader's placement holds stop being subtracted from the available-memory figures once
`{prefix}:memory:holds` expires (three reconciliation intervals, about 90 s) or the next leader
overwrites it at promotion — whichever comes first.

**The parking floor.** `SARDEENZ_PARKING_TIMEOUT_SECS` (default 120,
[`proxy/src/config.rs`](../../proxy/src/config.rs)) must stay at or above ≈42 s for the last attempt
to start. A retry only starts when its delay still fits the caller's remaining budget, so a smaller
budget stops the loop early and a leader loss during a wake surfaces to the caller instead of being
ridden out. Do not lower the parking timeout below ~42 s.

Where to look:

- `/readyz` per pod: `checks.leader` names the follower (§ [Readiness](#readiness)).
- `sardeenz_control_plane_leader_is_leader` — every replica exports it, `1` on the leader and `0`
  on a follower, so `sum(sardeenz_control_plane_leader_is_leader) == 0` across the pods is the
  leaderless signal. Alert on the aggregate, never on a per-pod value.
- `sardeenz_control_plane_leader_lease_failures_total{reason}` — acquisition and renewal failures.
- `sardeenz_proxy_wake_herd_fastfail_total{model}` — piggybacked requests failed fast because the
  shared wake trigger failed; one per aborted request, not per wake.

The cluster-gated pod-kill procedure that measures time-to-recover, with the exact fields to record
and the expected window, is in
[`deployment/control-plane/README.md`](../../deployment/control-plane/README.md#verifying-failover-cluster-gated).
It is an acceptance measurement that needs a cluster, not a CI gate; the same behaviour is proved
in-process by the control-plane integration suite.

## Redis loss and recovery

The episode this section is about: Redis state is gone — a flush, a restart without persistence, or
a failover to an empty replica. Instance records, worker heartbeats and routing entries are gone.
The runner processes keep holding VRAM, and the Postgres ledger is intact. Workers self-heal their
own registration within one heartbeat interval (5 s by default): the heartbeat's `PEXPIRE` on the
info key answers `0`, so the worker re-registers
([`runners/dev-worker/src/registration.ts`](../../runners/dev-worker/src/registration.ts)).

Every leader tick then re-derives runtime state from the durable ledger. Only rows with **no**
Redis record are considered candidates; a row whose record exists is not this recovery's business
(the vanished-worker reap in § [Stalled recovery](#stalled-recovery) covers the one such shape whose
worker is _proven_ absent).
Verdicts are a closed set ([`control-plane/src/services/state-recovery.ts`](../../control-plane/src/services/state-recovery.ts)):

| Verdict              | Meaning                                                         | What happens                            |
| -------------------- | --------------------------------------------------------------- | --------------------------------------- |
| `adopt_ready`        | Worker reachable, `GET /runners` lists the instance READY       | Record, holds and endpoint rewritten    |
| `adopt_sleeping`     | Worker reachable, the instance is asleep                        | Record and holds rewritten, no endpoint |
| `runner_absent`      | Worker reachable, its registry does not list the instance       | Row becomes prune-eligible              |
| `worker_unreachable` | Worker unknown, OFFLINE or failed to answer                     | Row kept, re-evaluated next tick        |
| `ambiguous`          | Worker answered, the runner is in a state recovery cannot adopt | Row kept, re-evaluated next tick        |
| `deferred_catalog`   | `models.runner_type` does not resolve in the catalog            | Row kept, re-evaluated next tick        |

Adoption writes the whole record through a `SET NX` primitive — idempotent, and the only way in,
because the lifecycle transition map has no `PENDING` → `ACTIVE`/`SLEEPING` edge — re-reserves the
instance's memory holds, and rebuilds the model's routing entry. The protocol comes from the durable
`models.runner_type` through a **strict** catalog lookup: an unresolvable catalog defers the model
rather than defaulting to `/oai`, which is why an OIP model is not re-adopted as broken after a
flush. The adoption budget is 50 rows per tick; rows past it carry no verdict that tick and are
re-derived next tick, never dropped.

### What the operator sees

- Exactly two paths delete ledger rows, both evidence-gated. `reconcileInstanceTable` deletes only
  on positive evidence: the row's worker is reachable in this tick's snapshot and its `GET /runners`
  answer does not list the instance id. `reapVanishedWorkerInstances` deletes the instances of a
  worker _proven_ absent — in no pool and missing from N consecutive completed `info`-key scans
  (§ [Stalled recovery](#stalled-recovery)). A merely late or unreachable worker keeps its rows.
- `handleDeadWorkers` no longer deletes ledger rows: a dead worker's instances get the `ERROR`
  transition, the endpoint and reservation release, and the audited `worker-unreachable` record
  drop, but the Postgres row survives for re-adoption.
- The runner-reaping sweep's claimed set is Redis records **∪** ledger rows, so a live runner whose
  durable row survived is treated as being recovered, never as a leak.
- The tick's step order, so a log read makes sense:
  `reconcileMissingRunners` → `reapVanishedWorkerInstances` → `recoverStateFromLedger` →
  `reconcileInstanceTable` → `reapOrphanedInstances` → `reconcileUnclaimedRunners`.
- Idempotent: a second flush mid-recovery re-derives the same verdicts, and a control-plane restart
  mid-recovery only resets the stall counters — the conservative direction, which can delay a stall
  alert but never skip it.

### What to do

**Wait.** Do not delete rows, do not force-delete models, and do not restart Redis while recovery is
progressing. Recovery is automatic and converges as workers re-register and ticks classify the
ledger.

"Is it recovering?" is answered by the verdict mix on
`sardeenz_control_plane_recovery_verdicts_total{verdict}`. `deferred_catalog` explains a model that
stays absent while the catalog is unreachable; `worker_unreachable` explains one whose worker has
not returned yet. The progress signals around it are
`sardeenz_control_plane_reconciliation_ticks_total` and
`sardeenz_control_plane_reconciliation_errors_total{step}` — a failing step names itself in the
`step` label. When the gauge in the next section starts reading `1`, recovery is no longer moving on
its own and the operator remedy applies.

## Stalled recovery

This is the terminal state of the previous section, by design, and the reason this page documents a
remedy: a worker that never returns keeps its ledger rows in place — unless it is _proven_ gone, the
one automatic retirement described below. The gauge
`sardeenz_control_plane_recovery_stalled` (no labels) reads `1` while any ledger row has gone
without a Redis record for N consecutive leader ticks, and `0` otherwise. N is
`SARDEENZ_RECOVERY_STALLED_TICKS` (default 10, range 1–120) — about five minutes at the default 30 s
reconciliation interval. The vanished-worker window described below is a separate knob,
`SARDEENZ_WORKER_VANISHED_AFTER_TICKS` (default 3, range 1–60). A value of `1` removes the
confirmation margin — a single completed scan then authorizes the reap and its ledger-row deletion —
so `1` is for debugging only, never a production setting.

Once per instance per stall episode the cluster event `RECOVERY_STALLED` fires with
`data = { reason: "recovery-stalled", instanceIds: [<one>], modelNames: [<one>], stalledTicks }`,
and its message already names the remedy. One event per instance, not a batch: several stalled
instances mean several events.

A shape the remedy below does not cover is nonetheless retired automatically: instances whose
worker is _proven_ gone. They are not stalled rows — their Redis records still exist, so the gauge
above never counts them — but no other step can reach them either, because every pool-gated step
requires the worker to be in the pool. The proof is the worker's own liveness statement, not a
timer: every tick scans the `workers:*:info` keys on every replica (only the leader counts a
proof), so a worker absent from both the pool and a _completed_ scan of that key namespace has
deregistered or let its registration key lapse. After `SARDEENZ_WORKER_VANISHED_AFTER_TICKS`
consecutive such scans (default 3 — three consecutive scans, about 60–90 s at the default 30 s
interval depending on where the absence starts relative to the next tick) the worker's ACTIVE and
STARTING instances are retired — including an overdue start whose timeout was handed over instead
of timed out — plus the ERROR instances this step itself left behind: rows it selected before a
cleanup failed after the ERROR write. An ERROR record the step never selected is not adopted — the
rows the dead-worker path retains (#241) are the common case, and they stay with the instance-table
prune.

Each retired instance becomes `ERROR` (`Worker <id> is no longer registered`), its endpoint and VRAM
reservations are released and its ledger row is deleted, and one `WORKER_LEFT` event and one
notification are published per continuous absence of a worker — only once every instance the step
admitted for that worker (ACTIVE/STARTING, plus the ERROR records it owns) has been retired, which
can take several ticks, so a partially failed cleanup publishes nothing and retries on the next
tick, and a late retry of a departure the dead-worker path already announced publishes nothing
either. The step remembers the instances it selected, so an interrupted teardown
survives a follower tick, a failed scan and a transiently unreadable instance record: an owned
record missing from the inventory keeps its ownership for
`max(3, SARDEENZ_WORKER_VANISHED_AFTER_TICKS)` consecutive completed reads and is retried
immediately instead of re-earning the window, after which its ownership is dropped as retired — one
tolerant read that skips an unreadable key is not evidence that another path retired the record.
Two shapes are never evidence: a scan that fails or throws (a Redis outage must not retire the
cluster) and any window short of the configured count. A worker that can still reach Redis
re-registers a lapsed key within seconds, so its reappearance restarts the window instead of
building toward a retirement — even when the instance inventory cannot be read in that same tick.
That is where the guarantee stops: a worker that cannot reach Redis writes nothing, so once its key
has lapsed, a leader that never had it in its pool cannot tell it from one that vanished, and after
the window it retires that worker's instances and deletes their rows like any other proven absence.
A follower tick neither counts nor preserves a proof: a tick that observes it is not the leader
restarts the window, while a teardown already in flight stays owned.

This bookkeeping is held per control-plane process, not in shared storage. A leader handoff
therefore re-arms the confirmation window and forgets which teardowns were in flight: it can only
delay a reap, never hasten one, and it may leave an in-progress `ERROR` record for the operator
remedy below. A departure that a handoff straddles can be announced once per replica. Both effects
are bounded and conservative.

A time-based retirement is still not the remedy for a long partition — elapsed time alone would
destroy the record of live runners. Retention is by presumption, not by timer: a _presumed-dead_
worker still in the pool keeps its rows (#241, `handleDeadWorkers`), and so does anything not proven
vanished. The one exception is the vanished-worker path above, by design: a worker whose own
registration key was absent from consecutive completed scans is treated as gone, because that key is
the worker's liveness statement and nothing else speaks for it once it is out of every leader's
pool. The residual case — a live worker partitioned from Redis for the whole window — is therefore
indistinguishable from a vanished one and is retired the same way. The operator delete in the remedy
below remains for the rows the step does not cover: ERROR rows retained by the dead-worker path
(#241), instances in any other state, instances with no `workerId`, and any row whose worker cannot
be _proven_ vanished (still registered, but unreachable).

### The remedy

A stalled row has **no** Redis record — that is the stall condition — so the ordinary model delete
takes its ledger-only branch: it deletes the `models` row and the `ON DELETE CASCADE` on
`instances` removes the instance rows. No force flag is involved, and no runner is contacted.

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz
# The API listener is TLS-only in the shipped manifests (ADR-041); trust the same service CA the
# cluster injected for the dashboard.
oc get configmap sardeenz-dashboard-service-ca -n "$SARDEENZ_NAMESPACE" \
  -o jsonpath='{.data.service-ca\.crt}' > /tmp/sardeenz-service-ca.crt
oc port-forward svc/sardeenz-control-plane 3000:3000 -n "$SARDEENZ_NAMESPACE" &
CP=https://sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000
MODEL=<model-name>

# The serving certificate names the Service FQDN, not localhost, so --resolve keeps SNI and Host
# at the certificate name while the socket goes through the port-forward.
# Whole model gone: its worker never came back.
curl -sS -X DELETE "$CP/api/v1/models/$MODEL" \
  --cacert /tmp/sardeenz-service-ca.crt \
  --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
  -H "Authorization: Bearer $SARDEENZ_API_TOKEN"     # -> 202 "Model record removed"

# If a deploy of that model is still in flight (its row exists, its first instance does not yet),
# the delete answers 409 with details.reason "operation-in-progress": retry once the deploy settles.

# Confirm: the list is { "models": [...] } — select under `.models`, on `modelName`.
# Before the delete this prints the model's row; after it prints [].
curl -sS "$CP/api/v1/models" \
  --cacert /tmp/sardeenz-service-ca.crt \
  --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
  -H "Authorization: Bearer $SARDEENZ_API_TOKEN" \
  | jq --arg m "$MODEL" '.models | map(select(.modelName == $m))'
```

A plaintext development install (`deployment/` applied with the TLS patches removed) keeps the old
recipe instead: `CP=http://localhost:3000` and the same curls without `--cacert` and `--resolve`.

`sardeenz_control_plane_recovery_stalled` then falls back to `0` on the next leader tick, once no
stalled ledger row remains.

A port-forward to the Service can land on the follower, which answers `503 NOT_LEADER` and does not
retry. If that happens, drop that forward and address the pod that holds the Lease: its
`holderIdentity` is the pod's `HOSTNAME`, which is the pod name
([`leader-election.ts`](../../control-plane/src/services/leader-election.ts)):

```bash
oc get lease sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" \
  -o jsonpath='{.spec.holderIdentity}{"\n"}'
# then, with the Service forward stopped:
oc port-forward pod/<holderIdentity> 3000:3000 -n "$SARDEENZ_NAMESPACE" &
```

One bad instance only — the worker is reachable and the runner is simply absent — is the instance
delete: `DELETE /api/v1/models/$MODEL/instances/$INSTANCE_ID`, `202 "Instance removal initiated"`,
with the teardown running in the background. The missing-runner step already owns the
reachable-worker case, so reach for this only when that step keeps failing.

### Force delete

`?force=true` is the fallback when the model **still has** live records and a wedged state blocks
the ordinary path. It removes each instance with the `operator-forced` disposition — audited as a
`RUNNER_ORPHANED` cluster event with `data.reason: "record-dropped"` — releases the reservations,
drops the routing entry, deletes the model row and its cascade, and logs
`Model force-deleted without runner teardown`. It does not stop any runner.

Either path writes exactly one audit line
([`deployment-security.md`](deployment-security.md#audit-log)). `action: "deleteModel"` always
carries `params.force`, `false` on the ordinary path and `true` when `?force=true` was used;
`action: "deleteModelInstance"` carries `params: {}`. The delete is leader-gated, so read the
replica that held the Lease rather than one pod the deployment happens to pick:

```bash
POD=$(oc get lease sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" \
  -o jsonpath='{.spec.holderIdentity}')
oc logs "pod/$POD" -n "$SARDEENZ_NAMESPACE" \
  | jq 'select(.audit == true and .action == "deleteModel")'
```

State the residue honestly: a delete does not stop a runner it cannot reach. If that worker comes
back still hosting the process, the control plane no longer claims it — the next check is the
worker's own `GET /runners` (worker agent port `9100`) and, if it is a ghost, the runner's stop
through the worker API.

Stuck shapes that are **not** a stall, and repair themselves:

- An instance left in `STARTING`, `DRAINING` or `STOPPING` past its timeout is transitioned to
  `ERROR` by reconciliation; the timeouts are `SARDEENZ_DEPLOY_TIMEOUT_SECS` (default 900) and
  `SARDEENZ_SLEEP_TIMEOUT_SECS` (default 300), and each recovery counts in
  `sardeenz_control_plane_reconciliation_stuck_models_total`. The exception is an overdue
  `STARTING` whose worker is not in the pool and which no scan this tick proves registered (the scan
  failed or completed without it): its timeout is handed to the vanished-worker reap in § [Stalled
  recovery](#stalled-recovery), which retires it after its own confirmation window instead.
- An ambiguous start — the worker may or may not have launched the runner — is resolved by the
  ambiguous-start recovery step rather than guessed.
- `PENDING`, `DRAINING` and `STOPPING` instances refuse a delete with an invalid-state error until
  they settle, because each has background work in flight that a synchronous teardown cannot
  cancel.
- `ERROR` is the repair edge: `ERROR` → `STOPPED` and `ERROR` → `STARTING` are the only valid
  transitions out of it, which is what every recovery path above writes.

## Instance ledger guard

Symptom: the control plane refuses to prune Postgres instance rows while Redis holds **zero**
instance records. The log line, from the instance-table step, is:

```text
Refusing to prune instance rows: the control plane holds no instance records at all (mass divergence — see #241)
```

It is counted once per tick in
`sardeenz_control_plane_reconciliation_unclaimed_runners_total{action="refused_row_guard"}`, and the
cluster event is `RUNNER_ORPHANED` with `data.reason: "mass-divergence"` carrying plural
`instanceIds` and `modelNames` arrays and no `workerId` (it is cluster-wide), published once per
episode.

This is **the guard working, not a fault.** Rows are preserved precisely so recovery can re-adopt
them; the guard is what stops a flush from looking like "every instance is orphaned" and deleting
the only durable record of runners that still hold VRAM. Correct action: none while it fires. If it
persists after Redis is restored, escalate to § [Redis loss and recovery](#redis-loss-and-recovery)
and § [Stalled recovery](#stalled-recovery).

The same `RUNNER_ORPHANED` event carries the runner-side refusals, so one event type is explained
once. With nothing claimed at all — neither records nor ledger rows — the reaping sweep refuses with
`Refusing to reap unclaimed runners: the control plane holds neither instance records nor ledger
rows (mass divergence — see #241)`, counted in the same counter as `refused_runner_sweep` (one per
worker per tick). Per runner, `data.reason` is `record-dropped` (one record deleted while its
runner's fate was unconfirmed, singular `instanceId`/`runnerId`/`disposition`) or `unclaimed` (one
leaked runner stopped, after two consecutive observations).

## Admin listener and metrics

The control plane listens twice. `SARDEENZ_CONTROL_PLANE_ADMIN_ADDR` (default `0.0.0.0:3001`)
serves `/metrics` plus the `/healthz` and `/readyz` the kubelet probes; the API listener
(port 3000) does not serve `/metrics` at all — a request there returns **404**, which is the
acceptance criterion for the split, not a bug. Binding the admin address to the same port as the API
listener fails at boot. The admin listener carries no auth hook and no API routes; its access
control is the NetworkPolicy rule admitting only the `openshift-user-workload-monitoring` namespace
on `3001` ([`deployment/control-plane/networkpolicy.yaml`](../../deployment/control-plane/networkpolicy.yaml)).

### Reaching the admin listener

The control-plane image is `node:22-slim` plus Apptainer and its `wget` survives into the runtime
layer, so read the metrics from inside the pod — or port-forward, which is node-originated and not
subject to the NetworkPolicy:

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz

oc exec deploy/sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" -- \
  wget -qO- localhost:3001/metrics | head

oc port-forward svc/sardeenz-control-plane 3001:3001 -n "$SARDEENZ_NAMESPACE"
curl -s localhost:3001/metrics
```

The scrape path is
[`deployment/monitoring/servicemonitor-control-plane.yaml`](../../deployment/monitoring/servicemonitor-control-plane.yaml):
`port: admin`, `path: /metrics`, `interval: 15s`, admitted by the NetworkPolicy rule above. Both the
root kustomization and the overlay snippet in
[`deployment/README.md`](../../deployment/README.md) include `monitoring/` — if the control-plane
target is missing from your Prometheus, check the overlay first.

The proxy has the same shape elsewhere: `SARDEENZ_ADMIN_ADDR` (default `0.0.0.0:9099`) serves
`/healthz`, `/readyz`, `/metrics` and `/drain` on its own Service
([`deployment/proxy/admin-service.yaml`](../../deployment/proxy/admin-service.yaml)). The proxy image
**is** distroless, so there is no `wget` in it — port-forward or scrape it.

### Metrics worth reading

| Metric                                                                     | Reads as                                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `sardeenz_control_plane_models_total{state}`                               | **Per instance**, not per logical model (the help text says so since #341)                 |
| `sardeenz_control_plane_workers_total{status}`                             | `ONLINE` / `DEGRADED` / `OFFLINE` workers                                                  |
| `sardeenz_control_plane_device_memory_bytes{worker_id,device_index,state}` | NVML-measured device memory. `requiredMemory` is a placement input, never a reservation    |
| `sardeenz_control_plane_recovery_verdicts_total{verdict}`                  | The recovery verdict mix (§ [Redis loss and recovery](#redis-loss-and-recovery))           |
| `sardeenz_control_plane_recovery_stalled`                                  | `1` while a ledger row is stalled (§ [Stalled recovery](#stalled-recovery))                |
| `sardeenz_control_plane_rebalance_mode{mode}`                              | `1` for the effective rebalancing mode (§ [Automatic rebalancing](#automatic-rebalancing)) |
| `sardeenz_control_plane_rebalance_recommendations_total{signal,outcome}`   | Rebalancing outcomes, including `no_target`                                                |

A worker is `OFFLINE` once its heartbeat is older than
`SARDEENZ_WORKER_HEARTBEAT_TIMEOUT_SECS` (default 30) and `DEGRADED` at half that, so a single late
heartbeat shows up as `DEGRADED` before it becomes `OFFLINE`. Everything else on this page — the
reconciliation counters, the leader gauges, the eviction counters — is exported on the same
listener.

## Proxy saturation and parking rejections

When a request targets a sleeping model the proxy parks it and triggers a wake. The parking budget
and its limits are knobs in
[`proxy/src/config.rs`](../../proxy/src/config.rs):

| Variable                                 | Default      | Bounds                                            |
| ---------------------------------------- | ------------ | ------------------------------------------------- |
| `SARDEENZ_PARKING_TIMEOUT_SECS`          | `120`        | How long one request waits                        |
| `SARDEENZ_PARKING_MAX_PER_MODEL`         | `1000`       | Parked requests per model                         |
| `SARDEENZ_PARKING_MAX_GLOBAL`            | `10000`      | Parked requests per proxy                         |
| `SARDEENZ_PARKING_MAX_BYTES`             | `1073741824` | Parked request bodies, summed (1 GiB)             |
| `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` | `5`          | Keepalive cadence for a parked stream; 0 disables |

The byte row counts only the bodies of requests currently **parked**. It is not
`SARDEENZ_PROXY_MAX_BUFFERED_BYTES` (256 MiB, further down), which counts every in-flight body,
parked or forwarding — a parked body counts against both budgets, and they are additive.

When a limit is hit, or the wake cannot be made to work, the proxy answers `503` with a JSON body
whose `error.type` is one of `parking_timeout`, `parking_limit_reached`, `overloaded`,
`model_unavailable` or `all_endpoints_unhealthy`. The wire `error.type` alone cannot separate the
aggregate byte budget from the forwarding concurrency limits (both answer `overloaded`), so the
proxy also counts every admission rejection on
`sardeenz_proxy_request_rejections_total{reason}`: `reason` is one of those five values plus
`body_budget` (`SARDEENZ_PROXY_MAX_BUFFERED_BYTES`), a fixed set — never a model or endpoint name.
Every rejection is still counted as `status="503"` on `sardeenz_proxy_requests_total`; alert on the
`reason` series — with the parked-stream exception stated below.

A **streaming** request (`"stream": true`) no longer gets that `503` for a wake it has to wait for.
It gets `200 text/event-stream` immediately, then `: sardeenz:waking <model>`, then
`: sardeenz:keepalive` every `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (default 5; `0` disables the
callback and restores the silent park and the `503`). A failure **at or before the point the proxy
accepts the runner's response** — a wake that cannot be triggered, the parking deadline, an up-front
refusal such as a dead endpoint set, or an answer that is not a 2xx `text/event-stream` with an
identity `Content-Encoding` — ends the stream with `: sardeenz:error <code>` and a close. On this
forward the proxy asks for an identity representation (`Accept-Encoding: identity` instead of the
caller's value), so a runner or gateway that negotiates between plain and compressed SSE answers
what the committed stream can carry; one that compresses anyway is refused the same way. Once that
response is accepted its body is passed through unchanged, so a failure or an EOF truncates the
stream **without** a comment — even when it arrives before any `data:` frame — and a close that does
not end with `data: [DONE]` must be treated as a failed turn ([ADR-049](../architecture/adrs/adr-049-parked-stream-callback.md)). So for these requests
`sardeenz_proxy_requests_total{status="200"}` no longer implies a completed completion — the outcome
is `sardeenz_proxy_parked_callback_total{result}` — and
`sardeenz_proxy_request_duration_seconds` has no sample for them. Unlike an admission `503`, a
stream that ends with `: sardeenz:error upstream_error`, `internal_error` or `model_not_found` is
**not** counted on `sardeenz_proxy_request_rejections_total`: those codes are failures, not
admission rejections, and never carried a `reason` series, so an alert on `reason` alone does not
see them — cover them from `sardeenz_proxy_parked_callback_total{result}`.

Where to look:

- `sardeenz_proxy_parked_connections{model}` — how much sits in the queue right now.
- `sardeenz_proxy_parking_duration_seconds` — how long parked requests actually wait.
- `sardeenz_proxy_wake_triggers_total` — wakes sent to the control plane.
- `sardeenz_proxy_wake_herd_fastfail_total{model}` — piggybacked requests failed fast because the
  shared wake trigger failed.
- `sardeenz_proxy_parked_callback_total{result}` — parked streams by outcome (`woke`, or the
  terminal error).
- The rejection's own message names the exact limit, and it is in the response body, not in the
  logs: the `503`'s `error.message` reads
  `parking limit reached for model: parking byte budget exceeded` or
  `parking limit reached for model: global parking limit reached`, and a per-model refusal carries
  the model name in that same slot. The logs carry no reason — only the per-request `response` line
  with `status: 503`, correlated by the span's `request_id`
  (§ [Following a request id](#following-a-request-id)).

The remedy is capacity or limits, not a restart. Raise the relevant `SARDEENZ_PARKING_*` variable in
the overlay and roll the proxy — a proxy restart drops the parked requests, it does not relieve the
pressure that caused them. The other `503` source is the buffered-body budget
(`SARDEENZ_PROXY_MAX_BUFFERED_BYTES`, default 256 MiB), which answers `overloaded`: lower the
concurrency or raise the budget.

A proxy rollout drains rather than cuts: the preStop hook calls `/drain` on the admin port, which
holds for 5 s and answers `200 drained`, then in-flight streams and parked requests continue up to
the derived shutdown deadline (§ [Worker and proxy rollouts](#worker-and-proxy-rollouts)).

## Memory pool pressure

The shared-pool pressure evaluator is **off by default**. Its knobs, all on the control plane
([`deployment/control-plane/deployment.yaml`](../../deployment/control-plane/deployment.yaml)):

| Variable                                        | Default | Meaning                                       |
| ----------------------------------------------- | ------- | --------------------------------------------- |
| `SARDEENZ_POOL_PRESSURE_ENABLED`                | `false` | Master switch                                 |
| `SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT`      | `90`    | Trigger at `usedBytes/totalBytes` ≥ this      |
| `SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT` | `75`    | Pressure must fall to this for a wave to stop |
| `SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS`         | `3`     | Consecutive triggering ticks before a wave    |

The release target must stay below the threshold; boot fails if it is not. When enabled, a device
whose KV-pool `usedBytes/totalBytes` stays at or above the threshold for the debounce count fires an
eviction wave. Stale worker reports never trigger — absent or stale pool telemetry is treated as
absent, never as zero.

`usedBytes` and `totalBytes` are physical memory. Every model has its own kvcached pool; the worker
adds up the pools on a GPU and bounds the result by the GPU's memory, so `totalBytes` is the KV
memory the pools hold plus what they can still grow into (free GPU memory less kvcached's 5%
reserve). The ratio reaches 100% when kvcached can map no further page — which also happens when
the GPU fills up for any other reason, even with little KV cache in use. The dashboard's GPU card
shows the same figures as _used · preallocated · room to grow_
([ADR-047](../architecture/adrs/adr-047-per-runner-kvcached-pools-physical-device-figures.md)).

Evidence: `sardeenz_control_plane_evictions_total{reason}`,
`sardeenz_control_plane_eviction_duration_seconds`, and the `EVICTION_TRIGGERED` cluster event. The
ratio itself is not a metric. It is worker telemetry, and the value the evaluator acted on is
readable two ways today:

- `GET /api/v1/cluster/memory` returns each device's pool block verbatim as
  `workers[].devices[].kvCache` with `usedBytes` and `totalBytes`
  ([`control-plane/src/routes/cluster.ts`](../../control-plane/src/routes/cluster.ts)); the block is
  absent when the device reports no pool, so absent means absent, not zero.
  `.workers[] | {workerId, devices: [.devices[] | {deviceIndex, kvCache}]}` reduces the response to
  the ratio inputs.
- The control-plane log line
  `Shared-pool pressure threshold sustained — evicting co-location group victims` carries the wave's
  `workerId`, `deviceIndex`, `usedBytes`, `totalBytes`, `thresholdPercent`, `releaseTargetPercent`
  and the victims it selected.

`sardeenz_control_plane_device_memory_bytes` is **not** that ratio: it exports NVML device memory,
the physical device's total/used/available. The two are related — the pool's `totalBytes` is
bounded by the device's free memory — but not the same: a device can sit at 60% on NVML with a
pool that is nearly full, because most of what is left is inside kvcached's reserve or the pools
have reached their own limits. Waves are capped by
`SARDEENZ_EVICTION_MAX_PER_CYCLE` (default 3) per tick.

Two distinctions that trip people up. Device memory is **NVML-measured** — that is the truth —
while a model's `requiredMemory` is an input to placement, never a reserved figure. And
`SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT` (default 50) governs how far elastic co-location may
oversubscribe a device's KV pool; it does not affect eviction.

Automatic rebalancing (next section) is a separate, opt-in feature that runs **before** this
evaluator in the same leader tick and moves a model instead of stopping one. While both are
enabled, its pool threshold must be below this one, so a move gets the first chance; this evaluator
is unchanged and stays opt-in.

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
closes when the ratio falls to or below the release target, when the device's telemetry is lost (a stale
or non-NVML report, or the figure disappears) or when it is no longer shared (fewer than two tenants).
A stale report therefore also ends a dismissal and re-arms the once-per-episode no-target warning and
alert for the next episode. When both signals trigger, device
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

| Mode            | What happens                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | Nothing is tracked, recommended or moved. Switching to `off` expires open proposals and closes every episode in one write; a dismissal keeps its `DISMISSED` status and its suppression ends with the episode; nothing is written while it stays `off`. |
| `advisory`      | Each episode gets one recommendation (`PROPOSED`). An administrator applies it — the ordinary move path, which re-validates everything — or dismisses it, which suppresses new proposals for that device until its episode closes.                      |
| `automatic`     | The same recommendation is created and started at once and settles `APPLIED` or `FAILED`. A proposal left standing from advisory mode is started on the next tick.                                                                                      |

The mode is a runtime setting stored in Postgres and read by every replica on every tick.
`SARDEENZ_REBALANCE_DEFAULT_MODE` (shipped `off`) applies only while no mode has been stored. Start in
`advisory`: the recommendation history shows what `automatic` would have done before you trust it.

Change it on the Rebalancing page (the `admin` role; switching to Automatic asks for confirmation) or
through the API. `PUT /api/v1/rebalancing/mode` is not leader-gated — any replica stores it, and the
leader obeys it on its next tick. With `CP`, the CA file and the port-forward from
[The remedy](#the-remedy):

```bash
curl -sS -X PUT "$CP/api/v1/rebalancing/mode" \
  --cacert /tmp/sardeenz-service-ca.crt \
  --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
  -H "Authorization: Bearer $SARDEENZ_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"mode":"advisory"}'
# -> 200 {"mode":"advisory","source":"stored","updatedAt":"…","updatedBy":"service"}
```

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

| Variable                                           | Default | Bounds                         | Meaning                                                                      |
| -------------------------------------------------- | ------- | ------------------------------ | ---------------------------------------------------------------------------- |
| `SARDEENZ_REBALANCE_DEFAULT_MODE`                  | `off`   | `off`, `advisory`, `automatic` | Mode while none is stored                                                    |
| `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`      | `80`    | 1–100                          | Device-memory move threshold                                                 |
| `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT` | `70`    | 1–100, below the threshold     | Device-memory episode closes at or below this                                |
| `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`        | `80`    | 1–100                          | kvcached-pool move threshold                                                 |
| `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT`   | `70`    | 1–100, below the threshold     | Pool episode closes at or below this                                         |
| `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`                | `3`     | 1–60                           | Consecutive pressured leader ticks before an episode opens                   |
| `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`               | `300`   | 0–86400                        | Minimum time ACTIVE before an instance may be moved                          |
| `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`           | `900`   | 0–86400, `0` disables          | After an `APPLIED` move, the model is not a candidate                        |
| `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`         | `1800`  | 0–86400, `0` disables          | After a `FAILED` move, that model/target-device pair is skipped              |
| `SARDEENZ_REBALANCE_BREAKER_THRESHOLD`             | `3`     | 1–100                          | Consecutive failed automatic moves that open the breaker                     |
| `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS`           | `1800`  | 1–86400                        | Breaker stays open this long after the last failure                          |
| `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`     | `false` | boolean                        | **Dev only** — lets simulated or unknown figures trigger; never in a cluster |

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
the largest one that can be placed moves and the device is re-evaluated afterwards; the same fallback
applies when sufficient candidates exist but none of them can be placed. A model with no
`requiredMemory` is never a candidate. On a `kv-pool`
episode only models of an elastic-sharing runner type are candidates, least recently used first.
Pinned models are candidates: pinning forbids eviction, and a move keeps the model serving.

The target comes from the same placement pipeline as a deploy (health, runner type, hardware,
capacity) by plain byte-fit — never elastic co-location headroom. A target device must not be one of
the source's devices, must report fresh measured telemetry, must not be in an episode itself, and its
committed use after the move (`totalBytes − availableBytes`, i.e. measured use plus in-flight holds,
plus the candidate's footprint) must stay at or below the memory release target
(`SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT`), also on a `kv-pool` episode — the projection is
a device-memory figure, never the pool ratio. Devices are tried
emptiest first; a tensor-parallel model needs that many eligible devices on one worker, and workers
are ranked by their combined free bytes. Weights impose no constraint: every worker mounts the same
weights claim.

### One move at a time, cooldowns and the breaker

- **One automatic move at a time.** The tick starts nothing while a recommendation is `APPLYING` or
  any move operation exists, manual moves included; while that pause is in effect `GET` shows no reason for it. An administrator can still apply a
  recommendation while an automatic move runs; the move path refuses a second move of the same model.
- **Cooldowns.** After a recommended move of a model reaches `APPLIED`, that model is not a candidate
  for `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`. After one `FAILED`, only that model/target-device pair
  is skipped for `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`. A failed move is cleaned up by the move
  transaction with its source still serving.
- **The breaker.** `SARDEENZ_REBALANCE_BREAKER_THRESHOLD` consecutive failed automatic moves (actor
  `system:rebalancer`; moves an administrator applied do not count) open it: no automatic move starts
  until `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS` after the last failure. Proposals are still recorded
  and can be applied by hand. Opening and closing raise a notification ("Automatic rebalancing
  paused" / "resumed"; not sent in mode `off`, nor on the first tick after a leader change, nor by a
  frozen tick — § [When Postgres is unreachable](#when-postgres-is-unreachable): the first non-frozen
  tick announces a transition the leader had evaluated before the freeze and that still holds, and a
  leader that never evaluated the previous state announces nothing), a `REBALANCE_STATE_CHANGED`
  event (`reason: breaker-changed`) and set `sardeenz_control_plane_rebalance_breaker_open`;
  `SardeenzControlPlaneRebalanceBreakerOpen` alerts on it in `automatic` mode. Read the
  `failureReason` of the `FAILED` records before the window ends.

Cooldowns and the breaker are derived from the stored records, so a newly elected leader computes the
same ones.

### No target

`remedy: no-target` on a pressured device means no candidate on it could be placed anywhere. Once per
episode the control plane raises a warning notification ("GPU under memory pressure — no model could
be relocated"), a `REBALANCE_STATE_CHANGED` event (`reason: no-target`) and increments
`sardeenz_control_plane_rebalance_recommendations_total{outcome="no_target"}`, which
`SardeenzControlPlaneRebalanceNoTarget` alerts on. The guarantee for both the no-target warning and
the advisory proposal notice is **at most once per leadership epoch of the episode** (§ [Known
behaviour: duplicate notice per epoch](#known-behaviour-duplicate-notice-per-epoch)). Nothing is
stopped. The balancer keeps evaluating
every tick and proposes as soon as a target exists. What you can do: free or add capacity on another
GPU (room below its release target); make a candidate eligible (`allowAutoMove`, or wait out the
minimum active age or a cooldown); move or stop a model by hand; or wait for usage to fall to the
release target, which closes the episode.

The counter increments only once per episode, so the alert resolves about 30 minutes after that
increment even while the device is still pressured with no target. A resolved alert is not relief:
check `GET /api/v1/rebalancing` for `remedy: no-target`.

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
  effect; reports `off` while the settings store is unreachable, when rebalancing is frozen), `…_rebalance_pressured_devices` (leader; `0`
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

  ```bash
  for p in $(oc get pods -l app.kubernetes.io/name=sardeenz-control-plane -o name); do
    oc logs "$p" -n "$SARDEENZ_NAMESPACE" \
      | jq -c 'select(.audit == true and .actor == "system:rebalancer")'; done
  ```

- **`GET /api/v1/rebalancing`** (any replica): the settings, policy, thresholds, breaker, every
  pressured device (`remedy`: `pending`, `recommended`, `moving`, `dismissed`, `no-target`) and the
  recommendations — every non-terminal one plus the 50 newest terminal ones, newest first:

  ```bash
  curl -sS "$CP/api/v1/rebalancing" \
    --cacert /tmp/sardeenz-service-ca.crt \
    --resolve "sardeenz-control-plane.${SARDEENZ_NAMESPACE}.svc:3000:127.0.0.1" \
    -H "Authorization: Bearer $SARDEENZ_API_TOKEN" \
    | jq '{mode: .settings.mode, breaker, pressured: .pressuredDevices,
           recent: [.recommendations[:5][] | {status, modelName, target, initiatedBy, dismissedBy, failureReason}]}'
  ```

  Apply and dismiss (`POST /api/v1/rebalancing/recommendations/<id>/apply` → `202`, `…/dismiss` →
  `200`) are leader-gated: a forward that lands on the follower answers `503 NOT_LEADER` — address the
  leader pod as in [The remedy](#the-remedy).

### When Postgres is unreachable

The mode cannot be read, so the balancer is **frozen**: it proposes, starts and expires nothing, and
keeps its episodes, proposals, dismissals and debounce counts; moves already running still settle.
`GET` and `PUT` on the rebalancing routes answer `503 DATABASE_ERROR` and the mode gauge reads `off`.
The store's own failure is logged once at onset (`Settings store unreachable`) and once at recovery
(`Settings store reachable again`) per read path — the API and the tick are tracked separately, so an
outage touched through both reports one pair for each, by design — while each affected tick still logs
exactly one `Reconciliation step failed` (`step: refreshRebalanceMode`) and increments
`SardeenzControlPlaneReconciliationErrors`. When Postgres is back the next tick resumes with the
stored mode. Side effects of the freeze: both the breaker gauge and the pressured-devices gauge keep
their last evaluated value, a breaker whose state changes during the freeze is not announced while
frozen, a device that was one tick short of the debounce can open its episode on its first pressured
tick afterwards, and an administrator can still apply a standing proposal (the move path re-validates
it). A transition is announced on the first non-frozen tick only if the leader had evaluated the
previous state before the freeze and the transition still holds; a leader that never evaluated it —
frozen from boot, or promoted during the freeze — announces nothing. A leadership change during the
freeze also resets both gauges to `0`, and the first non-frozen tick re-evaluates them.

### Known behaviour: duplicate notice per epoch {#known-behaviour-duplicate-notice-per-epoch}

A lease flap can repeat an effects-based notice once per leadership epoch for the same episode
(#468, follow-up to [#429](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/429)): the
no-target warning and the advisory proposal notice are derived from the in-memory episode and
published together with the ledger mutation that carries `noTargetNotified` or the new `PROPOSED`
record. When a leadership check fails inside that mutation the local draft is deliberately discarded
rather than publishing stale state, and if the previous leader's tick sampled leadership before the
failure while the next tick reacquires it before sampling, the same notice is raised again for the
same episode. At most **one additional notice per lease flap per episode**; no state is corrupted and
no move is duplicated — the refusal-notice path is epoch-fenced (rounds 12–14). The deliberate
trade is that stale dirty state is worse than a duplicate notice; a durable per-episode outbox would
close the gap and is kept out of scope here.

### Known behaviours

- A refused automatic start (for example the target no longer fits) is retried after an exponentially
  growing delay — 30 s doubling to a 15 min cap, so at most 8 attempts in the first hour at the
  shipped 30 s tick. Each attempt logs one `system:rebalancer` audit line with the refusal and one
  `Automatic move refused; backing off` line carrying `attempts` and `retryAfterMs`. The
  administrator gets one `Automatic move refused` warning per episode, not per attempt: it is raised
  only for a backoff that reached the shared ledger (a route's own rejection never consumes it), a
  successful start that supersedes an unannounced notice re-arms the episode's one notice, and a
  closed episode drops a notice that was never announced.
- In `advisory`, when the best decision for a device changes between ticks (the emptiest target
  changes, or a candidate becomes busy or enters a cooldown), the standing proposal expires and a new
  one is proposed, each with its own notification.
- In `automatic` while starts are paused (breaker open, or another move running), a new record raises
  the "Rebalancing recommendation" notification and later "Automatic move started".
- A dismissed record stays `DISMISSED` when its episode closes or the mode goes `off`: it is counted
  once as `dismissed` and never as `expired`, and its suppression ends exactly when the episode
  closes, so a fresh episode on the same device can propose again.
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

## Routing map health

The proxy rebuilds its routing table from Redis (`{prefix}:routing-map`). An entry it cannot parse
is carried forward as that model's last-known-good route and counted in
`sardeenz_proxy_routing_parse_errors_total{model}` — logged as
`failed to parse routing entry, carrying forward previous entry` (or `dropping from routing map` when
there is no previous entry). A parse failure is scoped to one model; it is never a crash.

A protocol disagreement between two writers is counted on the control-plane side:
`sardeenz_control_plane_routing_protocol_conflicts_total{kind}` with `kind` one of
`entry-vs-caller` or `instance-vs-instance`. It means one writer tried to tag a model with a
different protocol family than the entry, or than another instance, already carries; the entry keeps
its persisted tag.

Two gauges cover the proxy's own connection to that map: `sardeenz_proxy_redis_connected` (`1`
while the sync loop is attached, `0` once the task has exited — the process keeps serving the
last-known-good map across a Redis outage, and `/readyz` reports whether it has any usable map at
all) and `sardeenz_proxy_routing_map_sync_age_seconds` (seconds since the last successful refresh,
bounded by the 60 s resync on an idle cluster). The age is published by the same loop it measures,
so a loop blocked inside a refresh freezes it instead of growing it; that case is caught as
`redis_connected` dropping to 0 when the task gives up, not as a rising age. The parse-error
counter is the other routing signal.

A tripped circuit breaker is only re-probed when a request selects its endpoint. An endpoint that
stops receiving traffic therefore keeps `sardeenz_proxy_circuit_breaker_state` at `1` (Open) long
after its failures stopped; send one request at the model that owns the endpoint — or restart the
proxy — to force the `HalfOpen` probe.

**Never edit `{prefix}:routing-map` keys by hand.** A hand-written entry loses the protocol tag and
breaks `/oip`, because the proxy resolves a model by protocol family. The repair path is a model
sleep/wake or a re-deploy: both recompute the model's routing entry from its instances through the
same code path, so the entry is rebuilt rather than patched.

A failed catalog import is not a routing problem and stays documented on its own page: see
[`runner-catalog.md`](runner-catalog.md). The event is `CATALOG_IMPORT_FAILED`, and the republish
procedure for a bad runner image is
[there too](runner-catalog.md#republishing-a-runner-and-recording-its-shim-source).

## Runner logs

Everything a runner prints, from its first startup line until it stops, is written to the **worker
pod's log**, one line per runner output line, prefixed with the runner id, the model name and the
stream:

```text
[runner 3f9c2a1e-… llama-3-8b stderr] torch.OutOfMemoryError: CUDA out of memory. Tried to allocate …
```

Several runners share one worker, so filter on the model name or the runner id:

```bash
oc logs deploy/sardeenz-worker -n "$SARDEENZ_NAMESPACE" | grep '^\[runner [^ ]* llama-3-8b '
# Errors only, live:
oc logs -f deploy/sardeenz-worker -n "$SARDEENZ_NAMESPACE" | grep '^\[runner .* stderr\]'
```

This is where to look for engine errors at runtime: vLLM request failures, tracebacks, CUDA or
kvcached out-of-memory messages, an engine that died. Cluster log collection picks these lines up
with the rest of the pod log. The dashboard's "View starting logs" still shows only the startup
output and stops once the model is serving.

The access-log lines of the control-plane polls (`/health`, `/progress` and the other runner control
endpoints) and of the shim's `/metrics` scrapes are left out. Per-request access lines, such as
`POST /v1/chat/completions`, are kept, and can be chatty under load. Set
`SARDEENZ_RUNNER_LOGS_TO_STDOUT=false` on the worker to turn the mirror off (default `true`), for
example through the chart's `worker.env` map; runner output after startup is then visible only in
the dashboard's live view below.

### Live runner output in the dashboard

On a model's detail page, each instance whose runner is up (`ACTIVE`, `SLEEPING` or `DRAINING`)
offers **Live logs** next to "View starting logs". It opens a live tail of that runner's output
after startup: the worker first replays the most recent lines it holds, then follows new lines as
the engine prints them. The view ends with "Runner stopped" when the runner stops.

- **Nothing is streamed unless the view is open.** Opening it starts one stream from the worker
  through the control plane and the dashboard to the browser; closing it ends the whole chain. No
  log traffic reaches the control plane or the dashboard otherwise.
- **The worker keeps a bounded history per runner**: the last 1000 lines
  (`SARDEENZ_RUNNER_RUNTIME_LOG_LINES`, `0` keeps none so the view shows only new lines), each cut
  at 16 KiB, dropped when the runner stops. It is kept whatever `SARDEENZ_RUNNER_LOGS_TO_STDOUT`
  says, and filtered the same way as the pod log.
- **It is not a log store.** Nothing is persisted; after a worker restart or once the runner has
  stopped, the pod log (and your cluster log collection) is the record.
- **Admin roles only.** Depending on the engine's log level, runtime output can contain request
  content such as prompt fragments or file paths, so the view, like the startup logs, needs the
  `admin` or `admin-readonly` role on the dashboard. Treat access to it like access to the requests
  themselves.

The stream reuses the existing dashboard → control plane → worker connections, so it needs no
NetworkPolicy change.

## Following a request id

Every Sardeenz request carries one `x-request-id` from the client to the runner, echoed on every
response including errors. The header contract, the per-hop carrier and the exact log field of each
component are in [`request-ids.md`](request-ids.md); this section is the operational short form.

Get the id from the response header (`curl -sS -D-`) or from the browser's network tab, then run one
query per component:

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz
ID=<request-id>

# Control plane (two replicas — read both): the mutation's audit line and the request's ordinary
# lines. `oc logs` on a Deployment picks one pod per call, so iterate the pods.
for p in $(oc get pods -l app.kubernetes.io/name=sardeenz-control-plane -o name); do
  oc logs "$p" -n "$SARDEENZ_NAMESPACE" | jq -c --arg id "$ID" 'select(.requestId == $id)'; done

# Proxy (two replicas — the selector covers both and --prefix names the pod on each line).
oc logs -l app.kubernetes.io/name=sardeenz-proxy -n "$SARDEENZ_NAMESPACE" --prefix | grep "$ID"

# Worker agent (one replica).
oc logs deploy/sardeenz-worker -n "$SARDEENZ_NAMESPACE" | grep "requestId=$ID"
```

The field names differ per component and are fixed: proxy `request_id`, control plane `requestId`,
worker agent `requestId=` inside its `[worker] …` line, runner shims `request_id=` inside their
message text. The runner shims' own logs carry the same id when the control plane called them; they
appear in the worker pod log as `[runner …]` lines ([Runner logs](#runner-logs)).

For a wake triggered by a herd, exactly one `wake correlation` line is emitted per episode on the
proxy: `request_id` is the first parked request's id, `piggyback_requests` (at most 8) and
`piggyback_total` bound the herd, and `outcome` says how it ended. Read that line when several
client ids point at one wake.

If a hop's logs do not carry the id, open an issue against that hop. Do not infer the correlation
from timestamps — the id exists exactly so it does not have to be guessed.
