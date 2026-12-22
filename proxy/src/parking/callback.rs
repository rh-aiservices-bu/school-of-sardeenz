//! Parked-stream callback body (ADR-049): a *streaming* request for a SLEEPING/STARTING model
//! commits `200 text/event-stream` at admission and reports the wake on the wire as SSE comments.

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Body;
use axum::http::header::{CONTENT_ENCODING, CONTENT_TYPE};
use axum::http::{HeaderMap, Response};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use http_body::{Frame, SizeHint};
use metrics::counter;
use tokio::time::Sleep;

use crate::error::ProxyError;

/// First frame of every callback response, before the park future is polled at all.
const WAKING_PREFIX: &str = ": sardeenz:waking ";
/// Emitted every configured interval while the park future is still pending; the forwarding step
/// and the runner's stream emit none.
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

/// The two RAII guards an inference request holds, split at the point a committed parked stream
/// no longer needs them. The buffered-body budget is released the moment the request body has
/// been handed to the runner — no in-memory copy is held any more, exactly as an ordinary
/// inference handler releases it at handler return — while the active-connection gauge stays for
/// the connection's life (the handler returned at commit, so the body owns both). Each is boxed
/// so this module stays free of the handler's concrete guard types.
pub struct CallbackGuards {
    connection: Box<dyn Send>,
    buffered_body: Option<Box<dyn Send>>,
}

impl CallbackGuards {
    pub fn new(connection: impl Send + 'static, buffered_body: impl Send + 'static) -> Self {
        Self { connection: Box::new(connection), buffered_body: Some(Box::new(buffered_body)) }
    }
}

/// `Content-Type` media type, parameters stripped, trimmed, ASCII case-insensitive, is
/// `text/event-stream`. A substring search would accept
/// `application/json; profile="text/event-stream"`; a strict equality on the media-type segment
/// does not.
fn is_sse_media_type(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|media| media.trim().eq_ignore_ascii_case("text/event-stream"))
}

/// Absent, empty, or every comma-separated token of **every** `Content-Encoding` field value is
/// `identity` (the committed response carries no `Content-Encoding` header, so anything else
/// would splice opaque bytes after the plain comments). `HeaderMap::get` would read only the
/// first field — `Content-Encoding: identity` plus `Content-Encoding: gzip` would pass it — so
/// every field value is checked.
fn is_identity_encoding(headers: &HeaderMap) -> bool {
    headers.get_all(CONTENT_ENCODING).iter().all(|value| {
        value.to_str().is_ok_and(|v| {
            v.split(',').all(|token| {
                let t = token.trim();
                t.is_empty() || t.eq_ignore_ascii_case("identity")
            })
        })
    })
}

pub struct CallbackBody {
    /// Already sanitised — see `sanitize_model_for_comment`.
    model: String,
    stage: Stage,
    interval: Duration,
    /// Reset after every keepalive. Only polled in `Stage::Park`.
    keepalive: Pin<Box<Sleep>>,
    /// The connection gauge (`ActiveConnectionGuard`), owned for the connection's life because
    /// the handler returned at commit.
    _connection: Box<dyn Send>,
    /// The buffered-body budget (`BudgetGuard`), released when the forward step resolves — the
    /// request bytes have left this process for the runner (or were dropped by a failed forward
    /// step), so they must stop counting against `SARDEENZ_PROXY_MAX_BUFFERED_BYTES` while only
    /// the response stream is still owed.
    buffered_body: Option<Box<dyn Send>>,
}

