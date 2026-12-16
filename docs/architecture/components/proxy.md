# Routing Proxy

The routing proxy is the Sardeenz component that sits on the critical path of every inference request. It is a stateless Rust (axum/tokio) service that resolves model names to runner endpoints, handles connection parking when models are sleeping, and forwards traffic to the appropriate runner.

For the overall system context, see the [architecture overview](../overview.md). For the proxy ↔ control plane data contract, see [`packages/contracts/specs/proxy-control-plane.yaml`](../../../packages/contracts/specs/proxy-control-plane.yaml).

For the Rust choice rationale, see [ADR-003](../adrs/adr-003-rust-proxy.md).

## Scope

The proxy owns the **inference request path** — from client connection to runner response. It does not:

- **Make orchestration decisions.** The control plane decides where models run, when to sleep them, and how to allocate device memory. The proxy reads the output of those decisions (the routing map) and acts on them.
- **Health-check runners directly.** The control plane owns runner health. The proxy applies its own per-endpoint circuit breaker as a last-resort backstop, but does not poll runners.
- **Persist state.** The proxy is fully stateless across replicas. Routing state lives in Redis. Circuit breaker and parking state are per-replica and ephemeral.
- **Serve admin traffic.** Admin routes (`/healthz`, `/readyz`, `/metrics`, `/drain`) are on a separate port and not part of the inference path.

## Overview

The proxy exposes six inference endpoints on its primary port (default `0.0.0.0:8080`), split
across two **protocol-family path prefixes** — `/openai` for the OpenAI-compatible surface and
`/oip` for the KServe V2 Open Inference Protocol surface (see [ADR-021](../adrs/adr-021-protocol-family-path-prefixes.md)):

| Endpoint                       | Method | Purpose                                         |
| ------------------------------ | ------ | ----------------------------------------------- |
| `/openai/v1/chat/completions`  | `POST` | OpenAI chat inference (forwarded)               |
| `/openai/v1/completions`       | `POST` | OpenAI text completion (forwarded)              |
| `/openai/v1/models`            | `GET`  | List `openai`-protocol models                   |
| `/oip/v2/models/{model}/infer` | `POST` | KServe V2 (OIP) inference (forwarded)           |
| `/oip/v2/models/{model}/ready` | `GET`  | KServe V2 readiness (503 for sleeping, no wake) |
| `/oip/v2/models`               | `GET`  | List `oip`-protocol models                      |

The prefix names the **protocol family, never the engine** — it is stripped before forwarding, so
runners always receive canonical `/v1/*` or `/v2/*` paths. Both prefixes are always mounted; a
protocol family with no deployed models simply lists nothing.

A request under the wrong family's prefix is not a routing question: if the entry's `protocol`
tag is the other family, the proxy answers its own JSON `404` with `type: "model_not_found"` and
message `model not found under this protocol family: <model>`, before parking, waking or
forwarding — the same holds for the `/oip/v2/models/{model}/ready` probe. Nothing reaches an
engine, and a sleeping model is not woken.

### Protocol families

Each routing entry carries a required `protocol` tag (`openai` or `oip`, [ADR-021](../adrs/adr-021-protocol-family-path-prefixes.md))
written by the control plane. The proxy compiles in both protocol adapters and always mounts every
prefix; which models appear under which prefix is driven entirely by this per-entry tag — importing
and deploying a runner lights up its surface live, with no proxy restart or config edit. At startup
and on every Redis reconnect, the proxy also publishes its supported protocol set to the
`{prefix}:proxy:protocols` Redis key, which the control plane's catalog import path checks as a
forward-compat guard (importing a runner whose `protocol` the running proxy does not advertise
fails fast at import time rather than at request time).

A separate admin server on `0.0.0.0:9099` exposes `/healthz`, `/readyz`, and `/metrics`. The admin port is never exposed outside the cluster.

The proxy is designed to run as multiple stateless replicas behind a load balancer. Replicas share no in-process state — all coordination happens through the Redis routing map.

## Request Flow

### Hot Path Summary

Every inference request follows the same steps:

