use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{Request, StatusCode};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use http_body::{Frame, SizeHint};
use metrics::{counter, gauge, histogram};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use crate::body_budget::BudgetGuard;
use crate::error::ProxyError;
use crate::forwarding::{AcceptEncoding, ForwardRequest};
use crate::generated::proxy_control_plane::{ModelState, Protocol, RoutingEntry, RunnerEndpoint};
use crate::parking::{CallbackBody, CallbackGuards};
use crate::routing::resolver::Resolution;
use crate::routing::RoutingLease;
use crate::state::AppState;

/// Response body wrapper that pins a routing generation through the final streamed byte. Merely
/// retaining the lease in the handler future is insufficient: forwarding returns after upstream
/// headers, while an inference body can continue streaming for minutes.
struct LeasedBody {
    inner: Pin<Box<Body>>,
    _routing_lease: RoutingLease,
}

impl LeasedBody {
    fn new(inner: Body, routing_lease: RoutingLease) -> Self {
        Self { inner: Box::pin(inner), _routing_lease: routing_lease }
    }
}

impl http_body::Body for LeasedBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        self.inner.as_mut().poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

fn hold_routing_lease(response: Response, routing_lease: RoutingLease) -> Response {
    let (parts, body) = response.into_parts();
    Response::from_parts(parts, Body::new(LeasedBody::new(body, routing_lease)))
}

/// RAII guard that decrements `sardeenz_proxy_active_connections` on drop,
/// so the gauge is balanced even if the handler future is cancelled.
struct ActiveConnectionGuard;

impl ActiveConnectionGuard {
    fn new() -> Self {
        gauge!("sardeenz_proxy_active_connections").increment(1);
        Self
    }
}

impl Drop for ActiveConnectionGuard {
    fn drop(&mut self) {
        gauge!("sardeenz_proxy_active_connections").decrement(1);
    }
}

/// The two RAII guards an inference request holds for its lifetime: the active-connection gauge
/// and the buffered-body budget (#300). Today they die with the handler future — or, for a
/// parked-stream callback, its `CallbackGuards` split survives inside the committed response
/// body (ADR-049): `buffered_body` is released when the request body has been handed off to the
/// runner, while the connection gauge stays for the connection's life, so the admission budget
/// is not held for a streaming response that has already consumed its buffered bytes.
struct RequestGuards {
    _active: ActiveConnectionGuard,
    _budget: BudgetGuard,
}

/// Outcome of the forwarding attempt, carrying the labels needed for metrics
/// even when the upstream call itself failed (late errors still get
/// model/endpoint labels; only early errors — before an endpoint was
/// selected — go through `Err` without labels).
struct InferenceOutcome {
    response: Response,
    model: Option<String>,
    endpoint: Option<String>,
    /// `None` for a callback response: it commits before any endpoint is chosen, so there is no
    /// request duration to record (the park is already a `parking_duration_seconds` sample).
    forward_start: Option<std::time::Instant>,
}

/// The parts of an admission-approved inference request that every later stage needs. Bundled so
/// the resolve→(callback | park)→forward core stays under the argument-count lint and a callback
/// response can move the whole request into its forward future in one step.
struct InferenceRequest {
    model_name: String,
    parts: axum::http::request::Parts,
    body_bytes: bytes::Bytes,
    protocol: Protocol,
    request_id: String,
}

/// Parse a declared Content-Length; absent, non-UTF8 or unparseable → None.
fn declared_content_length(parts: &axum::http::request::Parts) -> Option<u64> {
    parts
        .headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
}

/// Structured warn at rejection. OpenAI model names live inside the rejected
/// body and must not be fabricated; only log a model when the path supplied one.
fn log_body_too_large(
    surface: &'static str,
    model: Option<&str>,
    content_length: Option<u64>,
    limit: usize,
) {
    match model {
        Some(model) => {
            tracing::warn!(
                surface,
                model,
                content_length,
                limit,
                "request body exceeds SARDEENZ_PROXY_MAX_BODY_BYTES"
            )
        }
        None => tracing::warn!(
            surface,
            content_length,
            limit,
            "request body exceeds SARDEENZ_PROXY_MAX_BODY_BYTES"
        ),
    }
}

