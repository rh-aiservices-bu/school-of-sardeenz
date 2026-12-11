//! One request id per request, adopted from `x-request-id` and echoed on every response (#342).
//!
//! The header is untrusted client input. [`normalize`] accepts only 1..=128 bytes of
//! `[A-Za-z0-9._:-]`; anything else — empty, over-long, whitespace, control characters,
//! non-ASCII — is *replaced* by a generated id, never truncated: a truncated id would silently
//! create a second id and break the trace it is meant to provide.
//!
//! [`correlation_layer`] is the single adoption edge and the single echo point: it runs
//! outermost on both routers, so router fallbacks, body-limit rejections, parking 503s and
//! upstream failures all carry the id, and a runner that echoes its own `x-request-id` cannot
//! fork the trace (`insert`, not `append`).

use axum::http::{HeaderMap, HeaderValue};

/// Request/response header carrying the correlation id.
pub const REQUEST_ID_HEADER: &str = "x-request-id";
/// Hard ceiling on an adopted id. Longer values are replaced, not truncated.
pub const MAX_REQUEST_ID_LENGTH: usize = 128;

/// The id for the current request, inserted into the request extensions by
/// [`correlation_layer`]. Handlers read it instead of re-parsing the header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestId(pub String);

/// `Some` only for 1..=128 bytes of `[A-Za-z0-9._:-]`.
///
/// Callers pass `HeaderValue::to_str()` output, so a header that is not valid UTF-8 never
/// reaches this function; the byte check below also rejects any multi-byte character.
pub fn normalize(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > MAX_REQUEST_ID_LENGTH {
        return None;
    }
    let valid =
        raw.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'));
    if !valid {
        return None;
    }
    Some(raw.to_string())
}

/// Adopt a valid inbound id or generate one.
pub fn adopt_or_generate(headers: &HeaderMap) -> String {
    headers
        .get(REQUEST_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(normalize)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

/// Adopt-or-generate once, store the id for handlers, and echo it on the response.
///
/// Must be the outermost layer (last `.layer(...)` on the router) so the [`tracing`] span built
/// by the inner `TraceLayer` reads the normalised header rather than re-deriving its own id.
pub async fn correlation_layer(
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let id = adopt_or_generate(request.headers());
    // Both branches of `adopt_or_generate` are ASCII, <=128 bytes and free of control
    // characters, which is exactly what `HeaderValue` accepts.
    let value = HeaderValue::from_str(&id).expect("normalised request id is a valid header value");
    request.headers_mut().insert(REQUEST_ID_HEADER, value.clone());
    request.extensions_mut().insert(RequestId(id));

    let mut response = next.run(request).await;
    // Replace, never append: an engine- or runner-echoed id must not reach the client.
    response.headers_mut().insert(REQUEST_ID_HEADER, value);
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_the_allowed_charset() {
        assert_eq!(normalize("abc-123.A_b:C"), Some("abc-123.A_b:C".to_string()));
        assert_eq!(normalize("m23-342-check"), Some("m23-342-check".to_string()));
        let max = "a".repeat(MAX_REQUEST_ID_LENGTH);
        assert_eq!(normalize(&max), Some(max));
    }

    #[test]
    fn normalize_rejects_invalid_values() {
        assert_eq!(normalize(""), None);
        assert_eq!(normalize(&"a".repeat(MAX_REQUEST_ID_LENGTH + 1)), None);
        assert_eq!(normalize("has space"), None);
        assert_eq!(normalize("<>"), None);
        assert_eq!(normalize("ctrl\u{7}char"), None);
        assert_eq!(normalize("non-ascii-é"), None);
    }

    #[test]
    fn adopt_or_generate_keeps_a_valid_id_and_generates_otherwise() {
        let mut headers = HeaderMap::new();
        assert!(uuid::Uuid::parse_str(&adopt_or_generate(&headers)).is_ok());

        headers.insert(REQUEST_ID_HEADER, HeaderValue::from_static("client-id-1"));
        assert_eq!(adopt_or_generate(&headers), "client-id-1");

        headers.insert(REQUEST_ID_HEADER, HeaderValue::from_static("bad id"));
        let replaced = adopt_or_generate(&headers);
        assert_ne!(replaced, "bad id");
        assert!(uuid::Uuid::parse_str(&replaced).is_ok());
    }
}
