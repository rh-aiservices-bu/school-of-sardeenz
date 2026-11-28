// Leader-aware wake trigger retry (#329, ADR-037).
//
// A control-plane follower answers `503 { code: "NOT_LEADER" }` *before doing any work*; a killed
// endpoint leaves a dead address behind in the Service and produces a transport error or a 502/504.
// Both are retryable, on one shared delay schedule (attempts at 0, 2, 7, 17 and 37 s): a leaderless
// pair keeps refusing until the survivor acquires the Lease, so a zero-delay retry would only burn
// the attempt budget. Every attempt must open a fresh connection so the next one can be balanced to
// a different replica.
//
// The mock control plane here is a hand-written hyper accept loop (not the axum mock in `common/`)
// precisely so it can count accepted connections: a pooled client would show one accept serving
// both attempts, which is the regression this file exists to catch. The tests run the production
// schedule, so the two-sleep case takes ~7 s; the 40 s worst-case window is asserted arithmetically
// from the same constants in `proxy/src/parking/wake.rs` (no 40 s test).

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CONTENT_TYPE};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use reqwest::StatusCode;
use tokio::net::TcpListener;

use sardeenz_proxy::routing::RoutingMapCache;

use crate::common::mock_control_plane::build_active_entry;
use crate::common::proxy_builder::TestProxyConfig;
use crate::common::{insert_sleeping_model, TestProxy};

/// What one accepted connection answers.
#[derive(Clone, Copy)]
enum Reply {
    /// `503 { code: "NOT_LEADER" }` — the retryable refusal of a follower.
    NotLeader,
    /// `202 { accepted: true }` and mark the model Active in the shared routing cache.
    Accept,
}

/// What one accepted connection does.
#[derive(Clone, Copy)]
enum Script {
    /// Serve this reply on the connection.
    Serve(Reply),
    /// Accept, then close without answering: a transport failure (connect refused/reset class).
    Reset,
}

struct ScriptedControlPlane {
    addr: SocketAddr,
    accepts: Arc<AtomicUsize>,
    requests: Arc<AtomicUsize>,
    per_connection: Arc<Mutex<Vec<Arc<AtomicUsize>>>>,
}

impl ScriptedControlPlane {
    fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn accepts(&self) -> usize {
        self.accepts.load(Ordering::SeqCst)
    }

    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }

    /// Requests served on each accepted connection, in accept order.
    fn requests_per_connection(&self) -> Vec<usize> {
        self.per_connection
            .lock()
            .unwrap()
            .iter()
            .map(|counter| counter.load(Ordering::SeqCst))
            .collect()
    }
}