/// Structured warn at a buffered-body budget rejection (#300). Same
/// no-model-fabrication rule as `log_body_too_large`: on the OpenAI surface the
/// model name lives inside the unread body, so only log what the path supplied.
fn log_budget_exceeded(
    surface: &'static str,
    model: Option<&str>,
    content_length: Option<u64>,
    budget: usize,
) {
    match model {
        Some(model) => tracing::warn!(
            surface,
            model,
            content_length,
            budget,
            "buffered request bodies exceed SARDEENZ_PROXY_MAX_BUFFERED_BYTES"
        ),
        None => tracing::warn!(
            surface,
            content_length,
            budget,
            "buffered request bodies exceed SARDEENZ_PROXY_MAX_BUFFERED_BYTES"
        ),
    }
}

/// The single 503 rejection for an exhausted buffered-body budget. Used by both
/// the advisory pre-read check and the mid-read classification so the two paths
/// return byte-identical envelopes.
fn buffered_body_exceeded() -> ProxyError {
    ProxyError::BufferedBodyBudgetExceeded(
        "buffered body budget exceeded (SARDEENZ_PROXY_MAX_BUFFERED_BYTES); retry later"
            .to_string(),
    )
}

/// Map a `to_bytes` failure: budget exhaustion → 503 overloaded, overflow → 413
/// with a warn log, anything else → 400.
fn body_read_error(
    error: axum::Error,
    surface: &'static str,
    model: Option<&str>,
    content_length: Option<u64>,
    limit: usize,
    buffered_budget: usize,
) -> ProxyError {
    use std::error::Error as _;
    // The budget marker sits deeper in the chain than `LengthLimitError` (our
    // wrapper's error is re-boxed by `Body::new` and again by `to_bytes`), so it
    // takes a depth-agnostic walk rather than the single `source()` hop below.
    if crate::body_budget::is_budget_exceeded(&error) {
        log_budget_exceeded(surface, model, content_length, buffered_budget);
        return buffered_body_exceeded();
    }
    let overflow = error
        .source()
        .and_then(|source| source.downcast_ref::<http_body_util::LengthLimitError>())
        .is_some();
    if overflow {
        log_body_too_large(surface, model, content_length, limit);
        ProxyError::RequestTooLarge { limit }
    } else {
        ProxyError::BadRequest(format!("invalid request body: {error}"))
    }
}

/// Shared outer metrics wrapper for both infer handlers (openai and oip):
/// records `sardeenz_proxy_requests_total` / `sardeenz_proxy_request_duration_seconds`
/// regardless of success/failure, then produces the HTTP response.
fn finalize(result: Result<InferenceOutcome, ProxyError>) -> Response {
    let (response, model_label, endpoint_label, elapsed) = match result {
        Ok(outcome) => (
            outcome.response,
            outcome.model.unwrap_or_default(),
            outcome.endpoint.unwrap_or_default(),
            outcome.forward_start.map(|start| start.elapsed().as_secs_f64()),
        ),
        Err(err) => {
            // Read the reason before `into_response()` consumes the error (#341). Only
            // admission rejections carry one; client errors and upstream failures do not.
            if let Some(reason) = err.rejection_reason() {
                counter!("sardeenz_proxy_request_rejections_total", "reason" => reason)
                    .increment(1);
            }
            // Unchanged: an admission rejection has always recorded a ~0 s sample.
            (err.into_response(), String::new(), String::new(), Some(0.0))
        }
    };

    let status = response.status().as_u16().to_string();
    counter!(
        "sardeenz_proxy_requests_total",
        "model" => model_label,
        "endpoint" => endpoint_label,
        "status" => status
    )
    .increment(1);
    // A callback response records no request-duration sample (ADR-049): it is a 200 at commit,
    // and a ~0 s sample would drag the latency distribution down.
    if let Some(elapsed) = elapsed {
        histogram!("sardeenz_proxy_request_duration_seconds").record(elapsed);
    }

    response
}

