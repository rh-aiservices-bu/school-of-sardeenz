# ADR-041: The Control Plane Serves a Service-Serving Certificate and Its Two Clients Trust the Service CA

## Status

Accepted. Implements [#369](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/369)
(I1 of M24). Amends
[ADR-031](adr-031-in-namespace-plaintext-traffic.md) (which stays accepted for the hops below) and
refines [ADR-022](adr-022-fail-closed-service-tokens.md) (fail-closed trust at load).
Amended by [#371](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/371) (I3) for the
data stores (Decision 8).

## Context

[ADR-031](adr-031-in-namespace-plaintext-traffic.md) records that every in-namespace connection is
plaintext, including the platform bearer tokens the dashboard BFF and the proxy send to the control
plane. Reachability (ADR-025) and authentication (ADR-022) were the only controls on those two hops,
so anyone who could read a packet inside the namespace — a compromised pod, a node-level capture, a
misconfigured CNI — held a token that authorises deploys, wipes and evictions.

Two of the connections to the control plane are **Service-addressed**: the BFF's control-plane
client and the proxy's wake client both dial `sardeenz-control-plane:3000` through cluster DNS and
send `SARDEENZ_API_TOKEN`. That is the scope of this decision — those two hops and nothing else.
The remaining in-namespace flows were narrowed separately (see Decision 1).

Three client facts decide the shape of the fix:

- **OpenShift already has the certificate machinery.** The service-ca operator issues a serving
  certificate for a Service that carries
  `service.beta.openshift.io/serving-cert-secret-name`, and injects its signing CA into every
  `inject-cabundle` ConfigMap in the namespace. No external issuer, no cert-manager, no manual
  rotation procedure is needed for the default install.
- **`reqwest` 0.12 has no verify-name override.** It derives the rustls `ServerName` from the URL
  host, so a client that verified a name different from the one it dialled would need a bespoke
  `ServerCertVerifier`. `undici` does expose `connect.servername`, but a second mechanism for the
  same rule buys nothing.
- **`NODE_EXTRA_CA_CERTS` is already taken.** Both Node pods set it to the Kubernetes API CA
  (`deployment/{control-plane,dashboard}/deployment.yaml`). It is process-global — every outbound
  TLS client would trust the service CA — and it cannot express "trust this bundle for this hop".

## Decision

### 1. Scope: exactly two hops are HTTPS

`BFF → control plane :3000` and `proxy → control plane :3000` carry a platform bearer token over
HTTPS. Everything else stays plaintext under ADR-031, by recorded decision, with a re-entry path:

- **`CP → worker`** (pod-IP addressed, `SARDEENZ_WORKER_TOKEN`). Re-entry is a worker StatefulSet
  with per-pod Services, or cert-manager certificates carrying pod-IP SANs — a Service-serving
  certificate cannot name a pod IP.
- **`BFF → proxy inference`** (an optional inference key on an edge-facing listener shared with the
  Route). Re-entry is a second, internal listener plus Route re-encryption; encrypting the listener
  the Route already terminates would only move the plaintext.
- **`proxy → runner` inference** — mesh territory (Istio/Linkerd mTLS), not application code.

The data stores (Redis/Valkey and PostgreSQL) are [#371](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/371):
their clients trust the same bundle (Decision 8), the objects stay plaintext by default and the
client opts in by URL. The policy and probe surface (`:3001`) never leaves the cluster's monitoring
path and is NetworkPolicy-restricted, so it stays plaintext.

### 2. Certificate source and the SAN rule

`deployment/control-plane/service.yaml` carries
`service.beta.openshift.io/serving-cert-secret-name: sardeenz-control-plane-serving-cert`. The
operator writes a `kubernetes.io/tls` Secret of that name into the namespace, with the Service's
DNS names as SANs — `sardeenz-control-plane` and `sardeenz-control-plane.<namespace>.svc` included.
The Service port declares `appProtocol: https`; the port **name** stays `http` because the
NetworkPolicy and the ServiceMonitor select names, not schemes.

The control plane mounts the Secret at `/etc/sardeenz/tls` and serves the `:3000` listener with it.
The volume is **not optional**: on a cluster without the operator the pod does not start, and that
is the intended posture — a control plane that silently served plaintext because its certificate
was missing is the failure this decision exists to prevent. An operator on such a cluster supplies
an equivalent `kubernetes.io/tls` Secret (Decision 7).

### 3. Clients dial the namespaced FQDN; there is no server-name knob

Both clients dial `https://sardeenz-control-plane.sardeenz.svc:3000` and the **URL host is the
verification name**. There is no `*_TLS_SERVER_NAME` variable anywhere, and no URL authority
rewrite: `reqwest` derives the `ServerName` from the host, and `undici`'s `connect.servername` is
left unused on purpose so both languages follow one rule.

An overlay that installs into another namespace must therefore patch `SARDEENZ_CONTROL_PLANE_URL`
in **both** the proxy and the dashboard Deployments in the same overlay. Env values cannot
interpolate `metadata.namespace`, so this is a patch-variable rule, not something the manifest can
derive.

### 4. One trust knob: `SARDEENZ_SERVICE_CA_PATH`

The knob is declared in all four configs — control plane, dashboard BFF, proxy and worker agent —
and names one PEM bundle, mounted from the existing `sardeenz-dashboard-service-ca` ConfigMap at
`/etc/sardeenz/service-ca` (reuse in place, no rename). The control plane and the worker declare it
with **no consumer** until #371; that dead wiring is deliberate, so I3 needs no config-file or
manifest change.

The rule is the same in both clients:

- `https://` URL with an empty (or whitespace-only) `SARDEENZ_SERVICE_CA_PATH` is a **config-load
  error**. There is no plaintext fallback and no system-root fallback.
- A plaintext `http://` URL ignores the knob entirely: the file is never read, no dispatcher or
  root store is configured, and no startup wait happens.
- The bundle is read **once**, at process start, into the client's trust store (undici
  `Agent({ connect: { ca } })`, reqwest `add_root_certificate`). WebPKI roots stay enabled in the
  proxy, because the injected bundle may be an intermediate.
- `NODE_EXTRA_CA_CERTS` is **not** used for this purpose: it already carries the Kubernetes API CA
  on both Node pods, it is process-global, and it cannot be scoped to one hop.

The data stores reuse the same knob, with the connection string as the only opt-in (Decision 8):

- `rediss://` (Redis/Valkey) or a PostgreSQL URL carrying `sslmode` is the opt-in; there is no
  switch, no second variable.
- `https://` without a bundle stays a **config-load error**, while `rediss://` without one means the
  **host** trust store: a public CA (managed Redis) works unconfigured, a private one fails the
  handshake.
- The knob is the *whole* store for the Node `tls.ca` and for `pg`'s `ssl.ca` (injected as
  `sslrootcert`), and for the Redis crate's `root_cert`, which **replaces** the anchors. It stays
  additive only for the proxy's `reqwest` control-plane hop (above) — a mixed-trust deployment
  supplies one combined bundle at this path rather than relying on either default.

### 5. Rotation is a rollout restart

Server certificates **and** client CA bundles are read at process start, so rotating either is a
rollout of the pods that hold it: the control plane (server certificate and its PostgreSQL bundle),
the proxy and the dashboard (client bundle), the worker agent (Redis bundle), and the control plane
and BFF Redis clients. The service-ca operator's own CA rotation is covered by the same roll of the
control plane, proxy, worker and dashboard pods. There is no hot reload, no inotify watch and no
per-request re-read in this decision.

One nuance for `pg`: the path is resolved once at pool construction and `sslrootcert` is re-read by
`pg` when it opens a new connection, so a rotated file is picked up by the next connection. The
documented rule is still a rollout restart — that is the supported and tested path.

### 6. A fresh install is bounded, not crash-looping

A pod can start before the operator injects the Secret or the ConfigMap. Because the material is
read once, each consumer waits for it first:

- the control plane waits **once**, up to **120 s** (500 ms poll, a WARN every 10 s), for all the
  startup material it will read: its serving cert and key when TLS serving is configured, and the
  service-CA bundle when its Redis URL is `rediss://` or its PostgreSQL URL opts into TLS
  (`sslmode` plus no operator-supplied `sslrootcert`). Both data-store clients are constructed
  only after that one wait, so the total can never exceed the bound
  ([#384](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/384));
- the proxy and the BFF wait the same bound for the CA bundle (the BFF when either its
  control-plane hop or its Redis client opts into TLS);
- the worker agent waits the same bound for the CA bundle when its Redis URL is `rediss://`
  ([#377](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/377));
- a plaintext run with TLS serving unset never waits — nor does a run with
  `SARDEENZ_SERVICE_CA_PATH` set while every data-store URL is plaintext and serving TLS is unset.

Every startup probe allows 150 s, so the wait fits inside it. Expiry ends in a loud startup error
naming the missing path — never a plaintext start. The wait is in-process rather than an
initContainer because the proxy image is distroless (no shell, no binary but the proxy), so an
initContainer would mean a new digest-pinned image and `make verify-image-pins` churn for one poll
loop.

### 7. Plaintext mode is still supported, and how

Development, CI, `compose.yaml` and `dashboard/e2e/**` never load these manifests: they run
plaintext by leaving the knobs unset and using `http://` URLs. An operator running the shipped
manifests on a cluster without the service-ca operator has two options:

1. supply `sardeenz-control-plane-serving-cert` themselves (any `kubernetes.io/tls` Secret with the
   Service DNS names as SANs), or
2. clear `SARDEENZ_CONTROL_PLANE_TLS_{CERT,KEY}_PATH`, patch the Service's `appProtocol` back to
   `http`, and revert both `SARDEENZ_CONTROL_PLANE_URL` values to `http://`.

Half-configured — a cert without a key, or `https://` without a CA — is a startup error, not a
degraded mode.

### 8. Data-store clients trust the same bundle

Five clients carry a data-store credential and all of them now trust `SARDEENZ_SERVICE_CA_PATH`
when — and only when — their connection string opts into TLS: the proxy's Redis client (routing-map
sync and inference tracker), the control plane's Redis and PostgreSQL clients, the dashboard BFF's
Redis client, and the worker agent's Redis client.

- **Opt-in is the connection string, never a switch.** `rediss://`, matched case-insensitively
  (an ASCII-case-insensitive prefix compare in the proxy, an `/i` regex in the Node helpers —
  nothing is lowercased) for Redis; a PostgreSQL URL with `sslmode` in
  {`require`, `verify-ca`, `verify-full`, `no-verify`, `prefer`}. A plain `redis://` URL or a
  PostgreSQL URL without `sslmode` never reads the bundle, even when the path is set and invalid.
- **The bundle replaces the root store** for these clients: the Redis crate's
  `TlsCertificates.root_cert` replaces the anchors (`unwrap_or(root_store)`), Node's `tls.ca`
  replaces the default store, and `pg`'s `ssl.ca` (from `sslrootcert`) replaces it. A deployment
  that must trust both the platform service CA and a public CA supplies **one combined PEM** at the
  same path (M24 decision D2). Nothing appends to the system roots implicitly. The proxy's
  `reqwest` control-plane hop stays additive (§4) — the asymmetry is deliberate.
- **Read once at startup** (proxy `Config::with_tls_material`, Node client construction, the `pg`
  pool's connection string). Rotation is a rollout restart (§5).
- **The verified name is the host in the URL** — the short Service name (`sardeenz-redis`,
  `sardeenz-postgres`) or the FQDN if that is what the client dials. Certificate SANs must contain
  it; there is no server-name knob for either data store.
- **Fail closed.** A bundle path that cannot be read is a startup error in every client, with a
  message naming `SARDEENZ_SERVICE_CA_PATH`. A readable but non-PEM bundle stops the proxy at
  startup (`TlsTrust::from_path` parses it before the listener binds); the Node clients hand the
  bytes to the TLS stack, which accepts the file and fails the handshake at connect for verifying
  connections — still fail-closed, one step later (`sslmode=no-verify` is an operator opt-out, not
  a fallback). No project code path sets `rejectUnauthorized: false`, relaxes rustls
  verification, or downgrades an opted-in URL to plaintext. The Node helpers pass an explicit
  `tls` object for an opted-in URL even with no bundle, because `ioredis`'s own scheme check is
  case-sensitive; a `tls` **query parameter** on a `rediss://` URL is rejected at construction
  instead, because `ioredis` merges URL parameters ahead of the helper's `tls: { ca }`
  (`lodash.defaults`, first source wins) and the bundle would be silently ignored.
  An empty or whitespace-only bundle that *is* readable at startup is also a startup error (#390):
  Node's `tls` treats `ca: ''` as absent and would fall back to Node's default trust store, so a
  zero-byte read is the case that widens trust; a whitespace-only read is truthy, so `tls` does not
  fall back to the default trust store for it, but it is not a usable bundle either, and the guard
  refuses it as extra strictness.
- **The crate's `#insecure` fragment is refused.** `build_redis_client` returns an
  `InvalidClientConfig` error for a `rediss://` or `valkeys://` URL carrying `#insecure`, which the
  crate maps to `TcpTls { insecure: true }` (no chain or hostname verification). `tls-rustls-insecure`
  is not compiled, so no such path exists today; the local reject keeps a future feature change from
  turning the fragment into a downgrade.
- **`valkeys://` is not an opt-in.** The crate treats it as TLS, but the knob understands only
  `rediss://`: a `valkeys://` URL gets the host store, so a private CA fails the handshake (closed,
  never plaintext).
- **The PoC stays plaintext.** `deployment/prereq/` (the shipped Valkey Deployment and the
  PostgreSQL StatefulSet, README included) is untouched, and so is every `deployment/` manifest:
  the capability and the operator paths are documented in `docs/usage/deployment-security.md`
  ("Encrypting data-store connections"), and turning TLS on is an operator change to the store and
  its Secret.

### 9. Consumer audit

Every in-repo client of the control plane, found by grepping
`SARDEENZ_CONTROL_PLANE_URL|controlPlaneUrl|control_plane_url`:

| Client | Disposition |
| ------ | ----------- |
| `dashboard/server/clients/control-plane.ts` (BFF) | **converted here** — TLS dispatcher, `/healthz` probe and the SSE log stream included |
| `proxy/src/parking/wake.rs` via `proxy/src/state/mod.rs` | **converted here** — root certificate added to the wake client's builder |
| `dashboard/e2e/fixtures.ts` (mock control plane) | test-only mock, plaintext by design |
| `.env.example`, `compose.yaml` | dev default `http://localhost:3000`; there is no control-plane container in `compose.yaml` |
| `control-plane/`, `runners/`, `packages/`, `scripts/` | nothing dials the control plane |

### 10. Consequences

- The two token-bearing Service hops gain confidentiality; reachability is unchanged (no
  NetworkPolicy change, no second listener).
- Operators gain two new failure modes — a missing Secret and an un-injected CA — both loud and
  both bounded (Decision 6).
- Two control-plane replicas mount the same Secret, so a certificate is shared; nothing here is
  per-replica state.
- A non-default namespace needs the URL patch of Decision 3.
- The BFF's long-lived `Agent` and the proxy's root store are created once per process, so a TLS
  handshake cost is paid per connection, not per request beyond what keep-alive already amortises.

## Non-goals

- The `:3001` admin listener (metrics plus kubelet probes): plaintext and NetworkPolicy-restricted.
- The CP→worker, BFF→proxy inference and proxy→runner hops (Decision 1).
- BFF Route re-encryption, service-mesh mTLS.
- Certificate hot reload, per-request bundle re-reads, and any `*_TLS_SERVER_NAME` knob.
- `NODE_EXTRA_CA_CERTS` for the service CA.
- `ssl=true` without `sslmode` (that is the host store, not this knob) and unix-socket database URLs
  (no host to verify; they are not rewritten).

## References

- [ADR-022](adr-022-fail-closed-service-tokens.md) — fail-closed trust inputs at load.
- [ADR-025](adr-025-namespace-default-deny-ingress.md) — reachability stays the bound.
- [ADR-031](adr-031-in-namespace-plaintext-traffic.md) — the posture this narrows.
- [ADR-037](adr-037-standby-mutation-routing.md) — the mirrored-per-language policy precedent that
  makes `wait-for-file` exist once per workspace instead of in `packages/`.
- [#334](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/334) (parent),
  [#369](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/369) (this decision),
  [#371](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/371) (data-store TLS).
- OpenShift *service serving certificates* — the `serving-cert-secret-name` annotation and the
  `inject-cabundle` ConfigMap behaviour (SAN set and injection timing).
- The data-store clients this decision binds: `redis` 0.29's `Client::build_with_tls` /
  `TlsCertificates { root_cert }` and its `ConnectionAddr::TcpTls` mapping; `ioredis` 5.11's
  `parseURL` + `.tls` merge; `pg-connection-string`'s `sslrootcert` → `ssl.ca` mapping and `pg`'s
  string-over-options precedence.
