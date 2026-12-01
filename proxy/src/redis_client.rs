use redis::{Client, ErrorKind, RedisError, RedisResult, TlsCertificates};

/// The opt-in test: `rediss://`, case-insensitive (an ASCII-case-insensitive prefix compare —
/// nothing is lowercased). Deliberately not `valkeys://` — ADR-041 §8 scopes the knob to the
/// platform's `rediss` hop.
pub(crate) fn is_tls_redis_url(url: &str) -> bool {
    url.get(..9).is_some_and(|prefix| prefix.eq_ignore_ascii_case("rediss://"))
}

/// The crate maps a `#insecure` fragment on a TLS scheme to `TcpTls { insecure: true }`, which
/// disables hostname and chain verification. Only the absent `tls-rustls-insecure` feature stops
/// that today, so it is rejected here as well: a feature change must not turn the fragment into a
/// downgrade (ADR-041 §8).
fn requests_insecure_tls(url: &str) -> bool {
    let tls_scheme = ["rediss://", "valkeys://"]
        .iter()
        .any(|scheme| url.get(..scheme.len()).is_some_and(|p| p.eq_ignore_ascii_case(scheme)));
    tls_scheme && url.split_once('#').is_some_and(|(_, fragment)| fragment == "insecure")
}

/// `rediss://` + bundle -> build_with_tls (bundle REPLACES the anchors);
/// `rediss://` without one / every other scheme -> Client::open (host store / plaintext).
/// A `#insecure` TLS URL is an error, never a client (see `requests_insecure_tls`).
/// The bundle is validated by `TlsTrust::from_path` before it reaches here — `build_with_tls`
/// itself accepts a zero-certificate PEM and would produce an empty, always-failing store.
pub fn build_redis_client(url: &str, ca_pem: Option<&[u8]>) -> RedisResult<Client> {
    if requests_insecure_tls(url) {
        return Err(RedisError::from((
            ErrorKind::InvalidClientConfig,
            "the #insecure URL fragment disables certificate verification and is not supported",
        )));
    }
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
            matches!(
                addr(&client),
                ConnectionAddr::TcpTls { host, port: 6379, insecure: false, tls_params: Some(_) }
                    if host == "sardeenz-redis"
            ),
            "the bundle must be attached to a verified TLS address: {:?}",
            addr(&client)
        );
    }

    #[test]
    fn rediss_without_a_bundle_uses_the_host_store() {
        let client =
            build_redis_client("rediss://sardeenz-redis:6379", None).expect("a rediss URL builds");
        assert!(
            matches!(addr(&client), ConnectionAddr::TcpTls { tls_params: None, .. }),
            "no bundle means the host store, not a built TLS config: {:?}",
            addr(&client)
        );
    }

    #[test]
    fn the_scheme_check_is_case_insensitive() {
        let client = build_redis_client("REDISS://sardeenz-redis:6379", Some(FIXTURE_CA))
            .expect("an upper-case rediss URL builds");
        assert!(
            matches!(addr(&client), ConnectionAddr::TcpTls { tls_params: Some(_), .. }),
            "an upper-case scheme must still opt into TLS with the bundle: {:?}",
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

    #[test]
    fn the_insecure_fragment_is_rejected() {
        for url in
            ["rediss://sardeenz-redis:6379#insecure", "VALKEYS://sardeenz-redis:6379#insecure"]
        {
            let error = build_redis_client(url, Some(FIXTURE_CA))
                .expect_err("`#insecure` must never build a client");
            assert!(
                format!("{error}").contains("#insecure"),
                "the error must name the rejected fragment for {url}: {error}"
            );
        }
    }
}