pub async fn handle_inference(State(state): State<AppState>, request: Request<Body>) -> Response {
    let active_guard = ActiveConnectionGuard::new();
    finalize(handle_inference_inner(state, request, active_guard).await)
}

async fn handle_inference_inner(
    state: AppState,
    request: Request<Body>,
    active_guard: ActiveConnectionGuard,
) -> Result<InferenceOutcome, ProxyError> {
    let (parts, body) = request.into_parts();
    let limit = state.config.max_body_bytes;
    let content_length = declared_content_length(&parts);
    // Per-request cap first (#211): a 413 keeps precedence over the aggregate 503.
    if content_length.is_some_and(|len| len > limit as u64) {
        log_body_too_large("openai", None, content_length, limit);
        return Err(ProxyError::RequestTooLarge { limit });
    }
    // Advisory pre-read check against the aggregate budget: fail before buffering
    // up to the budget just to fail. Frame counting below is authoritative, so a
    // lying or absent Content-Length gains nothing.
    if !state.buffered_body_budget.admits(content_length.unwrap_or(0)) {
        log_budget_exceeded("openai", None, content_length, state.config.max_buffered_bytes);
        return Err(buffered_body_exceeded());
    }
    // The guard is held for the whole handler scope — through parking and
    // forwarding — so the buffered bytes stay counted until the body drops.
    let (budgeted, budget_guard) = state.buffered_body_budget.wrap(body);
    let body_bytes = axum::body::to_bytes(Body::new(budgeted), limit).await.map_err(|e| {
        body_read_error(e, "openai", None, content_length, limit, state.config.max_buffered_bytes)
    })?;

    let body_json: serde_json::Value = serde_json::from_slice(&body_bytes)
        .map_err(|e| ProxyError::BadRequest(format!("invalid JSON: {e}")))?;

    let model_name = crate::protocol::extract_model_name(&body_json)
        .ok_or_else(|| ProxyError::BadRequest("missing or invalid 'model' field".to_string()))?;
    let wants_stream =
        body_json.get("stream").and_then(serde_json::Value::as_bool).unwrap_or(false);
    drop(body_json);

    // Inserted by the correlation layer, which runs outermost on every route (#342).
    let request_id = parts
        .extensions
        .get::<crate::request_id::RequestId>()
        .map(|id| id.0.clone())
        .unwrap_or_default();
    let guards = RequestGuards { _active: active_guard, _budget: budget_guard };

    let request =
        InferenceRequest { model_name, parts, body_bytes, protocol: Protocol::Openai, request_id };
    run_inference(state, request, wants_stream, guards).await
}

/// V2 (OIP) inference: `POST /oip/v2/models/{model}/infer`. The model name
/// comes from the URL path rather than the request body.
pub async fn handle_oip_infer(
    State(state): State<AppState>,
    Path(model): Path<String>,
    request: Request<Body>,
) -> Response {
    let active_guard = ActiveConnectionGuard::new();
    finalize(handle_oip_infer_inner(state, model, request, active_guard).await)
}

