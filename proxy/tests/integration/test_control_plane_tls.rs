// test_control_plane_tls: the proxy's wake client must trust the platform Service CA bundle and
// verify the dialled hostname against the certificate (ADR-041).
//
// Fixtures: tests/fixtures/tls/ — test-only PKI, never referenced by a manifest. Regenerate with
// `python3 tests/fixtures/tls/generate.py`. No test pins a fingerprint: ECDSA signatures are
// randomised, so the PEM bytes differ per regeneration.
//
// Failure cases use a 500 ms budget so the first attempt runs and the 2 s retry delay cannot fit,
// which keeps the loop under a second instead of walking the production 2/5/10/20 s schedule.

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::Instant;
use tokio_rustls::rustls::pki_types::CertificateDer;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::TlsAcceptor;

use sardeenz_proxy::config::TlsTrust;
use sardeenz_proxy::parking::WakeTriggerClient;

const CA: &[u8] = include_bytes!("../../../tests/fixtures/tls/ca.crt");
const SERVER_CRT: &[u8] = include_bytes!("../../../tests/fixtures/tls/server.crt");
const SERVER_KEY: &[u8] = include_bytes!("../../../tests/fixtures/tls/server.key");
const WRONG_CA: &[u8] = include_bytes!("../../../tests/fixtures/tls/unrelated-ca.crt");

fn acceptor() -> TlsAcceptor {
    // Both `ring` and `aws-lc-rs` are compiled into this binary (reqwest enables ring, rustls
    // defaults to aws-lc-rs), so an explicit process provider is mandatory before `builder()`.
    let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();
    let certs: Vec<CertificateDer<'static>> =
        rustls_pemfile::certs(&mut std::io::Cursor::new(SERVER_CRT))
            .collect::<Result<_, _>>()
            .expect("fixture certs parse");
    let key = rustls_pemfile::private_key(&mut std::io::Cursor::new(SERVER_KEY))
        .expect("fixture key parses")
        .expect("fixture has a key");
    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .expect("server config");
    TlsAcceptor::from(Arc::new(config))
}

/// Minimal HTTP/1.1 wake responder: one request head, one JSON ack, close.
async fn spawn_tls_control_plane() -> std::net::SocketAddr {
    let acceptor = acceptor();
    let listener = TcpListener::bind("0.0.0.0:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(stream).await else { return };
                let mut buf = [0u8; 4096];
                let _ = tls.read(&mut buf).await;
                let body = br#"{"accepted":true,"modelName":"m"}"#;
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = tls.write_all(head.as_bytes()).await;
                let _ = tls.write_all(body).await;
                let _ = tls.shutdown().await;
            });
        }
    });
    addr
}

/// Plain HTTP/1.1 responder with the same ack, for the plaintext-path case.
async fn spawn_plain_control_plane() -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let body = br#"{"accepted":true,"modelName":"m"}"#;
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(body).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    addr
}

fn trust(pem: &[u8]) -> Option<TlsTrust> {
    Some(TlsTrust { ca_pem: pem.to_vec() })
}

#[tokio::test]
async fn wake_over_tls_trusts_the_service_ca_by_ip_san() {
    let addr = spawn_tls_control_plane().await;
    let client =
        WakeTriggerClient::new(&format!("https://127.0.0.1:{}", addr.port()), None, trust(CA));

    client
        .trigger_wake("m", "req-1", Instant::now() + Duration::from_secs(2))
        .await
        .expect("wake must succeed over TLS");
}

#[tokio::test]
async fn wake_over_tls_trusts_the_service_ca_by_dns_san() {
    let addr = spawn_tls_control_plane().await;
    let client =
        WakeTriggerClient::new(&format!("https://localhost:{}", addr.port()), None, trust(CA));

    client
        .trigger_wake("m", "req-2", Instant::now() + Duration::from_secs(2))
        .await
        .expect("wake must succeed over TLS with the localhost SAN");
}

#[tokio::test]
async fn wake_rejects_an_unrelated_ca() {
    let addr = spawn_tls_control_plane().await;
    let client = WakeTriggerClient::new(
        &format!("https://127.0.0.1:{}", addr.port()),
        None,
        trust(WRONG_CA),
    );

    let result =
        client.trigger_wake("m", "req-3", Instant::now() + Duration::from_millis(500)).await;
    assert!(result.is_err(), "an unrelated CA must not be trusted");
}

#[tokio::test]
async fn wake_rejects_a_host_the_certificate_does_not_name() {
    let addr = spawn_tls_control_plane().await;
    // The listener binds 0.0.0.0, so this is a name-verification failure, not a refused connect.
    let client =
        WakeTriggerClient::new(&format!("https://127.0.0.2:{}", addr.port()), None, trust(CA));

    let result =
        client.trigger_wake("m", "req-4", Instant::now() + Duration::from_millis(500)).await;
    assert!(result.is_err(), "a host outside the certificate's SANs must be rejected");
}

#[tokio::test]
async fn plaintext_mode_is_untouched() {
    let addr = spawn_plain_control_plane().await;
    let client =
        WakeTriggerClient::new(&format!("http://127.0.0.1:{}", addr.port()), None, None);

    client
        .trigger_wake("m", "req-5", Instant::now() + Duration::from_secs(2))
        .await
        .expect("the plaintext path must keep working with no trust material");
}
