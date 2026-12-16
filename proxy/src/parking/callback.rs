//! Parked-stream callback body (ADR-049): a *streaming* request for a SLEEPING/STARTING model
//! commits `200 text/event-stream` at admission and reports the wake on the wire as SSE comments.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Body;
use axum::http::Response;
use bytes::Bytes;
use futures_util::future::BoxFuture;
use http_body::{Frame, SizeHint};
use metrics::counter;
use tokio::time::Sleep;

use crate::error::ProxyError;

/// First frame of every callback response, before the park future is polled at all.
const WAKING_PREFIX: &str = ": sardeenz:waking ";
/// Emitted every configured interval while parked; never after the runner's first frame.
const KEEPALIVE_FRAME: &[u8] = b": sardeenz:keepalive\n\n";
/// Terminal frame of a failed callback; the stream then closes with no `data: [DONE]`.
const ERROR_PREFIX: &str = ": sardeenz:error ";
/// Upper bound for a keepalive deadline `Instant + Duration` cannot represent. Mirrors
/// `tokio::time::sleep`, which degrades an unrepresentable delay the same way (its "far future"
/// is ~30 years out); a parked stream never waits a fraction of it.
const MAX_KEEPALIVE_DELAY: Duration = Duration::from_secs(30 * 365 * 86_400);

/// Replaces every character outside `[A-Za-z0-9._:/-]` with `?`.
///
/// The model name is a validated configuration name, but it reaches a wire format whose frame
/// terminator is `\n`: a stray CR/LF would inject a frame (sanitise by whitelist, ADR-033).
pub fn sanitize_model_for_comment(model: &str) -> String {
    model
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-') {
                c
            } else {
                '?'
            }
        })
        .collect()
}

/// Outcome label for `sardeenz_proxy_parked_callback_total` — a closed set, total over every
/// variant (a park can fail with any of them).
fn parked_callback_result(err: &ProxyError) -> &'static str {
    match err {
        ProxyError::ModelNotFound(_) | ProxyError::ModelNotFoundUnderProtocol(_) => {
            "model_not_found"
        }
        ProxyError::ModelUnavailable(_) => "model_unavailable",
        ProxyError::ParkingTimeout(_) => "parking_timeout",
        ProxyError::ParkingLimitReached(_) => "parking_limit_reached",
        ProxyError::AllEndpointsUnhealthy(_) => "all_endpoints_unhealthy",
        ProxyError::Overloaded(_) | ProxyError::BufferedBodyBudgetExceeded(_) => "overloaded",
        ProxyError::Upstream(_) => "upstream_error",
        ProxyError::BadRequest(_)
        | ProxyError::Unauthorized
        | ProxyError::RequestTooLarge { .. }
        | ProxyError::Redis(_)
        | ProxyError::Internal(_) => "internal_error",
    }
}

enum Stage {
    /// Holds both futures unpolled: the first `poll_frame` yields the waking comment and must not
    /// touch the park future (that ordering is the wire contract).
    Wake {
        park: BoxFuture<'static, Result<(), ProxyError>>,
        forward: BoxFuture<'static, Result<Response<Body>, ProxyError>>,
    },
    /// Park in flight; `keepalive` interleaves here.
    Park {
        park: BoxFuture<'static, Result<(), ProxyError>>,
        forward: BoxFuture<'static, Result<Response<Body>, ProxyError>>,
    },
    /// Awaiting the forwarding step: permit, lease, rechecks, endpoint pick, upstream call.
    Forward(BoxFuture<'static, Result<Response<Body>, ProxyError>>),
    /// The runner's own SSE body (`LeasedBody`, so the routing generation stays pinned).
    Stream(Pin<Box<Body>>),
    /// One terminal comment frame, then `Done`.
    Terminal(Bytes),
    Done,
}

pub struct CallbackBody {
    /// Already sanitised — see `sanitize_model_for_comment`.
    model: String,
    stage: Stage,
    interval: Duration,
    /// Reset after every keepalive. Only polled in `Stage::Park`.
    keepalive: Pin<Box<Sleep>>,
    /// Opaque RAII bundle from the handler (`ActiveConnectionGuard` + `BudgetGuard`, #300): these
    /// used to die with the handler future, but the handler now returns at commit while the park
    /// and the forwarded stream live on, so the body owns them. `Box<dyn Send>` keeps this module
    /// free of any knowledge of them.
    _guards: Box<dyn Send>,
}

impl CallbackBody {
    pub fn new(
        model: String,
        interval: Duration,
        park: BoxFuture<'static, Result<(), ProxyError>>,
        forward: BoxFuture<'static, Result<Response<Body>, ProxyError>>,
        guards: impl Send + 'static,
    ) -> Self {
        Self {
            model: sanitize_model_for_comment(&model),
            stage: Stage::Wake { park, forward },
            interval,
            keepalive: Box::pin(tokio::time::sleep(interval)),
            _guards: Box::new(guards),
        }
    }