async fn handle_oip_infer_inner(
    state: AppState,
    model: String,
    request: Request<Body>,
    active_guard: ActiveConnectionGuard,
) -> Result<InferenceOutcome, ProxyError> {
    let model_name = crate::protocol::extract_model_name_from_path(&model).ok_or_else(|| {
        ProxyError::BadRequest("missing or invalid model path segment".to_string())
    })?;

    let (parts, body) = request.into_parts();
    let limit = state.config.max_body_bytes;
    let content_length = declared_content_length(&parts);
    if content_length.is_some_and(|len| len > limit as u64) {
        log_body_too_large("oip", Some(model_name.as_str()), content_length, limit);
        return Err(ProxyError::RequestTooLarge { limit });
    }
    if !state.buffered_body_budget.admits(content_length.unwrap_or(0)) {
        log_budget_exceeded(
            "oip",
            Some(model_name.as_str()),
            content_length,
            state.config.max_buffered_bytes,
        );
        return Err(buffered_body_exceeded());
    }
    let (budgeted, budget_guard) = state.buffered_body_budget.wrap(body);
    let body_bytes = axum::body::to_bytes(Body::new(budgeted), limit).await.map_err(|e| {
        body_read_error(
            e,
            "oip",
            Some(model_name.as_str()),
            content_length,
            limit,
            state.config.max_buffered_bytes,
        )
    })?;

    // The OIP body is not parsed (the model comes from the path). `stream` is the only signal
    // either surface has, so a malformed body simply means "not streaming".
    let wants_stream = serde_json::from_slice::<serde_json::Value>(&body_bytes)
        .ok()
        .and_then(|json| json.get("stream").and_then(serde_json::Value::as_bool))
        .unwrap_or(false);

    let request_id = parts
        .extensions
        .get::<crate::request_id::RequestId>()
        .map(|id| id.0.clone())
        .unwrap_or_default();
    let guards = RequestGuards { _active: active_guard, _budget: budget_guard };

    let request =
        InferenceRequest { model_name, parts, body_bytes, protocol: Protocol::Oip, request_id };
    run_inference(state, request, wants_stream, guards).await
}

/// 503 for a request declined by an admission check. Status and error `type`
/// stay `model_unavailable` in both cases; only the message names the real
/// cause, so a drain-time 503 is not read as a Redis outage (#330).
fn not_ready_error(state: &AppState) -> ProxyError {
    if state.is_shutting_down() {
        ProxyError::ModelUnavailable(
            "proxy is shutting down; retry later or use another replica".to_string(),
        )
    } else {
        ProxyError::ModelUnavailable("routing state is not connected".to_string())
    }
}

/// Resolve→(callback | park)→forward core shared by the openai and oip infer handlers.
/// `request.protocol` is the family of the surface the request arrived on; both admission checks
/// use it. `wants_stream` is this request's own `"stream": true` (ADR-049).
async fn run_inference(
    state: AppState,
    request: InferenceRequest,
    wants_stream: bool,
    guards: RequestGuards,
) -> Result<InferenceOutcome, ProxyError> {
    // A disconnected proxy intentionally stops admitting inference. Serving from a stale cache
    // would let a move's cutover barrier miss this process while it continues selecting the old
    // runner.
    if !state.is_ready().await {
        return Err(not_ready_error(&state));
    }

    let resolution = state.resolver.resolve(&request.model_name, request.protocol).await?;

    // `Some(fire_wake)` when this request must wait for a wake; `None` for an active model.
    let fire_wake = match &resolution {
        Resolution::Sleeping(_) => Some(true),
        Resolution::Starting(_) => Some(false),
        Resolution::Active(_) => None,
    };

    if let Some(fire_wake) = fire_wake {
        // ADR-049: a *streaming* request that has to wait commits `200 text/event-stream` here
        // and hands the wait to the response body, so the client can tell waking from hung. A
        // non-streaming request (or `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS=0`) keeps today's
        // silent park and its ordinary 503.
        if wants_stream && state.config.parking.callback_interval > Duration::ZERO {
            return Ok(callback_outcome(state, request, fire_wake, guards));
        }
        state
            .parking
            .park(&request.model_name, fire_wake, request.body_bytes.len(), &request.request_id)
            .await?;
    }

    // Captured after parking resolves so the recorded duration excludes any
    // time spent waiting for a sleeping/starting model to wake.
    forward_after_park(state, request, std::time::Instant::now(), AcceptEncoding::Caller).await
}

