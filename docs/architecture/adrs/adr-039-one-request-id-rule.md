# ADR-039: One Request-ID Rule, Echoed by a Response Layer at Every Hop

## Status

Accepted. Implements [#342](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/342)
(M23). Applies [ADR-005](adr-005-openapi-contracts.md)'s contract discipline to a header that crosses
all four components and five hops.

## Context

An operator diagnosing a slow wake, a refusal or a failed deploy needs one identifier that follows a
request from the client through the proxy, the control plane, a worker and a runner shim. Before
#342, every component had a fragment of that:

- The proxy read `x-request-id` only to build a tracing span (`proxy/src/main.rs`,
  `make_span_with`); it never echoed it, and its own generated id existed only inside the span.
- The control plane and the BFF configured Fastify's `requestIdHeader`, which **adopts a browser
  header verbatim** and bypasses `genReqId` — and neither echoed the value on the response.
- `WakeTriggerClient` sent `request_id: None` although the field already existed in the contract, so
  a wake's background work could not be correlated with the request that caused it.
- The control plane's clients to workers and runners sent no id at all, and the proxy's forwarder
  copied only inbound headers, so a runner never saw one.
- Neither Python shim logged anything request-scoped.

Two properties of the header decide the design. It is **untrusted input at every edge** (a client can
send anything, including CR/LF and megabytes), and it must be **the same value end to end**, so every
hop has to agree on the validation rule and on which copy wins when a header repeats.

## Decision

1. **One validation rule, in each language, byte-identical in behaviour.** `^[A-Za-z0-9._:-]{1,128}$`,
   and an invalid value is **replaced**, never truncated: truncating a rejected id would forge a new
   one that a different request could also produce. Implementations: `proxy/src/request_id.rs`
   (`normalize`), `control-plane/src/utils/request-id.ts`, `dashboard/server/request-context.ts`
   (both re-exporting `MAX_REQUEST_ID_LENGTH = 128`, the ceiling the audit line already used),
   `runners/dev-worker/src/request-id.ts`, and one middleware per Python shim. A repeated header takes
   its **first** value, everywhere.
2. **Adoption happens at seven edges**: the proxy (inbound), the control plane's `genReqId` for the
   API app, the control plane's `POST /api/v1/wake` body (`requestId`, capped), the BFF's
   `genReqId`, the dev worker, and the two Python shims. The Fastify `requestIdHeader` raw-adoption
   path is not relied on anywhere: each server's `genReqId` normalises or mints a UUIDv4.
3. **The id is generated only from a CSPRNG, never derived from the client.** A client-chosen id can
   still collide with another request's, which conflates log attribution but grants nothing; a
   generated id must not be predictable.
4. **Echo is a response layer, not a per-handler write.** The proxy applies one
   `correlation_layer` (`proxy/src/request_id.rs`) as the outermost layer of **both** routers, so
   router and middleware answers — unknown path, body-limit rejection, the OIP surface — carry the id
   too; handlers read the `RequestId` extension instead of re-parsing. The control plane and the BFF
   use one Fastify `onSend` hook each. A new route therefore cannot forget the echo.
5. **Propagation is explicit at each client, not by header copying.** `WakeTriggerClient` fills the
   contract's existing `requestId`; the control plane's worker and runner clients send the header on
   every lifecycle call; the proxy's forwarder drops any inbound id and injects the adopted one
   (replace, not append) so a client cannot fork a trace at the runner. Background wake, eviction and
   drain work created by a request logs with a child logger carrying the id; context-free work (a
   tick, a cron) mints none.
6. **One bounded correlation line per wake episode.** The triggering (first) parked request's id
   becomes the wake's correlation id; the other parked ids ride along capped at
   `PIGGYBACK_IDS_LOGGED = 8` with an uncapped `piggyback_total`, so a popular model cannot produce an
   unbounded log line (`proxy/src/parking/manager.rs`).
7. **The contract documents what the clients must send and may receive.** Header parameters are
   declared in the OpenAPI specs where a client is expected to send the id, and the generated types
   follow; nothing else about the payloads changes.

## Consequences

- One `x-request-id` follows a request across five hops and four languages, and every hop's log line
  carries it; `docs/usage/request-ids.md` tells an operator where each hop records it, and
  `docs/usage/operations.md` links the tracing procedure.
- The rule is duplicated per language by design (a shared module across Rust, TypeScript and Python
  would be a new build convention for a 20-line predicate). The tests pin the regex on both sides, and
  the negative case is the regression test: drop the header at a hop and that hop's test reds.
- An unvalidated value can no longer reach a log line or a response header; CR/LF and oversized ids
  are rejected at adoption, so log-injection and header-splitting are closed at the edge rather than
  at each sink.
- A client-supplied id that a proxy drops is _not_ replaced with a fresh one for the downstream hop:
  the adopted value travels, so the client's id is the one the operator greps for.
- An unhandled exception inside either Python shim is rendered inside the same middleware
  ([#388](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/388)): the response is the
  contract's flat `ErrorResponse` (`500`, `{"error":"Internal Server Error","code":"INTERNAL_ERROR"}`,
  `application/json`), it echoes the adopted-or-generated `x-request-id`, and exactly one ERROR line
  carries the id and the traceback. `str(exc)` never reaches the body, `ClientDisconnect` is
  re-raised as a peer abort, and handled errors keep their bodies and codes. This closes the
  known-gap this decision originally recorded.

## Non-goals

- A tracing system (OpenTelemetry spans, sampling, a collector) — this is correlation for logs, not
  distributed tracing.
- A per-handler echo convention, or a second id (a separate `trace-id`): one value, one layer.
- Propagating the id through Redis keys, queue payloads or SSE frames beyond what a hop already logs.
- Changing any response body, status code or error shape to carry the id.
