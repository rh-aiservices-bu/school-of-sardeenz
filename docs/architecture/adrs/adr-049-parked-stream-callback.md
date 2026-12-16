# ADR-049: A Parked Streaming Request Commits 200 and Reports Its Wake as SSE Comments

## Status

Accepted. Implements [#465](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/465).
_(refines [ADR-037](adr-037-standby-mutation-routing.md); does not amend ADR-031 or ADR-037's retry
decision)_

ADR-037 governs the wake trigger's retry schedule and the parked herd across `NOT_LEADER`. This
record governs what a parked request may put on the wire, which is the client-visible half of the
same episode.

## Context

- **Parked requests were silent.** `docs/architecture/components/proxy.md` promised only that the
  connection is held open, so no client could tell _waking_ from _hung_, and intermediaries cut
  connections that look idle.
- **The reference implementation is `http-add-on@7449de7`**
  (`interceptor/middleware/endpoint_resolver.go`). It writes the `200` header itself and therefore
  needs a `headerSuppressingWriter` to stop Go's handler from writing a second response. axum does
  not: one `Response` carries a stream body (`proxy/src/forwarding/client.rs`), so a comment
  preamble can precede the runner's frames in the same body.
- **A synthetic frame would pollute the completion.** A `chat.completion.chunk` invented by the
  proxy lands in completion content, in `fullText` and in stored history — which is why the fork
  needed a separator hack. SSE comments (`:` lines) carry no `data:` and dispatch nothing in a
  spec-compliant client, so they can never enter content.
- **The proxy already owns the response body** for the runner stream, so a comment preamble costs
  no extra machinery: the body that would have held only the upstream stream also holds the parked
  wait.

## Decision

1. **Only a streaming request may commit early.** A request whose buffered body carries a top-level
   `"stream": true`, on either surface (`/openai` or `/oip`), targeting
   `Resolution::Sleeping`/`Starting`, may commit `200 text/event-stream` before the wake resolves.
   Everything else — every non-streaming request, on both surfaces — keeps today's contract
   untouched: it parks silently and answers its ordinary `503` before any byte.
2. **Comments, never synthetic chunks.** The frames are `: sardeenz:waking <model>`, then
   `: sardeenz:keepalive` on the configured cadence, and finally — until the proxy accepts the
   runner's response (point 4) — `: sardeenz:error <code>` on a failure. The model field
   _in the comment copy_ is whitelist-sanitised (`[A-Za-z0-9._:/-]`, everything else `?`,
   ADR-033) because the frame terminator is `\n` and the name is external input to a wire
   format; `sardeenz_proxy_requests_total{model}` and the structured logs use the resolved model
   name unchanged (`handlers.rs:239,584`), while `sardeenz_proxy_parked_callback_total{result}`
   labels the outcome, not the model.
3. **The cadence is one knob.** `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS`, default `5`; `0` disables
   the callback entirely and restores the silent-park/`503` contract. There is no separate
   `_ENABLED` boolean: the interval is the on/off switch.
4. **Everything after the commit is a stream event, and the proxy comments only until it has
   accepted the runner's response.** A failure _before_ acceptance — the wake trigger failing, the
   parking deadline, an up-front refusal such as a dead endpoint set, or an answer that is not a
   2xx `text/event-stream` with an identity `Content-Encoding` (point 6) — is
   `: sardeenz:error <code>` + close: never a second status code, never a spliced JSON body, never
   `data: [DONE]`. That includes failures that would have been admission `503`s, because the status
   is already on the wire. A pre-commit capacity peek was rejected as an option: it duplicates the
   cap's source of truth and races it. Once the response is accepted the proxy delegates its body
   unchanged: an upstream body error or an EOF — including one on the very first body poll, before
   any `data:` frame — truncates the stream as it stands, with no comment, and a client must treat
   a close that does not end with `data: [DONE]` as a failed turn (the dashboard's reader does).
   The boundary is acceptance, not the first frame: a 2xx `text/event-stream` answer can fail on
   its first body read, and no comment can be added to a body the proxy has handed over.
5. **Non-streaming parks keep the `503` contract unchanged**, byte for byte: the same `error.type`
   values (`parking_timeout`, `model_unavailable`, …) and the same envelope.
6. **The proxy assumes a runner honouring `stream: true` answers `text/event-stream` with an
   identity `Content-Encoding`**, and answers `: sardeenz:error upstream_error` when it does
   not (a body the proxy would have to decode cannot be spliced into the already-committed
   identity-encoded SSE response — the committed headers carry no `Content-Encoding` to tell a
   client otherwise, so a compressed runner body is refused and its bytes are discarded).
   **The forward on this path asks for that representation itself**: it sends
   `Accept-Encoding: identity` instead of the caller's value, so a runner (or a gateway in front
   of it) that negotiates between plain and compressed SSE answers the plain form rather than
   forcing the refusal — browsers and Node's `undici` advertise `gzip, deflate` by default, so
   forwarding the caller's header would have made the refusal the common case. The ordinary
   (non-callback) path still forwards the caller's `Accept-Encoding` byte for byte. Negotiation
   is not trust: a runner that compresses anyway is still refused, never spliced.
   Consequence for the OIP surface, stated plainly: a V2 runner ignores `stream` and answers
   JSON, so a V2 client that sets it gets an `upstream_error` comment; `stream` is not part of
   the V2 contract and must not be set.

## Consequences

- **`200` becomes ambiguous for a parked request.** The outcome lives in the stream, so
  `sardeenz_proxy_requests_total{status="200"}` no longer implies a completed completion.
  `sardeenz_proxy_parked_callback_total{result}` carries the outcome (`woke`, or the terminal error)
  and `sardeenz_proxy_request_duration_seconds` gets no sample for these requests, so the latency
  distribution does not absorb a ~0 s commit.
- **The response body owns the park, the forwarding step and the handler's RAII guards.** Client
  disconnect therefore still cancels the wake wait exactly as before (`ParkingSlotGuard::drop`,
  #94). `sardeenz_proxy_active_connections` counts the connection for its life. The buffered-body
  budget (`sardeenz_proxy_buffered_body_bytes`) is released when the request body has been handed
  to the runner — an ordinary inference handler drops it at completion, a parked callback stream
  releases it when the runner's response arrives — so the admission budget is not held for the
  response's lifetime.
- **SSE-aware intermediaries now see traffic every 5 s.** A gateway that buffers SSE remains a
  deployment concern — documented, not solved here.
- **Clients that ignore comments lose nothing.** A failure **before the proxy accepts the runner's
  response** is a `: sardeenz:error <code>` comment + close; **after** acceptance — even when no
  `data:` frame has arrived yet — a failure or EOF truncates the stream without a comment, so a
  client must treat a close without `data: [DONE]` as a failed turn. The dashboard's reader does
  exactly that.
- **A future "waking" progress channel could replace this**, at the cost of a second source of truth
  for the same state; the comments exist because they reuse the one response the proxy already
  writes.
