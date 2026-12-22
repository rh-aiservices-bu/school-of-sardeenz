mod redis_sync;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use metrics::gauge;

use crate::body_budget::BufferedBodyBudget;
use crate::config::Config;
use crate::forwarding::{CircuitBreaker, ForwardingClient, ForwardingLimiter, WeightedRoundRobin};
use crate::inference_tracker::InferenceTracker;
use crate::parking::ParkingManager;
use crate::parking::WakeTriggerClient;
use crate::routing::{ModelResolver, RoutingMapCache};

pub use redis_sync::start_redis_sync;

/// Current wall-clock seconds since the Unix epoch, saturating to `0` on a
/// clock before the epoch (never a panic on a skewed clock).
fn unix_now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Shared application state, cloneable across handlers.
#[derive(Clone)]
pub struct AppState {
    pub config: Config,
    pub routing_cache: RoutingMapCache,
    pub resolver: Arc<ModelResolver>,
    pub parking: ParkingManager,
    pub balancer: Arc<WeightedRoundRobin>,
    pub circuit_breaker: CircuitBreaker,
    pub forwarding_client: ForwardingClient,
    pub forwarding_limiter: ForwardingLimiter,
    /// Per-process admission budget over concurrently buffered inference bodies (#300).
    /// Each replica enforces its own, so the Deployment-wide ceiling is this value
    /// times the replica count.
    pub buffered_body_budget: BufferedBodyBudget,
    pub inference_tracker: InferenceTracker,
    pub metrics_handle: metrics_exporter_prometheus::PrometheusHandle,
    proxy_id: Arc<str>,
    redis_connected: Arc<AtomicBool>,
    routing_map_loaded: Arc<AtomicBool>,
    /// Unix seconds of the last successful routing-map load or refresh (#341).
    /// Initialised to process start so the stamp is always valid; the age gauge
    /// is published from the presence heartbeat in `redis_sync`.
    routing_map_last_refresh: Arc<AtomicU64>,
    /// Set once SIGTERM starts the drain (#330). Consulted by `is_ready()`, so
    /// the terminating pod drops out of the Service's ready endpoints and
    /// inference handlers decline new work through their existing 503 path.
    shutting_down: Arc<AtomicBool>,
}

impl AppState {
    pub fn new(
        config: Config,
        metrics_handle: metrics_exporter_prometheus::PrometheusHandle,
    ) -> Self {
        Self::new_with_cache(config, metrics_handle, None, false)
    }

