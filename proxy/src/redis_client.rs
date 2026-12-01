use redis::{Client, RedisResult, TlsCertificates};

/// The opt-in test: `rediss://`, case-insensitive, exactly like `url::Url` lowercases the scheme.
/// Deliberately not `valkeys://` — ADR-041 §8 scopes the knob to the platform's `rediss` hop.
pub(crate) fn is_tls_redis_url(url: &str) -> bool {
    url.get(..9).is_some_and(|prefix| prefix.eq_ignore_ascii_case("rediss://"))
}

/// `rediss://` + bundle -> build_with_tls (bundle REPLACES the anchors);
/// `rediss://` without one / every other scheme -> Client::open (host store / plaintext).
/// The bundle is validated by `TlsTrust::from_path` before it reaches here — `build_with_tls`
/// itself accepts a zero-certificate PEM and would produce an empty, always-failing store.
pub fn build_redis_client(url: &str, ca_pem: Option<&[u8]>) -> RedisResult<Client> {
    if is_tls_redis_url(url) {
        if let Some(pem) = ca_pem {
            return Client::build_with_tls(url, tls_certificates(pem));
        }
    }
    Client::open(url)
}

fn tls_certificates(pem: &[u8]) -> TlsCertificates {
    TlsCertificates { client_tls: None, root_cert: Some(pem.to_vec()) }
}

#[cfg(test)]
mod tests {
    use redis::ConnectionAddr;

    use super::*;

    /// The real, already-allowlisted test CA that `config.rs` also uses (ADR-041).
    const FIXTURE_CA: &[u8] = include_bytes!("../../tests/fixtures/tls/ca.crt");

    fn addr(client: &Client) -> &ConnectionAddr {
        &client.get_connection_info().addr
    }

    #[test]
    fn plaintext_url_builds_a_tcp_client() {
        let client = build_redis_client("redis://127.0.0.1:6379", Some(FIXTURE_CA))
            .expect("a plaintext URL builds");
        assert!(
            matches!(addr(&client), ConnectionAddr::Tcp(host, 6379) if host == "127.0.0.1"),
            "a bundle must never upgrade a redis:// URL: {:?}",
            addr(&client)
        );
    }

    #[test]
    fn plaintext_url_without_a_bundle_is_unchanged() {
        let client =
            build_redis_client("redis://127.0.0.1:6379", None).expect("a plaintext URL builds");
        assert!(matches!(addr(&client), ConnectionAddr::Tcp(..)));
    }

    #[test]
    fn rediss_with_a_bundle_builds_a_tls_client() {
        let client = build_redis_client("rediss://sardeenz-redis:6379", Some(FIXTURE_CA))
            .expect("a rediss URL builds");
        assert!(
            matches!(addr(&client), ConnectionAddr::TcpTls { host, port: 6379, insecure: false, .. } if host == "sardeenz-redis"),
            "the scheme must resolve to a verified TLS address: {:?}",
            addr(&client)
        );
    }

    #[test]
    fn rediss_without_a_bundle_uses_the_host_store() {
        let client =
            build_redis_client("rediss://sardeenz-redis:6379", None).expect("a rediss URL builds");
        assert!(matches!(addr(&client), ConnectionAddr::TcpTls { .. }));
    }

    #[test]
    fn the_scheme_check_is_case_insensitive() {
        let client = build_redis_client("REDISS://sardeenz-redis:6379", Some(FIXTURE_CA))
            .expect("an upper-case rediss URL builds");
        assert!(
            matches!(addr(&client), ConnectionAddr::TcpTls { .. }),
            "an upper-case scheme must still opt into TLS: {:?}",
            addr(&client)
        );
    }

    #[test]
    fn tls_certificates_carry_the_bundle() {
        let certificates = tls_certificates(FIXTURE_CA);
        assert!(certificates.client_tls.is_none(), "no client certificate is configured");
        assert_eq!(
            certificates.root_cert.as_deref(),
            Some(FIXTURE_CA),
            "the bundle passes through byte-exact and replaces the anchors"
        );
    }

    #[test]
    fn an_invalid_url_is_an_error() {
        assert!(build_redis_client("not a url", None).is_err());
    }
}