    fn waking_frame(&self) -> Bytes {
        Bytes::from(format!("{WAKING_PREFIX}{}\n\n", self.model))
    }

    /// Terminal frame for a `ProxyError`: counts the outcome and, when the error is an admission
    /// rejection, the existing `reason` series too (the status was 200, the alert set must still
    /// see a failed wake).
    fn error_frame(&self, err: &ProxyError) -> Bytes {
        counter!("sardeenz_proxy_parked_callback_total", "result" => parked_callback_result(err))
            .increment(1);
        if let Some(reason) = err.rejection_reason() {
            counter!("sardeenz_proxy_request_rejections_total", "reason" => reason).increment(1);
        }
        Bytes::from(format!("{ERROR_PREFIX}{}\n\n", err.sse_code()))
    }

    /// Terminal frame for a post-commit upstream failure: a non-5xx-free path with no
    /// `ProxyError` to name. No rejection counter (matches `rejection_reason() == None` for
    /// `ProxyError::Upstream`).
    fn upstream_error_frame(&self) -> Bytes {
        counter!("sardeenz_proxy_parked_callback_total", "result" => "upstream_error").increment(1);
        Bytes::from(format!("{ERROR_PREFIX}upstream_error\n\n"))
    }

    /// Polls the keepalive timer; resets it when it fires.
    fn keepalive_fired(&mut self, cx: &mut Context<'_>) -> bool {
        if self.keepalive.as_mut().poll(cx).is_ready() {
            self.keepalive
                .as_mut()
                .reset(keepalive_deadline(tokio::time::Instant::now(), self.interval));
            true
        } else {
            false
        }
    }
}

/// The next keepalive's deadline: `now + interval`, saturating instead of panicking when the
/// interval is not representable (`SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` parses up to
/// `u64::MAX`; `Instant + Duration` panics on overflow).
fn keepalive_deadline(now: tokio::time::Instant, interval: Duration) -> tokio::time::Instant {
    now.checked_add(interval).unwrap_or_else(|| now + MAX_KEEPALIVE_DELAY)
}

impl http_body::Body for CallbackBody {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        // `CallbackBody` is `Unpin` (every field is), so taking `&mut self` is sound.
        let this = self.get_mut();
        loop {
            match std::mem::replace(&mut this.stage, Stage::Done) {
                Stage::Wake { park, forward } => {
                    this.stage = Stage::Park { park, forward };
                    return Poll::Ready(Some(Ok(Frame::data(this.waking_frame()))));
                }
                Stage::Park { mut park, forward } => match park.as_mut().poll(cx) {
                    Poll::Pending => {
                        if this.keepalive_fired(cx) {
                            this.stage = Stage::Park { park, forward };
                            return Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(
                                KEEPALIVE_FRAME,
                            )))));
                        }
                        this.stage = Stage::Park { park, forward };
                        return Poll::Pending;
                    }
                    Poll::Ready(Ok(())) => {
                        // Fall through and poll the forwarding future in this same call.
                        this.stage = Stage::Forward(forward);
                    }
                    Poll::Ready(Err(err)) => {
                        this.stage = Stage::Terminal(this.error_frame(&err));
                    }
                },
                Stage::Forward(mut forward) => match forward.as_mut().poll(cx) {
                    Poll::Pending => {
                        this.stage = Stage::Forward(forward);
                        return Poll::Pending;
                    }
                    Poll::Ready(Err(err)) => {
                        this.stage = Stage::Terminal(this.error_frame(&err));
                    }
                    Poll::Ready(Ok(response)) => {
                        // The committed stream cannot carry a JSON body: a non-success status or a
                        // non-SSE content type is reported as a stream event, never spliced in.
                        // The breaker already recorded a 5xx inside `forward_after_park`.
                        let status = response.status();
                        let content_type = response
                            .headers()
                            .get(axum::http::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok());
                        let is_sse = content_type.is_some_and(|v| v.contains("text/event-stream"));
                        if !status.is_success() || !is_sse {
                            // The client learns only the fixed `upstream_error` code and this
                            // outcome carries no `reason` series, so the status and content type
                            // exist server-side only. Never the runner's body or endpoint URL.
                            tracing::warn!(
                                model = %this.model,
                                status = status.as_u16(),
                                content_type = content_type.unwrap_or("<none>"),
                                "parked stream: runner answered a non-SSE or non-success response"
                            );
                            this.stage = Stage::Terminal(this.upstream_error_frame());
                        } else {
                            counter!(
                                "sardeenz_proxy_parked_callback_total", "result" => "woke"
                            )
                            .increment(1);
                            this.stage = Stage::Stream(Box::pin(response.into_parts().1));
                        }
                    }
                },
                Stage::Stream(mut body) => match body.as_mut().poll_frame(cx) {
                    Poll::Ready(Some(Ok(frame))) => {
                        this.stage = Stage::Stream(body);
                        return Poll::Ready(Some(Ok(frame)));
                    }
                    Poll::Ready(Some(Err(err))) => {
                        // Mid-stream upstream failure: truncate honestly, count nothing new.
                        return Poll::Ready(Some(Err(err)));
                    }
                    Poll::Ready(None) => return Poll::Ready(None),
                    Poll::Pending => {
                        this.stage = Stage::Stream(body);
                        return Poll::Pending;
                    }
                },
                Stage::Terminal(frame) => {
                    return Poll::Ready(Some(Ok(Frame::data(frame))));
                }
                Stage::Done => return Poll::Ready(None),
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        matches!(self.stage, Stage::Done)
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::default()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use http_body::Body as _;

    use super::*;
    use crate::health::metrics::prometheus_builder;

    fn poll_frame(body: &mut CallbackBody) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        let waker = futures_util::task::noop_waker();
        let mut cx = Context::from_waker(&waker);
        Pin::new(body).poll_frame(&mut cx)
    }

    /// The next frame's bytes; a `Pending` or an end of stream is a test failure.
    fn next_frame(body: &mut CallbackBody) -> Bytes {
        match poll_frame(body) {
            Poll::Ready(Some(Ok(frame))) => frame.into_data().expect("a data frame"),
            Poll::Ready(Some(Err(err))) => panic!("body error: {err}"),
            Poll::Ready(None) => panic!("expected a frame, got end of stream"),
            Poll::Pending => panic!("expected a frame, got Pending"),
        }
    }

    fn assert_pending(body: &mut CallbackBody) {
        assert!(matches!(poll_frame(body), Poll::Pending), "expected Pending");
    }

    fn pending_park() -> BoxFuture<'static, Result<(), ProxyError>> {
        Box::pin(std::future::pending::<Result<(), ProxyError>>())
    }

    fn pending_forward() -> BoxFuture<'static, Result<Response<Body>, ProxyError>> {
        Box::pin(std::future::pending::<Result<Response<Body>, ProxyError>>())
    }

    fn parked_body(model: &str, interval: Duration) -> CallbackBody {
        CallbackBody::new(model.to_string(), interval, pending_park(), pending_forward(), ())
    }

    fn sse_response(body: &'static str) -> Response<Body> {
        let mut response = Response::new(Body::from(body));
        response.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream"),
        );
        response
    }

    #[tokio::test(start_paused = true)]
    async fn frames_are_byte_exact() {
        // Waking and keepalive.
        let mut body = parked_body("llama-3", Duration::from_millis(10));
        let waking = next_frame(&mut body);
        assert_eq!(waking, Bytes::from_static(b": sardeenz:waking llama-3\n\n"));
        assert!(!waking.contains(&b'\r'), "a CR would corrupt the SSE frame");
        tokio::time::advance(Duration::from_millis(11)).await;
        let keepalive = next_frame(&mut body);
        assert_eq!(keepalive, Bytes::from_static(b": sardeenz:keepalive\n\n"));
        assert!(!keepalive.contains(&b'\r'), "a CR would corrupt the SSE frame");

        // Terminal error frame, in place of a 503 (ADR-049).
        let mut body = CallbackBody::new(
            "llama-3".to_string(),
            Duration::from_millis(10),
            Box::pin(async { Err(ProxyError::ParkingTimeout("m".to_string())) }),
            pending_forward(),
            (),
        );
        next_frame(&mut body);
        let error = next_frame(&mut body);
        assert_eq!(error, Bytes::from_static(b": sardeenz:error parking_timeout\n\n"));
        assert!(!error.contains(&b'\r'), "a CR would corrupt the SSE frame");
    }

    #[test]
    fn keepalive_deadline_saturates_instead_of_panicking_on_an_absurd_interval() {
        let now = tokio::time::Instant::now();
        assert_eq!(keepalive_deadline(now, Duration::from_secs(5)), now + Duration::from_secs(5));
        // `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS` accepts `u64::MAX`; a plain `now + interval`
        // would panic here.
        let saturated = keepalive_deadline(now, Duration::from_secs(u64::MAX));
        assert!(saturated > now);
    }

    #[tokio::test]
    async fn model_name_is_sanitised_for_the_comment_field() {
        assert_eq!(sanitize_model_for_comment("a\rb\nc d"), "a?b?c?d");
        assert_eq!(
            sanitize_model_for_comment("org/model-3:latest_v1.2"),
            "org/model-3:latest_v1.2"
        );

        let body = parked_body("a\rb\nc", Duration::from_secs(5));
        let frame = body.waking_frame();
        let text = std::str::from_utf8(&frame).expect("ASCII frame");
        assert_eq!(text, ": sardeenz:waking a?b?c\n\n");
        assert_eq!(text.matches("\n\n").count(), 1, "exactly one frame terminator");
        assert!(!text.contains('\r'));
    }

    #[tokio::test]
    async fn waking_frame_is_yielded_before_the_park_future_is_polled() {
        let polled = Arc::new(AtomicBool::new(false));
        let flag = polled.clone();
        let park: BoxFuture<'static, Result<(), ProxyError>> = Box::pin(async move {
            flag.store(true, Ordering::SeqCst);
            std::future::pending::<Result<(), ProxyError>>().await
        });
        let mut body = CallbackBody::new(
            "llama-3".to_string(),
            Duration::from_secs(5),
            park,
            pending_forward(),
            (),
        );

        assert_eq!(next_frame(&mut body), Bytes::from_static(b": sardeenz:waking llama-3\n\n"));
        assert!(!polled.load(Ordering::SeqCst), "the wake comment must precede the park");
        assert_pending(&mut body);
        assert!(polled.load(Ordering::SeqCst), "the second poll must drive the park future");
    }

    #[tokio::test(start_paused = true)]
    async fn keepalive_fires_on_the_interval_and_resets() {
        let mut body = parked_body("m", Duration::from_millis(10));
        next_frame(&mut body); // waking

        tokio::time::advance(Duration::from_millis(5)).await;
        assert_pending(&mut body);
        tokio::time::advance(Duration::from_millis(6)).await;
        assert_eq!(next_frame(&mut body), Bytes::from_static(KEEPALIVE_FRAME));
        // The timer was reset, not left elapsed.
        tokio::time::advance(Duration::from_millis(5)).await;
        assert_pending(&mut body);
        tokio::time::advance(Duration::from_millis(6)).await;
        assert_eq!(next_frame(&mut body), Bytes::from_static(KEEPALIVE_FRAME));
    }

    #[tokio::test]
    async fn park_error_becomes_the_terminal_error_frame() {
        let recorder = prometheus_builder().build_recorder();
        let handle = recorder.handle();
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Err(ProxyError::ParkingTimeout("m".to_string())) }),
            pending_forward(),
            (),
        );

        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            assert_eq!(
                next_frame(&mut body),
                Bytes::from_static(b": sardeenz:error parking_timeout\n\n")
            );
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)), "the stream then closes");
        });

        let rendered = handle.render();
        assert!(
            rendered
                .contains(r#"sardeenz_proxy_parked_callback_total{result="parking_timeout"} 1"#),
            "expected the callback counter, got: {rendered}"
        );
        assert!(
            rendered
                .contains(r#"sardeenz_proxy_request_rejections_total{reason="parking_timeout"} 1"#),
            "a committed 200 must still count the rejection reason, got: {rendered}"
        );
        assert!(!rendered.contains("[DONE]"));
    }

    #[tokio::test]
    async fn forward_non_sse_response_becomes_upstream_error() {
        let recorder = prometheus_builder().build_recorder();
        let handle = recorder.handle();
        let mut response = Response::new(Body::from(r#"{"error":{"message":"boom"}}"#));
        response.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("application/json"),
        );
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            (),
        );

        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            assert_eq!(
                next_frame(&mut body),
                Bytes::from_static(b": sardeenz:error upstream_error\n\n")
            );
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });

        let rendered = handle.render();
        assert!(
            rendered.contains(r#"sardeenz_proxy_parked_callback_total{result="upstream_error"} 1"#),
            "expected the upstream_error outcome, got: {rendered}"
        );
        assert!(
            !rendered.contains("sardeenz_proxy_request_rejections_total"),
            "an upstream failure is not an admission rejection, got: {rendered}"
        );
    }

    #[tokio::test]
    async fn forward_sse_response_is_streamed_verbatim() {
        let recorder = prometheus_builder().build_recorder();
        let handle = recorder.handle();
        let payload = "data: {\"a\":1}\n\ndata: [DONE]\n\n";
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(sse_response(payload)) }),
            (),
        );

        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            let mut collected = Vec::new();
            while let Poll::Ready(Some(Ok(frame))) = poll_frame(&mut body) {
                collected.extend_from_slice(&frame.into_data().expect("a data frame"));
            }
            assert_eq!(String::from_utf8(collected).unwrap(), payload);
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });

        let rendered = handle.render();
        assert_eq!(
            rendered.matches(r#"sardeenz_proxy_parked_callback_total{result="woke"}"#).count(),
            1,
            "exactly one woke increment, got: {rendered}"
        );
    }

    #[tokio::test]
    async fn dropping_the_body_drops_the_park_future() {
        struct DropFlag(Arc<AtomicBool>);
        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        let dropped = Arc::new(AtomicBool::new(false));
        let flag = dropped.clone();
        // The guard lives inside the async block, exactly like `ParkingManager::park`'s reserved
        // slot: it exists once the future is polled, i.e. once the request is really parked.
        let park: BoxFuture<'static, Result<(), ProxyError>> = Box::pin(async move {
            let _guard = DropFlag(flag);
            std::future::pending::<Result<(), ProxyError>>().await
        });
        let mut body =
            CallbackBody::new("m".to_string(), Duration::from_secs(5), park, pending_forward(), ());

        next_frame(&mut body); // the wake comment — the park future is still unpolled
        assert!(!dropped.load(Ordering::SeqCst));
        assert_pending(&mut body); // now the park future has run and holds its guard
        assert!(!dropped.load(Ordering::SeqCst));
        drop(body);
        assert!(dropped.load(Ordering::SeqCst), "a detached park future would leak the slot guard");
    }
}
