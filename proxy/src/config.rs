use std::net::SocketAddr;
use std::time::Duration;

use anyhow::Context as _;

#[derive(Debug, Clone)]
pub struct Config {
    pub listen_addr: SocketAddr,
    pub admin_addr: SocketAddr,
    pub redis_url: String,
    pub control_plane_url: String,
    /// `SARDEENZ_SERVICE_CA_PATH` as configured (`""` = unset). The parsed bundle lives in
    /// `control_plane_tls`; the path is kept for #371 (data-store clients) and the startup log.
    pub service_ca_path: String,
    /// Trust material for the control-plane hop; `Some` iff the URL is `https://` (ADR-041).
    pub control_plane_tls: Option<TlsTrust>,
    /// The platform bundle handed to the Redis clients (#371), read once in
    /// `with_tls_material` from the same file as `control_plane_tls`. `Some` iff the Redis
    /// URL is `rediss://` and `SARDEENZ_SERVICE_CA_PATH` is set; `None` means plaintext or
    /// the host trust store (ADR-041 §8). Single source — `AppState` reads it from `Config`.
    pub redis_ca_pem: Option<std::sync::Arc<[u8]>>,
    pub log_level: String,
    pub upstream_timeout: Duration,
    pub redis_key_prefix: String,
    pub parking: ParkingConfig,
    pub circuit_breaker: CircuitBreakerConfig,
    pub api_token: Option<String>,
    /// Optional static API keys for the inference port (#332). Empty = key
    /// disabled (today's behaviour). Multiple comma-separated keys allow
    /// zero-downtime rotation (D2); comparison is constant-time per key.
    pub inference_api_keys: Vec<String>,
    pub max_body_bytes: usize,
    /// Per-process admission budget over all concurrently buffered inference
    /// bodies (#300): each replica enforces its own, so the Deployment-wide
    /// ceiling is twice this value at two replicas. Default `268435456`
    /// (256 MiB) — enforcement is ON out of the box, the same fail-closed
    /// precedent as `max_body_bytes`. `0` is an explicit, WARN-logged unlimited
    /// opt-out (see `main.rs`); counting and the
    /// `sardeenz_proxy_buffered_body_bytes` gauge still run.
    pub max_buffered_bytes: usize,
    /// Max concurrently *forwarded* (in-flight upstream) requests across all
    /// models. `0` = unlimited. Deliberately independent of the parking
    /// limits — a request parked waiting for a sleeping model to wake holds
    /// no forwarding permit, so this cap cannot deadlock against parking.
    pub max_concurrent_forwards: usize,
    /// Max concurrently forwarded requests for a single model. `0` = unlimited.
    pub max_concurrent_forwards_per_model: usize,
    /// Drain margin added to the parking timeout to bound in-process shutdown
    /// (#330): the deadline is `parking.timeout + shutdown_drain_secs`, derived
    /// by [`Config::shutdown_deadline`] and never a constant, so raising
    /// `SARDEENZ_PARKING_TIMEOUT_SECS` cannot silently invalidate the
    /// Deployment's `terminationGracePeriodSeconds`.
    pub shutdown_drain_secs: u64,
}

/// Client trust material for one Service hop: every certificate in the injected bundle.
#[derive(Debug, Clone)]
pub struct TlsTrust {
    /// The bundle exactly as read; re-parsed when the client is built.
    pub ca_pem: Vec<u8>,
}

/// Bound for a fresh install's service-ca injection (ADR-041).
const TLS_MATERIAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const TLS_WAIT_POLL: std::time::Duration = std::time::Duration::from_millis(500);
const TLS_WAIT_WARN: std::time::Duration = std::time::Duration::from_secs(10);
const NO_CA_BUNDLE_ERROR: &str = "SARDEENZ_CONTROL_PLANE_URL is https:// but SARDEENZ_SERVICE_CA_PATH is not set: refusing to start without a CA bundle (no plaintext or system-root fallback; ADR-041)";