/// Everything after the park resolves: forwarding permit, routing lease, drain/protocol/state
/// rechecks, endpoint pick, forward, breaker accounting, and the lease pinned into the body.
/// Unchanged behaviour; it is a function so a callback response can own it as its second stage.
/// `accept_encoding` is the only per-caller difference: an ordinary request forwards the caller's
/// own `Accept-Encoding`, the parked-stream callback asks for `identity` (ADR-049 decision 6).
async fn forward_after_park(
    state: AppState,
    request: InferenceRequest,
    forward_start: std::time::Instant,
    accept_encoding: AcceptEncoding,
) -> Result<InferenceOutcome, ProxyError> {
    let InferenceRequest { model_name, parts, body_bytes, protocol, request_id } = request;
    // Reserve a forwarding permit AFTER parking resolves (so a parked request
    // never holds one while it waits for a sleeping model to wake — see
    // ForwardingLimiter docs) and BEFORE endpoint selection/forwarding. Held
    // until this function returns, releasing the permit on every exit path
    // including cancellation.
    let _forward_guard = state.forwarding_limiter.try_acquire(&model_name)?;

    // Pin the current per-model routing generation only after the forwarding permit is held.
    // Destructive map updates wait for this lease through the upstream response before a proxy
    // acknowledges their propagation barrier.
    let routing_lease = state
        .routing_cache
        .get_with_lease(&model_name)
        .await
        .ok_or_else(|| ProxyError::ModelNotFound(model_name.clone()))?;
    // Close the race where Redis disconnects after the admission check but before this request
    // acquires its routing generation. Disconnect cleanup waits on existing leases; a request
    // that acquired only after that wait began must observe not-ready and decline the old route.
    // Drain-blind by design (#330): a request parked before SIGTERM was already admitted, and D6
    // promises it resolves normally — served, or its ordinary parking 503.
    if !state.routing_state_ready() {
        return Err(ProxyError::ModelUnavailable("routing state is not connected".to_string()));
    }
    let entry = &routing_lease.entry;

    // A protocol-only change of an ACTIVE entry swaps the value with no quiescence barrier:
    // RoutingMapCache::requires_quiescence inspects state and endpoint identity only (routing/map.rs),
    // so a lease acquired after such a swap can carry the other family's tag. Re-check under the
    // lease before selecting an endpoint; a cross-family entry is "not here", not a 503.
    if entry.protocol != protocol {
        return Err(ProxyError::ModelNotFoundUnderProtocol(model_name.clone()));
    }

    if entry.state != ModelState::Active {
        return Err(ProxyError::ModelUnavailable(format!(
            "{model_name} is no longer active (state: {:?})",
            entry.state
        )));
    }

    // Build candidates with a NON-mutating availability check, so we do not
    // strand a probe on any endpoint the balancer won't select (#93).
    let mut candidates: Vec<_> = entry
        .endpoints
        .iter()
        .filter(|ep| state.circuit_breaker.is_available(&endpoint_key(ep)))
        .cloned()
        .collect();

    // Reserve the half-open probe on the endpoint the balancer picks. If
    // another task claimed it between is_available and here, drop that
    // candidate and re-pick — a lost probe race is NOT a 503. Bounded because
    // each miss removes one candidate; when none remain, pick() → None →
    // AllEndpointsUnhealthy. The loop yields the picked endpoint together with
    // the key that claimed its probe — that key is then reused for the breaker,
    // the metrics label and the log.
    let (endpoint, ep_key, probe_guard) = loop {
        let picked = state
            .balancer
            .pick(&candidates)
            .ok_or_else(|| ProxyError::AllEndpointsUnhealthy(model_name.clone()))?
            .clone();
        // Format the selected endpoint's key once: this is the string that claims
        // the probe and is then reused as the breaker key, the metrics label and
        // the logged endpoint.
        let key = endpoint_key(&picked);
        match state.circuit_breaker.try_acquire_probe(&key) {
            Some(guard) => break (picked, key, guard),
            None => candidates.retain(|ep| endpoint_key(ep) != key),
        }
    };

    // Preserve query string via path_and_query
    let path = parts.uri.path_and_query().map(|pq| pq.as_str()).unwrap_or(parts.uri.path());

    // Record inference recency regardless of upstream outcome — a model
    // receiving traffic (even 5xx) is still actively in use for LRU purposes.
    state.inference_tracker.record(&model_name).await;

    let forward_request = ForwardRequest {
        endpoint: &endpoint,
        path,
        method: parts.method,
        headers: &parts.headers,
        body: body_bytes,
        request_id: &request_id,
        accept_encoding,
    };
    match state.forwarding_client.forward(forward_request).await {
        Ok(response) => {
            if response.status().is_server_error() {
                state.circuit_breaker.record_failure(&ep_key);
            } else {
                state.circuit_breaker.record_success(&ep_key);
            }
            probe_guard.disarm();
            Ok(InferenceOutcome {
                response: hold_routing_lease(response, routing_lease),
                model: Some(model_name),
                endpoint: Some(ep_key),
                forward_start: Some(forward_start),
            })
        }
        Err(e) => {
            state.circuit_breaker.record_failure(&ep_key);
            probe_guard.disarm();
            // Log the raw error (may embed the internal endpoint URL) server-side
            // only; the client-facing error must not disclose cluster topology.
            tracing::warn!(endpoint = %ep_key, error = %e, "upstream request failed");
            Ok(InferenceOutcome {
                response: ProxyError::Upstream("upstream request failed".to_string())
                    .into_response(),
                model: Some(model_name),
                endpoint: Some(ep_key),
                forward_start: Some(forward_start),
            })
        }
    }
}

