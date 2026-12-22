// Parked-stream callback (ADR-049): a *streaming* request that has to wait for a SLEEPING or
// STARTING model commits `200 text/event-stream` at admission and reports its wake on the wire as
// SSE comments, instead of waiting silently and answering a 503.

use std::time::Duration;

use futures_util::StreamExt;
use metrics_exporter_prometheus::PrometheusBuilder;
use reqwest::StatusCode;

use sardeenz_proxy::routing::RoutingMapCache;

use crate::common::mock_control_plane::MockControlPlane;
use crate::common::poll_until;
use crate::common::proxy_builder::TestProxyConfig;
use crate::common::{
    insert_sleeping_model, insert_sleeping_oip_model, MockControlPlaneBuilder, MockRunner,
    TestProxy,
};

const MODEL: &str = "wake/model-a";

/// The value of an unlabelled metric in rendered Prometheus text, if present.
fn metric_value(rendered: &str, name: &str) -> Option<f64> {
    rendered.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        if fields.next() == Some(name) {
            fields.next().and_then(|value| value.parse::<f64>().ok())
        } else {
            None
        }
    })
}

/// Read a response body to a `String`, chunk by chunk.
async fn collect_body(response: reqwest::Response) -> String {
    let mut stream = response.bytes_stream();
    let mut collected = Vec::new();
    while let Some(chunk) = stream.next().await {
        collected.extend_from_slice(&chunk.expect("stream error"));
    }
    String::from_utf8(collected).expect("non-UTF8 SSE body")
}

fn chat_body(model: &str, stream: bool) -> serde_json::Value {
    serde_json::json!({
        "model": model,
        "messages": [{"role": "user", "content": "Are you there?"}],
        "stream": stream
    })
}

/// Spawn the mock control plane, then a proxy over `cache` parked against it.
async fn spawn(
    cp: MockControlPlaneBuilder,
    cache: RoutingMapCache,
    configure: impl FnOnce(&mut TestProxyConfig),
) -> (MockControlPlane, TestProxy) {
    let cp = cp.spawn().await;
    let mut config =
        TestProxyConfig { control_plane_url: format!("http://{}", cp.addr), ..Default::default() };
    configure(&mut config);
    let proxy = TestProxy::spawn_with_shared_cache_and_config(config, cache).await;
    (cp, proxy)
}

async fn chat_completion(proxy: &TestProxy, model: &str, stream: bool) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .json(&chat_body(model, stream))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .expect("request failed")
}

// Case 1: the wake comment is the first bytes, before the park future is polled and before any
// `data:` frame. The lazy-comment mutation (emit it once the model is active) turns this red.
#[tokio::test]
async fn waking_comment_is_the_first_bytes() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner = MockRunner::spawn(model).await;
    let cp = MockControlPlaneBuilder::new().on_wake_activate(
        model,
        runner.addr,
        cache.clone(),
        Duration::from_millis(300),
    );
    let (_cp, proxy) = spawn(cp, cache, |_| {}).await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(resp.status(), StatusCode::OK, "a parked stream must commit 200");
    let content_type =
        resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    assert!(
        content_type.contains("text/event-stream"),
        "expected SSE content-type, got: {content_type}"
    );

    let body = collect_body(resp).await;
    let waking = format!(": sardeenz:waking {model}\n\n");
    assert!(body.starts_with(&waking), "the wake comment must be the first bytes, got: {body:?}");
    let data_at = body.find("data:").expect("the runner's frames must follow the wake");
    assert!(data_at >= waking.len(), "no `data:` frame may precede the wake comment: {body:?}");
    assert!(body.contains("[DONE]"), "the runner's stream must still complete: {body:?}");
}