    /// Create AppState with an optional pre-existing routing cache and
    /// initial redis_connected value. Used by tests to inject a shared cache.
    pub fn new_with_cache(
        config: Config,
        metrics_handle: metrics_exporter_prometheus::PrometheusHandle,
        existing_cache: Option<RoutingMapCache>,
        redis_connected: bool,
    ) -> Self {
        let has_existing_cache = existing_cache.is_some();
        let routing_cache = existing_cache.unwrap_or_default();
        let wake_client = WakeTriggerClient::new(
            &config.control_plane_url,
            config.api_token.clone(),
            config.control_plane_tls.clone(),
        );
        let resolver = Arc::new(ModelResolver::new(routing_cache.clone()));
        let parking =
            ParkingManager::new(config.parking.clone(), routing_cache.clone(), wake_client);
        let circuit_breaker = CircuitBreaker::new(config.circuit_breaker.clone());
        let forwarding_client = ForwardingClient::new(config.upstream_timeout);
        let forwarding_limiter = ForwardingLimiter::new(
            config.max_concurrent_forwards,
            config.max_concurrent_forwards_per_model,
        );
        let buffered_body_budget = BufferedBodyBudget::new(config.max_buffered_bytes);
        let inference_tracker = InferenceTracker::new(
            config.redis_url.clone(),
            config.redis_key_prefix.clone(),
            config.redis_ca_pem.clone(), // Arc clone; no I/O, no AppState field
        );

        // Series that must exist from the first scrape (#341): the Redis-connected gauge has to be
        // observable as 0 when the sync loop never connects, and the parking limits are static
        // process configuration that the saturation alert divides against.
        gauge!("sardeenz_proxy_redis_connected").set(if redis_connected { 1.0 } else { 0.0 });
        gauge!("sardeenz_proxy_parking_limit", "scope" => "per_model")
            .set(config.parking.max_per_model as f64);
        gauge!("sardeenz_proxy_parking_limit", "scope" => "global")
            .set(config.parking.max_global as f64);
        gauge!("sardeenz_proxy_parking_max_bytes").set(config.parking.max_bytes as f64);

        Self {
            config,
            routing_cache,
            resolver,
            parking,
            balancer: Arc::new(WeightedRoundRobin::new()),
            circuit_breaker,
            forwarding_client,
            forwarding_limiter,
            buffered_body_budget,
            inference_tracker,
            metrics_handle,
            proxy_id: Arc::from(uuid::Uuid::new_v4().to_string()),
            redis_connected: Arc::new(AtomicBool::new(redis_connected)),
            routing_map_loaded: Arc::new(AtomicBool::new(has_existing_cache)),
            routing_map_last_refresh: Arc::new(AtomicU64::new(unix_now_secs())),
            shutting_down: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Redis connectivity plus a completed routing-map load: this process can
    /// select a route. Pre-drain semantics, still consulted by the post-park
    /// recheck in `handlers::run_inference`, which exists to close the Redis
    /// disconnect race — a request already parked when the drain began keeps
    /// its admission (D6: parked requests resolve first, served or their
    /// normal parking 503).
    pub fn routing_state_ready(&self) -> bool {
        self.redis_connected.load(Ordering::Acquire)
            && self.routing_map_loaded.load(Ordering::Acquire)
    }

    /// Admission readiness: routing state plus "not shutting down". `/readyz`
    /// and the inference handlers' entry check use this, so a draining pod
    /// leaves the Service's endpoint pool and declines new work (#330).
    pub async fn is_ready(&self) -> bool {
        self.routing_state_ready() && !self.is_shutting_down()
    }

    /// Whether SIGTERM has started the drain (#330). Lets the admission refusal
    /// name the real cause when the only reason a request was declined is the
    /// shutdown, not a lost routing state.
    pub fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::Acquire)
    }

    /// Mark the process as draining (#330): `/readyz` flips to 503 and
    /// inference handlers decline new work, so the pod leaves the Service's
    /// endpoint pool while in-flight requests finish.
    pub fn set_shutting_down(&self, down: bool) {
        self.shutting_down.store(down, Ordering::Release);
    }

    pub fn set_redis_connected(&self, connected: bool) {
        self.redis_connected.store(connected, Ordering::Release);
        gauge!("sardeenz_proxy_redis_connected").set(if connected { 1.0 } else { 0.0 });
    }

    pub fn set_routing_map_loaded(&self, loaded: bool) {
        self.routing_map_loaded.store(loaded, Ordering::Release);
    }

    /// Stamp "the routing map is fresh as of now" (#341). Called after the
    /// initial load and after every successful refresh, including the periodic
    /// resync on the presence heartbeat.
    pub fn stamp_routing_map_refresh(&self) {
        self.routing_map_last_refresh.store(unix_now_secs(), Ordering::Release);
    }

    /// Publish the routing-map sync age (#341). Called on every presence
    /// heartbeat, so the gauge tracks staleness even when no update arrives:
    /// an idle cluster's map is still refreshed by the periodic resync, which
    /// bounds the age at one resync interval instead of letting it grow forever.
    pub fn publish_routing_map_sync_age(&self) {
        let stamp = self.routing_map_last_refresh.load(Ordering::Acquire);
        // `saturating_sub` keeps a backwards clock step from rendering a huge
        // (or underflowed) age; a wall-clock skew shows as 0, not as a page.
        let age = unix_now_secs().saturating_sub(stamp) as f64;
        gauge!("sardeenz_proxy_routing_map_sync_age_seconds").set(age);
    }