impl TlsTrust {
    /// Reads and validates a PEM bundle. `reqwest::Certificate` is not `Debug`, so `Config`
    /// (which derives it) carries the bytes; parsing twice at startup is the price of that.
    pub fn from_path(path: &str) -> anyhow::Result<Self> {
        let ca_pem = std::fs::read(path)
            .with_context(|| format!("failed to read SARDEENZ_SERVICE_CA_PATH ({path})"))?;
        let certs = reqwest::Certificate::from_pem_bundle(&ca_pem)
            .with_context(|| format!("SARDEENZ_SERVICE_CA_PATH ({path}) is not a PEM bundle"))?;
        if certs.is_empty() {
            anyhow::bail!("SARDEENZ_SERVICE_CA_PATH ({path}) contains no certificates");
        }
        Ok(Self { ca_pem })
    }

    /// Adds every certificate in the bundle to `builder`; WebPKI roots stay enabled.
    pub(crate) fn apply(
        &self,
        mut builder: reqwest::ClientBuilder,
    ) -> anyhow::Result<reqwest::ClientBuilder> {
        for cert in reqwest::Certificate::from_pem_bundle(&self.ca_pem)
            .context("SARDEENZ_SERVICE_CA_PATH is not a PEM bundle")?
        {
            builder = builder.add_root_certificate(cert);
        }
        Ok(builder)
    }
}

#[derive(Debug, Clone)]
pub struct ParkingConfig {
    pub timeout: Duration,
    pub max_per_model: usize,
    pub max_global: usize,
    pub max_bytes: usize,
    /// Cadence of the SSE keepalive a parked *streaming* request emits, and therefore the
    /// callback's on/off switch: `SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS`, default 5 s. `0`
    /// disables the callback entirely — a streaming park then waits silently and answers its
    /// usual `503`, exactly as before ADR-049.
    pub callback_interval: Duration,
}

#[derive(Debug, Clone)]
pub struct CircuitBreakerConfig {
    pub failure_threshold: u32,
    pub failure_window: Duration,
    pub recovery_timeout: Duration,
    /// Window after which a claimed HalfOpen probe is considered leaked and
    /// re-claimable. Deliberately NOT a separate env var: it is derived as
    /// `max(recovery_timeout, upstream_timeout)` so an operator cannot set it
    /// below `upstream_timeout` and reintroduce the bug where a still-running
    /// legitimate probe (up to `upstream_timeout` long) gets treated as
    /// stranded and a new probe is admitted on top of it. The RAII
    /// `ProbeGuard` still clears cancelled/completed probes instantly, so
    /// half-open concurrency stays at 1 in the common case.
    pub probe_timeout: Duration,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let upstream_timeout =
            Duration::from_secs(parse_env("SARDEENZ_UPSTREAM_TIMEOUT_SECS", "300")?);
        let cb_recovery_timeout =
            Duration::from_secs(parse_env("SARDEENZ_CB_RECOVERY_TIMEOUT_SECS", "15")?);
        // A claimed probe is only "leaked" after the maximum time a legitimate
        // request could take (upstream_timeout), never before recovery_timeout
        // either — see CircuitBreakerConfig::probe_timeout doc comment.
        let probe_timeout = std::cmp::max(cb_recovery_timeout, upstream_timeout);

        // ADR-041: the scheme chooses TLS, and there is no silent downgrade — an https URL with
        // no trust bundle would verify against WebPKI roots and fail at the first wake. No file
        // IO here: `with_tls_material` runs the bounded injection wait, then reads the bundle.
        let control_plane_url = std::env::var("SARDEENZ_CONTROL_PLANE_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:3000".to_string());
        let service_ca_path = std::env::var("SARDEENZ_SERVICE_CA_PATH").unwrap_or_default();
        if control_plane_url.starts_with("https://") && service_ca_path.trim().is_empty() {
            anyhow::bail!(NO_CA_BUNDLE_ERROR);
        }