impl CallbackBody {
    pub fn new(
        model: String,
        interval: Duration,
        park: BoxFuture<'static, Result<(), ProxyError>>,
        forward: BoxFuture<'static, Result<Response<Body>, ProxyError>>,
        guards: CallbackGuards,
    ) -> Self {
        Self {
            model: sanitize_model_for_comment(&model),
            stage: Stage::Wake { park, forward },
            interval,
            keepalive: Box::pin(tokio::time::sleep(interval)),
            _connection: guards.connection,
            buffered_body: guards.buffered_body,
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
    /// Drops the buffered-body budget guard: the request bytes have left this process (handed
    /// to the runner, or dropped by a failed forward step), so they must stop counting against
    /// `SARDEENZ_PROXY_MAX_BUFFERED_BYTES` while only the response stream is still owed.
    fn release_buffered_body(&mut self) {
        self.buffered_body = None;
    }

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
                    Poll::Ready(result) => {
                        // The request body has been handed to the runner (or dropped by a failed
                        // forward step): `handlers.rs` no longer holds it, so the bytes must stop
                        // counting against the admission budget now, exactly as they do when an
                        // ordinary inference handler returns. The connection guard stays.
                        this.release_buffered_body();
                        match result {
                            Err(err) => {
                                this.stage = Stage::Terminal(this.error_frame(&err));
                            }
                            Ok(response) => {
                                // The committed stream cannot carry a JSON body and cannot splice
                                // compressed runner bytes into an identity-encoded SSE commit: a
                                // non-success status, a non-SSE content type, or a non-identity
                                // encoding is reported as a stream event, never spliced in. The
                                // breaker already recorded a 5xx inside `forward_after_park`.
                                let status = response.status();
                                let content_type = response
                                    .headers()
                                    .get(CONTENT_TYPE)
                                    .and_then(|v| v.to_str().ok());
                                let is_sse = is_sse_media_type(response.headers());
                                let is_identity = is_identity_encoding(response.headers());
                                if !status.is_success() || !is_sse || !is_identity {
                                    // Every field value, not just the first: the rejection can come
                                    // from a later `Content-Encoding` value, and the log must name
                                    // what the guard actually saw.
                                    let encoding_values: Vec<_> = response
                                        .headers()
                                        .get_all(CONTENT_ENCODING)
                                        .iter()
                                        .map(|v| v.to_str().unwrap_or("<non-ascii>"))
                                        .collect();
                                    let content_encoding = if encoding_values.is_empty() {
                                        "<none>".to_string()
                                    } else {
                                        encoding_values.join(", ")
                                    };
                                    // The client learns only the fixed `upstream_error` code and
                                    // this outcome carries no `reason` series, so the status and
                                    // the headers exist server-side only. Never the runner's body
                                    // or endpoint URL.
                                    tracing::warn!(
                                        model = %this.model,
                                        status = status.as_u16(),
                                        content_type = content_type.unwrap_or("<none>"),
                                        content_encoding = %content_encoding,
                                        "parked stream: runner answered a non-SSE, non-success or encoded response"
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

    use axum::http::header::HeaderValue;
    use http_body::Body as _;

    use super::*;
    use crate::body_budget::BufferedBodyBudget;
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

    fn no_guards() -> CallbackGuards {
        CallbackGuards::new((), ())
    }

    fn parked_body(model: &str, interval: Duration) -> CallbackBody {
        CallbackBody::new(
            model.to_string(),
            interval,
            pending_park(),
            pending_forward(),
            no_guards(),
        )
    }

    fn sse_response(body: &'static str) -> Response<Body> {
        let mut response = Response::new(Body::from(body));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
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
            no_guards(),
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
            no_guards(),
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
            no_guards(),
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
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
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
            no_guards(),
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
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            park,
            pending_forward(),
            no_guards(),
        );

        next_frame(&mut body); // the wake comment — the park future is still unpolled
        assert!(!dropped.load(Ordering::SeqCst));
        assert_pending(&mut body); // now the park future has run and holds its guard
        assert!(!dropped.load(Ordering::SeqCst));
        drop(body);
        assert!(dropped.load(Ordering::SeqCst), "a detached park future would leak the slot guard");
    }

    #[tokio::test]
    async fn encoded_runner_body_becomes_upstream_error_instead_of_spliced_bytes() {
        // A runner (or its front end) honouring `Accept-Encoding: gzip` would answer
        // `Content-Encoding: gzip` with the raw deflate stream in the body (reqwest has
        // no decompression in proxy/Cargo.toml, so the bytes are the wire bytes). The
        // callback committed an identity `text/event-stream`, so splicing them would give
        // the client plaintext comments followed by opaque gzip bytes with no encoding
        // header. The splice must be refused instead.

        const GZIP_MAGIC: &[u8] = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\x03\x00";

        let recorder = prometheus_builder().build_recorder();
        let handle = recorder.handle();
        let mut response = Response::new(Body::from(GZIP_MAGIC));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        response.headers_mut().insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: dropping the `Content-Encoding` check. That mutation
        // would have made the gzip body splice after `: sardeenz:waking`, and the
        // stream would never have carried `upstream_error`.
        let mut collected = Vec::new();
        metrics::with_local_recorder(&recorder, || {
            collected.extend_from_slice(&next_frame(&mut body)); // waking
            collected.extend_from_slice(&next_frame(&mut body)); // terminal
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });
        let text = String::from_utf8(collected).expect("error comment is ASCII");
        assert!(
            text.contains(": sardeenz:error upstream_error\n\n"),
            "an encoded runner must become upstream_error, got: {text:?}"
        );
        assert!(
            !text.as_bytes().windows(2).any(|w| *w == GZIP_MAGIC[..2]),
            "the gzip bytes must never reach the wire: {text:?}"
        );
        let rendered = handle.render();
        assert!(
            rendered.contains(r#"sardeenz_proxy_parked_callback_total{result="upstream_error"}"#),
            "expected the upstream_error outcome, got: {rendered}"
        );
    }

    #[tokio::test]
    async fn every_content_encoding_field_is_checked_not_only_the_first() {
        // A runner (or a front end in front of it) that sends `Content-Encoding` twice — the
        // plaintext-marking `identity` first, then `gzip` — is still encoded. The committed
        // response carries no `Content-Encoding`, so splicing the second field's bytes would put
        // opaque gzip after the plaintext comments.

        const GZIP_MAGIC: &[u8] = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\x03\x00";

        let recorder = prometheus_builder().build_recorder();
        let mut response = Response::new(Body::from(GZIP_MAGIC));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        response.headers_mut().append(CONTENT_ENCODING, HeaderValue::from_static("identity"));
        response.headers_mut().append(CONTENT_ENCODING, HeaderValue::from_static("gzip"));

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: `headers.get(CONTENT_ENCODING)`, which reads only the first field.
        // That mutation accepts `identity` here, splices the gzip body after the waking comment
        // and never emits `upstream_error`.
        let mut collected = Vec::new();
        metrics::with_local_recorder(&recorder, || {
            collected.extend_from_slice(&next_frame(&mut body)); // waking
            collected.extend_from_slice(&next_frame(&mut body)); // terminal
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });
        let text = String::from_utf8(collected).expect("error comment is ASCII");
        assert!(
            text.contains(": sardeenz:error upstream_error\n\n"),
            "a second encoded field must become upstream_error, got: {text:?}"
        );
        assert!(
            !text.as_bytes().windows(2).any(|w| *w == GZIP_MAGIC[..2]),
            "the gzip bytes must never reach the wire: {text:?}"
        );
    }

    #[tokio::test]
    async fn a_comma_list_of_encodings_is_checked_token_by_token() {
        // One field, two codings: `Content-Encoding: identity, gzip` (RFC 9110 allows the list).
        // Only an every-token check catches it.

        const GZIP_MAGIC: &[u8] = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\x03\x00";

        let recorder = prometheus_builder().build_recorder();
        let mut response = Response::new(Body::from(GZIP_MAGIC));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        response.headers_mut().insert(CONTENT_ENCODING, HeaderValue::from_static("identity, gzip"));

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: a predicate that inspects only the first comma-separated token
        // (`v.split(',').next()`), which reads `identity` and accepts the gzip body.
        let mut collected = Vec::new();
        metrics::with_local_recorder(&recorder, || {
            collected.extend_from_slice(&next_frame(&mut body)); // waking
            collected.extend_from_slice(&next_frame(&mut body)); // terminal
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });
        let text = String::from_utf8(collected).expect("error comment is ASCII");
        assert!(
            text.contains(": sardeenz:error upstream_error\n\n"),
            "a later coding in the same field must become upstream_error, got: {text:?}"
        );
        assert!(
            !text.as_bytes().windows(2).any(|w| *w == GZIP_MAGIC[..2]),
            "the gzip bytes must never reach the wire: {text:?}"
        );
    }

    #[tokio::test]
    async fn an_identity_content_encoding_is_still_streamed() {
        // The honest case: a runner that spells out `Content-Encoding: identity` is unencoded
        // and must be spliced verbatim, not turned into an error.

        let recorder = prometheus_builder().build_recorder();
        let payload = "data: {\"a\":1}\n\ndata: [DONE]\n\n";
        let mut response = Response::new(Body::from(payload));
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
        response.headers_mut().insert(CONTENT_ENCODING, HeaderValue::from_static("identity"));

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: a guard that rejects whenever `Content-Encoding` is present at all.
        // That mutation would replace this stream with `: sardeenz:error upstream_error`.
        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            let mut collected = Vec::new();
            while let Poll::Ready(Some(Ok(frame))) = poll_frame(&mut body) {
                collected.extend_from_slice(&frame.into_data().expect("a data frame"));
            }
            assert_eq!(String::from_utf8(collected).unwrap(), payload);
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });
    }

    #[tokio::test]
    async fn sse_content_type_with_parameters_is_streamed_verbatim() {
        // A runner that answers `text/event-stream; charset=utf-8` — the usual shape of
        // a library that appends the charset to the type, including the mock runner — is
        // still the one expected SSE body and must be spliced. Only the media-type
        // segment is checked; parameters are allowed.

        let recorder = prometheus_builder().build_recorder();
        let payload = "data: {\"a\":1}\n\ndata: [DONE]\n\n";
        let mut response = Response::new(Body::from(payload));
        response
            .headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream; charset=utf-8"));

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: a strict equality on the full header value. That mutation treats
        // `text/event-stream; charset=utf-8` as non-SSE and returns `upstream_error` instead
        // of streaming the payload.
        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            let mut collected = Vec::new();
            while let Poll::Ready(Some(Ok(frame))) = poll_frame(&mut body) {
                collected.extend_from_slice(&frame.into_data().expect("a data frame"));
            }
            assert_eq!(String::from_utf8(collected).unwrap(), payload);
        });
    }

    #[tokio::test]
    async fn content_type_mentioning_sse_in_a_parameter_is_not_sse() {
        // A media type is not a substring search. `application/json;
        // profile="text/event-stream"` mentions that string in its parameters but its
        // media type is `application/json`; it must be treated as non-SSE and become
        // `upstream_error`.

        let recorder = prometheus_builder().build_recorder();
        let mut response = Response::new(Body::from("data: x\n\n"));
        response.headers_mut().insert(
            CONTENT_TYPE,
            HeaderValue::from_static(r#"application/json; profile="text/event-stream""#),
        );

        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            Box::pin(async { Ok(()) }),
            Box::pin(async move { Ok(response) }),
            no_guards(),
        );

        // Mutation killed: a `Content-Type` check that uses `contains("text/event-stream")`.
        // That mutation would have spliced this JSON body into the SSE stream instead of
        // returning `upstream_error`.
        metrics::with_local_recorder(&recorder, || {
            next_frame(&mut body); // waking
            assert_eq!(
                next_frame(&mut body),
                Bytes::from_static(b": sardeenz:error upstream_error\n\n")
            );
            assert!(matches!(poll_frame(&mut body), Poll::Ready(None)));
        });
    }

    #[tokio::test]
    async fn buffered_body_credit_is_released_when_the_request_is_handed_off() {
        // While parked the request bytes are held (so the aggregate budget is charged), but a
        // committed stream has already handed its request body to the runner: an ordinary inference
        // handler drops the guard at handler completion, and a parked callback stream must do the
        // same when the runner's response arrives, otherwise large completions keep the budget
        // charged for minutes.

        struct DropFlag(Arc<AtomicBool>);

        impl Drop for DropFlag {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }

        // A real 512-byte buffered body, read exactly as `handlers.rs` does — frame-counted into
        // the aggregate budget. The parked-stream test (`test_parked_stream_callback` case 11) owns
        // a harness `proxy`, but here we hold the real `BufferedBodyBudget` + `BudgetGuard` so the
        // test proves the same accounting invariant without a socket.
        let budget = BufferedBodyBudget::new(512);
        let (budgeted, guard) = budget.wrap(Body::from(vec![b'x'; 512]));
        let buffered_bytes = axum::body::to_bytes(Body::new(budgeted), 4096)
            .await
            .expect("the test body must fit the limit");
        assert_eq!(buffered_bytes.len(), 512);
        assert_eq!(budget.in_use(), 512, "the body has been buffered and must be counted");

        let (release_park, park_gate) = tokio::sync::oneshot::channel::<()>();
        let park = Box::pin(async move {
            park_gate.await.map_err(|_| ProxyError::Internal(anyhow::anyhow!("park aborted")))
        });

        // The runner's response stays open — an infinite Pending stream — so the callback body
        // parks in `Stage::Stream` after the forward instead of closing immediately and hiding the
        // post-hand-off accounting window.
        let forward = Box::pin(async move {
            let body =
                Body::from_stream(futures_util::stream::pending::<Result<Bytes, std::io::Error>>());
            let mut response = Response::new(body);
            response
                .headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"));
            Ok(response)
        });

        let connection_dropped = Arc::new(AtomicBool::new(false));
        let mut body = CallbackBody::new(
            "m".to_string(),
            Duration::from_secs(5),
            park,
            forward,
            CallbackGuards::new(DropFlag(connection_dropped.clone()), guard),
        );

        // Mutation killed: keeping the budget guard in the body. That mutation makes the
        // post-forward assertion fail — `in_use()` would still be 512 after the runner
        // response arrived.
        next_frame(&mut body); // waking
        assert_pending(&mut body); // park in flight
        assert_eq!(
            budget.in_use(),
            512,
            "the parked body's bytes must stay counted (otherwise `test_parked_stream_callback` case 11 \
             would regress and a large parked request would under-count the budget)"
        );
        assert!(
            !budget.admits(1),
            "a 512-byte body fills the 512-byte budget, so nothing more should be admitted"
        );

        release_park.send(()).expect("the park future must still exist");
        // One `poll_frame` runs both the satisfied park future and the forward future and
        // advances the response to `Stage::Stream`, where its own body is Pending.
        assert_pending(&mut body);
        assert_eq!(
            budget.in_use(),
            0,
            "with the request handed off, the buffered bytes must be released (an ordinary inference \
             handler dropped that guard at completion; the callback must not keep it for the \
             response's lifetime)"
        );
        assert!(
            budget.admits(512),
            "a fresh request of the same size must now be admitted: {in_use}",
            in_use = budget.in_use()
        );
        assert!(
            !connection_dropped.load(Ordering::SeqCst),
            "the active-connection guard outlives the hand-off — it releases only when the client goes away"
        );

        drop(body);
        assert!(
            connection_dropped.load(Ordering::SeqCst),
            "dropping the response closes the connection and drops its gauge"
        );
        assert_eq!(budget.in_use(), 0, "no double release — the budget stays balanced");
    }
}