    pub fn proxy_id(&self) -> &str {
        &self.proxy_id
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::config::{CircuitBreakerConfig, ParkingConfig};

    fn test_config() -> Config {
        Config {
            listen_addr: "127.0.0.1:0".parse().expect("valid listen addr"),
            admin_addr: "127.0.0.1:0".parse().expect("valid admin addr"),
            redis_url: "redis://127.0.0.1:6379".to_string(),
            control_plane_url: "http://127.0.0.1:3000".to_string(),
            service_ca_path: String::new(),
            control_plane_tls: None,
            redis_ca_pem: None,
            log_level: "info".to_string(),
            upstream_timeout: Duration::from_secs(300),
            redis_key_prefix: "sardeenz-test".to_string(),
            parking: ParkingConfig {
                timeout: Duration::from_secs(120),
                max_per_model: 7,
                max_global: 70,
                max_bytes: 4096,
                callback_interval: Duration::from_secs(5),
            },
            circuit_breaker: CircuitBreakerConfig {
                failure_threshold: 5,
                failure_window: Duration::from_secs(30),
                recovery_timeout: Duration::from_secs(15),
                probe_timeout: Duration::from_secs(300),
            },
            api_token: None,
            inference_api_keys: Vec::new(),
            max_body_bytes: 1_048_576,
            max_buffered_bytes: 4_194_304,
            max_concurrent_forwards: 0,
            max_concurrent_forwards_per_model: 0,
            shutdown_drain_secs: 45,
        }
    }

    /// Value of the first rendered series whose line starts with `selector`
    /// (`name` or `name{label="value"}`).
    fn series_value(rendered: &str, selector: &str) -> Option<f64> {
        rendered
            .lines()
            .find(|line| line.starts_with(selector))
            .and_then(|line| line.rsplit_once(' '))
            .and_then(|(_, value)| value.parse().ok())
    }

    #[test]
    fn parking_limits_and_redis_gauges_exist_before_any_redis_connection() {
        let recorder = crate::health::metrics::prometheus_builder().build_recorder();
        let handle = recorder.handle();

        // Fresh state (never connected): the alert file must be able to see all four series from
        // the first scrape, with redis_connected at 0 — an absent series would make
        // `SardeenzProxyRedisDisconnected` unable to fire on exactly the broken case.
        metrics::with_local_recorder(&recorder, || {
            let state = AppState::new(test_config(), handle.clone());
            assert!(!state.routing_state_ready());
        });

        let rendered = handle.render();
        assert_eq!(series_value(&rendered, "sardeenz_proxy_redis_connected"), Some(0.0));
        assert_eq!(
            series_value(&rendered, r#"sardeenz_proxy_parking_limit{scope="per_model"}"#),
            Some(7.0)
        );
        assert_eq!(
            series_value(&rendered, r#"sardeenz_proxy_parking_limit{scope="global"}"#),
            Some(70.0)
        );
        assert_eq!(series_value(&rendered, "sardeenz_proxy_parking_max_bytes"), Some(4096.0));
    }

    #[test]
    fn redis_connected_gauge_follows_the_setter() {
        let recorder = crate::health::metrics::prometheus_builder().build_recorder();
        let handle = recorder.handle();

        metrics::with_local_recorder(&recorder, || {
            let state = AppState::new(test_config(), handle.clone());
            state.set_routing_map_loaded(true);
            state.set_redis_connected(true);
            assert!(state.routing_state_ready());
            assert_eq!(series_value(&handle.render(), "sardeenz_proxy_redis_connected"), Some(1.0));

            state.set_redis_connected(false);
        });

        assert_eq!(series_value(&handle.render(), "sardeenz_proxy_redis_connected"), Some(0.0));
    }

    #[test]
    fn routing_map_sync_age_is_now_minus_the_last_refresh_stamp() {
        let recorder = crate::health::metrics::prometheus_builder().build_recorder();
        let handle = recorder.handle();

        metrics::with_local_recorder(&recorder, || {
            let state = AppState::new(test_config(), handle.clone());

            // A stamp from 300 s ago renders as ~300 s — the staleness the alert thresholds on.
            state
                .routing_map_last_refresh
                .store(unix_now_secs().saturating_sub(300), Ordering::Release);
            state.publish_routing_map_sync_age();
            let stale =
                series_value(&handle.render(), "sardeenz_proxy_routing_map_sync_age_seconds")
                    .expect("the age gauge must be exported after a publish");
            assert!((300.0..=302.0).contains(&stale), "expected an age of ~300 s, got {stale}");

            // A fresh stamp renders as (near) zero, which is what a completed refresh means.
            state.stamp_routing_map_refresh();
            state.publish_routing_map_sync_age();
            let fresh =
                series_value(&handle.render(), "sardeenz_proxy_routing_map_sync_age_seconds")
                    .expect("the age gauge must be exported after a publish");
            assert!(fresh <= 2.0, "expected an age under 2 s after a stamp, got {fresh}");
        });
    }
}
