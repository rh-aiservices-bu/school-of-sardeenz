use std::time::Duration;

use reqwest::StatusCode;
use tokio::time::Instant;

use crate::config::TlsTrust;
use crate::generated::proxy_control_plane::{
    CpErrorResponse, WakeTriggerRequest, WakeTriggerResponse,
};

/// Delays applied after every retryable failure — the same schedule for a `NOT_LEADER` refusal,
/// a transport failure and a 502/504. The schedule is written once per language and mirrored in
/// the dashboard BFF's control-plane client (ADR-037): five attempts in total, the first
/// immediate, then 2 s, 5 s, 10 s and 20 s later (attempts at 0, 2, 7, 17 and 37 s). The last
/// attempt starts after a hard kill's leaderless window — one lease duration (30 s) plus the
/// survivor's next renew tick (10 s) — and its own timeout keeps the loop in flight past 42 s;
/// worst case with every attempt timing out is ~62 s (5 × 5 s attempts + 37 s of delays), inside
/// the 120 s default parking budget (`config.rs`).
const RETRY_DELAYS: [Duration; 4] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(20),
];

/// Ceiling for one attempt; shortened to whatever remains of the caller's parking budget.
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(5);

/// Floor for one attempt, so an already-spent budget still produces a real request rather than a
/// zero timeout, and the first attempt always runs.
const MIN_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(50);

/// A retry only starts when at least this much budget would be left after its delay.
const RETRY_BUDGET_MARGIN: Duration = Duration::from_secs(1);

/// What one attempt's reply means for the retry loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplyClass {
    /// Retryable after the shared delay: the replica said it is not the leader, or a dead
    /// endpoint / an intermediary (502, 504) produced the reply.
    Retryable,
    /// Anything else, every other 503 included: hand it to the caller untouched.
    Terminal,
}

/// Classify a non-2xx reply. The control plane throws `503 { code: "NOT_LEADER" }` before doing
/// any work (`ControlPlaneError.notLeader()`), which is what makes a retry safe — nothing was
/// claimed — and it is retried on the same schedule as every other retryable class, because a
/// leaderless pair keeps answering `NOT_LEADER` until the survivor acquires the Lease: retrying
/// with no delay would only burn the attempt budget. 502 and 504 are never emitted by the
/// control plane itself — a dead endpoint or an intermediary produces them — so they are treated
/// exactly like a transport failure.
fn classify(status: StatusCode, body: &str) -> ReplyClass {
    if status == StatusCode::SERVICE_UNAVAILABLE {
        let not_leader = serde_json::from_str::<CpErrorResponse>(body)
            .ok()
            .and_then(|parsed| parsed.code)
            .is_some_and(|code| code == "NOT_LEADER");
        return if not_leader { ReplyClass::Retryable } else { ReplyClass::Terminal };
    }
    if status == StatusCode::BAD_GATEWAY || status == StatusCode::GATEWAY_TIMEOUT {
        return ReplyClass::Retryable;
    }
    ReplyClass::Terminal
}

/// Per-attempt timeout: the ceiling, clamped to the caller's remaining budget.
fn per_attempt_timeout(remaining: Duration) -> Duration {
    ATTEMPT_TIMEOUT.min(remaining).max(MIN_ATTEMPT_TIMEOUT)
}

/// Whether a retry with `delay` still fits: the caller must keep at least
/// [`RETRY_BUDGET_MARGIN`] of budget after the delay.
fn retry_fits(remaining: Duration, delay: Duration) -> bool {
    remaining >= delay + RETRY_BUDGET_MARGIN
}

/// One attempt's outcome, reduced to what the retry loop needs.
enum Attempt {
    /// The control plane accepted the wake (or answered 2xx — see the lenient-parse note below).
    Accepted,
    /// Retryable after the next scheduled delay. `error` is the generic client-facing error
    /// returned if the budget runs out.
    Retry { error: anyhow::Error },
    /// Terminal: return this error to the caller.
    Failed(anyhow::Error),
}

/// HTTP client for sending wake triggers to the control plane.
#[derive(Clone)]
pub struct WakeTriggerClient {
    client: reqwest::Client,
    base_url: String,
    api_token: Option<String>,
    retry_delays: Vec<Duration>,
}