/// Serve `scripts` in accept order; the last entry repeats once the list is exhausted.
async fn spawn_scripted(
    scripts: Vec<Script>,
    cache: RoutingMapCache,
    model: &'static str,
    runner_addr: SocketAddr,
) -> ScriptedControlPlane {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let accepts = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let per_connection = Arc::new(Mutex::new(Vec::new()));

    let accepts_task = accepts.clone();
    let requests_task = requests.clone();
    let per_connection_task = per_connection.clone();
    let scripts = Arc::new(scripts);

    tokio::spawn(async move {
        let mut index = 0usize;
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            accepts_task.fetch_add(1, Ordering::SeqCst);
            let script =
                scripts.get(index).or_else(|| scripts.last()).copied().unwrap_or(Script::Reset);
            index += 1;

            let connection_requests = Arc::new(AtomicUsize::new(0));
            per_connection_task.lock().unwrap().push(connection_requests.clone());
            let requests_task = requests_task.clone();
            let cache = cache.clone();

            tokio::spawn(async move {
                let Script::Serve(reply) = script else {
                    // Dropping the stream mid-request is the client-visible reset.
                    return;
                };
                let service = service_fn(move |request: Request<Incoming>| {
                    let cache = cache.clone();
                    let requests = requests_task.clone();
                    let connection_requests = connection_requests.clone();
                    async move {
                        requests.fetch_add(1, Ordering::SeqCst);
                        connection_requests.fetch_add(1, Ordering::SeqCst);
                        // Drain the request so the reply is not sent into a half-closed pipe.
                        let _ = request.into_body().collect().await;

                        let (status, body) = match reply {
                            Reply::NotLeader => (
                                hyper::StatusCode::SERVICE_UNAVAILABLE,
                                r#"{"error":"This replica is not the leader","code":"NOT_LEADER"}"#
                                    .to_string(),
                            ),
                            Reply::Accept => {
                                cache
                                    .update_entry(
                                        model.to_string(),
                                        build_active_entry(
                                            model,
                                            runner_addr,
                                            sardeenz_proxy::generated::proxy_control_plane::Protocol::Openai,
                                        ),
                                    )
                                    .await;
                                (
                                    hyper::StatusCode::ACCEPTED,
                                    format!(r#"{{"accepted":true,"modelName":"{model}"}}"#),
                                )
                            }
                        };

                        let mut response = Response::new(Full::new(Bytes::from(body)));
                        *response.status_mut() = status;
                        response
                            .headers_mut()
                            .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                        Ok::<_, Infallible>(response)
                    }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });

    ScriptedControlPlane { addr, accepts, requests, per_connection }
}

/// One parked inference request against a model the proxy believes is SLEEPING.
async fn park_once(proxy: &TestProxy, model: &str) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("{}/openai/v1/chat/completions", proxy.proxy_url()))
        .json(&serde_json::json!({
            "model": model,
            "messages": [{"role": "user", "content": "Wake up"}]
        }))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .expect("request failed")
}

/// (a) A follower's `503 NOT_LEADER` is retried after the first scheduled delay on a **fresh**
/// connection, and the second attempt is served: one wake trigger, two connections, one request
/// each.
#[tokio::test]
async fn test_not_leader_refusal_is_retried_on_a_fresh_connection() {
    let model = "leader-retry/not-leader-v1";
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner_addr: SocketAddr = "127.0.0.1:9".parse().unwrap();

    let cp = spawn_scripted(
        vec![Script::Serve(Reply::NotLeader), Script::Serve(Reply::Accept)],
        cache.clone(),
        model,
        runner_addr,
    )
    .await;

    let proxy = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: cp.url(),
            parking_timeout: Duration::from_secs(10),
            ..Default::default()
        },
        cache,
    )
    .await;

    let resp = park_once(&proxy, model).await;

    // The wake was served on the second attempt, so the parked request reached a forwarding
    // decision instead of failing: 503 here would mean the retry never happened.
    assert_ne!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "the retried wake should be served");
    assert_eq!(cp.requests(), 2, "the follower's refusal is retried exactly once");

    // The fresh-connection property: two attempts, two accepted connections, one request each.
    // A pooled client would show `[2]` behind a single accept.
    assert_eq!(cp.accepts(), 2, "each attempt must open its own connection");
    assert_eq!(cp.requests_per_connection(), vec![1, 1], "no socket served both attempts");
}

