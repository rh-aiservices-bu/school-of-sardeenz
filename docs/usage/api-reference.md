# API Reference

Sardeenz has no hand-written API reference. The OpenAPI 3.1 specifications in
[`packages/contracts/specs/`](../../packages/contracts/specs/) are the reference: they are the
single source of truth for every inter-component API (see
[ADR-005](../architecture/adrs/adr-005-openapi-contracts.md)) and the generated TypeScript types
and hand-maintained Rust types are derived from them.

| Spec                       | Audience                                  | Served by                                                       |
| -------------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| `control-plane.yaml`       | Operators and the dashboard BFF           | Control plane, `/api/v1/*` (bearer token: `SARDEENZ_API_TOKEN`) |
| `proxy-control-plane.yaml` | Proxy ↔ control plane (routing map, wake) | Control plane `/api/v1/wake` + Redis routing map                |
| `engine-runner.yaml`       | Runner shim authors                       | Every runner's management port (`/health`, `/sleep`, …)         |
| `worker-agent.yaml`        | Control plane ↔ worker                    | Worker agent (`POST/DELETE /runners`, logs)                     |

One exception to the shared `SARDEENZ_API_TOKEN`: the weights placement **write** routes
(`POST /api/v1/weights/placements`, `DELETE /api/v1/weights/placements/{id}`) require the
BFF-held `SARDEENZ_WEIGHTS_API_TOKEN` and are the only paths the shared token cannot reach; the
weights reads stay on the shared token
([ADR-042](../architecture/adrs/adr-042-weights-placement.md)).

The **inference** API is not a Sardeenz contract: the proxy forwards OpenAI-compatible requests
under `/openai/v1/...` and KServe V2 Open Inference Protocol requests under `/oip/v2/...`
verbatim to the engine. The prefix must match the model's `protocol` tag: the proxy is the
admission point and answers `404 model_not_found` for a model invoked (or readiness-probed) under
the other family's prefix, before any parking, wake or forward
([ADR-021](../architecture/adrs/adr-021-protocol-family-path-prefixes.md),
[structured-output notes](../architecture/components/structured-output-compatibility.md)).

The dashboard BFF exposes its own `/api/*` surface (auth, events, metrics, catalog, inference
relay) for the frontend only; it is documented in
[`docs/architecture/components/dashboard.md`](../architecture/components/dashboard.md).

## Rebalancing routes and fields