impl WakeTriggerClient {
    pub fn new(control_plane_url: &str, api_token: Option<String>, tls: Option<TlsTrust>) -> Self {
        Self::with_retry_delays(control_plane_url, api_token, RETRY_DELAYS.to_vec(), tls)
    }

    fn with_retry_delays(
        control_plane_url: &str,
        api_token: Option<String>,
        retry_delays: Vec<Duration>,
        tls: Option<TlsTrust>,
    ) -> Self {
        // No idle connection is ever pooled: every attempt opens a fresh TCP connection, so a
        // retry cannot reuse the socket the Kubernetes Service balanced to a replica that is not
        // the leader (or no longer exists). One client, one place to reason about timeouts.
        // Construction is infallible in practice; failing loudly beats a silent fallback to
        // `Client::default()`, which pools idle connections and would void that guarantee.
        let mut builder = reqwest::Client::builder().pool_max_idle_per_host(0);
        if let Some(trust) = &tls {
            // Config validated the bundle; a second parse failure here would mean the file changed
            // between load and construction, which the process must not paper over.
            builder = trust
                .apply(builder)
                .expect("service CA bundle validated at config load");
        }
        // No URL rewrite: reqwest derives the rustls `ServerName` from the URL host, so the
        // dialled FQDN in the manifests IS the verification name (ADR-041, decision 3).
        let client = builder.build().expect("failed to build HTTP client");
        Self {
            client,
            base_url: control_plane_url.trim_end_matches('/').to_string(),
            api_token,
            retry_delays,
        }
    }

    /// Test seam: the production schedule is 2–37 s long, so unit tests run the loop with
    /// millisecond delays instead of waiting it out.
    #[cfg(test)]
    fn with_test_delays(control_plane_url: &str, retry_delays: Vec<Duration>) -> Self {
        Self::with_retry_delays(control_plane_url, None, retry_delays, None)
    }

    /// Fire the control plane's wake trigger for `model_name`, carrying the first parked
    /// request's correlation id both as the `x-request-id` header (so every control-plane line
    /// for this request is correlated) and as the contract's `requestId` body field (#342). The
    /// same logical id is sent on every attempt, so a retried wake correlates as one episode.
    ///
    /// Leader-aware retry (#329, ADR-037): a follower answers `503 NOT_LEADER` before doing any
    /// work and a transport failure, 502 or 504 means the endpoint died, so **every** retryable
    /// class is retried on [`RETRY_DELAYS`] — retrying a `NOT_LEADER` with no delay only burns
    /// the attempt budget against a replica that cannot lead yet. Every attempt is bounded by
    /// `min(5 s, remaining budget)` and no retry starts unless it still leaves
    /// [`RETRY_BUDGET_MARGIN`] of the caller's `deadline`; when the next delay does not fit, the
    /// loop stops and returns the last error instead of sleeping past the budget. The first
    /// attempt always runs. On exhaustion the caller gets today's generic error, so the #245
    /// herd fast-fail semantics are unchanged.
    pub async fn trigger_wake(
        &self,
        model_name: &str,
        request_id: &str,
        deadline: Instant,
    ) -> anyhow::Result<()> {
        let url = format!("{}/api/v1/wake", self.base_url);
        let request = WakeTriggerRequest {
            model_name: model_name.to_string(),
            request_id: Some(request_id.to_string()),
        };

        let mut attempt = 0usize;
        loop {
            attempt += 1;
            let remaining = deadline.saturating_duration_since(Instant::now());
            let outcome = self
                .send_once(
                    attempt,
                    model_name,
                    request_id,
                    &url,
                    &request,
                    per_attempt_timeout(remaining),
                )
                .await;

            let error = match outcome {
                Attempt::Accepted => return Ok(()),
                Attempt::Failed(error) => return Err(error),
                Attempt::Retry { error } => error,
            };

            // The schedule doubles as the attempt counter: one delay per retry, so `len + 1`
            // attempts at most.
            let Some(delay) = self.retry_delays.get(attempt - 1).copied() else {
                return Err(error);
            };
            if !retry_fits(deadline.saturating_duration_since(Instant::now()), delay) {
                tracing::warn!(model_name, attempt, "wake trigger retry budget exhausted");
                return Err(error);
            }
            tokio::time::sleep(delay).await;
        }
    }

