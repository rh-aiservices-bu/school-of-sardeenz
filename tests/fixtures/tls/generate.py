"""Test-only PKI for the TLS tests (ADR-041). Never referenced by a manifest.

The four PEMs next to this file are committed so both the Node and the Rust test suites
can load one fixture set. They expire in 2046 on purpose: a test that fails on a calendar
date is a test nobody owns. Regenerate with `python3 tests/fixtures/tls/generate.py`
(needs `cryptography`; no openssl CLI in the dev container). ECDSA signatures are
randomised, so the bytes change per run — no test may pin a fingerprint.

  ca.crt            self-signed CA that signs server.crt
  server.crt        leaf for the control-plane listener: DNS sardeenz-control-plane,
                    sardeenz-control-plane.sardeenz.svc, localhost and IP 127.0.0.1
  server.key        the leaf's PKCS#8 EC P-256 private key
  unrelated-ca.crt  an independent self-signed CA, used only by the wrong-CA cases
"""

from datetime import datetime, timedelta, timezone
from ipaddress import IPv4Address
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

HERE = Path(__file__).parent
NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)
LIFE = timedelta(days=7300)


def _name(cn):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


def _ca(cn, filename):
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (
        x509.CertificateBuilder()
        .subject_name(_name(cn))
        .issuer_name(_name(cn))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW)
        .not_valid_after(NOW + LIFE)
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(False, False, False, False, False, True, True, False, False),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    (HERE / filename).write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return key, cert


ca_key, ca_cert = _ca("sardeenz-test-ca", "ca.crt")
_ca("sardeenz-unrelated-test-ca", "unrelated-ca.crt")

leaf_key = ec.generate_private_key(ec.SECP256R1())
leaf = (
    x509.CertificateBuilder()
    .subject_name(_name("sardeenz-control-plane"))
    .issuer_name(ca_cert.subject)
    .public_key(leaf_key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(NOW)
    .not_valid_after(NOW + LIFE)
    .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
    .add_extension(
        x509.KeyUsage(True, False, False, False, False, False, False, False, False), critical=True
    )
    .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
    .add_extension(
        x509.SubjectAlternativeName(
            [
                x509.DNSName("sardeenz-control-plane"),
                x509.DNSName("sardeenz-control-plane.sardeenz.svc"),
                x509.DNSName("localhost"),
                x509.IPAddress(IPv4Address("127.0.0.1")),
            ]
        ),
        critical=False,
    )
    .add_extension(x509.SubjectKeyIdentifier.from_public_key(leaf_key.public_key()), critical=False)
    .add_extension(
        x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False
    )
    .sign(ca_key, hashes.SHA256())
)
(HERE / "server.crt").write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
(HERE / "server.key").write_bytes(
    leaf_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
)
