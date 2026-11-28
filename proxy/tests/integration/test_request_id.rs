// test_request_id: one request id adopted (or generated) by the proxy, echoed on every
// response and carried to the runner and the control plane (#342).
//
// Every case here fails on the pre-#342 proxy: nothing generated an id outside the tracing
// span, no response carried one, and the wake trigger / forwarded request had no id at all.

use std::time::Duration;

use reqwest::StatusCode;

use crate::common::proxy_builder::TestProxyConfig;
use crate::common::{
    insert_active_model, insert_sleeping_model, MockControlPlaneBuilder, MockRunner, TestProxy,
};

const REQUEST_ID_HEADER: &str = "x-request-id";

/// Same rule as the proxy's `request_id::normalize`: 1..=128 bytes of `[A-Za-z0-9._:-]`.
fn is_valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn response_request_id(resp: &reqwest::Response) -> String {
    resp.headers()
        .get(REQUEST_ID_HEADER)
        .unwrap_or_else(|| panic!("response is missing {REQUEST_ID_HEADER}"))
        .to_str()
        .expect("request id header is ASCII")
        .to_string()
}

fn chat_body(model: &str) -> serde_json::Value {
    serde_json::json!({
        "model": model,
        "messages": [{"role": "user", "content": "hi"}],
    })
}

#[tokio::test]
async fn client_id_is_echoed_and_forwarded() {
    let model = "request-id/active";
    let runner = MockRunner::spawn(model).await;
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    insert_active_model(&proxy.routing_cache, model, runner.addr).await;

    let resp = reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .header(REQUEST_ID_HEADER, "client-id-42")
        .json(&chat_body(model))
        .send()
        .await
        .expect("request failed");

    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(response_request_id(&resp), "client-id-42");
    assert_eq!(
        runner.last_request_id().as_deref(),
        Some("client-id-42"),
        "the forwarded inference request must carry the client's id"
    );
}

#[tokio::test]
async fn generated_id_when_absent() {
    let model = "request-id/generated";
    let runner = MockRunner::spawn(model).await;
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    insert_active_model(&proxy.routing_cache, model, runner.addr).await;

    let resp = reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .json(&chat_body(model))
        .send()
        .await
        .expect("request failed");

    assert_eq!(resp.status(), StatusCode::OK);
    let generated = response_request_id(&resp);
    assert!(
        uuid::Uuid::parse_str(&generated).is_ok(),
        "expected a generated Uuid, got {generated}"
    );
    assert_eq!(
        runner.last_request_id().as_deref(),
        Some(generated.as_str()),
        "generation must happen before forwarding, so the runner sees the same id"
    );
}

#[tokio::test]
async fn generated_id_replaces_invalid() {
    let model = "request-id/invalid";
    let runner = MockRunner::spawn(model).await;
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    insert_active_model(&proxy.routing_cache, model, runner.addr).await;

    let oversize = "a".repeat(129);
    let resp = reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .header(REQUEST_ID_HEADER, &oversize)
        .json(&chat_body(model))
        .send()
        .await
        .expect("request failed");

    assert_eq!(resp.status(), StatusCode::OK);
    let echoed = response_request_id(&resp);
    assert!(is_valid_request_id(&echoed), "echoed id must be bounded and charset-clean: {echoed}");
    assert_ne!(echoed, oversize, "an over-long id is replaced, never truncated");
    assert_eq!(runner.last_request_id().as_deref(), Some(echoed.as_str()));
}

#[tokio::test]
async fn error_responses_carry_the_id() {
    // 404: unmatched route under the nested surface.
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    let client = reqwest::Client::new();

    let not_found = client
        .post(format!("{}/openai/v1/no-such-route", proxy.proxy_url()))
        .header(REQUEST_ID_HEADER, "err-404")
        .json(&serde_json::json!({}))
        .send()
        .await
        .expect("request failed");
    assert_eq!(not_found.status(), StatusCode::NOT_FOUND);
    assert_eq!(response_request_id(&not_found), "err-404");

    // 413: body over the configured cap, rejected inside the handler.
    let small_cap = TestProxy::spawn_with_config(TestProxyConfig {
        max_body_bytes: 1024,
        ..Default::default()
    })
    .await;
    let too_large = client
        .post(format!("{}/openai/v1/chat/completions", small_cap.proxy_url()))
        .header(REQUEST_ID_HEADER, "err-413")
        .json(&serde_json::json!({
            "model": "ghost",
            "messages": [{"role": "user", "content": "x".repeat(2048)}],
        }))
        .send()
        .await
        .expect("request failed");
    assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(response_request_id(&too_large), "err-413");

    // 503: parking timeout on a model that never wakes.
    let model = "request-id/never-wakes";
    let shared_cache = sardeenz_proxy::routing::RoutingMapCache::new();
    insert_sleeping_model(&shared_cache, model).await;
    let cp = MockControlPlaneBuilder::new().spawn().await;
    let idle = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: format!("http://{}", cp.addr),
            parking_timeout: Duration::from_millis(200),
            ..Default::default()
        },
        shared_cache,
    )
    .await;
    let timed_out = client
        .post(format!("{}/openai/v1/chat/completions", idle.proxy_url()))
        .header(REQUEST_ID_HEADER, "err-503")
        .json(&chat_body(model))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .expect("request failed");
    assert_eq!(timed_out.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response_request_id(&timed_out), "err-503");

    // A request with no id still gets one on every one of those paths.
    let generated = client
        .post(format!("{}/openai/v1/no-such-route", proxy.proxy_url()))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("request failed");
    assert!(is_valid_request_id(&response_request_id(&generated)));
}