When the optional static inference API key is configured (`SARDEENZ_PROXY_INFERENCE_API_KEY`, see
[Optional inference API key](#optional-inference-api-key)), an authentication middleware first
rejects a request without a valid `Authorization: Bearer <key>` with `401` — before step 1, so no
body is buffered, nothing parks and no wake fires.

1. Read the raw request body (buffered, max 32 MiB by default — `SARDEENZ_PROXY_MAX_BODY_BYTES`; larger bodies get a JSON `413 request_too_large`). The aggregate of concurrently buffered bodies is capped by `SARDEENZ_PROXY_MAX_BUFFERED_BYTES` (256 MiB default, per process — each replica enforces its own budget); a request that would cross it gets a JSON `503 overloaded`, counted per data frame so framing cannot bypass it
2. Extract the `model` field — from the JSON body for `/openai/*` requests, from the `{model}` URL
   path segment for `/oip/*` requests. Resolution then compares the entry's `protocol` tag with the
   prefix's family and rejects a mismatch with `404 model_not_found` before any parking, wake or
   forward, so a wrong-prefix request never reaches an engine; the rest of the path
   (park/wake/forward/circuit-break) stays protocol-agnostic.
3. Resolve the model's current state from the in-memory routing cache
4. If sleeping, park the connection and fire a wake trigger; if starting (wake already in progress), park without triggering
5. Filter endpoints through the circuit breaker
6. Pick an endpoint via weighted round-robin
7. Forward the request and stream the response back
8. Record success or failure on the circuit breaker

### Scenario 1: Active Model

```mermaid
sequenceDiagram
    participant Client
    participant Proxy
    participant Cache as Routing Cache<br/>(in-memory)
    participant Runner

    Client->>Proxy: POST /openai/v1/chat/completions<br/>{"model": "llama-3", ...}
    Proxy->>Proxy: Extract model name from body
    Proxy->>Cache: resolve("llama-3")
    Cache-->>Proxy: Resolution::Active(entry)<br/>endpoints: [{host, port, weight, healthy}]

    Proxy->>Proxy: Filter endpoints through circuit breaker
    Proxy->>Proxy: Weighted round-robin pick

    Proxy->>Runner: POST /v1/chat/completions<br/>(forwarded, host header stripped)<br/>(prefix stripped)
    Runner-->>Proxy: 200 OK (streaming body)
    Proxy->>Proxy: record_success(endpoint)
    Proxy-->>Client: 200 OK (streaming body)
```

The routing cache is always local (in-memory). There is no Redis call on the hot path once the cache is populated.

### Scenario 2: Sleeping Model

```mermaid
sequenceDiagram
    participant Client
    participant Proxy
    participant Cache as Routing Cache<br/>(in-memory)
    participant CP as Control Plane
    participant Redis
    participant Runner

    Client->>Proxy: POST /openai/v1/chat/completions<br/>{"model": "llama-3", ...}
    Proxy->>Cache: resolve("llama-3")
    Cache-->>Proxy: Resolution::Sleeping(entry)

    Note over Proxy: check_limits() — verify per-model<br/>and global parking caps
    Proxy->>Proxy: increment parked count

    alt First request for this model
        Proxy->>Proxy: pending_wakes.insert("llama-3")
        Proxy->>CP: POST /api/v1/wake<br/>{"modelName": "llama-3"}
        CP-->>Proxy: 202 Accepted
    else Subsequent requests (thundering herd)
        Note over Proxy: pending_wakes already has "llama-3"<br/>— skip wake trigger, park silently
    end

    Note over Proxy: on trigger failure: remove entry + send_replace(Failed)<br/>→ every parked request returns 503 immediately (#245)

    loop Until Active or timeout (120s default)
        Proxy->>Proxy: watch::Receiver::changed()
        Note over Redis,Cache: Control plane updates<br/>routing map → Redis pub/sub<br/>→ cache.replace() → notify.send(())
        Proxy->>Cache: get("llama-3")
        Cache-->>Proxy: entry.state == Active
    end

    Proxy->>Proxy: pending_wakes.remove("llama-3")
    Proxy->>Proxy: decrement parked count
    Proxy->>Cache: get("llama-3") — fresh entry
    Cache-->>Proxy: endpoints: [{host, port, ...}]

    Proxy->>Proxy: Filter + round-robin pick
    Proxy->>Runner: POST /v1/chat/completions<br/>(prefix stripped)
    Runner-->>Proxy: Response
    Proxy-->>Client: Response
```

The client connection is held open throughout; the proxy never disconnects the client during
parking. A **streaming** request also gets a committed `200 text/event-stream` and speaks while it
waits — `: sardeenz:waking <model>`, then `: sardeenz:keepalive` every
`SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` (5 s) — see
[Parked streaming callbacks](#parked-streaming-callbacks) and
[ADR-049](../adrs/adr-049-parked-stream-callback.md). A non-streaming request stays silent and
answers its ordinary `503`.

### Scenario 3: Multiple Replicas (Weighted Round-Robin)

```mermaid
sequenceDiagram
    participant Client
    participant Proxy
    participant Cache as Routing Cache
    participant R1 as Runner A<br/>(weight 3)
    participant R2 as Runner B<br/>(weight 1)

    Client->>Proxy: POST /openai/v1/chat/completions
    Proxy->>Cache: resolve("llama-3")
    Cache-->>Proxy: Resolution::Active<br/>endpoints: [A(w=3), B(w=1)]

    Proxy->>Proxy: Filter through circuit breaker<br/>Both endpoints: Closed → both pass

    Note over Proxy: Cumulative weight bands: A=[0,3), B=[3,4)<br/>counter.fetch_add(1) % 4 selects a band

    Proxy->>Proxy: counter = 5 → 5 % 4 = 1 → falls in [0,3) → pick A
    Proxy->>R1: Forward request
    R1-->>Proxy: Response
    Proxy->>Proxy: record_success("A:8000")
    Proxy-->>Client: Response

    Note over Client,Proxy: Next request: counter = 6 → 6 % 4 = 2 → falls in [0,3) → pick A
    Note over Client,Proxy: Next request: counter = 7 → 7 % 4 = 3 → falls in [3,4) → pick B
    Note over Client,Proxy: Next request: counter = 8 → 8 % 4 = 0 → falls in [0,3) → pick A
```

The `WeightedRoundRobin` balancer computes cumulative weight bands over the endpoint list (e.g. weights `[3, 1]` produce bands `A=[0,3)`, `B=[3,4)`) and uses a global atomic counter modulo the total weight to select a band via an O(n) scan — no expanded endpoint list is allocated. Weight 0 effectively removes an endpoint from rotation — used for graceful drain.

## Measured overhead

The Phase 1 acceptance criterion is "< 1 ms p99 overhead, excluding network transit" for an active model ([phase plan](../../project/phase1.md#definition-of-done)). The benchmark behind the tick is [`proxy/tests/integration/bench_forwarding_overhead.rs`](../../../proxy/tests/integration/bench_forwarding_overhead.rs), an `#[ignore]`d release-mode integration test driven by [`scripts/bench-proxy-overhead.sh`](../../../scripts/bench-proxy-overhead.sh). It sends identical bodies through two arms on loopback — client → `MockRunner` directly and client → proxy → `MockRunner` — one request at a time, 2,000 recorded requests after 200 discarded warmups per arm, five rounds, alternating arm order. The figure reported is the median of the per-round p99 differences, with the range across rounds.

The proxy arm is one socket round trip longer, so the delta includes an extra loopback hop: it counts the loopback "network transit" the criterion excludes and is therefore an upper bound on the proxy's own processing cost. It is sequential — not a load or throughput test.

Measured 2026-11-30 on the shared container host — Intel Core Ultra 7 265H, 16 CPUs (one thread per core), Linux 7.3.6, rustc 1.100.0, release build, commit `3a44e6d`, CPU lock held:

| Surface                             | Direct p50 / p99 | Proxy p50 / p99 | Added p50 (median) | Added p99, median [range]  |
| ----------------------------------- | ---------------- | --------------- | ------------------ | -------------------------- |
| `POST /openai/v1/chat/completions`  | 28.8 / 269.7 µs  | 94.6 / 622.2 µs | 66.2 µs            | **354.3 µs** [297.3–439.7] |
| `POST /oip/v2/models/{model}/infer` | 26.3 / 264.4 µs  | 88.6 / 610.5 µs | 62.0 µs            | **356.9 µs** [250.1–497.4] |

Both surfaces sit well under the 1 ms bar. The direct arm's p99 varies between rounds (101–337 µs in this run) because a ~30 µs request is dominated by scheduler wakeups on a shared CPU; that is why the delta is a five-round median. Reproduce with:

```bash
scripts/bench-proxy-overhead.sh    # takes the CPU lock, records lscpu/date/sha, writes logs/
# or the raw command:
(cd proxy && cargo test --release --test integration bench_proxy_forwarding_overhead \
  -- --ignored --nocapture)
```

## Connection Parking Protocol

When the resolver returns `Resolution::Sleeping`, the request enters the parking subsystem. The `ParkingManager` holds the Tokio task at an `await` point, preserving the client connection without consuming a thread.

### Thundering Herd Prevention

The `pending_wakes` map (type `Arc<Mutex<HashMap<String, watch::Sender<WakeState>>>>`) serializes wake triggers and carries the trigger outcome to the whole herd:

```
park("llama-3", fire_wake: true):
  1. lock pending_wakes
  2. entry absent (and fire_wake):
       insert "llama-3" → watch::Sender(InFlight)
       subscribe() to it, drop lock
       call wake_client.trigger_wake("llama-3")  ← only this task fires the trigger
       on success: send(Triggered); on failure: remove the entry, send(Failed)
  3. entry present:
       subscribe() to that entry's sender, drop lock   ← piggyback, skip the trigger
  4. subscribe to routing_cache watch channel
  5. loop: wait for cache change, wake failure, or timeout
```

All parked tasks for the same model share the same `watch::Receiver` subscription — they all wake up when the routing cache is updated, check whether the model is now `ACTIVE`, and proceed if so.

If the wake trigger call fails, the first parker removes the `pending_wakes` entry (so the next arrival retries) **and** publishes `WakeState::Failed` on it; every piggybacked parker holding that entry's receiver returns `503 model_unavailable` ("wake trigger failed for <model>") immediately instead of waiting out the parking deadline, and increments `sardeenz_proxy_wake_herd_fastfail_total{model}`. Once the entry is removed no new request can join that wake, so the failure signal is never missed by a subscriber that already observed `InFlight`.

The wake trigger itself retries a leaderless or dying control plane (ADR-037, #329): `503 NOT_LEADER`, transport failures and 502/504 are retried on a **fresh connection** (`pool_max_idle_per_host(0)`, so an attempt can never reuse a socket the Service balanced to a dead leader) with the schedule 0/2/5/10/20 s, each attempt capped at 5 s and the whole loop clamped to the caller's parking budget. The herd stays parked across the attempts — the `Failed` fan-out fires only after the last attempt fails. The dashboard BFF's control-plane client mirrors the same schedule in TypeScript for its mutations.

### `Starting` State

When the resolver returns `Resolution::Starting`, the model's wake is already in progress (the control plane has set state to `STARTING` in the routing map). The proxy calls `park(..., fire_wake: false)`. No wake trigger is sent — the task simply parks and waits for `ACTIVE`.

### State Transitions During Parking

The parking loop checks for the following terminal conditions on every wake from `receiver.changed()`:

| State in cache      | Action                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACTIVE`            | Remove from `pending_wakes`, return `Ok(())`, proceed to forward                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ERROR`             | Remove from `pending_wakes`, return `Err(ModelUnavailable)` → 503                                                                                                                                                                                                                                                                                                                                                                                                               |
| Entry removed       | Remove from `pending_wakes`, return `Err(ModelNotFound)` → 404                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Wake trigger failed | The failing first parker has already removed the entry and published `Failed`: every parked request returns `Err(ModelUnavailable)` → 503 ("wake trigger failed for <model>" for piggybacked requests; the first parker keeps "wake trigger failed: …"). Generic wording only — no control-plane status/body/URL reaches the client (#97). A dropped sender (channel closed, entry removed on a terminal arm) is **not** terminal here; the rows above and the deadline decide. |
| `DRAINING`          | Remove from `pending_wakes`, return `Err(ModelUnavailable)` → 503 (matches the resolver's up-front fail-fast for draining models)                                                                                                                                                                                                                                                                                                                                               |
| `SLEEPING`          | If the model has already left `SLEEPING` during this wait, treat as a rollback: remove from `pending_wakes`, return `Err(ModelUnavailable)` → 503 (client retry re-triggers cleanly). Still-`SLEEPING` before the wake has progressed is not a rollback — keep waiting.                                                                                                                                                                                                         |

`STARTING` — and `SLEEPING` before the model has been observed leaving it — cause the loop to keep waiting; the wake is still in progress.

### Timeout and Backpressure

Three independent limits protect the proxy from runaway parking:

| Limit         | Config key                       | Default | Scope                        |
| ------------- | -------------------------------- | ------- | ---------------------------- |
| Per-model cap | `SARDEENZ_PARKING_MAX_PER_MODEL` | 1000    | Per model name               |
| Global cap    | `SARDEENZ_PARKING_MAX_GLOBAL`    | 10000   | Across all models            |
| Byte cap      | `SARDEENZ_PARKING_MAX_BYTES`     | 1 GiB   | Sum of parked request bodies |
| Deadline      | `SARDEENZ_PARKING_TIMEOUT_SECS`  | 120     | Per parked request           |

All three are per-process (per replica) counters: every proxy replica enforces its own, so the
effective cluster capacity is the configured value × the replica count.

Limits are checked before incrementing the count. Excess requests receive a 503 (`parking_limit_reached`). The deadline uses `tokio::time::sleep_until` inside a `select!` with the `receiver.changed()` future — if the deadline fires first, the task returns `Err(ParkingTimeout)` → 503 (`parking_timeout`).

### Parked streaming callbacks

A request takes the callback path only when all three hold: its buffered body carries a top-level
`"stream": true` (either surface), it resolved to a `SLEEPING` or `STARTING` model, and
`SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` is not `0`. Such a request commits
`200 text/event-stream` at admission — `content-type: text/event-stream`, `cache-control: no-cache`,
`x-accel-buffering: no` — and the parked wait moves into the response body
([ADR-049](../adrs/adr-049-parked-stream-callback.md)):

| Bytes                           | When                                                                                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `: sardeenz:waking <model>\n\n` | First frame, before the park future is polled at all                                                                                           |
| `: sardeenz:keepalive\n\n`      | Every `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` while the park future is still pending — none during the forwarding step or the runner's stream |
| `: sardeenz:error <code>\n\n`   | Terminal, only before the runner's response is accepted — `parking_timeout`, `model_unavailable`, `upstream_error`, …                          |

Everything after the commit is a stream event. A failure that would have been an admission `503`
becomes the terminal comment, a non-success, non-`text/event-stream` or non-identity-encoded runner
response becomes `: sardeenz:error upstream_error` (its body is discarded), and `data: [DONE]` is
absent on the error path. The forward on this path also asks for that representation: it sends
`Accept-Encoding: identity` rather than the caller's value (an ordinary request still forwards the
caller's header unchanged), so a runner that negotiates between plain and compressed SSE answers
the plain form. A runner that compresses anyway is still refused the same way. Once the response is
accepted (2xx, `text/event-stream`, identity `Content-Encoding`) its body is passed through
unchanged, so an upstream body error or EOF truncates the stream **without** a comment — including
on the first body read, before any `data:` frame — and a client must treat a close without
`data: [DONE]` as a failed turn
([ADR-049](../adrs/adr-049-parked-stream-callback.md)). A V2 (OIP)
runner ignores `stream` and answers JSON, so a V2 client that sets `stream` gets that
`upstream_error` comment — `stream` is not part of the V2 contract. Dropping the response body
cancels the parked wait and clears the herd entry exactly as a cancelled handler future did (#94).

## Routing Map

### Redis Key Structure

The control plane maintains the routing map as a Redis hash:

| Key                                         | Type            | Description                                                                                    |
| ------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------- |
| `sardeenz:routing-map`                      | Hash            | One field per model. Field name = model name. Value = JSON-serialized `RoutingEntry`.          |
| `sardeenz:routing-updates`                  | Pub/sub channel | Receives `RoutingMapUpdate` JSON on every routing map change.                                  |
| `sardeenz:routing-barriers`                 | Pub/sub channel | Requests an applied-and-quiescent acknowledgement after a destructive routing change.          |
| `sardeenz:routing-barrier-acks:{barrierId}` | Set             | Short-lived proxy process ids that have applied and quiesced one cutover.                      |
| `sardeenz:proxies:{proxyId}`                | String + TTL    | Presence lease for a proxy that has loaded the current map and is admitting inference traffic. |

### RoutingEntry Format

Each hash field value is a JSON-serialized `RoutingEntry`:

```json
{
  "modelName": "meta-llama/Llama-3.1-8B-Instruct",
  "state": "ACTIVE",
  "protocol": "openai",
  "endpoints": [
    {
      "host": "10.244.1.5",
      "port": 8000,
      "weight": 1,
      "healthy": true,
      "runnerId": "runner-abc123"
    }
  ],
  "updatedAt": "2026-06-12T10:30:00Z",
  "metadata": {
    "ownedBy": "platform-team",
    "maxModelLen": 131072
  }
}
```

A sleeping model has `"state": "SLEEPING"` and an empty `endpoints` array. `protocol` is a required
top-level field ([ADR-021](../adrs/adr-021-protocol-family-path-prefixes.md)) — it gates admission
and listing: the model is invocable — and, for `oip`, probeable — only under its own family's
prefix (the other prefix answers the proxy's `404 model_not_found`) and appears only in that
family's listing. The metadata block remains optional and is passed through to the `openai` listing
response without interpretation.

The `updatedAt` timestamp is written by the control plane for operator diagnostics and dashboard display. The proxy deserializes it for round-trip fidelity but does not consult it for routing or staleness decisions — cache freshness is determined entirely by Redis pub/sub notifications (see [Cache Invalidation](#cache-invalidation) below).

The `port` in each endpoint is the runner's **engine (inference) port** — where the engine's `/v1/*` server listens — not the runner's management port. The control plane registers this port (a two-port engine like vLLM serves the runner contract on a separate management port it never publishes to the routing map; a single-server runner reports the same value for both). The proxy forwards to whatever `host:port` the entry names and needs no knowledge of the distinction.

### Model States

| State      | Proxy action                                           |
| ---------- | ------------------------------------------------------ |
| `ACTIVE`   | Forward to endpoints via round-robin                   |
| `SLEEPING` | Park connection, fire wake trigger                     |
| `STARTING` | Park connection, no wake trigger (already in progress) |
| `DRAINING` | Reject with 503 (`model_unavailable`)                  |
| `ERROR`    | Reject with 503 (`model_unavailable`)                  |

### Refresh Strategy

On startup, the proxy performs a full `HGETALL sardeenz:routing-map` and populates `RoutingMapCache`. It then subscribes to `sardeenz:routing-updates` for incremental updates.

On any routing-update or barrier message, the proxy re-fetches the full hash with `HGETALL` and replaces the in-memory map atomically. This avoids applying partial or out-of-order deltas — the map is small enough (one entry per deployed model) that a full re-read is safe and simpler.

```
pub/sub message received:
  1. HGETALL sardeenz:routing-map
  2. Parse each field: serde_json::from_str::<RoutingEntry>(&value)
  3. routing_cache.replace(new_map).await
     → *inner.write() = new_map
     → notify.send(())          ← wakes all parked tasks
```

Fields that fail JSON parsing are logged as warnings. A previous valid entry is retained when one
exists; an invalid new entry is dropped. A parse failure for one model does not block the refresh
for others.

For a destructive change (an active model becomes unavailable, or a selectable endpoint is
removed, made unhealthy, or assigned weight zero), requests hold a read lease on their selected
routing generation through the complete upstream response. Cache replacement takes that
generation's write lease, so it waits for those requests before acknowledging a propagation
barrier. Endpoint additions and diagnostic-only changes reuse the existing lease and do not wait.
The control plane snapshots the TTL-backed proxy presence keys at cutover and stops the old runner
only after every pre-cutover proxy has acknowledged, disconnected long enough for its presence to
expire, or reconnected and loaded the new map. A disconnected proxy rejects new inference rather
than continuing to route from its stale cache.

If the Redis connection drops, `start_redis_sync` returns an error. The main loop logs the error, marks the proxy as not ready (fails `/readyz`), and retries the connection after a 5-second back-off. The in-memory cache remains intact during the gap — it may become stale but does not clear.

### Scale Assumptions

The full-refresh strategy (HGETALL on every pub/sub event) is designed for the following envelope:

| Dimension         | Expected range             | Notes                                   |
| ----------------- | -------------------------- | --------------------------------------- |
| Model count       | 10–100                     | One routing entry per deployed model    |
| Entry size        | < 1 KB each                | A few endpoints + metadata per model    |
| Total map size    | < 100 KB                   | Fits comfortably in a single HGETALL    |
| Pub/sub frequency | < 1 event/second sustained | Bursts during batch operations are fine |

**When to revisit:** If the model count exceeds ~500, or if pub/sub events exceed ~10/second sustained, the full-refresh approach may become a bottleneck. At that point, consider incremental delta application (using the `RoutingMapUpdate` type already defined in the spec) or per-model key reads instead of HGETALL.

### Cache Invalidation

There is no TTL-based expiry. The in-memory cache is authoritative between pub/sub updates. Staleness is bounded by the latency of the pub/sub notification path (typically a few milliseconds).

## Circuit Breaker

The proxy maintains a per-endpoint circuit breaker to protect against failed or degraded runners. The endpoint key is `"{host}:{port}"`.

### States

```mermaid
stateDiagram-v2
    [*] --> Closed : new endpoint

    Closed --> Open : failures >= threshold<br/>within window
    Open --> HalfOpen : recovery_timeout elapsed
    HalfOpen --> Closed : record_success()
    HalfOpen --> Open : record_failure()
    Closed --> Closed : record_success() or<br/>failures < threshold
```

| State      | `is_allowed()` | Description                                                    |
| ---------- | -------------- | -------------------------------------------------------------- |
| `Closed`   | `true`         | Normal operation. Failures accumulate in a sliding window.     |
| `Open`     | `false`        | Endpoint is excluded from routing.                             |
| `HalfOpen` | `true`         | Probe phase — one request is allowed through to test recovery. |

### Thresholds and Recovery

| Parameter         | Config key                          | Default | Description                                       |
| ----------------- | ----------------------------------- | ------- | ------------------------------------------------- |
| Failure threshold | `SARDEENZ_CB_FAILURE_THRESHOLD`     | 5       | Failures within window that trip the breaker      |
| Failure window    | `SARDEENZ_CB_FAILURE_WINDOW_SECS`   | 30      | Sliding window for failure counting (seconds)     |
| Recovery timeout  | `SARDEENZ_CB_RECOVERY_TIMEOUT_SECS` | 15      | Time in `Open` before transitioning to `HalfOpen` |

Failures outside the window are pruned on each `record_failure()` call. The state check is lazy — `Open → HalfOpen` transition is computed when `state()` or `is_allowed()` is called, not on a timer.

A claimed `HalfOpen` probe is normally released the instant its outcome is recorded (or if the request is cancelled). As a leak backstop, a probe is also treated as re-claimable after `max(recovery_timeout, upstream_timeout)` elapses — deliberately not `recovery_timeout` alone, since a legitimate in-flight probe can run as long as `upstream_timeout`, and reclaiming it earlier would admit a second probe on top of a still-recovering endpoint. This window is derived internally and has no separate env var.

### When All Endpoints Are Open

If every endpoint for a model has an open circuit breaker, `balancer.pick()` returns `None`. The proxy returns 503 (`all_endpoints_unhealthy`). The control plane's own health monitoring should detect this condition and update the routing map (e.g., marking the model `ERROR` or routing to a different worker).

Circuit breaker state is per-replica and not shared across proxy replicas. A failing runner appears independently broken to each replica.

## Forwarding Concurrency Limits

The proxy applies an optional cap on concurrently **forwarded** (in-flight upstream) requests, both
globally within the process (`SARDEENZ_PROXY_MAX_CONCURRENT_FORWARDS`) and per-model
(`SARDEENZ_PROXY_MAX_CONCURRENT_PER_MODEL`). A request over the limit is rejected immediately with
`503 Service Unavailable` (`overloaded`). Both default to `0` (unlimited).

This is a last-resort admission control backstop on the proxy itself, protecting runners from being
driven past their real concurrency capacity when upstream traffic bursts faster than autoscaling or
eviction can react. It is **not** a substitute for rate limiting — see
[Deployment Requirements](#deployment-requirements) below.

**Why this lives at the forwarding step, not the router.** The permit is acquired _after_ parking
resolves (i.e. after a sleeping/starting model's request has already waited for `ACTIVE`) and
_before_ endpoint selection. A limit checked earlier — e.g. at model resolution, before parking —
would let a parked request hold a forwarding permit for the entire wake duration (up to
`SARDEENZ_PARKING_TIMEOUT_SECS`). Under load, that permit would never free up fast enough, and the
forwarding limiter would effectively cap the number of models that can wake concurrently instead of
the number of requests actually hitting a runner — a self-inflicted deadlock. Parked requests hold no
forwarding permit; they contend only with the parking limits (`SARDEENZ_PARKING_MAX_PER_MODEL`,
`SARDEENZ_PARKING_MAX_GLOBAL`, `SARDEENZ_PARKING_MAX_BYTES`), which are independent from and enforced
much earlier than the forwarding permit.

Like the circuit breaker, the limiter is per-replica, in-memory state — it is not shared across proxy
replicas.

## Configuration Reference

All configuration is read from environment variables at startup via `Config::from_env()`.

| Variable                                  | Type         | Default                  | Description                                                                                                                                                                              |
| ----------------------------------------- | ------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SARDEENZ_PROXY_LISTEN_ADDR`              | `SocketAddr` | `0.0.0.0:8080`           | Inference server bind address (the legacy `SARDEENZ_LISTEN_ADDR` name is still read as a fallback)                                                                                       |
| `SARDEENZ_ADMIN_ADDR`                     | `SocketAddr` | `0.0.0.0:9099`           | Admin server bind address (health + metrics)                                                                                                                                             |
| `SARDEENZ_REDIS_URL`                      | `String`     | `redis://127.0.0.1:6379` | Redis/Valkey connection URL                                                                                                                                                              |
| `SARDEENZ_CONTROL_PLANE_URL`              | `String`     | `http://127.0.0.1:3000`  | Control plane base URL for wake triggers                                                                                                                                                 |
| `SARDEENZ_SERVICE_CA_PATH`                | `String`     | _(empty)_                | PEM CA bundle trusted for the control-plane wake endpoint; required when `SARDEENZ_CONTROL_PLANE_URL` is `https://` (ADR-041)                                                            |
| `SARDEENZ_LOG_LEVEL`                      | `String`     | `info`                   | Log level (`trace`, `debug`, `info`, `warn`, `error`)                                                                                                                                    |
| `SARDEENZ_UPSTREAM_TIMEOUT_SECS`          | `u64`        | `300`                    | Timeout for forwarded requests to runners (includes streaming)                                                                                                                           |
| `SARDEENZ_REDIS_KEY_PREFIX`               | `String`     | `sardeenz`               | Prefix for Redis keys and pub/sub channels (e.g. `sardeenz:routing-map`)                                                                                                                 |
| `SARDEENZ_PARKING_TIMEOUT_SECS`           | `u64`        | `120`                    | Max time a request can be parked before returning 503                                                                                                                                    |
| `SARDEENZ_PARKING_MAX_PER_MODEL`          | `usize`      | `1000`                   | Max concurrently parked requests per model                                                                                                                                               |
| `SARDEENZ_PARKING_MAX_GLOBAL`             | `usize`      | `10000`                  | Max concurrently parked requests across all models                                                                                                                                       |
| `SARDEENZ_PARKING_MAX_BYTES`              | `usize`      | `1073741824`             | Max total bytes of parked request bodies (1 GiB)                                                                                                                                         |
| `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS`  | `u64`        | `5`                      | SSE keepalive cadence while a streaming request is parked; `0` disables the parked-stream callback (ADR-049)                                                                             |
| `SARDEENZ_PROXY_MAX_BODY_BYTES`           | `usize`      | `33554432`               | Max buffered request body size (32 MiB); larger bodies are rejected with 413 request_too_large                                                                                           |
| `SARDEENZ_PROXY_MAX_BUFFERED_BYTES`       | `usize`      | `268435456`              | Per-process budget over buffered bodies (256 MiB per replica); excess gets 503 overloaded. 0 = unlimited (WARN at startup)                                                               |
| `SARDEENZ_API_TOKEN`                      | `String`     | unset                    | Bearer token sent on wake-trigger calls to the control plane (required when its auth is enabled)                                                                                         |
| `SARDEENZ_PROXY_INFERENCE_API_KEY`        | `String`     | unset                    | Optional static bearer key(s) for `/openai/*` and `/oip/*` (comma-separated rotation list; a blank segment fails startup; see [Optional inference API key](#optional-inference-api-key)) |
| `SARDEENZ_CB_FAILURE_THRESHOLD`           | `u32`        | `5`                      | Failures within window to trip a circuit breaker                                                                                                                                         |
| `SARDEENZ_CB_FAILURE_WINDOW_SECS`         | `u64`        | `30`                     | Sliding window for circuit breaker failure counting                                                                                                                                      |
| `SARDEENZ_CB_RECOVERY_TIMEOUT_SECS`       | `u64`        | `15`                     | Time before an open circuit transitions to half-open                                                                                                                                     |
| `SARDEENZ_PROXY_MAX_CONCURRENT_FORWARDS`  | `usize`      | `0` (unlimited)          | Max concurrently forwarded (in-flight upstream) requests, across all models                                                                                                              |
| `SARDEENZ_PROXY_MAX_CONCURRENT_PER_MODEL` | `usize`      | `0` (unlimited)          | Max concurrently forwarded requests for a single model                                                                                                                                   |
| `SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS`      | `u64`        | `45`                     | Drain margin; the in-process shutdown deadline is `SARDEENZ_PARKING_TIMEOUT_SECS` + this (see [Graceful shutdown](#graceful-shutdown))                                                   |

All socket address and numeric values are validated at startup; a parse failure causes the process to exit immediately.

## Metrics Reference

Metrics are exposed in Prometheus text format on `GET /metrics` (admin port). All metric names use the `sardeenz_proxy_` prefix.

| Metric                                           | Type      | Labels                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | --------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sardeenz_proxy_requests_total`                  | Counter   | `model`, `endpoint`, `status`   | Total inference requests, by outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sardeenz_proxy_request_duration_seconds`        | Histogram | —                               | End-to-end request latency, excluding parking wait time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sardeenz_proxy_active_connections`              | Gauge     | —                               | Currently active forwarded connections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sardeenz_proxy_buffered_body_bytes`             | Gauge     | —                               | Bytes currently held in buffered inference request bodies (per replica)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sardeenz_proxy_parked_connections`              | Gauge     | `model`                         | Currently parked connections, per model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sardeenz_proxy_wake_triggers_total`             | Counter   | `result`                        | Wake triggers fired to the control plane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sardeenz_proxy_wake_herd_fastfail_total`        | Counter   | `model`                         | Piggybacked parked requests failed fast because the shared wake trigger failed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `sardeenz_proxy_parking_duration_seconds`        | Histogram | —                               | Time a request spent parked before forwarding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `sardeenz_proxy_parked_callback_total`           | Counter   | `result`                        | Parked streaming requests that committed `200`, by outcome (`woke` or the terminal error comment)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `sardeenz_proxy_circuit_breaker_state`           | Gauge     | `endpoint`                      | Circuit breaker state: 0=closed, 1=open, 2=half-open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sardeenz_proxy_routing_parse_errors_total`      | Counter   | `model`                         | Routing entries that failed to deserialize during Redis sync, per model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sardeenz_proxy_inference_auth_rejections_total` | Counter   | —                               | Inference requests rejected by the optional static API key (no labels; the key is never a label value)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sardeenz_proxy_request_rejections_total`        | Counter   | `reason`                        | Admission rejections before forwarding, by reason (`parking_limit_reached`, `parking_timeout`, `overloaded`, `model_unavailable`, `all_endpoints_unhealthy`, `body_budget`); inference-handler answers only, router-level 404/405 are not counted; also counted when a committed parked stream ends with an `: sardeenz:error <code>` comment whose code is an admission-rejection reason (`parking_timeout`, `parking_limit_reached`, `model_unavailable`, `all_endpoints_unhealthy`, `overloaded`) — the status there is already `200`; `upstream_error`, `internal_error` and `model_not_found` end a stream without incrementing it, so they appear only on `sardeenz_proxy_parked_callback_total` |
| `sardeenz_proxy_redis_connected`                 | Gauge     | —                               | 1 while the Redis sync loop is connected and the process admits traffic, 0 otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sardeenz_proxy_routing_map_sync_age_seconds`    | Gauge     | —                               | Seconds since the routing map was last successfully refreshed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `sardeenz_proxy_parking_limit`                   | Gauge     | `scope` (`per_model`, `global`) | Configured parking admission limits (so saturation alerts do not hard-code a tunable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `sardeenz_proxy_parking_max_bytes`               | Gauge     | —                               | Configured aggregate parked-body byte budget                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Both histograms are registered with explicit bucket boundaries (seconds) so they render as
Prometheus histograms (`_bucket` series) rather than summaries — required for the dashboard's
`histogram_quantile(rate(..._bucket[5m]))` queries:

- `sardeenz_proxy_request_duration_seconds`: `0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120`
- `sardeenz_proxy_parking_duration_seconds`: `0.5, 1, 2.5, 5, 10, 30, 60, 120, 300`

## Health Endpoints

Both endpoints are served on the admin port (`SARDEENZ_ADMIN_ADDR`).

### `GET /healthz`

Always returns `200 OK` with body `ok` if the process is running. This is a liveness probe — it does not check Redis connectivity or routing map freshness.

### `GET /readyz`

Returns `200 OK` with body `ready` when the proxy has both an active Redis connection **and** a completed initial routing-map load (`routing_map_loaded`). Returns `503 Service Unavailable` with body `not ready` if either condition is not met.

The readiness signal is set only after the proxy has subscribed, completed its first
`HGETALL sardeenz:routing-map`, installed the cache, and written its presence lease. It is cleared when the
Redis connection drops. Kubernetes should use this endpoint for readiness gates — inference
handlers enforce the same readiness check, so a disconnected proxy cannot keep selecting an old
endpoint while a move cutover is in progress.

Once a SIGTERM starts the drain the endpoint returns `503` even though Redis is still connected, so
the terminating pod leaves the Service's ready endpoints while it finishes in-flight work (see
[Graceful shutdown](#graceful-shutdown)).

### `GET /drain`

Admin-port hook for the Deployment's `preStop` (`#330`). It holds the response for 5 s and then
answers `200 drained`; the kubelet blocks on it before sending SIGTERM, which gives router and
endpoint removal time to propagate. It exists because the runtime image is distroless — there is no
shell and no `sleep` for an `exec` hook. Like the other admin endpoints it is cluster-internal
(`sardeenz-proxy-admin`, reachable only per the proxy NetworkPolicy) and it changes no state.

## Graceful shutdown

On SIGTERM the proxy runs a bounded, three-stage shutdown (`proxy/src/shutdown.rs`):

1. `/readyz` flips to `503` (`AppState::set_shutting_down`), so the pod leaves the Service's ready
   endpoints and the inference handlers' admission check declines new work through their existing
   `503` path.
2. Both servers stop accepting and disable keep-alive on live connections; in-flight requests — and
   requests already parked on a wake — continue.
3. `shutdown::drain_with_deadline` waits for the servers and the Redis-sync task up to a deadline
   **derived** as `SARDEENZ_PARKING_TIMEOUT_SECS + SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS`
   (`Config::shutdown_deadline`, 165 s at the defaults), never a constant, so raising the parking
   timeout cannot silently invalidate the Deployment's `terminationGracePeriodSeconds`.

Because the deadline is the parking timeout plus a margin, a parked request always resolves first:
it is served, or returns its ordinary parking `503`. On expiry the proxy logs a `WARN` with the
deadline and the current parked count, aborts the remaining tasks, and exits — connections past the
deadline are cut (the client sees a connection reset, not a JSON error). Long SSE streams therefore
need a `SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS` (and grace period) that covers them.

The Deployment sets `terminationGracePeriodSeconds: 180` and a `preStop` `GET /drain`; the invariant
is `terminationGracePeriodSeconds ≥ 5 s (preStop) + parking timeout + drain secs`. It runs two
replicas with a PodDisruptionBudget (`minAvailable: 1`) and soft hostname spread, so one pod can
drain while the other serves — see
[`deployment/proxy/README.md`](../../../deployment/proxy/README.md#high-availability-and-graceful-shutdown).

## Relationship to the Control Plane

The proxy and control plane communicate through two channels: Redis (shared state) and a direct HTTP call (wake trigger).

### Redis Interactions

| Redis key                                         | Access pattern                                            | Purpose                                        |
| ------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------- |
| `sardeenz:routing-map` (hash)                     | Full read at startup; full re-read on every pub/sub event | Populate and refresh routing cache             |
| `sardeenz:routing-updates` (pub/sub)              | Subscription                                              | Trigger ordinary routing cache refresh         |
| `sardeenz:routing-barriers` (pub/sub)             | Subscription                                              | Trigger a refresh that must be acknowledged    |
| `sardeenz:proxies:{proxyId}` (TTL string)         | Create and heartbeat while connected                      | Advertise that this process is serving traffic |
| `sardeenz:routing-barrier-acks:{barrierId}` (set) | Add this process id after cache quiescence                | Confirm an old route is no longer in use       |

### Direct HTTP Call

The proxy makes exactly one HTTP call to the control plane: `POST /api/v1/wake` when a sleeping model needs to wake. This call is:

- **Fire-and-forget at the protocol level.** The control plane responds `202 Accepted` immediately; the actual wake-up is asynchronous.
- **Deduplicated by the proxy.** The `pending_wakes` map ensures only one trigger per model per wake event, regardless of how many requests are parked, and one failed trigger aborts all of them together.
- **Deduplicated by the control plane.** The spec declares this endpoint idempotent — duplicate triggers from multiple proxy replicas are safe.
- **Timeout-bounded.** The wake trigger HTTP call has a 5-second timeout. A timeout or non-2xx response fails the triggering task with `ModelUnavailable` (generic wording, no control-plane detail), removes the `pending_wakes` entry so subsequent parked tasks can retry, and publishes `Failed` so the already-parked herd aborts at once instead of waiting out `SARDEENZ_PARKING_TIMEOUT_SECS` (#245).

### Wake Trigger Contract

```
POST {SARDEENZ_CONTROL_PLANE_URL}/api/v1/wake
Content-Type: application/json

{
  "modelName": "meta-llama/Llama-3.1-8B-Instruct",
  "requestId": null
}
```

The control plane responds `202 Accepted`. Any non-2xx response is treated as a failure. After a successful trigger, the proxy does not poll the control plane — it waits for the routing map to reflect `ACTIVE` via Redis pub/sub.

The full wake trigger schema is defined in [`packages/contracts/specs/proxy-control-plane.yaml`](../../../packages/contracts/specs/proxy-control-plane.yaml).

### Division of Responsibility

| Concern                                   | Owner         |
| ----------------------------------------- | ------------- |
| VRAM budget accounting                    | Control plane |
| Eviction decisions (which model to sleep) | Control plane |
| Runner health polling                     | Control plane |
| Routing map writes                        | Control plane |
| Wake orchestration (commands to runner)   | Control plane |
| Request routing                           | Proxy         |
| Connection parking                        | Proxy         |
| Per-endpoint circuit breaking             | Proxy         |
| Client-facing streaming                   | Proxy         |
| Redis pub/sub subscription                | Proxy         |

## Security and Trust Model

The proxy trusts the routing map completely. It forwards requests to whatever `host:port` endpoints appear in the routing map entries retrieved from Redis. This is architecturally intentional — the proxy is a stateless routing layer, not a policy enforcement point.

**Implication:** compromising Redis or the routing-map writer (the control plane) is equivalent to controlling all request routing. An attacker who can write to `sardeenz:routing-map` can redirect inference traffic to arbitrary endpoints (SSRF via routing map poisoning).

### Optional inference API key

`SARDEENZ_PROXY_INFERENCE_API_KEY` adds an optional static bearer key to the inference port for
deployments that cannot put an authenticated gateway in front of the proxy. Unset is the default —
and an install whose `sardeenz-service-tokens` Secret omits the key behaves exactly as described
above. When set, every `/openai/*` and `/oip/*` request must carry `Authorization: Bearer <key>` or
receive `401` in the proxy's shared JSON error envelope (`type: "authentication_error"`, message
`missing or invalid inference API key`) — before the body is read and before any parking or wake
trigger, so an unauthenticated caller can neither buffer a body nor cold-start a model.

Keys are compared in constant time against every configured value, so a comma-separated list allows
zero-downtime rotation (put the new key first, roll the proxy, roll the dashboard, remove the old
key); a blank or whitespace-only segment fails startup. While the key is enabled the client's
`Authorization` header is not forwarded to the runner. The admin port (`/healthz`, `/readyz`,
`/metrics`) stays unauthenticated so probes and Prometheus scraping keep working, and the dashboard
BFF holds the same Secret key server-side (as `SARDEENZ_INFERENCE_API_KEY`), presenting only the
first key of the list — a bearer token is one value, and the BFF does not rotate by itself — so the
playground keeps working through the roll; the browser never sees the key.

What it is not: a single shared secret carries no per-client identity, no quotas and no rate
limiting, so it cannot enforce per-tenant policy. It closes an open inference port cheaply; an
authenticated gateway remains the production answer. There is deliberately no inference-port
OpenAPI spec (ADR-021's path families are the contract; D4 on #332), so the `401` shape is
documented here in prose rather than as a spec response.

### Trust Boundaries

| Trust boundary          | What it protects                       | Required controls                                |
| ----------------------- | -------------------------------------- | ------------------------------------------------ |
| Redis/Valkey access     | Routing map integrity                  | AUTH/ACLs, network policy, TLS in transit        |
| Control plane API       | Routing map writes, wake orchestration | Authentication, authorization, network isolation |
| Proxy admin port (9099) | Health/readiness/metrics exposure      | Not exposed outside the cluster                  |
| Proxy ↔ runners         | Inference traffic integrity            | Network policy; mTLS for sensitive workloads     |

### Deployment Requirements

A Phase 1 deployment **must** include at minimum:

- **Authenticated ingress/gateway** in front of the proxy — the proxy does not authenticate clients
  beyond the [optional static inference API key](#optional-inference-api-key), which is a stopgap
  for a test or demo Route, not a gateway
- **Ingress-level rate limiting and admission control** in front of the proxy — the proxy has no
  concept of client identity or tenants (its optional static key is one shared secret), so it
  cannot enforce per-tenant quotas or fair sharing. Per-tenant/per-client rate limiting is the
  ingress's responsibility, not the proxy's. The proxy's own
  `SARDEENZ_PROXY_MAX_CONCURRENT_FORWARDS[_PER_MODEL]` (see
  [Forwarding Concurrency Limits](#forwarding-concurrency-limits)) is a coarse, identity-blind
  backstop against runner overload — it complements ingress rate limiting, it does not replace it.
- **Network policy** isolating proxy, control plane, Redis, and runners into a trusted mesh
- **Redis AUTH** or ACLs preventing unauthorized routing-map access
- **Admin port isolation** — port 9099 must not be exposed to untrusted networks

These are not optional hardening steps — they are prerequisites for a safe deployment. Without them, the proxy is an open relay to whatever the routing map points at.
