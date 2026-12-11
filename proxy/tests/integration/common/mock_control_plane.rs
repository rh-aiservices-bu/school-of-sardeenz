// Mock control plane HTTP server.
//
// Implements the wake trigger endpoint:
//   POST /api/v1/wake
//
// The mock tracks wake counts and can optionally update a `RoutingMapCache`
// after a configurable delay to simulate the model coming alive.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::Router;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use sardeenz_proxy::generated::proxy_control_plane::{
    ModelState, Protocol, RoutingEntry, RunnerEndpoint, WakeTriggerRequest, WakeTriggerResponse,
};
use sardeenz_proxy::routing::RoutingMapCache;

#[derive(Clone, Copy, PartialEq)]
enum WakeResponseMode {
    Accept,     // default: 202 + accepted:true (+ fire wake_actions)
    FailHttp,   // 500 + accepted:false  (current fail_wakes behavior)
    SoftReject, // 202 + accepted:false + currentState/message
    Malformed,  // 202 + non-deserializable body (+ fire wake_actions)
}

// ---------------------------------------------------------------------------
// Shared mock-CP state (accessible after spawn)
// ---------------------------------------------------------------------------

/// `(x-request-id header, WakeTriggerRequest.requestId)` of one wake call (#342).
pub type WakeRequestIds = (Option<String>, Option<String>);

#[derive(Clone)]
pub struct MockCpShared {
    /// Per-model wake count.
    pub wake_counts: Arc<Mutex<HashMap<String, usize>>>,
    /// Total wake calls across all models.
    pub total_wakes: Arc<AtomicUsize>,
    /// `(x-request-id header, WakeTriggerRequest.requestId)` for every wake call received,
    /// in arrival order (#342).
    pub last_wake_request_ids: Arc<Mutex<Vec<WakeRequestIds>>>,
}

impl MockCpShared {
    pub async fn wake_count_for(&self, model: &str) -> usize {
        self.wake_counts.lock().await.get(model).copied().unwrap_or(0)
    }