#[tokio::test]
async fn admin_router_echoes() {
    let proxy = TestProxy::spawn("http://127.0.0.1:1").await;
    let client = reqwest::Client::new();

    for path in ["/healthz", "/metrics"] {
        let with_id = client
            .get(format!("{}{path}", proxy.admin_url()))
            .header(REQUEST_ID_HEADER, "admin-probe")
            .send()
            .await
            .expect("admin request failed");
        assert_eq!(response_request_id(&with_id), "admin-probe", "{path} did not echo the id");

        let generated = client
            .get(format!("{}{path}", proxy.admin_url()))
            .send()
            .await
            .expect("admin request failed");
        assert!(
            is_valid_request_id(&response_request_id(&generated)),
            "{path} must generate an id when none is sent"
        );
    }
}

#[tokio::test]
async fn wake_trigger_carries_id() {
    let model = "request-id/wake";
    let shared_cache = sardeenz_proxy::routing::RoutingMapCache::new();
    insert_sleeping_model(&shared_cache, model).await;

    // Accepts the wake but never activates the model, so the request ends in the parking 503.
    let cp = MockControlPlaneBuilder::new().spawn().await;
    let proxy = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: format!("http://{}", cp.addr),
            parking_timeout: Duration::from_millis(300),
            ..Default::default()
        },
        shared_cache,
    )
    .await;

    let resp = reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .header(REQUEST_ID_HEADER, "wake-rid-1")
        .json(&chat_body(model))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .expect("request failed");
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);

    let recorded = cp.shared.last_wake_request_ids.lock().await.clone();
    assert_eq!(recorded.len(), 1, "expected exactly one wake trigger");
    assert_eq!(
        recorded[0],
        (Some("wake-rid-1".to_string()), Some("wake-rid-1".to_string())),
        "the wake trigger must carry the id in both the header and the contract body field"
    );
}

#[tokio::test]
async fn piggyback_first_id_wins() {
    let model = "request-id/piggyback";
    let runner = MockRunner::spawn(model).await;
    let shared_cache = sardeenz_proxy::routing::RoutingMapCache::new();
    insert_sleeping_model(&shared_cache, model).await;

    // Long enough for the second request to park behind the first, short enough to stay fast.
    let cp = MockControlPlaneBuilder::new()
        .on_wake_activate(model, runner.addr, shared_cache.clone(), Duration::from_millis(400))
        .spawn()
        .await;
    let cp_url = format!("http://{}", cp.addr);
    let proxy = TestProxy::spawn_with_shared_cache(&cp_url, shared_cache).await;

    let client = reqwest::Client::new();
    let url = format!("{}/openai/v1/chat/completions", proxy.proxy_url());

    let first = tokio::spawn({
        let client = client.clone();
        let url = url.clone();
        let body = chat_body(model);
        async move {
            client
                .post(url)
                .header(REQUEST_ID_HEADER, "piggy-rid-1")
                .json(&body)
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .expect("request failed")
        }
    });

    // Wait for the wake trigger to reach the mock control plane before parking the second
    // request, so "first parker" is deterministic.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while cp.total_wakes() == 0 {
        assert!(tokio::time::Instant::now() < deadline, "no wake trigger observed");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let second = client
        .post(&url)
        .header(REQUEST_ID_HEADER, "piggy-rid-2")
        .json(&chat_body(model))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .expect("request failed");

    let first = first.await.expect("first request task panicked");
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(second.status(), StatusCode::OK);
    // Each parker keeps its own id on its own response.
    assert_eq!(response_request_id(&first), "piggy-rid-1");
    assert_eq!(response_request_id(&second), "piggy-rid-2");

    let recorded = cp.shared.last_wake_request_ids.lock().await.clone();
    assert_eq!(recorded.len(), 1, "the herd must share one wake trigger");
    assert_eq!(
        recorded[0],
        (Some("piggy-rid-1".to_string()), Some("piggy-rid-1".to_string())),
        "the wake trigger carries the FIRST parked request's id"
    );
}