    /// One attempt. Failures are logged here (server-side only, with the attempt ordinal so the
    /// cluster-gated failover procedure can read one retry episode out of the log) and reduced to
    /// an [`Attempt`].
    async fn send_once(
        &self,
        attempt: usize,
        model_name: &str,
        request_id: &str,
        url: &str,
        request: &WakeTriggerRequest,
        per_attempt: Duration,
    ) -> Attempt {
        let mut req_builder = self
            .client
            .post(url)
            .header(crate::request_id::REQUEST_ID_HEADER, request_id)
            .json(request)
            .timeout(per_attempt);
        if let Some(token) = &self.api_token {
            req_builder = req_builder.header("Authorization", format!("Bearer {token}"));
        }

        let response = match req_builder.send().await {
            Ok(response) => response,
            Err(e) => {
                // A per-attempt timeout counts as a transport failure; the caller's deadline is
                // what stops the loop.
                tracing::warn!(model_name, attempt, error = %e, "wake trigger transport error");
                return Attempt::Retry { error: anyhow::anyhow!("wake trigger transport error") };
            }
        };

        let status = response.status();
        if status.is_success() {
            // 2xx: inspect the WakeTriggerResponse. Be lenient — a body that
            // fails to deserialize must NOT break waking (a control-plane
            // serialization slip is not an outage), so fall back to the old
            // status-only success. See #98.
            let body = response.text().await.unwrap_or_default();
            return match serde_json::from_str::<WakeTriggerResponse>(&body) {
                Ok(parsed) if !parsed.accepted => {
                    // Log control-plane detail server-side ONLY; the
                    // client-facing error must not disclose internal state.
                    tracing::warn!(
                        model_name,
                        attempt,
                        current_state = ?parsed.current_state,
                        message = ?parsed.message,
                        "wake trigger soft-rejected by control plane"
                    );
                    Attempt::Failed(anyhow::anyhow!("control plane did not accept wake"))
                }
                Ok(_) => {
                    tracing::info!(model_name, "wake trigger accepted");
                    Attempt::Accepted
                }
                Err(e) => {
                    tracing::warn!(
                        model_name,
                        attempt,
                        error = %e,
                        "wake response body did not deserialize; treating 2xx as success"
                    );
                    Attempt::Accepted
                }
            };
        }

        // Non-2xx: log status + body server-side, return a GENERIC error so
        // the control plane's response body never reaches the client. This
        // folds in #97's leak fix (project-lead decision 2026-08-21), using
        // the same generic-error-+-tracing::warn pattern #93 established.
        let body = response.text().await.unwrap_or_default();
        let class = classify(status, &body);
        if class == ReplyClass::Terminal {
            tracing::warn!(
                model_name,
                attempt,
                %status,
                body = ?body,
                "wake trigger returned non-success status"
            );
            return Attempt::Failed(anyhow::anyhow!("wake trigger rejected by control plane"));
        }
        tracing::warn!(
            model_name,
            attempt,
            %status,
            body = ?body,
            "wake trigger returned a retryable status"
        );
        Attempt::Retry { error: anyhow::anyhow!("wake trigger rejected by control plane") }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn not_leader_body() -> String {
        // Exactly what `ControlPlaneError.notLeader().toResponse()` emits.
        r#"{"error":"This replica is not the leader","code":"NOT_LEADER"}"#.to_string()
    }

    #[test]
    fn a_not_leader_refusal_is_retryable() {
        // Retryable on the shared schedule, exactly like a transport failure or a 502/504: the
        // replica refused before doing any work, but a leaderless pair keeps refusing until the
        // survivor acquires the Lease.
        assert_eq!(
            classify(StatusCode::SERVICE_UNAVAILABLE, &not_leader_body()),
            ReplyClass::Retryable
        );
    }

    #[test]
    fn a_503_with_any_other_code_is_terminal() {
        assert_eq!(
            classify(StatusCode::SERVICE_UNAVAILABLE, r#"{"error":"busy","code":"OVERLOADED"}"#),
            ReplyClass::Terminal
        );
        // A 503 whose body is not the contract's error shape is not retryable either.
        assert_eq!(
            classify(StatusCode::SERVICE_UNAVAILABLE, "upstream connect error"),
            ReplyClass::Terminal
        );
        assert_eq!(classify(StatusCode::SERVICE_UNAVAILABLE, ""), ReplyClass::Terminal);
    }

    #[test]
    fn intermediary_statuses_are_retried_on_the_schedule() {
        assert_eq!(classify(StatusCode::BAD_GATEWAY, ""), ReplyClass::Retryable);
        assert_eq!(classify(StatusCode::GATEWAY_TIMEOUT, ""), ReplyClass::Retryable);
    }

    #[test]
    fn every_other_status_is_terminal() {
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::NOT_FOUND,
            StatusCode::CONFLICT,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::TOO_MANY_REQUESTS,
        ] {
            assert_eq!(classify(status, ""), ReplyClass::Terminal, "{status} must not be retried");
        }
    }

    #[test]
    fn the_first_attempt_always_runs_and_is_clamped_to_the_budget() {
        // A nearly spent budget still yields a real per-attempt timeout, never zero.
        assert_eq!(per_attempt_timeout(Duration::from_millis(50)), Duration::from_millis(50));
        assert_eq!(per_attempt_timeout(Duration::ZERO), MIN_ATTEMPT_TIMEOUT);
        // A generous budget is capped by the per-attempt ceiling.
        assert_eq!(per_attempt_timeout(Duration::from_secs(120)), ATTEMPT_TIMEOUT);
    }

    #[test]
    fn a_retry_needs_its_delay_plus_a_margin_of_budget() {
        // 50 ms left: no retry fits, so the loop makes a single attempt at most.
        assert!(!retry_fits(Duration::from_millis(50), RETRY_DELAYS[0]));
        // 2 s of delay needs 3 s of budget; a shorter budget stops the loop before the sleep.
        assert!(!retry_fits(Duration::from_secs(1), RETRY_DELAYS[0]));
        assert!(retry_fits(Duration::from_secs(3), RETRY_DELAYS[0]));
        // ...and the last 20 s delay needs 21 s.
        assert!(!retry_fits(Duration::from_secs(20), RETRY_DELAYS[3]));
        assert!(retry_fits(Duration::from_secs(21), RETRY_DELAYS[3]));
    }

    #[test]
    fn the_schedule_is_five_attempts_with_the_first_immediate() {
        let client =
            WakeTriggerClient::with_test_delays("http://127.0.0.1:1", RETRY_DELAYS.to_vec());
        assert_eq!(client.retry_delays, RETRY_DELAYS.to_vec());
        assert_eq!(client.retry_delays.len() + 1, 5);
        assert_eq!(RETRY_DELAYS.iter().sum::<Duration>(), Duration::from_secs(37));
    }

    /// The retry window has to outlive a hard kill's leaderless window — one lease duration
    /// (30 s, `leaseDurationMs` in `leader-election.ts`) plus the survivor's next renew tick
    /// (10 s, `renewIntervalMs`) — while staying inside the default parking budget (120 s,
    /// `config.rs`). The last attempt starts after the four delays (37 s) and its own timeout
    /// keeps it in flight past 42 s; with every attempt timing out the loop spans ~62 s.
    #[test]
    fn the_schedule_covers_the_leaderless_handover_window() {
        let leaderless_window = Duration::from_secs(30) + Duration::from_secs(10);
        let last_attempt_start = RETRY_DELAYS.iter().sum::<Duration>();
        assert_eq!(last_attempt_start, Duration::from_secs(37));
        assert!(
            last_attempt_start + ATTEMPT_TIMEOUT > leaderless_window,
            "the last attempt must still be in flight past the 40 s handover"
        );
        let attempts = u32::try_from(RETRY_DELAYS.len() + 1).unwrap();
        let worst_case = last_attempt_start + ATTEMPT_TIMEOUT * attempts;
        assert_eq!(worst_case, Duration::from_secs(62));
        assert!(worst_case < Duration::from_secs(120), "must fit the default parking budget");
    }
}
