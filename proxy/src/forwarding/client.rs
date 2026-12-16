use axum::body::Body;
use axum::http::{HeaderMap, Method, Response};
use bytes::Bytes;

use crate::generated::proxy_control_plane::RunnerEndpoint;

const ACCEPT_ENCODING_HEADER: &str = "accept-encoding";

/// How the forwarded request asks the runner to encode the response body.
///
/// An ordinary inference request forwards the caller's own `Accept-Encoding`, because the caller
/// negotiated that representation and the response is passed back untouched. The parked-stream
/// callback cannot (ADR-049 decision 6): it has already committed an identity-encoded
/// `text/event-stream`, so a negotiated compressed body would be refused as `upstream_error` after
/// a successful wake. It asks for `identity` instead — and a runner that compresses anyway is still
/// refused (`parking::callback::is_identity_encoding`), so this is negotiation, not trust.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AcceptEncoding {
    /// Forward the caller's header exactly as received; absent stays absent.
    Caller,
    /// Send exactly `identity`, dropping whatever the caller advertised.
    Identity,
}

/// One request to hand a runner. Bundled so the argument list stays readable and under the
/// argument-count lint, as `InferenceRequest` does on the handler side.
pub struct ForwardRequest<'a> {
    pub endpoint: &'a RunnerEndpoint,
    pub path: &'a str,
    pub method: Method,
    pub headers: &'a HeaderMap,
    pub body: Bytes,
    pub request_id: &'a str,
    pub accept_encoding: AcceptEncoding,
}

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "connection",
    "content-length",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];

/// HTTP client for forwarding requests to runner endpoints.
#[derive(Clone)]
pub struct ForwardingClient {
    client: reqwest::Client,
    timeout: std::time::Duration,
}

impl Default for ForwardingClient {
    fn default() -> Self {
        Self::new(std::time::Duration::from_secs(300))
    }
}

impl ForwardingClient {
    pub fn new(timeout: std::time::Duration) -> Self {
        Self {
            client: reqwest::Client::builder()
                .pool_max_idle_per_host(64)
                .pool_idle_timeout(std::time::Duration::from_secs(120))
                .tcp_nodelay(true)
                .build()
                .expect("failed to build HTTP client"),
            timeout,
        }
    }

    /// Forward an inference request to the given runner endpoint.
    ///
    /// Accepts pre-buffered body bytes to avoid redundant re-buffering. `request_id` is the
    /// proxy's correlation id for this request (#342): the inbound `x-request-id` is dropped from
    /// the copied headers and replaced with it, so the runner sees exactly one value — the one the
    /// client will see echoed back. `accept_encoding` decides whether the runner sees the caller's
    /// `Accept-Encoding` or an explicit `identity` (see [`AcceptEncoding`]).
    pub async fn forward(
        &self,
        request: ForwardRequest<'_>,
    ) -> Result<Response<Body>, anyhow::Error> {
        let ForwardRequest { endpoint, path, method, headers, body, request_id, accept_encoding } =
            request;
        let url = format!("http://{}:{}{}", endpoint.host, endpoint.port, path);

        let mut req_builder = self.client.request(method, &url).timeout(self.timeout).body(body);

        for (key, value) in headers {
            if key == "host" {
                continue;
            }
            // Skipped for the same reason as `host`: a second `.header()` call would append a
            // second value rather than replace it. Set once, below.
            if key.as_str().eq_ignore_ascii_case(crate::request_id::REQUEST_ID_HEADER) {
                continue;
            }
            if HOP_BY_HOP_HEADERS.iter().any(|h| key.as_str().eq_ignore_ascii_case(h)) {
                continue;
            }
            if accept_encoding == AcceptEncoding::Identity
                && key.as_str().eq_ignore_ascii_case(ACCEPT_ENCODING_HEADER)
            {
                // Set once, below, for the same reason as `host` and the request id: a second
                // `.header()` call would append a value, not replace it.
                continue;
            }
            req_builder = req_builder.header(key, value);
        }
        if accept_encoding == AcceptEncoding::Identity {
            req_builder = req_builder.header(ACCEPT_ENCODING_HEADER, "identity");
        }
        req_builder = req_builder.header(crate::request_id::REQUEST_ID_HEADER, request_id);

        let response = req_builder.send().await?;

        let status = response.status();
        let resp_headers = response.headers().clone();
        let stream = response.bytes_stream();

        let mut builder = Response::builder().status(status);
        for (key, value) in &resp_headers {
            if HOP_BY_HOP_HEADERS.iter().any(|h| key.as_str().eq_ignore_ascii_case(h)) {
                continue;
            }
            builder = builder.header(key, value);
        }

        let body = Body::from_stream(stream);
        Ok(builder.body(body)?)
    }
}