/// Builds a committed parked-stream response and the outcome `finalize` records for it (ADR-049):
///
/// `200`, `content-type: text/event-stream`, `cache-control: no-cache`, `x-accel-buffering: no`,
/// body = `CallbackBody` owning (a) the park future, (b) the whole forwarding step, (c) the
/// request's RAII guards split as `CallbackGuards` (the buffered-body credit is released when
/// the runner response arrives; the connection gauge stays for the connection's life).
/// `x-request-id` is added by `correlation_layer`, which runs outermost.
fn callback_outcome(
    state: AppState,
    request: InferenceRequest,
    fire_wake: bool,
    guards: RequestGuards,
) -> InferenceOutcome {
    let interval = state.config.parking.callback_interval;
    let body_len = request.body_bytes.len();

    // The park future owns clones so it can outlive this handler: the response body owns it now.
    let parking = state.parking.clone();
    let park_model = request.model_name.clone();
    let park_request_id = request.request_id.clone();
    let park: BoxFuture<'static, Result<(), ProxyError>> =
        Box::pin(
            async move { parking.park(&park_model, fire_wake, body_len, &park_request_id).await },
        );

    // Both labels are clones taken while `request` still lives here: the forward future below
    // takes ownership of it.
    let label_model = request.model_name.clone(); // the metrics `model` label
    let comment_model = request.model_name.clone(); // the wire comment (CallbackBody sanitises it)

    // The post-park step, built here so `InferenceOutcome`'s metric labels stay private to this
    // module: the body only ever sees the `Response`.
    let forward: BoxFuture<'static, Result<Response, ProxyError>> = Box::pin(async move {
        // `Identity`, not the caller's header: this response committed an identity-encoded
        // `text/event-stream`, so a negotiated compressed body would be refused as
        // `upstream_error` after a successful wake (ADR-049 decision 6).
        forward_after_park(state, request, std::time::Instant::now(), AcceptEncoding::Identity)
            .await
            .map(|outcome| outcome.response)
    });

    let guards = CallbackGuards::new(guards._active, guards._budget);
    let mut response =
        Response::new(Body::new(CallbackBody::new(comment_model, interval, park, forward, guards)));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        axum::http::HeaderValue::from_static("text/event-stream"),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-cache"),
    );
    headers.insert("x-accel-buffering", axum::http::HeaderValue::from_static("no"));

    InferenceOutcome { response, model: Some(label_model), endpoint: None, forward_start: None }
}

pub async fn handle_models(State(state): State<AppState>) -> impl IntoResponse {
    let models = crate::protocol::list_models(&state.routing_cache).await;
    axum::Json(models)
}

pub async fn handle_oip_models(State(state): State<AppState>) -> impl IntoResponse {
    axum::Json(crate::protocol::list_models_v2(&state.routing_cache).await)
}