// Case 2: keepalives arrive on the configured cadence — not a hard-coded 5 s timer, not one frame,
// and not a timer that is never reset.
#[tokio::test]
async fn keepalive_arrives_on_the_configured_interval() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    // No `on_wake_activate`: the wake is acknowledged but the model stays asleep.
    let (_cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
        config.parking_timeout = Duration::from_secs(5);
        config.callback_interval = Duration::from_millis(100);
    })
    .await;

    let body = collect_body(chat_completion(&proxy, model, true).await).await;
    let keepalives = body.matches(": sardeenz:keepalive\n\n").count();
    let terminal_at = body
        .find(": sardeenz:error parking_timeout\n\n")
        .unwrap_or_else(|| panic!("expected the terminal error comment, got: {body:?}"));
    assert!(
        keepalives >= 2,
        "expected at least two keepalives on a 100 ms cadence, got {keepalives}: {body:?}"
    );
    assert!(
        body[terminal_at..].matches(": sardeenz:keepalive").count() == 0,
        "no keepalive may follow the terminal frame: {body:?}"
    );
}

// Case 3: a parking timeout is a comment on an already-committed 200 — never a second status, a
// spliced JSON envelope, or a `data: [DONE]` that pretends the completion succeeded.
#[tokio::test]
async fn parking_timeout_is_an_sse_error_comment_not_a_503() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let (_cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
        config.parking_timeout = Duration::from_millis(200);
    })
    .await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(resp.status(), StatusCode::OK, "the status was committed before the timeout");
    let content_type =
        resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("");
    assert!(content_type.contains("text/event-stream"), "got: {content_type}");

    let body = collect_body(resp).await;
    assert!(
        body.contains(": sardeenz:error parking_timeout\n\n"),
        "expected the terminal parking_timeout comment, got: {body:?}"
    );
    assert!(!body.contains("[DONE]"), "a failed wake must not send [DONE]: {body:?}");
    assert!(!body.contains("\"error\""), "no JSON envelope may be spliced in: {body:?}");
}

// Case 4: a failed wake trigger surfaces as an in-band model_unavailable comment, not a silent
// close (which an SDK would read as an empty successful completion).
#[tokio::test]
async fn wake_failure_is_an_sse_error_comment() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let (_cp, proxy) = spawn(MockControlPlaneBuilder::new().fail_wakes(), cache, |_| {}).await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = collect_body(resp).await;
    assert!(
        body.contains(": sardeenz:error model_unavailable\n\n"),
        "expected the terminal model_unavailable comment, got: {body:?}"
    );
    assert!(!body.contains("[DONE]"), "a failed wake must not send [DONE]: {body:?}");
}

// Case 5: after the wake the runner's own stream is carried through verbatim — the callback body
// owns the forwarding step, it does not build an empty response around it.
#[tokio::test]
async fn callback_then_forwards_the_runner_stream() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner = MockRunner::spawn(model).await;
    let cp = MockControlPlaneBuilder::new().on_wake_activate(
        model,
        runner.addr,
        cache.clone(),
        Duration::from_millis(100),
    );
    let (_cp, proxy) = spawn(cp, cache, |_| {}).await;

    let body = collect_body(chat_completion(&proxy, model, true).await).await;
    let waking_at = body.find("sardeenz:waking").expect("the wake comment");
    let data_at = body.find("data:").expect("the runner's frames");
    let done_at = body.find("[DONE]").expect("the runner's terminator");
    assert!(
        waking_at < data_at && data_at < done_at,
        "expected waking < data < [DONE], got: {body:?}"
    );
    assert_eq!(runner.request_count(), 1, "the forwarded request must reach the runner once");
}

// Case 6: a non-streaming request keeps today's contract byte for byte — a 503 before any byte.
#[tokio::test]
async fn non_streaming_request_keeps_the_503() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let (_cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
        config.parking_timeout = Duration::from_millis(200);
    })
    .await;

    let resp = chat_completion(&proxy, model, false).await;
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = resp.json().await.expect("response not JSON");
    assert_eq!(body["error"]["type"], "parking_timeout");
}