    #[allow(dead_code)]
    pub fn total_wakes(&self) -> usize {
        self.total_wakes.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// Handler state — wired at spawn time
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct HandlerState {
    shared: MockCpShared,
    /// On wake, after `delay`, write an Active entry for (model, addr) into
    /// `cache`.
    wake_actions: Arc<Vec<WakeAction>>,
    mode: WakeResponseMode,
    /// Sleep this long inside `handle_wake` before responding, so a failing
    /// wake can be observed while it is still in flight.
    wake_response_delay: Duration,
}

struct WakeAction {
    model_name: String,
    runner_addr: SocketAddr,
    cache: RoutingMapCache,
    delay: Duration,
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub struct MockControlPlane {
    pub addr: SocketAddr,
    pub shared: MockCpShared,
}

impl MockControlPlane {
    /// Convenience: check how many times `model` was woken.
    pub async fn wake_count_for(&self, model: &str) -> usize {
        self.shared.wake_count_for(model).await
    }

    #[allow(dead_code)]
    pub fn total_wakes(&self) -> usize {
        self.shared.total_wakes()
    }
}

pub struct MockControlPlaneBuilder {
    mode: WakeResponseMode,
    wake_actions: Vec<WakeAction>,
    wake_response_delay: Duration,
}

impl MockControlPlaneBuilder {
    pub fn new() -> Self {
        Self {
            mode: WakeResponseMode::Accept,
            wake_actions: Vec::new(),
            wake_response_delay: Duration::ZERO,
        }
    }

    /// When a wake for `model_name` arrives, update `cache` to Active (after
    /// `delay`) pointing the runner at `runner_addr`.
    pub fn on_wake_activate(
        mut self,
        model_name: &str,
        runner_addr: SocketAddr,
        cache: RoutingMapCache,
        delay: Duration,
    ) -> Self {
        self.wake_actions.push(WakeAction {
            model_name: model_name.to_string(),
            runner_addr,
            cache,
            delay,
        });
        self
    }

    /// Fail all wake requests with HTTP 500.
    pub fn fail_wakes(mut self) -> Self {
        self.mode = WakeResponseMode::FailHttp;
        self
    }

    /// Respond 202 but with `accepted: false` and a `currentState`,
    /// modelling a soft-rejected wake (Scenario C).
    pub fn soft_reject_wakes(mut self) -> Self {
        self.mode = WakeResponseMode::SoftReject;
        self
    }

    /// Respond 202 with a body that is NOT a valid `WakeTriggerResponse`,
    /// exercising the lenient parse fallback.
    pub fn malformed_wake_body(mut self) -> Self {
        self.mode = WakeResponseMode::Malformed;
        self
    }

    /// Sleep this long inside `handle_wake`, after the wake counter increment
    /// and before the response mode is applied, so a *failing* wake can be
    /// observed while it is still in flight. Defaults to zero, so no existing
    /// test's timing changes.
    pub fn wake_response_delay(mut self, delay: Duration) -> Self {
        self.wake_response_delay = delay;
        self
    }

    pub async fn spawn(self) -> MockControlPlane {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let shared = MockCpShared {
            wake_counts: Arc::new(Mutex::new(HashMap::new())),
            total_wakes: Arc::new(AtomicUsize::new(0)),
            last_wake_request_ids: Arc::new(Mutex::new(Vec::new())),
        };

        let state = HandlerState {
            shared: shared.clone(),
            wake_actions: Arc::new(self.wake_actions),
            mode: self.mode,
            wake_response_delay: self.wake_response_delay,
        };

        let app = Router::new().route("/api/v1/wake", post(handle_wake)).with_state(state);

        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        MockControlPlane { addr, shared }
    }
}

async fn handle_wake(
    State(state): State<HandlerState>,
    // HeaderMap is a `FromRequestParts` extractor, `Json` consumes the body: the header must be
    // taken first (#342).
    headers: axum::http::HeaderMap,
    axum::Json(req): axum::Json<WakeTriggerRequest>,
) -> impl IntoResponse {
    state.shared.total_wakes.fetch_add(1, Ordering::SeqCst);

    let header_id =
        headers.get("x-request-id").and_then(|value| value.to_str().ok()).map(str::to_string);
    state.shared.last_wake_request_ids.lock().await.push((header_id, req.request_id.clone()));

    {
        let mut counts = state.shared.wake_counts.lock().await;
        *counts.entry(req.model_name.clone()).or_insert(0) += 1;
    }

    if !state.wake_response_delay.is_zero() {
        tokio::time::sleep(state.wake_response_delay).await;
    }

    match state.mode {
        WakeResponseMode::FailHttp => {
            let resp = WakeTriggerResponse {
                accepted: false,
                model_name: req.model_name,
                current_state: None,
                message: Some("mock failure".to_string()),
            };
            return (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(resp)).into_response();
        }
        WakeResponseMode::SoftReject => {
            let resp = WakeTriggerResponse {
                accepted: false,
                model_name: req.model_name,
                current_state: Some(ModelState::Error),
                message: Some("no VRAM available".to_string()),
            };
            return (StatusCode::ACCEPTED, axum::Json(resp)).into_response();
        }
        WakeResponseMode::Accept | WakeResponseMode::Malformed => {}
    }

    // Fire any matching wake actions asynchronously.
    for action in state.wake_actions.iter() {
        if action.model_name == req.model_name {
            let cache = action.cache.clone();
            let model = action.model_name.clone();
            let runner_addr = action.runner_addr;
            let delay = action.delay;

            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                // In the normal wake path the real control plane derives a model's protocol tag
                // from the model's instance configuration (sleep-wake.ts); preserve the tag of
                // the entry being woken to model that path, so an oip model wakes as oip (#246).
                let protocol =
                    cache.get(&model).await.map_or(Protocol::Openai, |entry| entry.protocol);
                let entry = build_active_entry(&model, runner_addr, protocol);
                cache.update_entry(model, entry).await;
            });
        }
    }

    if state.mode == WakeResponseMode::Malformed {
        return (StatusCode::ACCEPTED, "not-a-wake-response").into_response();
    }

    let resp = WakeTriggerResponse {
        accepted: true,
        model_name: req.model_name,
        current_state: Some(ModelState::Starting),
        message: None,
    };
    (StatusCode::ACCEPTED, axum::Json(resp)).into_response()
}

/// Build an Active RoutingEntry pointing at a runner.
pub fn build_active_entry(
    model_name: &str,
    runner_addr: SocketAddr,
    protocol: Protocol,
) -> RoutingEntry {
    RoutingEntry {
        model_name: model_name.to_string(),
        state: ModelState::Active,
        protocol,
        endpoints: vec![RunnerEndpoint {
            host: runner_addr.ip().to_string(),
            port: runner_addr.port(),
            weight: 1,
            healthy: true,
            runner_id: None,
        }],
        updated_at: "2024-01-01T00:00:00Z".to_string(),
        metadata: None,
    }
}