/// V2 (OIP) readiness probe: `GET /oip/v2/models/{model}/ready`. Deliberately
/// does NOT park or trigger a wake — a readiness probe that silently
/// cold-starts a sleeping model would make health-checking clients an
/// accidental wake trigger. A SLEEPING/STARTING/DRAINING/ERROR model answers
/// 503 straight from the routing map; only an ACTIVE model's probe is
/// forwarded to the runner. An entry tagged with the other protocol family
/// answers 404 without probing (#246).
pub async fn handle_oip_ready(
    State(state): State<AppState>,
    Path(model): Path<String>,
    request: Request<Body>,
) -> Response {
    match handle_oip_ready_inner(state, model, request).await {
        Ok(response) => response,
        Err(err) => err.into_response(),
    }
}

async fn handle_oip_ready_inner(
    state: AppState,
    model: String,
    request: Request<Body>,
) -> Result<Response, ProxyError> {
    if !state.is_ready().await {
        return Err(not_ready_error(&state));
    }
    let model_name = crate::protocol::extract_model_name_from_path(&model).ok_or_else(|| {
        ProxyError::BadRequest("missing or invalid model path segment".to_string())
    })?;

    let routing_lease = state
        .routing_cache
        .get_with_lease(&model_name)
        .await
        .ok_or_else(|| ProxyError::ModelNotFound(model_name.clone()))?;
    // Same drain-blind recheck as `run_inference` (#330): this exists to close the Redis
    // disconnect race between admission and lease acquisition, so a probe admitted before
    // SIGTERM is not turned into a 503 by the drain flag alone. A genuine disconnect still
    // clears `redis_connected`, which `routing_state_ready` always sees.
    if !state.routing_state_ready() {
        return Err(ProxyError::ModelUnavailable("routing state is not connected".to_string()));
    }
    let entry = &routing_lease.entry;

    // Readiness is admitted only for an entry in the family this prefix names (#246, ADR-021
    // Decision 3). The other family's model is "not here" (404), not "not ready" (503), and the
    // probe is never forwarded to a wrong-protocol engine (Decision 6: no park, no wake).
    if entry.protocol != Protocol::Oip {
        return Err(ProxyError::ModelNotFoundUnderProtocol(model_name.clone()));
    }

    if entry.state != ModelState::Active {
        let body = serde_json::json!({
            "ready": false,
            "model": model_name,
            "message": "model is not active; it wakes on inference",
        });
        return Ok((StatusCode::SERVICE_UNAVAILABLE, axum::Json(body)).into_response());
    }

    let endpoint = select_endpoint(&state, entry)
        .ok_or_else(|| ProxyError::AllEndpointsUnhealthy(model_name.clone()))?;

    let (parts, _body) = request.into_parts();
    let path = parts.uri.path_and_query().map(|pq| pq.as_str()).unwrap_or(parts.uri.path());
    let request_id = parts
        .extensions
        .get::<crate::request_id::RequestId>()
        .map(|id| id.0.clone())
        .unwrap_or_default();

    let response = state
        .forwarding_client
        .forward(ForwardRequest {
            endpoint: &endpoint,
            path,
            method: parts.method,
            headers: &parts.headers,
            body: bytes::Bytes::new(),
            request_id: &request_id,
            accept_encoding: AcceptEncoding::Caller,
        })
        .await
        .map_err(|e| {
            // A readiness probe must not perturb circuit-breaker state — no
            // record_failure/record_success here, unlike run_inference.
            tracing::warn!(model = %model_name, error = %e, "oip readiness probe forwarding failed");
            ProxyError::Upstream("upstream request failed".to_string())
        })?;
    Ok(hold_routing_lease(response, routing_lease))
}

/// Circuit-breaker identity of a runner endpoint and the value of the `endpoint`
/// metrics label. The `host:port` rendering is load-bearing and must stay
/// byte-identical: `CircuitBreaker` keys every circuit by this string
/// (`forwarding/circuit_breaker.rs:111,134`) and the request histogram is labelled
/// with it (`handlers.rs:151,162`), so any change collapses/creates breakers and
/// moves label cardinality.
fn endpoint_key(endpoint: &RunnerEndpoint) -> String {
    format!("{}:{}", endpoint.host, endpoint.port)
}