        Ok(Self {
            // Renamed from SARDEENZ_LISTEN_ADDR (which the control plane also reads) so a single
            // shared .env can set both ports independently; legacy name still honored as fallback.
            listen_addr: parse_env_with_legacy(
                "SARDEENZ_PROXY_LISTEN_ADDR",
                "SARDEENZ_LISTEN_ADDR",
                "0.0.0.0:8080",
            )?,
            admin_addr: parse_env("SARDEENZ_ADMIN_ADDR", "0.0.0.0:9099")?,
            redis_url: std::env::var("SARDEENZ_REDIS_URL")
                .unwrap_or_else(|_| "redis://127.0.0.1:6379".to_string()),
            control_plane_url,
            service_ca_path,
            control_plane_tls: None,
            redis_ca_pem: None,
            log_level: std::env::var("SARDEENZ_LOG_LEVEL").unwrap_or_else(|_| "info".to_string()),
            upstream_timeout,
            redis_key_prefix: std::env::var("SARDEENZ_REDIS_KEY_PREFIX")
                .unwrap_or_else(|_| "sardeenz".to_string()),
            parking: ParkingConfig {
                timeout: Duration::from_secs(parse_env("SARDEENZ_PARKING_TIMEOUT_SECS", "120")?),
                max_per_model: parse_env("SARDEENZ_PARKING_MAX_PER_MODEL", "1000")?,
                max_global: parse_env("SARDEENZ_PARKING_MAX_GLOBAL", "10000")?,
                max_bytes: parse_env("SARDEENZ_PARKING_MAX_BYTES", "1073741824")?,
                callback_interval: Duration::from_secs(parse_env(
                    "SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS",
                    "5",
                )?),
            },
            circuit_breaker: CircuitBreakerConfig {
                failure_threshold: parse_env("SARDEENZ_CB_FAILURE_THRESHOLD", "5")?,
                failure_window: Duration::from_secs(parse_env(
                    "SARDEENZ_CB_FAILURE_WINDOW_SECS",
                    "30",
                )?),
                recovery_timeout: cb_recovery_timeout,
                probe_timeout,
            },
            api_token: std::env::var("SARDEENZ_API_TOKEN").ok().filter(|s| !s.is_empty()),
            inference_api_keys: parse_inference_api_keys(std::env::var(
                "SARDEENZ_PROXY_INFERENCE_API_KEY",
            ))?,
            max_body_bytes: parse_env("SARDEENZ_PROXY_MAX_BODY_BYTES", "33554432")?,
            max_buffered_bytes: parse_env("SARDEENZ_PROXY_MAX_BUFFERED_BYTES", "268435456")?,
            max_concurrent_forwards: parse_env("SARDEENZ_PROXY_MAX_CONCURRENT_FORWARDS", "0")?,
            max_concurrent_forwards_per_model: parse_env(
                "SARDEENZ_PROXY_MAX_CONCURRENT_PER_MODEL",
                "0",
            )?,
            shutdown_drain_secs: parse_env("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS", "45")?,
        })
    }

    /// In-process shutdown deadline: parking timeout + drain margin (D6, #330).
    /// Derived, never a constant, so raising `SARDEENZ_PARKING_TIMEOUT_SECS`
    /// cannot silently invalidate the Deployment's
    /// `terminationGracePeriodSeconds` (invariant: `terminationGracePeriodSeconds`
    /// ≥ preStop (5 s) + this deadline).
    pub fn shutdown_deadline(&self) -> Duration {
        self.parking.timeout + Duration::from_secs(self.shutdown_drain_secs)
    }

    /// Completes the TLS half of the configuration: waits (bounded) for the injected bundle, then
    /// reads and validates it once for both opt-in hops (the control plane's `https://` URL and a
    /// `rediss://` data store, #371). Plaintext mode returns `self` untouched — the knob is ignored.
    /// Call after the tracing subscriber is initialised so the wait's warnings are visible.
    pub async fn with_tls_material(mut self) -> anyhow::Result<Self> {
        let control_plane_tls = self.control_plane_url.starts_with("https://");
        let redis_tls = crate::redis_client::is_tls_redis_url(&self.redis_url);
        if !control_plane_tls && !redis_tls {
            // Plaintext: nothing opted in, so the knob is never read (ADR-041 §§4,8).
            return Ok(self);
        }
        if self.service_ca_path.trim().is_empty() {
            if control_plane_tls {
                // `from_env` already refuses this; the check keeps a directly built `Config` honest.
                anyhow::bail!(NO_CA_BUNDLE_ERROR);
            }
            // `rediss://` without a bundle: the host trust store (public CA works, a private
            // one fails the handshake — fail closed).
            return Ok(self);
        }
        let path = self.service_ca_path.clone();
        let deadline = tokio::time::Instant::now() + TLS_MATERIAL_TIMEOUT;
        let mut last_warn: Option<tokio::time::Instant> = None;
        loop {
            if std::fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false) {
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                anyhow::bail!(
                    "Timed out after {} ms waiting for {path} (service-CA injection)",
                    TLS_MATERIAL_TIMEOUT.as_millis()
                );
            }
            if last_warn.is_none_or(|t| now.duration_since(t) >= TLS_WAIT_WARN) {
                last_warn = Some(now);
                tracing::warn!(
                    path,
                    "waiting for the service-CA bundle (SARDEENZ_SERVICE_CA_PATH)"
                );
            }
            tokio::time::sleep(TLS_WAIT_POLL).await;
        }
        let trust = TlsTrust::from_path(&path)?;
        if redis_tls {
            self.redis_ca_pem = Some(std::sync::Arc::from(trust.ca_pem.as_slice()));
        }
        if control_plane_tls {
            self.control_plane_tls = Some(trust);
        }
        Ok(self)
    }
}

