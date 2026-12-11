use axum::routing::{get, post};
use axum::Router;
use tower_http::trace::TraceLayer;

use crate::handlers;
use crate::state::AppState;

/// The proxy inference surface. Nesting under `/openai` and `/oip` strips the
/// prefix from the URI inner handlers see, so forwarded paths are canonical
/// (`/v1/...`, `/v2/...`). Single source of truth shared by main.rs and the
/// integration test harness (`tests/integration/common/proxy_builder.rs`),
/// so prod and tests exercise the same nested/stripped routes (#125).
pub fn build_proxy_router(state: AppState) -> Router {
    let openai = Router::new()
        .route("/v1/chat/completions", post(handlers::handle_inference))
        .route("/v1/completions", post(handlers::handle_inference))
        .route("/v1/models", get(handlers::handle_models));
    let oip = Router::new()
        .route("/v2/models/{model}/infer", post(handlers::handle_oip_infer))
        .route("/v2/models/{model}/ready", get(handlers::handle_oip_ready))
        .route("/v2/models", get(handlers::handle_oip_models));
    Router::new()
        .nest("/openai", openai)
        .nest("/oip", oip)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::auth::inference_key_guard,
        ))
        .with_state(state)
}

/// The production inference app: the shared routes plus the per-request tracing span and the
/// `x-request-id` adoption/echo layer (#342). Layer order is load-bearing — the last `.layer`
/// is outermost, so [`with_correlation`] runs first and the span's `make_span_with` reads the
/// normalised header instead of generating a second id.
///
/// Also used by the integration harness, so production and tests cannot drift on either the
/// routes or the correlation behaviour.
pub fn build_inference_app(state: AppState) -> Router {
    with_correlation(
        build_proxy_router(state.clone()).layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &axum::http::Request<_>| {
                    let request_id = request
                        .headers()
                        .get(crate::request_id::REQUEST_ID_HEADER)
                        .and_then(|v| v.to_str().ok())
                        .map(String::from)
                        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

                    tracing::info_span!(
                        "request",
                        method = %request.method(),
                        path = %request.uri().path(),
                        request_id = %request_id,
                    )
                })
                .on_response(
                    |response: &axum::http::Response<_>,
                     latency: std::time::Duration,
                     _span: &tracing::Span| {
                        tracing::info!(
                            status = response.status().as_u16(),
                            latency_ms = latency.as_millis(),
                            "response"
                        );
                    },
                ),
        ),
    )
}

/// The admin listener (`/healthz`, `/readyz`, `/metrics`, `/drain`). Kept separate from the
/// inference app so the scrape/probe surface never touches `AppState` auth; it still echoes the
/// request id so a probe or scrape can be correlated like any other request.
pub fn build_admin_router(state: AppState) -> Router {
    with_correlation(
        Router::new()
            .route("/healthz", get(crate::health::healthz))
            .route("/readyz", get(crate::health::readyz))
            .route("/metrics", get(handlers::handle_metrics))
            // preStop hook target (#330): distroless has no shell/sleep, so the
            // endpoint-propagation delay is served by holding this response. It
            // stays on the internal admin listener — no new exposure.
            .route(
                "/drain",
                get(|| async {
                    crate::shutdown::prestop_drain(crate::shutdown::PRESTOP_DELAY).await
                }),
            )
            .with_state(state),
    )
}

/// Wrap a router with the `x-request-id` adoption/echo layer. Exported so the integration
/// harness's stub admin routers correlate exactly like [`build_admin_router`].
pub fn with_correlation(router: Router) -> Router {
    router.layer(axum::middleware::from_fn(crate::request_id::correlation_layer))
}