/// (a2) A `NOT_LEADER` stream is retried on the **time** schedule, not back-to-back: two refusals
/// followed by an accepted wake must span the first two delays (2 s + 5 s) and land on a fresh
/// connection each time. This is the fix for the leaderless window — a hard kill leaves the
/// survivor refusing for up to 40 s (lease expiry + renew tick), which a zero-delay budget of five
/// attempts would burn in milliseconds.
#[tokio::test]
async fn test_a_delayed_leader_answer_is_served_after_two_scheduled_waits() {
    let model = "leader-retry/schedule-v1";
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner_addr: SocketAddr = "127.0.0.1:9".parse().unwrap();

    let cp = spawn_scripted(
        vec![
            Script::Serve(Reply::NotLeader),
            Script::Serve(Reply::NotLeader),
            Script::Serve(Reply::Accept),
        ],
        cache.clone(),
        model,
        runner_addr,
    )
    .await;

    let proxy = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: cp.url(),
            parking_timeout: Duration::from_secs(30),
            ..Default::default()
        },
        cache,
    )
    .await;

    let started = std::time::Instant::now();
    let resp = park_once(&proxy, model).await;
    let elapsed = started.elapsed();

    assert_ne!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "the delayed wake should be served");
    assert_eq!(cp.requests(), 3, "two refusals then the served attempt");
    assert_eq!(cp.accepts(), 3, "every attempt opens its own connection");
    assert_eq!(cp.requests_per_connection(), vec![1, 1, 1], "no socket served two attempts");
    // The production schedule's first two delays: 2 s then 5 s. A zero-delay retry finishes in
    // milliseconds, so this floor is what proves the waits happened.
    assert!(
        elapsed >= Duration::from_secs(7),
        "two scheduled waits (2 s + 5 s) must precede the served attempt, took {elapsed:?}"
    );
}

/// (b) A transport failure (connection reset before any response) is retried on the schedule.
#[tokio::test]
async fn test_transport_failure_is_retried() {
    let model = "leader-retry/transport-v1";
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner_addr: SocketAddr = "127.0.0.1:9".parse().unwrap();

    let cp = spawn_scripted(
        vec![Script::Reset, Script::Serve(Reply::Accept)],
        cache.clone(),
        model,
        runner_addr,
    )
    .await;

    let proxy = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: cp.url(),
            parking_timeout: Duration::from_secs(10),
            ..Default::default()
        },
        cache,
    )
    .await;

    let resp = park_once(&proxy, model).await;

    assert_ne!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "the retried wake should be served");
    assert_eq!(cp.requests(), 1, "the reset attempt never produced a request");
    assert_eq!(cp.accepts(), 2, "the transport failure was retried on a new connection");
}

/// (c) The retry budget is the caller's parking budget, not the 62 s worst case: with a 4 s
/// parking timeout and a control plane that keeps resetting, exactly one 2 s scheduled wait fits
/// (it needs 3 s of budget), the next delay (5 s) does not, so the request fails fast with a
/// wake failure and a later request fires its own trigger.
#[tokio::test]
async fn test_retry_loop_respects_the_parking_budget() {
    let model = "leader-retry/budget-v1";
    let cache = RoutingMapCache::new();
    insert_sleeping_model(&cache, model).await;
    let runner_addr: SocketAddr = "127.0.0.1:9".parse().unwrap();

    let cp = spawn_scripted(vec![Script::Reset], cache.clone(), model, runner_addr).await;

    let proxy = TestProxy::spawn_with_shared_cache_and_config(
        TestProxyConfig {
            control_plane_url: cp.url(),
            parking_timeout: Duration::from_secs(4),
            ..Default::default()
        },
        cache,
    )
    .await;

    let started = tokio::time::Instant::now();
    let resp = park_once(&proxy, model).await;
    let elapsed = started.elapsed();

    assert_eq!(
        resp.status(),
        StatusCode::SERVICE_UNAVAILABLE,
        "a dead control plane fails the park"
    );
    let body: serde_json::Value = resp.json().await.expect("response not JSON");
    assert_eq!(
        body["error"]["type"], "model_unavailable",
        "an exhausted wake trigger is a wake failure, not a parking timeout: {body}"
    );
    // One 2 s wait fits, the 5 s one does not: two attempts, not the full five-attempt schedule.
    assert_eq!(cp.accepts(), 2, "only the delay that fits the 4 s budget is slept");
    assert!(
        elapsed < Duration::from_secs(6),
        "the retry loop must stay inside the 4 s parking budget, took {elapsed:?}"
    );

    // The failed entry is removed, so the next parker fires its own trigger instead of deduping
    // against a stale one.
    let accepts_before = cp.accepts();
    let _ = park_once(&proxy, model).await;
    assert!(cp.accepts() > accepts_before, "a later request must re-trigger the wake");
}