fn parse_env<T: std::str::FromStr>(key: &str, default: &str) -> anyhow::Result<T>
where
    T::Err: std::fmt::Display,
{
    let val = std::env::var(key).unwrap_or_else(|_| default.to_string());
    val.parse::<T>().map_err(|e| anyhow::anyhow!("invalid value for {key}: {e}"))
}

/// Like [`parse_env`], but reads `legacy_key` when `key` is unset before falling back to `default`.
fn parse_env_with_legacy<T: std::str::FromStr>(
    key: &str,
    legacy_key: &str,
    default: &str,
) -> anyhow::Result<T>
where
    T::Err: std::fmt::Display,
{
    let val = std::env::var(key)
        .or_else(|_| std::env::var(legacy_key))
        .unwrap_or_else(|_| default.to_string());
    val.parse::<T>().map_err(|e| anyhow::anyhow!("invalid value for {key}: {e}"))
}

/// Parse `SARDEENZ_PROXY_INFERENCE_API_KEY` from the raw `std::env::var` result.
/// `NotPresent` → empty vec (key disabled, today's behaviour). Set → split on
/// ',', trim each segment; a segment that is empty after trim is a startup
/// error (fail closed, #268/ADR-022: an operator who set the variable intended
/// auth on; a blank key would be trivially guessable or a silent disable). The
/// trimmed segment is the stored key so the constant-time compare is byte-exact
/// on the trimmed value. `NotUnicode` is also a startup error: the variable is
/// present, so it must never be folded into `NotPresent`'s "auth disabled".
fn parse_inference_api_keys(
    raw: Result<String, std::env::VarError>,
) -> anyhow::Result<Vec<String>> {
    let raw = match raw {
        Ok(raw) => raw,
        Err(std::env::VarError::NotPresent) => return Ok(Vec::new()),
        Err(std::env::VarError::NotUnicode(_)) => anyhow::bail!(
            "invalid value for SARDEENZ_PROXY_INFERENCE_API_KEY: not valid Unicode \
             (unset the variable to disable the key)"
        ),
    };
    let mut keys = Vec::new();
    for segment in raw.split(',') {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            anyhow::bail!(
                "invalid value for SARDEENZ_PROXY_INFERENCE_API_KEY: blank segment \
                 (unset the variable to disable the key)"
            );
        }
        keys.push(trimmed.to_string());
    }
    Ok(keys)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Serialises the `from_env` cases: cargo runs lib tests on parallel
    /// threads, and these mutate the process-global environment.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        // A panic in one case must not poison the others.
        ENV_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[test]
    fn default_config_parses() {
        let _env = env_lock();
        // Clear any env vars that might interfere
        for key in [
            "SARDEENZ_PROXY_LISTEN_ADDR",
            "SARDEENZ_LISTEN_ADDR",
            "SARDEENZ_ADMIN_ADDR",
            "SARDEENZ_REDIS_URL",
            "SARDEENZ_CONTROL_PLANE_URL",
            "SARDEENZ_SERVICE_CA_PATH",
            "SARDEENZ_API_TOKEN",
            "SARDEENZ_PROXY_INFERENCE_API_KEY",
            "SARDEENZ_PROXY_MAX_BODY_BYTES",
            "SARDEENZ_PROXY_MAX_BUFFERED_BYTES",
            "SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS",
            "SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS",
        ] {
            std::env::remove_var(key);
        }
        let config = Config::from_env().unwrap();
        assert_eq!(config.listen_addr, "0.0.0.0:8080".parse().unwrap());
        assert_eq!(config.admin_addr, "0.0.0.0:9099".parse().unwrap());
        assert_eq!(config.parking.timeout, Duration::from_secs(120));
        assert_eq!(config.parking.max_per_model, 1000);
        assert_eq!(config.parking.max_bytes, 1_073_741_824);
        assert_eq!(
            config.parking.callback_interval,
            Duration::from_secs(5),
            "the parked-stream callback is on by default at 5 s (ADR-049)"
        );
        assert_eq!(config.upstream_timeout, Duration::from_secs(300));
        assert_eq!(config.circuit_breaker.failure_threshold, 5);
        assert_eq!(config.api_token, None);
        assert!(config.inference_api_keys.is_empty());
        assert_eq!(config.max_body_bytes, 33_554_432);
        assert_eq!(
            config.max_buffered_bytes, 268_435_456,
            "the aggregate body budget enforces out of the box (#300)"
        );
        assert_eq!(config.max_concurrent_forwards, 0);
        assert_eq!(config.max_concurrent_forwards_per_model, 0);
        assert_eq!(
            config.shutdown_drain_secs, 45,
            "default shutdown drain margin mirrors the Deployment's 45 s env value (#330)"
        );
        assert_eq!(config.service_ca_path, "", "the CA knob is unset in the dev default");
        assert!(
            config.control_plane_tls.is_none(),
            "plaintext config carries no trust material (ADR-041)"
        );
    }

    #[test]
    fn explicit_shutdown_drain_secs_parses() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS", "123");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS");
        assert_eq!(config.unwrap().shutdown_drain_secs, 123);
    }

    #[test]
    fn invalid_shutdown_drain_secs_fails() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS", "banana");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS");
        let error = config.expect_err("a non-numeric drain margin must fail startup");
        assert!(
            error.to_string().contains("invalid value for SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS"),
            "message should name the variable: {error}"
        );
    }

    #[test]
    fn explicit_callback_interval_parses() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS", "100");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS");
        assert_eq!(config.unwrap().parking.callback_interval, Duration::from_secs(100));
    }

    #[test]
    fn zero_callback_interval_parses() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS", "0");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS");
        // The documented disable value: the callback is skipped, the park stays silent (ADR-049).
        assert_eq!(config.unwrap().parking.callback_interval, Duration::ZERO);
    }

    #[test]
    fn invalid_callback_interval_fails() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS", "banana");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS");
        let error = config.expect_err("a non-numeric callback interval must fail startup");
        assert!(
            error.to_string().contains("invalid value for SARDEENZ_PARKED_CALLBACK_INTERVAL_SECS"),
            "message should name the variable: {error}"
        );
    }

    #[test]
    fn shutdown_deadline_is_parking_plus_drain() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PARKING_TIMEOUT_SECS", "120");
        std::env::set_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS", "45");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PARKING_TIMEOUT_SECS");
        std::env::remove_var("SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS");
        // 165 s at the documented defaults; the manifest's 180 s grace period
        // leaves 15 s for the 5 s preStop plus process-exit slack (D6).
        assert_eq!(config.unwrap().shutdown_deadline(), Duration::from_secs(165));
    }

    #[test]
    fn explicit_buffered_budget_parses() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES", "12345");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES");
        assert_eq!(config.unwrap().max_buffered_bytes, 12_345);
    }

    #[test]
    fn zero_buffered_budget_parses() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES", "0");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES");
        // `0` = the explicit unlimited opt-out; the startup WARN that announces it
        // lives in `main.rs` (after the tracing subscriber exists), so it is not
        // assertable from this crate's unit tests.
        assert_eq!(config.unwrap().max_buffered_bytes, 0);
    }

    #[test]
    fn invalid_buffered_budget_fails() {
        let _env = env_lock();
        std::env::set_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES", "banana");
        let config = Config::from_env();
        std::env::remove_var("SARDEENZ_PROXY_MAX_BUFFERED_BYTES");
        let error = config.expect_err("a non-numeric budget must fail startup");
        assert!(
            error.to_string().contains("invalid value for SARDEENZ_PROXY_MAX_BUFFERED_BYTES"),
            "message should name the variable: {error}"
        );
    }

    // `parse_inference_api_keys` takes the raw `std::env::var` result, so these
    // cases need no process-global env mutation and cannot race other tests.
    #[test]
    fn inference_api_key_parsing() {
        // Not present = key disabled, today's behaviour.
        assert_eq!(
            parse_inference_api_keys(Err(std::env::VarError::NotPresent)).unwrap(),
            Vec::<String>::new()
        );

        // Comma-separated rotation slots, each segment trimmed.
        assert_eq!(
            parse_inference_api_keys(Ok("key1,key2".to_string())).unwrap(),
            vec!["key1".to_string(), "key2".to_string()]
        );
        assert_eq!(
            parse_inference_api_keys(Ok("  key1 , key2  ".to_string())).unwrap(),
            vec!["key1".to_string(), "key2".to_string()]
        );

        // Present but not valid Unicode: the operator set the variable, so auth
        // must not silently turn itself off — startup fails closed.
        assert!(parse_inference_api_keys(Err(std::env::VarError::NotUnicode(
            std::ffi::OsString::from("key1")
        )))
        .is_err());

        // A set-but-blank key fails closed at startup (ADR-022 / #268).
        for blank in ["", "   ", "key1,,key2", "key1, ,key2", "key1,"] {
            assert!(
                parse_inference_api_keys(Ok(blank.to_string())).is_err(),
                "blank segment in {blank:?} must be a startup error"
            );
        }
    }

    // ---- ADR-041: the control-plane hop's trust material -------------------------------

    const FIXTURE_CA: &[u8] = include_bytes!("../../tests/fixtures/tls/ca.crt");

    /// Writes `contents` to a unique temp path and hands back that path.
    fn temp_file(tag: &str, contents: &[u8]) -> std::path::PathBuf {
        let path = std::env::temp_dir()
            .join(format!("sardeenz-proxy-tls-{}-{tag}.pem", std::process::id()));
        std::fs::write(&path, contents).expect("write temp file");
        path
    }

    /// Restores the TLS env vars after a case, so a panic cannot leak state into the next.
    struct TlsEnvGuard;

    impl Drop for TlsEnvGuard {
        fn drop(&mut self) {
            std::env::remove_var("SARDEENZ_CONTROL_PLANE_URL");
            std::env::remove_var("SARDEENZ_SERVICE_CA_PATH");
            std::env::remove_var("SARDEENZ_REDIS_URL");
        }
    }

    #[test]
    fn https_without_a_ca_bundle_fails_closed_at_load() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        std::env::set_var("SARDEENZ_CONTROL_PLANE_URL", "https://cp.test:3000");
        std::env::remove_var("SARDEENZ_SERVICE_CA_PATH");

        let error = Config::from_env().expect_err("https without a bundle must not load");
        assert!(
            format!("{error:#}").contains("SARDEENZ_SERVICE_CA_PATH"),
            "the error must name the variable: {error:#}"
        );
    }

    #[test]
    fn https_with_a_whitespace_only_ca_bundle_fails_closed_at_load() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        std::env::set_var("SARDEENZ_CONTROL_PLANE_URL", "https://cp.test:3000");
        std::env::set_var("SARDEENZ_SERVICE_CA_PATH", "   ");

        assert!(Config::from_env().is_err(), "a blank path counts as unset (fail closed)");
    }

    #[test]
    fn plaintext_ignores_the_ca_knob_entirely() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        std::env::set_var("SARDEENZ_CONTROL_PLANE_URL", "http://cp.test:3000");
        // Nonexistent on purpose: a plaintext config must never read the path.
        std::env::set_var("SARDEENZ_SERVICE_CA_PATH", "/nonexistent/sardeenz/service-ca.crt");

        let config = Config::from_env().expect("plaintext loads");
        let config = tokio::runtime::Runtime::new()
            .expect("runtime")
            .block_on(config.with_tls_material())
            .expect("the plaintext path must not touch the bundle");

        assert!(config.control_plane_tls.is_none());
        assert_eq!(config.service_ca_path, "/nonexistent/sardeenz/service-ca.crt");
    }

    #[test]
    fn https_with_a_bundle_builds_trust_material() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let ca_path = temp_file("good", FIXTURE_CA);
        std::env::set_var("SARDEENZ_CONTROL_PLANE_URL", "https://cp.test:3000");
        std::env::set_var("SARDEENZ_SERVICE_CA_PATH", &ca_path);

        let config = Config::from_env().expect("https with a bundle loads");
        let config = tokio::runtime::Runtime::new()
            .expect("runtime")
            .block_on(config.with_tls_material())
            .expect("the fixture bundle is valid");

        std::fs::remove_file(&ca_path).ok();
        let trust = config.control_plane_tls.expect("trust material must be present");
        assert_eq!(trust.ca_pem, FIXTURE_CA, "the bundle is kept byte-exact");
    }

    #[test]
    fn an_unreadable_bundle_names_the_path() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        std::env::set_var("SARDEENZ_CONTROL_PLANE_URL", "https://cp.test:3000");
        std::env::set_var("SARDEENZ_SERVICE_CA_PATH", "/nonexistent/sardeenz/service-ca.crt");

        // `TlsTrust::from_path` is what `with_tls_material` reaches after its wait; calling it
        // directly keeps this case off the 120 s wait.
        let error = TlsTrust::from_path("/nonexistent/sardeenz/service-ca.crt")
            .expect_err("a missing bundle must fail");
        assert!(
            format!("{error:#}").contains("/nonexistent/sardeenz/service-ca.crt"),
            "the error must name the path: {error:#}"
        );
    }

    #[test]
    fn a_garbage_bundle_is_rejected() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let bad_path = temp_file("garbage", b"not a pem bundle");

        let error = TlsTrust::from_path(bad_path.to_str().expect("utf-8 path"))
            .expect_err("a garbage bundle must fail");
        std::fs::remove_file(&bad_path).ok();
        // reqwest reports non-PEM input as either a parse error or an empty bundle; both are the
        // same loud startup failure, and either message is acceptable.
        let message = format!("{error:#}");
        assert!(
            message.contains("not a PEM bundle") || message.contains("no certificates"),
            "unexpected message: {message}"
        );
    }

    #[test]
    fn an_empty_bundle_is_rejected() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let empty_path = temp_file("empty", b"");

        let error = TlsTrust::from_path(empty_path.to_str().expect("utf-8 path"))
            .expect_err("an empty file is not a bundle");
        std::fs::remove_file(&empty_path).ok();
        // reqwest may report the empty input as a parse failure before the explicit check.
        let message = format!("{error:#}");
        assert!(
            message.contains("not a PEM bundle") || message.contains("no certificates"),
            "unexpected message: {message}"
        );
    }

    // ---- #371 / ADR-041 §8: the data-store half of the same bundle -----------------------

    /// Loads a config with `env` applied and completes the TLS half.
    fn load_with_tls(env: &[(&str, &str)]) -> anyhow::Result<Config> {
        for (key, value) in env {
            std::env::set_var(key, value);
        }
        let config = Config::from_env()?;
        tokio::runtime::Runtime::new().expect("runtime").block_on(config.with_tls_material())
    }

    #[test]
    fn rediss_with_a_bundle_loads_trust_material() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let ca_path = temp_file("redis-good", FIXTURE_CA);

        let result = load_with_tls(&[
            ("SARDEENZ_CONTROL_PLANE_URL", "http://cp.test:3000"),
            ("SARDEENZ_REDIS_URL", "rediss://sardeenz-redis:6379"),
            ("SARDEENZ_SERVICE_CA_PATH", ca_path.to_str().expect("utf-8 path")),
        ]);
        std::fs::remove_file(&ca_path).ok();

        let config = result.expect("a rediss URL with a bundle loads");
        assert_eq!(
            config.redis_ca_pem.as_deref(),
            Some(FIXTURE_CA),
            "the bundle is handed to the Redis clients byte-exact"
        );
        assert!(
            config.control_plane_tls.is_none(),
            "a plaintext control-plane hop stays untouched"
        );
    }

    #[test]
    fn https_and_rediss_share_one_bundle() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let ca_path = temp_file("shared", FIXTURE_CA);

        let result = load_with_tls(&[
            ("SARDEENZ_CONTROL_PLANE_URL", "https://cp.test:3000"),
            ("SARDEENZ_REDIS_URL", "rediss://sardeenz-redis:6379"),
            ("SARDEENZ_SERVICE_CA_PATH", ca_path.to_str().expect("utf-8 path")),
        ]);
        std::fs::remove_file(&ca_path).ok();

        let config = result.expect("both opt-in hops load from one bundle");
        assert_eq!(config.redis_ca_pem.as_deref(), Some(FIXTURE_CA));
        let trust = config.control_plane_tls.expect("the control-plane hop is trusted");
        assert_eq!(trust.ca_pem, FIXTURE_CA, "one read, one set of bytes for both hops");
    }

    #[test]
    fn rediss_without_a_bundle_uses_the_host_store() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;

        let config = load_with_tls(&[
            ("SARDEENZ_CONTROL_PLANE_URL", "http://cp.test:3000"),
            ("SARDEENZ_REDIS_URL", "rediss://sardeenz-redis:6379"),
            ("SARDEENZ_SERVICE_CA_PATH", ""),
        ])
        .expect("an opt-in URL without a bundle starts on the host store");

        assert!(
            config.redis_ca_pem.is_none(),
            "no bundle means the crate's host store; a private CA fails the handshake"
        );
    }

    #[test]
    fn plaintext_redis_ignores_the_ca_knob() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;

        let config = load_with_tls(&[
            ("SARDEENZ_CONTROL_PLANE_URL", "http://cp.test:3000"),
            ("SARDEENZ_REDIS_URL", "redis://127.0.0.1:6379"),
            // Nonexistent on purpose: a plaintext Redis URL must never read the path.
            ("SARDEENZ_SERVICE_CA_PATH", "/nonexistent/sardeenz/service-ca.crt"),
        ])
        .expect("a plaintext Redis URL never touches the bundle");

        assert!(config.redis_ca_pem.is_none());
        assert!(config.control_plane_tls.is_none());
    }

    #[test]
    fn rediss_with_a_garbage_bundle_fails_closed() {
        let _env = env_lock();
        let _guard = TlsEnvGuard;
        let bad_path = temp_file("redis-garbage", b"not a pem bundle");

        let result = load_with_tls(&[
            ("SARDEENZ_CONTROL_PLANE_URL", "http://cp.test:3000"),
            ("SARDEENZ_REDIS_URL", "rediss://sardeenz-redis:6379"),
            ("SARDEENZ_SERVICE_CA_PATH", bad_path.to_str().expect("utf-8 path")),
        ]);
        std::fs::remove_file(&bad_path).ok();

        let error = result.expect_err("a garbage bundle must fail startup, never a downgrade");
        let message = format!("{error:#}");
        assert!(
            message.contains(bad_path.to_str().expect("utf-8 path")),
            "the error must name the path: {message}"
        );
    }
}