// Case 7: dropping the response cancels the parked wait and clears the herd entry, so a fresh
// request re-fires the wake. A body that spawns the park onto a detached task leaks the slot guard
// and leaves `pending_wakes` behind, which dedupes the second wake to one.
#[tokio::test]
async fn client_disconnect_mid_park_clears_the_herd_entry() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let (cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
        config.parking_timeout = Duration::from_secs(5);
        config.callback_interval = Duration::from_secs(5);
    })
    .await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(
        poll_until(|| proxy.parking.global_parked_count() == 1, Duration::from_secs(5)).await,
        "the request should be parked, got {}",
        proxy.parking.global_parked_count()
    );
    let mut stream = resp.bytes_stream();
    let first = stream.next().await.expect("a first chunk").expect("chunk");
    assert!(
        String::from_utf8_lossy(&first).starts_with(": sardeenz:waking"),
        "expected the wake comment first"
    );
    drop(stream);

    assert!(
        poll_until(|| proxy.parking.global_parked_count() == 0, Duration::from_secs(5)).await,
        "the parked request must be released on disconnect, got {}",
        proxy.parking.global_parked_count()
    );

    let second = chat_completion(&proxy, model, true).await;
    assert_eq!(second.status(), StatusCode::OK);
    let mut wake_count = 0;
    for _ in 0..250 {
        wake_count = cp.wake_count_for(model).await;
        if wake_count >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(second);
    assert_eq!(
        wake_count, 2,
        "a cancelled parked herd must not leave a stale dedup entry (got {wake_count})"
    );
}

// Case 8: an upstream failure after the commit is reported in-band as upstream_error; the runner's
// JSON error body is never spliced into the committed SSE stream.
#[tokio::test]
async fn upstream_failure_after_commit_is_upstream_error() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner = MockRunner::spawn_failing(model, 1).await;
    let cp = MockControlPlaneBuilder::new().on_wake_activate(
        model,
        runner.addr,
        cache.clone(),
        Duration::from_millis(50),
    );
    let (_cp, proxy) = spawn(cp, cache, |_| {}).await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = collect_body(resp).await;
    assert!(
        body.contains(": sardeenz:error upstream_error\n\n"),
        "expected the terminal upstream_error comment, got: {body:?}"
    );
    assert!(!body.contains("runner error"), "the runner's body must be discarded: {body:?}");
}

// Case 9: the off-switch. `0` restores the silent-park/503 contract for streaming requests too.
#[tokio::test]
async fn zero_interval_disables_the_callback() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let (_cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
        config.parking_timeout = Duration::from_millis(200);
        config.callback_interval = Duration::ZERO;
    })
    .await;

    let resp = chat_completion(&proxy, model, true).await;
    assert_eq!(
        resp.status(),
        StatusCode::SERVICE_UNAVAILABLE,
        "a disabled callback parks silently"
    );
    let body: serde_json::Value = resp.json().await.expect("response not JSON");
    assert_eq!(body["error"]["type"], "parking_timeout");
}

// Case 10: both surfaces are wired. The OIP body is parsed best-effort for `stream`, and a runner
// that answers JSON (the V2 shape) becomes an upstream_error comment — ADR-049 decision 6.
#[tokio::test]
async fn oip_streaming_park_commits_and_reports_a_non_sse_runner() {
    let model = "wake-model-oip";
    let cache = RoutingMapCache::new();
    insert_sleeping_oip_model(&cache, model).await;
    let runner = MockRunner::spawn(model).await;
    let cp = MockControlPlaneBuilder::new().on_wake_activate(
        model,
        runner.addr,
        cache.clone(),
        Duration::from_millis(100),
    );
    let (_cp, proxy) = spawn(cp, cache, |_| {}).await;

    let resp = reqwest::Client::new()
        .post(format!("{}/oip/v2/models/{model}/infer", proxy.proxy_url()))
        .json(&serde_json::json!({"stream": true, "inputs": []}))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .expect("request failed");
    assert_eq!(resp.status(), StatusCode::OK, "the OIP park must also commit 200");
    let body = collect_body(resp).await;
    assert!(
        body.starts_with(&format!(": sardeenz:waking {model}\n\n")),
        "expected the wake comment first, got: {body:?}"
    );
    assert!(
        body.contains(": sardeenz:error upstream_error\n\n"),
        "a JSON V2 runner answers upstream_error, got: {body:?}"
    );
}