Automatic GPU rebalancing ([ADR-045](../architecture/adrs/adr-045-pressure-driven-automatic-moves.md))
adds four `control-plane.yaml` routes, all on the shared `SARDEENZ_API_TOKEN`; the operator view is in
[`operations.md`](operations.md#automatic-rebalancing).

| Route                                                                                | Leader-gated | Success                         | Notable errors                                                                                                                                          |
| ------------------------------------------------------------------------------------ | ------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/rebalancing`                                                            | no           | `200` `RebalancingStatus`       | `500`, `503 DATABASE_ERROR` (settings store unreachable)                                                                                                |
| `PUT /api/v1/rebalancing/mode` (body `{"mode": "off" \| "advisory" \| "automatic"}`) | no           | `200` `RebalancingSettings`     | `400 INVALID_REQUEST`; `503 DATABASE_ERROR` (nothing stored)                                                                                            |
| `POST /api/v1/rebalancing/recommendations/{recommendationId}/apply`                  | yes          | `202` `RebalanceRecommendation` | `409` (`recommendation-not-proposed` or a move refusal), `404`, `400`, `503 NOT_LEADER`/`PLACEMENT_FAILED`; `500` after the move started (do not retry) |
| `POST /api/v1/rebalancing/recommendations/{recommendationId}/dismiss`                | yes          | `200` `RebalanceRecommendation` | `409 recommendation-not-proposed`, `404`, `400`, `500` (ledger unreadable), `503 NOT_LEADER`                                                            |

The mode write and the two actions are audited (`setRebalancingMode`,
`applyRebalanceRecommendation`, `dismissRebalanceRecommendation`); state changes are announced as the
`REBALANCE_STATE_CHANGED` cluster event. Each model configuration carries `allowAutoMove` (boolean,
default `true`): accepted on `POST /api/v1/models`, optional on `PUT /api/v1/models/{modelName}`
(absent keeps the stored value), returned on model detail, and carried in model export/import
documents (omitted when `true`). `GET /api/v1/cluster/memory` reports `memorySource` per worker
(`nvml`, `simulated`, or absent for unknown); only `nvml` figures can trigger a move.

## Client errors from the control plane

One error rule is cross-cutting rather than per route (`ErrorResponse` in
`control-plane.yaml`): a request body rejected by the content-type parser — before any handler runs —
answers that parser's own 4xx status with `code: INVALID_REQUEST`, the parser's fixed message in
`error`, and no `details`. `400` covers an empty or malformed JSON body, a
`__proto__`/`constructor`-poisoned body and a `Content-Length` mismatch; `415` covers a media type no
parser accepts. A body refused by the transport length limit answers `413` with the platform's own
`Request body too large`. Nothing from the rejected request is echoed, and these replies carry no
`details`. The one exception predates the rule: an over-size document submitted to
`POST /api/v1/model-imports` answers that operation's own `400 IMPORT_DOCUMENT_INVALID` with
`details.reason: too-large`, not a `413` (see
[model export and import](model-export-import.md#validation-and-the-400--409-split)).

## Proxy request limits

The proxy buffers each inference request body before routing it, capped by
`SARDEENZ_PROXY_MAX_BODY_BYTES` (default `33554432`, 32 MiB). A larger body is rejected before
routing with `413` and the proxy's standard error envelope:

```json
{
  "error": {
    "message": "request body exceeds the 33554432-byte limit (SARDEENZ_PROXY_MAX_BODY_BYTES); raise the limit or send a smaller payload",
    "type": "request_too_large"
  }
}
```

This applies to `/openai/*` and `/oip/*` alike. Because the inference API is not a Sardeenz
contract (see above), the limit is operator configuration rather than a versioned contract
value; an OpenShift Route or other router in front of the proxy may enforce its own, lower body
limit.

Two further admission guards share the same envelope. The aggregate of concurrently buffered
bodies is capped per process by `SARDEENZ_PROXY_MAX_BUFFERED_BYTES` (default `268435456`,
256 MiB per replica); a request that would cross it is rejected with `503` and
`type: "overloaded"` (counted per received data frame, so a lying `Content-Length` cannot bypass
it — see the proxy's [buffered-body budget](../../deployment/proxy/README.md#buffered-body-budget)).
And when the operator sets the optional static inference key
(`SARDEENZ_PROXY_INFERENCE_API_KEY`), a request without a valid
`Authorization: Bearer <key>` is rejected with `401` and `type: "authentication_error"` before
the body is read — see the proxy component's
[optional inference API key](../architecture/components/proxy.md#optional-inference-api-key)
section for the shape and the rotation procedure.

## Protocol-family admission

A model is invocable only under the prefix that matches its `protocol` tag — `/openai/v1/...` for
`openai`, `/oip/v2/...` for `oip` (see
[ADR-021](../architecture/adrs/adr-021-protocol-family-path-prefixes.md)). A request under the
other prefix returns the proxy's standard error envelope with status `404`:

```json
{
  "error": {
    "message": "model not found under this protocol family: iris-sklearn",
    "type": "model_not_found"
  }
}
```

The request is never forwarded and a sleeping model is never woken, so the wrong prefix fails fast
instead of waiting out the parking timeout. This applies to the `/oip/v2/models/{model}/ready`
probe as well. The message names only the requested model — never the model's real family.

## Browsing the specs

```bash
# Render one spec as a prerendered Redoc page, then open the file in a browser
# (Redocly is a dev dependency of the repo; `preview-docs` was removed in Redocly v2)
npx redocly build-docs packages/contracts/specs/control-plane.yaml -o /tmp/control-plane.html

# Validate all specs
npm run validate -w @sardeenz/contracts
```

Editing workflow and conventions: [`docs/development/contracts.md`](../development/contracts.md).