/// Non-mutating endpoint selection for a readiness probe: filters by circuit
/// breaker availability, then load-balances, WITHOUT claiming a half-open
/// probe slot (unlike `run_inference`, which does — see its comments).
fn select_endpoint(state: &AppState, entry: &RoutingEntry) -> Option<RunnerEndpoint> {
    let candidates: Vec<_> = entry
        .endpoints
        .iter()
        .filter(|ep| state.circuit_breaker.is_available(&endpoint_key(ep)))
        .cloned()
        .collect();

    state.balancer.pick(&candidates).cloned()
}

pub async fn handle_metrics(State(state): State<AppState>) -> impl IntoResponse {
    let body = state.metrics_handle.render();
    (
        StatusCode::OK,
        [(axum::http::header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::generated::proxy_control_plane::{Protocol, RoutingEntry, RunnerEndpoint};
    use crate::routing::RoutingMapCache;

    fn routing_entry(weight: u32) -> RoutingEntry {
        RoutingEntry {
            model_name: "streaming-model".to_string(),
            state: ModelState::Active,
            protocol: Protocol::Openai,
            endpoints: vec![RunnerEndpoint {
                host: "127.0.0.1".to_string(),
                port: 8000,
                weight,
                healthy: true,
                runner_id: None,
            }],
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            metadata: None,
        }
    }

    #[test]
    fn endpoint_key_is_host_colon_port_verbatim() {
        let ep = |host: &str, port: u16| RunnerEndpoint {
            host: host.to_string(),
            port,
            weight: 1,
            healthy: true,
            runner_id: None,
        };
        assert_eq!(endpoint_key(&ep("127.0.0.1", 8000)), "127.0.0.1:8000");
        // Deliberately NOT "[::1]:8000": the breaker key and metrics label have always
        // been the raw `host:port` join, and changing it silently would orphan every
        // existing circuit and split the label series.
        assert_eq!(endpoint_key(&ep("::1", 8000)), "::1:8000");
    }

    #[tokio::test]
    async fn response_body_holds_routing_generation_until_dropped() {
        let cache = RoutingMapCache::new();
        cache.replace(HashMap::from([("streaming-model".to_string(), routing_entry(1))])).await;
        let lease = cache.get_with_lease("streaming-model").await.unwrap();
        let response = hold_routing_lease(Response::new(Body::empty()), lease);

        let replacing = {
            let cache = cache.clone();
            tokio::spawn(async move {
                cache
                    .replace(HashMap::from([("streaming-model".to_string(), routing_entry(0))]))
                    .await;
            })
        };
        tokio::task::yield_now().await;
        assert!(!replacing.is_finished());

        drop(response);
        replacing.await.unwrap();
    }

    /// The rejection counter is a dedicated series (#341): every admission
    /// rejection increments it under its fixed reason label, and a non-rejection
    /// error (4xx family, upstream failure) never does.
    #[test]
    fn finalize_counts_admission_rejections_by_reason() {
        let recorder = crate::health::metrics::prometheus_builder().build_recorder();
        let handle = recorder.handle();

        metrics::with_local_recorder(&recorder, || {
            let response = finalize(Err(ProxyError::ParkingLimitReached("m".to_string())));
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            let response = finalize(Err(ProxyError::BufferedBodyBudgetExceeded("budget".into())));
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            // Not a rejection: must not create a series.
            let _ = finalize(Err(ProxyError::ModelNotFound("m".to_string())));
            let _ = finalize(Err(ProxyError::BadRequest("bad".to_string())));
        });

        let rendered = handle.render();
        assert!(
            rendered.contains(
                r#"sardeenz_proxy_request_rejections_total{reason="parking_limit_reached"} 1"#
            ),
            "expected the parking rejection under its reason label: {rendered}"
        );
        assert!(
            rendered.contains(r#"sardeenz_proxy_request_rejections_total{reason="body_budget"} 1"#),
            "expected the budget rejection under its own reason label: {rendered}"
        );
        assert!(
            !rendered.contains(r#"reason="model_unavailable""#)
                && !rendered.contains(r#"reason="model_not_found""#),
            "4xx responses must not be counted as rejections: {rendered}"
        );
    }
}