// Case 11: the handler returns at commit, so the connection and body-budget gauges must be owned by
// the response body — otherwise both read 0 while the request is still parked (#300, ADR-049).
#[test]
fn parked_stream_keeps_the_connection_and_body_gauges() {
    let recorder = PrometheusBuilder::new().build_recorder();
    let handle = recorder.handle();

    // The harness installs no recorder, so this case runs a current-thread runtime inside a
    // thread-local recorder (as `buffered_bytes_gauge_exposed_and_balanced` does).
    metrics::with_local_recorder(&recorder, || {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(
            async {
                let model = MODEL;
                let cache = RoutingMapCache::new();
                insert_sleeping_model(&cache, model).await;
                let (_cp, proxy) = spawn(MockControlPlaneBuilder::new(), cache, |config| {
                    config.parking_timeout = Duration::from_secs(5);
                    config.callback_interval = Duration::from_secs(5);
                })
                .await;

                let payload = chat_body(model, true).to_string();
                let body_len = payload.len();
                let resp = reqwest::Client::new()
                    .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
                    .body(payload)
                    .send()
                    .await
                    .expect("request failed");
                assert_eq!(resp.status(), StatusCode::OK);
                let mut stream = resp.bytes_stream();
                let first = stream.next().await.expect("a first chunk").expect("chunk");
                assert!(String::from_utf8_lossy(&first).starts_with(": sardeenz:waking"));

                assert!(
                    poll_until(|| proxy.parking.global_parked_count() == 1, Duration::from_secs(5))
                        .await,
                    "the request should still be parked"
                );
                let rendered = handle.render();
                assert_eq!(
                    metric_value(&rendered, "sardeenz_proxy_active_connections"),
                    Some(1.0),
                    "a parked stream still holds its connection guard: {rendered}"
                );
                assert_eq!(
                    metric_value(&rendered, "sardeenz_proxy_buffered_body_bytes"),
                    Some(body_len as f64),
                    "a parked stream still holds its budget bytes: {rendered}"
                );

                drop(stream);
                assert!(
                    poll_until(|| proxy.parking.global_parked_count() == 0, Duration::from_secs(5))
                        .await,
                    "the parked request must be released when the client goes away"
                );
                assert_eq!(
                    metric_value(&handle.render(), "sardeenz_proxy_active_connections"),
                    Some(0.0),
                    "the connection gauge must return to zero"
                );
            },
        );
    });
}

// Case 12: the callback asks the runner for an identity representation instead of advertising the
// caller's `Accept-Encoding`. Browsers and Node's undici send `gzip, deflate` by default, and a
// runner (or a gateway in front of it) that honours it answers compressed — bytes the committed
// identity `text/event-stream` cannot carry, so a perfectly good completion would be discarded as
// `upstream_error`. Mutation killed: passing `AcceptEncoding::Caller` on this path makes the runner
// observe `gzip, deflate` and reddens the header assertion (and, with a negotiating runner, the
// stream would close before any `data:` frame).
#[tokio::test]
async fn callback_forward_requests_an_identity_encoding() {
    let model = MODEL;
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner = MockRunner::spawn(model).await;
    let cp = MockControlPlaneBuilder::new().on_wake_activate(
        model,
        runner.addr,
        cache.clone(),
        Duration::from_millis(100),
    );
    let (_cp, proxy) = spawn(cp, cache, |_| {}).await;

    let resp = reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip, deflate")
        .json(&chat_body(model, true))
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .expect("request failed");
    assert_eq!(resp.status(), StatusCode::OK, "a parked stream must commit 200");

    let body = collect_body(resp).await;
    assert_eq!(
        runner.last_accept_encoding().as_deref(),
        Some("identity"),
        "the callback forward must ask the runner for an identity representation"
    );
    assert!(
        body.starts_with(&format!(": sardeenz:waking {model}\n\n")),
        "expected the wake comment first, got: {body:?}"
    );
    assert!(body.contains("data:"), "the plain runner stream must be spliced: {body:?}");
    assert!(body.contains("[DONE]"), "the runner's stream must complete: {body:?}");
    assert!(
        !body.contains(": sardeenz:error"),
        "a negotiable encoding must not become an error: {body:?}"
    );
}
