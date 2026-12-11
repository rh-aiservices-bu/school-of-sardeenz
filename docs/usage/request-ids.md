# Request IDs

Every Sardeenz request carries one correlation id from the client to the runner, so a slow or
failed wake can be followed through every hop's logs. There is no tracing backend: one id in the
structured logs is the whole mechanism (2026-11-27 decision).

## The header

`x-request-id`, on requests and on responses.

- **Adopt or generate.** A caller may send any id; if it is valid the id is adopted, otherwise a
  UUID is generated. Absent, invalid, or over-long ids never change a status code or a response
  body.
- **Valid** means 1–128 characters of `[A-Za-z0-9._:-]`. An over-long id is _replaced_, not
  truncated — a truncated id would silently create a second id.
- **Repeated headers** are legal HTTP; every hop adopts the **first** value, so a client that
  sends `x-request-id` twice is correlated the same way everywhere.
- **Echoed on every response**, including errors: proxy 404/413/503, control-plane 401/404/409,
  control-plane and BFF replies, the worker agent, and both runner shims. An engine- or
  runner-echoed id is replaced by the proxy, so a trace cannot fork.

Send it from any client:

```bash
curl -sS -D- -o/dev/null http://localhost:4000/api/inference/chat/completions \
  -H 'x-request-id: m23-check' -H 'Content-Type: application/json' \
  -d '{"model":"llama-3","messages":[{"role":"user","content":"hi"}]}'
```

```bash
grep -h 'm23-check' logs/proxy.log logs/cp.log logs/bff.log logs/worker.log
```

## The hops

| Hop                                                      | Carrier                                                             | Field in that component's logs                           |
| -------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| client → proxy                                           | `x-request-id` request header (optional)                            | `request_id` (also the tracing span field)               |
| proxy → client                                           | `x-request-id` response header                                      | —                                                        |
| proxy → control plane (`POST /api/v1/wake`)              | `x-request-id` header **and** the contract's `requestId` body field | `requestId` on every line, including the background wake |
| control plane → worker agent                             | `x-request-id` request header                                       | `requestId=` in the worker's `[worker] …` line           |
| control plane → runner (`/wake`, `/sleep`, `/health`, …) | `x-request-id` request header                                       | `request_id=` in the shim's line                         |
| proxy → runner (inference, `/ready`)                     | `x-request-id` request header                                       | the engine's own request log                             |
| dashboard BFF → control plane                            | `x-request-id` on **every** method (GET included)                   | `requestId`                                              |
| dashboard BFF → proxy (playground)                       | `x-request-id` request header                                       | `request_id`                                             |

Log field names are fixed and differ per component: proxy `request_id`, control plane and BFF
`requestId`, worker agent `requestId=`, shims `request_id=` inside the message text.

The `/wake` and `/sleep` calls in the control-plane → runner row are issued by background work
that outlives the route's 202. They carry the id of the request that triggered them (a
dashboard- or API-initiated wake/sleep); work with no requesting context — reconciliation
sweeps, move-resume, startup-log capture — sends none. The control plane's own lines for that
background work (the drain, the routing-map refreshes) are correlated only when the route hands
its request context down, which the sleep routes do.

## Several requests, one wake

When a herd of requests hits a sleeping model, exactly one wake is triggered. The **first parked
request's id** is the wake's correlation id — that is the id the control plane and the runner see.
The other parked ids are listed on one bounded log line (`piggyback_requests`, at most 8, plus
`piggyback_total`, which counts all of them), so a large herd cannot inflate a log line. Each
parked request still receives its own id on its own response.

## Where a trace stops

These paths are deliberately not correlated, and no id is invented for them:

- **Hijacked SSE streams** (control-plane and BFF model-log streams). The response headers are on
  the wire before the payload is written, so there is nothing left to echo into. The request that
  opened the stream is correlated normally.
- **Background work with no client request**: reconciliation, move-resume, startup-log capture.
  A fabricated id would join two unrelated traces.
- **Engine polling** (`/health`, `/memory-report` on a runner) is silent by design — only calls
  that arrived with an id log a line, so polling does not flood the runner's log.
- **Startup log capture** replays a runner's stdout; those lines carry no id.
- **A runner shim's `ClientDisconnect`.** A peer that aborts while a handler reads the body is not
  a server fault: the shim re-raises it, so Starlette's outermost middleware renders the 500
  outside the request-id layer and that response carries neither the header nor a shim log line
  (the disconnected peer receives nothing).

## Operational notes

- The id is untrusted input at every adoption edge (proxy, control plane, BFF, worker, both
  shims). Only the normalized value is ever logged — never the raw header — and it is
  length/charset capped so it cannot be used to inject log content or inflate log lines.
- The id is not a capability token: it never influences authentication or authorization.
