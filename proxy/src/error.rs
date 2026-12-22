use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

#[derive(Debug, thiserror::Error)]
pub enum ProxyError {
    #[error("model not found: {0}")]
    ModelNotFound(String),

    /// The model exists but is tagged with the other protocol family: it does
    /// not exist under this surface's prefix (#246).
    #[error("model not found under this protocol family: {0}")]
    ModelNotFoundUnderProtocol(String),

    #[error("model unavailable: {0}")]
    ModelUnavailable(String),

    #[error("parking timeout for model: {0}")]
    ParkingTimeout(String),

    #[error("parking limit reached for model: {0}")]
    ParkingLimitReached(String),

    #[error("all endpoints unhealthy for model: {0}")]
    AllEndpointsUnhealthy(String),

    #[error("proxy overloaded: {0}")]
    Overloaded(String),

    /// The aggregate buffered-body budget (#300) is exhausted. Deliberately a
    /// separate variant from `Overloaded` — the wire response stays
    /// byte-identical (`503`, `error.type == "overloaded"`, same message) and
    /// only the `sardeenz_proxy_request_rejections_total` reason differs, so an
    /// operator can tell "too many bodies buffered" from "too many forwards".
    #[error("proxy overloaded: {0}")]
    BufferedBodyBudgetExceeded(String),

    #[error("bad request: {0}")]
    BadRequest(String),

    /// Inference API key missing or invalid (optional static key, #332).
    /// Fixed message — never echoes presented header material.
    #[error("missing or invalid inference API key")]
    Unauthorized,

    #[error("request body exceeds the {limit}-byte limit (SARDEENZ_PROXY_MAX_BODY_BYTES); raise the limit or send a smaller payload")]
    RequestTooLarge { limit: usize },

    #[error("upstream error: {0}")]
    Upstream(String),

    #[error("redis error: {0}")]
    Redis(#[from] redis::RedisError),

    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl ProxyError {
    pub fn status_code(&self) -> StatusCode {
        match self {
            ProxyError::ModelNotFound(_) | ProxyError::ModelNotFoundUnderProtocol(_) => {
                StatusCode::NOT_FOUND
            }
            ProxyError::ModelUnavailable(_)
            | ProxyError::ParkingTimeout(_)
            | ProxyError::ParkingLimitReached(_)
            | ProxyError::AllEndpointsUnhealthy(_)
            | ProxyError::Overloaded(_)
            | ProxyError::BufferedBodyBudgetExceeded(_) => StatusCode::SERVICE_UNAVAILABLE,
            ProxyError::BadRequest(_) => StatusCode::BAD_REQUEST,
            ProxyError::Unauthorized => StatusCode::UNAUTHORIZED,
            ProxyError::RequestTooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            ProxyError::Upstream(_) => StatusCode::BAD_GATEWAY,
            ProxyError::Redis(_) | ProxyError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    /// The stable machine-readable code for this error: `error.type` in a JSON rejection and the
    /// `<code>` of a parked stream's `: sardeenz:error <code>` comment (ADR-049). One mapping —
    /// never a second table.
    pub fn sse_code(&self) -> &'static str {
        match self {
            ProxyError::ModelNotFound(_) | ProxyError::ModelNotFoundUnderProtocol(_) => {
                "model_not_found"
            }
            ProxyError::ModelUnavailable(_) => "model_unavailable",
            ProxyError::ParkingTimeout(_) => "parking_timeout",
            ProxyError::ParkingLimitReached(_) => "parking_limit_reached",
            ProxyError::AllEndpointsUnhealthy(_) => "all_endpoints_unhealthy",
            ProxyError::Overloaded(_) => "overloaded",
            // Byte-identical wire type to `Overloaded`: the budget 503 has always
            // carried `type: "overloaded"`, and only the metric reason distinguishes it.
            ProxyError::BufferedBodyBudgetExceeded(_) => "overloaded",
            ProxyError::BadRequest(_) => "invalid_request_error",
            ProxyError::Unauthorized => "authentication_error",
            ProxyError::RequestTooLarge { .. } => "request_too_large",
            ProxyError::Upstream(_) => "upstream_error",
            ProxyError::Redis(_) => "internal_error",
            ProxyError::Internal(_) => "internal_error",
        }
    }

    /// The `reason` label value for `sardeenz_proxy_request_rejections_total`
    /// (#341), or `None` when the failure is not an admission rejection.
    ///
    /// A fixed enum by construction — never a model, endpoint or message string,
    /// so label cardinality is bounded. The 4xx family (client errors) and
    /// `Upstream`/`Redis`/`Internal` (failures, not rejections) deliberately
    /// return `None`: the alert set counts admission decisions, not every error.
    pub fn rejection_reason(&self) -> Option<&'static str> {
        match self {
            ProxyError::ModelUnavailable(_) => Some("model_unavailable"),
            ProxyError::ParkingTimeout(_) => Some("parking_timeout"),
            ProxyError::ParkingLimitReached(_) => Some("parking_limit_reached"),
            ProxyError::AllEndpointsUnhealthy(_) => Some("all_endpoints_unhealthy"),
            ProxyError::Overloaded(_) => Some("overloaded"),
            ProxyError::BufferedBodyBudgetExceeded(_) => Some("body_budget"),
            ProxyError::ModelNotFound(_)
            | ProxyError::ModelNotFoundUnderProtocol(_)
            | ProxyError::BadRequest(_)
            | ProxyError::Unauthorized
            | ProxyError::RequestTooLarge { .. }
            | ProxyError::Upstream(_)
            | ProxyError::Redis(_)
            | ProxyError::Internal(_) => None,
        }
    }
}

impl IntoResponse for ProxyError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let message = match &self {
            ProxyError::Redis(_) | ProxyError::Internal(_) => "internal error".to_string(),
            _ => self.to_string(),
        };

        let body = serde_json::json!({
            "error": {
                "message": message,
                "type": self.sse_code(),
            }
        });

        (status, axum::Json(body)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use axum::response::IntoResponse;

    use super::*;

    /// One reason value per rejection variant (#341). The label set is closed:
    /// the alert file matches these strings literally.
    #[test]
    fn rejection_reason_covers_the_admission_rejections() {
        assert_eq!(
            ProxyError::ModelUnavailable("x".to_string()).rejection_reason(),
            Some("model_unavailable")
        );
        assert_eq!(
            ProxyError::ParkingTimeout("x".to_string()).rejection_reason(),
            Some("parking_timeout")
        );
        assert_eq!(
            ProxyError::ParkingLimitReached("x".to_string()).rejection_reason(),
            Some("parking_limit_reached")
        );
        assert_eq!(
            ProxyError::AllEndpointsUnhealthy("x".to_string()).rejection_reason(),
            Some("all_endpoints_unhealthy")
        );
        assert_eq!(ProxyError::Overloaded("x".to_string()).rejection_reason(), Some("overloaded"));
        assert_eq!(
            ProxyError::BufferedBodyBudgetExceeded("x".to_string()).rejection_reason(),
            Some("body_budget")
        );
    }

    #[test]
    fn rejection_reason_is_none_for_every_non_rejection() {
        let non_rejections = [
            ProxyError::ModelNotFound("x".to_string()),
            ProxyError::ModelNotFoundUnderProtocol("x".to_string()),
            ProxyError::BadRequest("x".to_string()),
            ProxyError::Unauthorized,
            ProxyError::RequestTooLarge { limit: 1 },
            ProxyError::Upstream("x".to_string()),
            ProxyError::Internal(anyhow::anyhow!("x")),
        ];
        for err in non_rejections {
            assert_eq!(err.rejection_reason(), None, "{err:?} must not be counted as a rejection");
        }
    }

    /// The wire vocabulary is closed and shared: `error.type` in a JSON rejection is the same
    /// string a parked stream writes as `: sardeenz:error <code>` (ADR-049). One mapping.
    #[test]
    fn sse_code_matches_the_wire_vocabulary() {
        let cases = [
            (ProxyError::ModelNotFound("x".to_string()), "model_not_found"),
            (ProxyError::ModelNotFoundUnderProtocol("x".to_string()), "model_not_found"),
            (ProxyError::ModelUnavailable("x".to_string()), "model_unavailable"),
            (ProxyError::ParkingTimeout("x".to_string()), "parking_timeout"),
            (ProxyError::ParkingLimitReached("x".to_string()), "parking_limit_reached"),
            (ProxyError::AllEndpointsUnhealthy("x".to_string()), "all_endpoints_unhealthy"),
            (ProxyError::Overloaded("x".to_string()), "overloaded"),
            (ProxyError::BufferedBodyBudgetExceeded("x".to_string()), "overloaded"),
            (ProxyError::BadRequest("x".to_string()), "invalid_request_error"),
            (ProxyError::Unauthorized, "authentication_error"),
            (ProxyError::RequestTooLarge { limit: 1 }, "request_too_large"),
            (ProxyError::Upstream("x".to_string()), "upstream_error"),
            (
                ProxyError::Redis(redis::RedisError::from((redis::ErrorKind::IoError, "x"))),
                "internal_error",
            ),
            (ProxyError::Internal(anyhow::anyhow!("x")), "internal_error"),
        ];
        for (err, code) in cases {
            assert_eq!(err.sse_code(), code, "{err:?} must map to {code}");
        }
    }

    /// The budget rejection keeps today's exact wire output: same 503, same
    /// `error.type`, same message as the `Overloaded` 503 it was split from.
    #[tokio::test]
    async fn buffered_body_budget_is_wire_identical_to_overloaded() {
        let message =
            "buffered body budget exceeded (SARDEENZ_PROXY_MAX_BUFFERED_BYTES); retry later";
        let overloaded = ProxyError::Overloaded(message.to_string()).into_response();
        let budget = ProxyError::BufferedBodyBudgetExceeded(message.to_string()).into_response();

        assert_eq!(overloaded.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(budget.status(), overloaded.status());

        let overloaded_body =
            axum::body::to_bytes(overloaded.into_body(), usize::MAX).await.unwrap();
        let budget_body = axum::body::to_bytes(budget.into_body(), usize::MAX).await.unwrap();
        assert_eq!(budget_body, overloaded_body, "the two 503 envelopes must be byte-identical");
        let rendered: serde_json::Value = serde_json::from_slice(&budget_body).unwrap();
        assert_eq!(rendered["error"]["type"], "overloaded");
    }
}
