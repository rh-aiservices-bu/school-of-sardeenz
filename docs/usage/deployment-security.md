# Deployment Security

Report suspected vulnerabilities through GitHub private vulnerability reporting, as described in
[`SECURITY.md`](../../SECURITY.md) — never in a public issue. The trust boundaries this page
enforces, and the risks the platform knowingly accepts, are maintained in the
[threat model](../architecture/threat-model.md).

## Dashboard BFF Authentication

The dashboard BFF enforces secure authentication defaults at startup:

- **Production (`NODE_ENV=production`)**: `AUTH_MODE=none` is rejected. The server will not start without explicit authentication configured. Set `AUTH_MODE` to `simple` or `oauth`.
- **Simple mode**: `ADMIN_PASSWORD` must be explicitly set to a non-empty value. The server will not start with an empty or default password, regardless of environment.
- **Development**: `AUTH_MODE=none` is permitted but logs a prominent warning. Do not expose development instances beyond a trusted network.

### Inference concurrency defense in depth

The BFF limits simultaneous `POST /api/inference/chat/completions` responses per verified user with `SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER` (default `4`). It rejects excess requests with `429` before they reach the proxy, and releases slots when the response ends or the client disconnects. In `AUTH_MODE=none`, all callers intentionally share one `anonymous` identity.

This limiter is in-memory and scoped to each BFF replica. With multiple replicas, a user can consume up to the configured cap on each replica, so use an ingress/API-gateway per-user limit as the aggregate, cluster-wide control. The BFF cap remains useful as a local defense if that outer control is bypassed or misconfigured.

### Required environment variables by auth mode

| Auth Mode | Required Variables                                                                                                                              |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `simple`  | `AUTH_MODE=simple`, `ADMIN_PASSWORD=<non-empty>`, `JWT_SECRET=<non-empty>`                                                                      |
| `oauth`   | `AUTH_MODE=oauth`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_ISSUER_URL`, `K8S_API_URL`, `SARDEENZ_PUBLIC_URL`, `JWT_SECRET=<non-empty>` |
| `none`    | Only allowed when `NODE_ENV` is not `production` (development/testing)                                                                          |

### Example production configuration

```bash
AUTH_MODE=simple
ADMIN_USERNAME=admin
ADMIN_PASSWORD=<strong-random-password>
JWT_SECRET=<random-256-bit-hex>
SARDEENZ_PUBLIC_URL=https://sardeenz.example.com
```

### OpenShift OAuth RBAC

In OAuth mode, Sardeenz uses the same namespace-scoped marker Roles as Sardeenz v1. The
dashboard ServiceAccount submits `LocalSubjectAccessReview` requests for the authenticating user
and their OpenShift groups. A user receives `admin` and/or `admin-readonly` only when they are
bound to the corresponding marker Role; users with neither are denied login. The dashboard base
creates the marker Roles and its review permission. Operators create user or group RoleBindings,
for example:

```bash
oc adm policy add-role-to-group sardeenz-admin platform-admins \
  --role-namespace=sardeenz -n sardeenz
oc adm policy add-role-to-group sardeenz-admin-readonly viewers \
  --role-namespace=sardeenz -n sardeenz
```

The default OpenShift deployment configures `K8S_API_URL=https://kubernetes.default.svc` and uses
the projected dashboard ServiceAccount token. Local deployments can set `SERVICE_ACCOUNT_TOKEN`
instead. This approach does not give Sardeenz administrators permission to create Pods.
See [OpenShift OAuth RBAC](openshift-rbac.md) for the complete deployment and RoleBinding guide.

### Running behind a reverse proxy or ingress

The BFF sets Fastify's `trustProxy: true`, so `X-Forwarded-For`/`X-Forwarded-Proto`/`X-Forwarded-Host`
from the proxy are honored for client IP (used by the login rate limiter) and request scheme/host.
Since those headers only reflect the truth when a trusted proxy sits in front of the BFF and strips
any client-supplied values, always deploy the BFF behind a proxy/ingress that overwrites (not
appends) these headers on the way in.

Set `SARDEENZ_PUBLIC_URL` to the externally-visible origin (scheme + host, no trailing slash) of the
dashboard, e.g. `https://sardeenz.example.com`. It is used to:

- Build the OAuth `redirect_uri` sent to the identity provider — required so the value doesn't
  depend on spoofable request headers when `AUTH_MODE=oauth`. `validateAuthConfig` refuses to start
  in `oauth` mode without it.
- Decide whether the SSE auth cookie is issued with `Secure` — derived from the `https:` scheme of
  `SARDEENZ_PUBLIC_URL` when set, falling back to a localhost heuristic in local dev.

## Service-to-Service Tokens

Three shared secrets add defense in depth between components. All are bearer tokens compared in
constant time. The two service tokens fail closed at startup when unset or blank, so local
development must opt out with `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true` (dev-only escape hatch —
never set it in-cluster). The inference API key is opt-in instead: unset (or absent from the
Secret) disables it, while a set-but-blank value fails startup.

| Variable                           | Checked by                                                              | Must also be set on                          |
| ---------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------- |
| `SARDEENZ_API_TOKEN`               | Control plane, on every `/api/v1/*` request (`Authorization: Bearer …`) | Dashboard BFF and proxy (wake-trigger calls) |
| `SARDEENZ_WORKER_TOKEN`            | Worker agent (port 9100), on every route except `/healthz`              | Control plane (`WorkerClient`)               |
| `SARDEENZ_PROXY_INFERENCE_API_KEY` | Proxy, on every `/openai/*` and `/oip/*` request when set               | Dashboard BFF (playground)                   |

Store them in Kubernetes Secrets, not in manifests
([ADR-013](../architecture/adrs/adr-013-secrets-management.md)).

**Optional inference API key.** `SARDEENZ_PROXY_INFERENCE_API_KEY` is a single shared secret for
quick protection of the proxy's inference Route when no authenticated gateway is deployed. The
proxy reads it from `sardeenz-service-tokens` with `optional: true`, so an existing install whose
Secret lacks the key keeps running with the port open exactly as before; adding the key to the
Secret and rolling the proxy and dashboard enables it. When enabled, a request without a valid
`Authorization: Bearer <key>` is answered `401` with `type: "authentication_error"` and a fixed
message (`missing or invalid inference API key`) — before the request body is read and before any
parking or wake trigger, and the client's `Authorization` header is not forwarded to the runner. The
admin port is unaffected. List two comma-separated keys, newest first, to rotate without downtime:
put the new key first, roll the proxy (it then accepts both keys), roll the dashboard, then remove
the old key and roll the proxy again; a blank segment fails startup. The dashboard BFF reads the
same Secret key as `SARDEENZ_INFERENCE_API_KEY` and sends the **first** key of the list server-side
(a bearer token is one value; the BFF does not rotate by itself), so the playground works through
the roll and the browser never sees it. This is not a gateway: a single shared secret
carries no per-client identity, quotas or rate limiting, so a gateway remains the production
answer. There is no inference-port OpenAPI spec (by design), so the `401` shape is documented in
prose here and in
[`docs/architecture/components/proxy.md`](../architecture/components/proxy.md#optional-inference-api-key).

## Audit Log

Every mutating control-plane request emits **exactly one** structured JSON log line — including
requests that fail — so an operator can answer _who_ deployed, deleted, moved, stopped, slept or
woke a model, imported or removed a runner, or changed notification state. Read paths (`GET`) and
non-`/api/v1` routes are never logged. There is no audit table, endpoint or dashboard view: the log
line _is_ the audit trail.

The line carries a stable field set; `audit: true` is the routing field and the `msg` is `audit`:

```jsonc
{
  "level": 30,
  "time": "2026-11-27T09:41:02.113Z",
  "audit": true,
  "requestId": "0f3c…", // request.id: the forwarded x-request-id, else generated
  "actor": "alice", // asserted identity; "service" when none was asserted
  "actorRoles": ["admin"], // asserted; omitted when absent or empty
  "action": "deleteModel", // stable action name, not a raw path
  "target": { "modelName": "llama-3" },
  "params": { "force": true }, // per-action allowlist; {} when nothing applies
  "outcome": { "status": 202 },
  "msg": "audit",
}
```

A failure adds `outcome.reason` (omitted on success) — the conflict `details.reason` when the error
carries one, else the error code:

```jsonc
{
  "audit": true,
  "requestId": "9b71…",
  "actor": "service",
  "action": "sleepModel",
  "target": { "modelName": "llama-3" },
  "params": {},
  "outcome": { "status": 409, "reason": "delete-in-progress" },
  "msg": "audit",
}
```

`actor` is the dashboard's logged-in user, forwarded by the BFF in the optional
`X-Sardeenz-Actor` (and `X-Sardeenz-Actor-Roles`) header after JWT verification. The control plane
honours that header **only** on a request that authenticated with `SARDEENZ_API_TOKEN`. Because the
BFF, proxy and workers share that one token
([ADR-022](../architecture/adrs/adr-022-fail-closed-service-tokens.md)), **any token holder can
assert any actor**: the line records the _asserted_ actor, so treat it as attribution for
investigation, never as an authorization input. With no `SARDEENZ_API_TOKEN` configured the header
is never read, so a spoofed value on an unauthenticated request cannot appear in the log.

Asserted actors that start with `system:` (in any letter case, after Unicode NFKC normalisation and
removal of control and format characters) are ignored and logged as `service`. That prefix marks
audit lines the control plane emits itself for actions that have no HTTP request. Such a line has
the same field set and no `actorRoles`, and its `requestId` is present only when the initiator
supplied one. Only the prefix is reserved: a joined duplicate header such as `alice, system:x` is
kept verbatim. This fails closed, so a legitimate Kubernetes or OpenShift identity whose username
starts with `system:` and is forwarded by the BFF loses its attribution and is logged as `service`.
Every asserted actor is stored NFKC-normalised with control, format and default-ignorable
characters removed (fullwidth `ｂｏｂ` is recorded as `bob`), and an empty persisted actor replays as
`service`.

`actor: "service"` means "no trusted user was asserted": direct API clients using the token, and
the proxy's model-wake trigger (which has no user behind it). A token holder may assert that
literal, and an authenticated user may be named `service`, so the value alone does not prove
automation — use `actorRoles`, `action` and `target` to tell those cases apart.

The `requestId` field is the request's `x-request-id` — forwarded when the caller sent a valid one,
else generated. The id is untrusted input at every adoption edge (proxy, control plane, BFF, worker,
both shims): it is validated as 1–128 characters of `[A-Za-z0-9._:-]` and an over-long or invalid id
is **replaced**, not truncated, so it can neither inject log content nor inflate a log line. See
[`request-ids.md`](request-ids.md) for the full correlation contract.

### Collecting and retaining the lines

- Select on `audit=true` in the cluster logging stack (Loki `| json | audit = true`, Elasticsearch
  `audit: true`, …) and route those lines to their own index/stream.
- Ship the control plane's stdout through the platform's logging pipeline; the line is emitted on
  the root logger, so it is unaffected by per-request debug settings and cannot be disabled by a
  `SARDEENZ_*` flag.
- Set the retention period independently of ordinary debug logs — audit lines are small and
  rarely voluminous, so they can be kept far longer.
- The line contains a **username**, i.e. personal data: retention and access to the audit stream
  must match the cluster's data policy.

### Never logged

Request bodies, `engineArgs`/`engineConfig`, model paths, `Authorization` headers and tokens are
never included. `params` is built from a per-action allowlist (`force`; `targetWorkerId` +
`targetDeviceIndices`; `runnerType` + `requiredMemory` + the boolean `allowAutoMove` on deploy; the rebalancing `mode`), and `target` from the path parameters
(plus `modelName` for the two body-only actions, deploy and the proxy wake trigger), so credentials
that end up in a deploy body cannot leak into the audit trail.

## Control Plane Network Isolation

The control plane supports shared bearer-token authentication through `SARDEENZ_API_TOKEN`, but
it **must still be deployed within a trusted network boundary**. Use a dedicated Kubernetes
namespace and a NetworkPolicy restricting ingress to trusted services; the token is defense in
depth, not a reason to expose the control plane publicly.

### What is exposed if authentication or network isolation is missing

Any caller with network access to the control plane can:

| Operation             | Endpoint                                       | Impact                             |
| --------------------- | ---------------------------------------------- | ---------------------------------- |
| Deploy models         | `POST /api/v1/models`                          | Allocates GPU resources            |
| Delete models         | `DELETE /api/v1/models/:name`                  | Frees GPU resources, stops runners |
| Sleep / wake models   | `POST /api/v1/models/:name/sleep\|wake`        | Changes resource allocation        |
| Stop / start models   | `POST /api/v1/models/:name/stop\|start`        | Changes resource allocation        |
| Read cluster topology | `GET /api/v1/workers`, `GET /api/v1/cluster/*` | Reveals infrastructure details     |
| Read routing map      | `GET /api/v1/models`                           | Reveals model endpoints            |
| Scrape metrics        | `GET /metrics` (admin listener, port 3001)     | Prometheus operational data        |

### Recommended deployment constraints

1. **Kubernetes NetworkPolicy**: Restrict ingress to the control-plane Service to only the proxy, dashboard, and worker agents. Deny all other ingress.

2. **No public-facing Ingress**: Do not create an Ingress or Route for the control plane. It should only be reachable via cluster-internal DNS (`control-plane.namespace.svc`).

3. **Service mesh mTLS** (optional): If running in a service mesh (Istio, Linkerd), enable strict mTLS between the control plane and its clients. The control-plane API hop is HTTPS (ADR-041); the other in-namespace flows are plaintext by design at this stage (ADR-031).

`deployment/control-plane/networkpolicy.yaml` admits port 3000 to the proxy and dashboard BFF
only; that listener serves the API and the `/healthz`/`/readyz` the dashboard BFF reads. The admin
listener on port 3001 serves `GET /metrics` plus the duplicated `/healthz`/`/readyz` the kubelet
probes use, and the same policy admits 3001 from the `openshift-user-workload-monitoring`
namespace only, so OpenShift's Prometheus can scrape it. `/metrics` has no bearer-token check;
this namespace-scoped rule is its only access restriction.

## Worker Agent Network Isolation

The worker agent's management API (`POST/DELETE /runners`, `GET /runners/*/logs`) on port 9100 is
protected by the shared secret `SARDEENZ_WORKER_TOKEN` (required at startup unless
`SARDEENZ_ALLOW_UNAUTHENTICATED_API` opts out), checked via `Authorization: Bearer <token>` on
every route except `/healthz`. This token protects **only** the worker agent; it does not protect a
runner shim's management endpoint at a runner block's base port or its engine listener. Those
runner endpoints are unauthenticated and depend on network isolation. As with the control plane,
this is a defense-in-depth measure, not a substitute for network isolation — the worker **must
only be deployed within a trusted network boundary**.

### What is exposed without network isolation

Any caller with network access to a worker agent can:

| Operation        | Endpoint                                                                                                            | Impact                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Start a runner   | `POST /runners`                                                                                                     | Launches an engine process, consumes GPU memory                                 |
| Stop a runner    | `DELETE /runners/:runnerId`                                                                                         | Kills an in-flight runner                                                       |
| Read runner logs | `GET /runners/:runnerId/logs`, `GET /runners/by-model/:modelName/logs`, `GET /runners/by-instance/:id/runtime-logs` | Reveals model/engine operational data; runtime output can carry request content |

### Recommended deployment constraints

1. **Set `SARDEENZ_WORKER_TOKEN`**: Configure the same value on the worker agent and the control plane (`SARDEENZ_WORKER_TOKEN`) so the control plane authenticates its `WorkerClient` requests. Leave unset for local dev only, together with `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true` — startup fails when it is empty.

2. **Kubernetes NetworkPolicy**: `deployment/sif-runner/networkpolicy.yaml` restricts ingress to
   the worker Pod with component-scoped selectors. In its default 32-runner configuration it
   allows the control plane (`app.kubernetes.io/name=sardeenz-control-plane`) to the worker API
   (9100) and management ports `9101 + 4n` (`n = 0…31`, 9101 through 9225); it allows the proxy
   (`app.kubernetes.io/name=sardeenz-proxy`) only to HTTP engine ports `9102 + 4n` (`n = 0…31`,
   9102 through 9226).
   gRPC (`base + 2`) and metrics (`base + 3`) ports receive no ingress rule and are not exposed.

3. **Keep runner engines private**: runner HTTP engine listeners are unauthenticated backends.
   Do not create a direct Service, Ingress, or Route for a worker or engine port. Clients must use
   the proxy's protocol-family routes (`/openai/...` or `/oip/...`), which are forwarded to the
   selected engine.

### Namespace and CNI considerations

The shipped policy has a `podSelector` only, so Kubernetes scopes both control-plane and proxy
sources to the **same namespace** as the worker. This is deliberate: labels alone are not a
namespace boundary. If those components run in another namespace, add a separate ingress source
that combines a `namespaceSelector` identifying that specific trusted namespace with the existing
component `podSelector`; never broaden the rule to every namespace or every pod in a namespace.

NetworkPolicy label selection is not cryptographic workload identity: the source identity here is
the Pod's self-chosen `app.kubernetes.io/name` label. Deploy Sardeenz in a dedicated namespace and
use RBAC and admission controls to prevent untrusted workload authors from creating or patching
Pods (or Pod templates) there, and from spoofing the reserved Sardeenz component labels. Otherwise
an untrusted namespace writer can label a Pod as `sardeenz-proxy` or
`sardeenz-control-plane` and impersonate that source; the same concern applies in any specifically
selected cross-namespace source namespace.

NetworkPolicy is effective only with a CNI implementation that enforces it. Verify enforcement on
the target cluster (including the CNI's treatment of pod-local traffic) before relying on these
rules as the engine isolation boundary. Keep `SARDEENZ_WORKER_PORT`,
`SARDEENZ_RUNNER_PORT_START`, `SARDEENZ_MAX_RUNNERS`, and the explicit policy ports synchronized
when patching an overlay; changing only one can break management or inference traffic.

4. **No public-facing Ingress**: Do not create an Ingress or Route for the worker agent. It should only be reachable via cluster-internal DNS.

## Namespace default-deny and allow policies

The `sardeenz` namespace ships default-deny ingress from
[`deployment/prereq/networkpolicy.yaml`](../../deployment/prereq/networkpolicy.yaml): a single
policy with an empty `podSelector`, `policyTypes: [Ingress]` and no ingress rules drops every
inbound connection to every Pod in the namespace. NetworkPolicy allows are additive, so the
per-flow policies below supply exactly the allowed set. Egress is unrestricted.

Every flow in the table below is plaintext inside the namespace **by default**: the service
tokens, the Valkey and PostgreSQL passwords and the inference payloads cross it unencrypted unless
one of the opt-ins below is enabled. What bounds an in-namespace attacker is reachability (these
policies), authentication
([ADR-022](../architecture/adrs/adr-022-fail-closed-service-tokens.md) service tokens, Valkey AUTH)
and admission control over who may create pods in the namespace — plus, where enabled, encryption.
The two Service-addressed hops that carry a platform bearer token — BFF→control plane and
proxy→control plane — are **always** HTTPS: the control plane serves the OpenShift service serving
certificate `sardeenz-control-plane-serving-cert` and both clients trust the injected service CA
([ADR-041](../architecture/adrs/adr-041-native-tls-service-hops.md)). The two data-store hops can be
encrypted **at the client** by opting in through the connection string — `rediss://` for
Redis/Valkey, `sslmode=verify-full` for PostgreSQL — using the same `SARDEENZ_SERVICE_CA_PATH`
bundle (see [Encrypting data-store
connections](#encrypting-data-store-connections)); the shipped Valkey and PostgreSQL deployments
stay plaintext by decision (M24 D2). The three remaining hops (CP→worker, BFF→proxy inference,
proxy→runner) keep
[ADR-031](../architecture/adrs/adr-031-in-namespace-plaintext-traffic.md)'s plaintext posture,
which also records the trust assumptions and the direction for native TLS (#334).

| Destination              | Port          | Allowed sources                                                                                          | Policy                                   |
| ------------------------ | ------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| redis (Valkey)           | 6379          | control plane, proxy, dashboard, worker (same-namespace pod selectors)                                   | `prereq/networkpolicy.yaml`              |
| PostgreSQL               | 5432          | control plane                                                                                            | `prereq/networkpolicy.yaml`              |
| proxy inference          | 8080          | platform router (ingress namespace) and the dashboard BFF (chat forwarding via `SARDEENZ_INFERENCE_URL`) | `proxy/networkpolicy.yaml`               |
| proxy admin              | 9099          | `openshift-user-workload-monitoring` namespace                                                           | `proxy/networkpolicy.yaml`               |
| dashboard BFF            | 4000          | platform router (ingress namespace)                                                                      | `dashboard/networkpolicy.yaml`           |
| control plane API        | 3000          | proxy, dashboard                                                                                         | `control-plane/networkpolicy.yaml`       |
| control plane admin      | 3001          | `openshift-user-workload-monitoring` namespace                                                           | `control-plane/networkpolicy.yaml`       |
| worker agent + shim mgmt | 9100, 9101+4n | control plane                                                                                            | existing `sif-runner/networkpolicy.yaml` |
| worker engines           | 9102+4n       | proxy                                                                                                    | existing `sif-runner/networkpolicy.yaml` |

Row `control plane API` (3000) is HTTPS: the control plane serves
`sardeenz-control-plane-serving-cert` and both clients trust `sardeenz-dashboard-service-ca`
(ADR-041). Every other row is plaintext (ADR-031) unless the client opts into TLS. Rows `redis
(Valkey)` and `PostgreSQL` are plaintext unless the client's connection string opts into TLS — see
[Encrypting data-store connections](#encrypting-data-store-connections).

Network isolation is complemented by Valkey authentication: the server now requires
`requirepass` from the `sardeenz-redis-credentials` Secret (see `deployment/prereq/README.md`).
The default-deny plus allow policies limit _who can reach_ port 6379; AUTH stops anyone who
still can — a pod that merely carries a Sardeenz component label in the namespace is not
sufficient by itself.

The two ingress-sourced rules (proxy 8080, dashboard 4000) select the platform router with
`policy-group.network.openshift.io/ingress: ""`, the documented "allow from the OpenShift
Ingress Controller" form for the OVN-Kubernetes default network plugin (OpenShift/OKD 4.15+).
On clusters whose router namespace carries the SDN-era label instead, patch the selector in an
overlay to `network.openshift.io/policy-group: ingress`. Verify at deploy time with
`oc get namespace openshift-ingress --show-labels` and a Route probe after apply.

The same "Namespace and CNI considerations" caveats as above apply unchanged: NetworkPolicy
labels are not workload identity, and the rules are only as strong as the CNI's enforcement of
them.

One flow is intentionally absent from the table: the proxy pod's `preStop` hook calls
`GET /drain` on `sardeenz-proxy-admin:9099` (`deployment/proxy/deployment.yaml`, #330), and that
call is kubelet-originated — node-originated traffic is unaffected by pod-scoped NetworkPolicy,
like the liveness/readiness probes, so it needs no allow rule. The endpoint is stateless (it
holds the response for 5 s and answers `200 drained`) and is never exposed to any other source.

## Encrypting data-store connections

The four components each hold a data-store credential, and every one of those clients can verify
the store's certificate against the same bundle the control-plane hops use. Nothing changes by
default: a plain `redis://` URL and a PostgreSQL URL without `sslmode` behave exactly as before
([ADR-041](../architecture/adrs/adr-041-native-tls-service-hops.md), Decision 8).

### Opting in through the connection string

Encryption is selected by the connection string, never by a switch or a second variable:

- **Redis/Valkey** — `rediss://user:password@sardeenz-redis:6379/0` in `SARDEENZ_REDIS_URL`.
- **PostgreSQL** — `?sslmode=verify-full` on `SARDEENZ_DATABASE_URL`.

One knob supplies the trust material: `SARDEENZ_SERVICE_CA_PATH`, the PEM bundle already mounted at
`/etc/sardeenz/service-ca/service-ca.crt` in the control-plane, proxy and worker pods (and read by
the BFF for its control-plane hop). `NODE_EXTRA_CA_CERTS` is deliberately **not** used — it is
process-global and already carries the Kubernetes API CA. A plain `redis://` URL, or a PostgreSQL
URL without `sslmode`, never reads the bundle, even if the path is set and unreadable.

A `rediss://` URL must not carry a `tls` **query parameter**: `ioredis` folds URL parameters into
its options ahead of the client's own `tls` object, so `?tls=…` would silently drop the bundle. The
Redis clients therefore reject such a URL at construction with a message naming the parameter —
remove it and let the scheme opt in. A PostgreSQL URL that `WHATWG URL` cannot parse (the libpq
unix-socket/empty-host forms) is passed through untouched: it has no host to verify with this
bundle, and `pg` keeps its own parsing.

### Trust-store semantics

The bundle is the **whole** trust store for the client that reads it: the Redis crate's `root_cert`,
Node's `tls.ca`, and `pg`'s `ssl.ca` all _replace_ the defaults rather than adding to them. A
deployment that must trust the platform service CA **and** a public CA (a managed Redis, say)
supplies **one combined PEM file** at that path — concatenate the platform CA with the public roots.
No public CA is trusted implicitly for these clients. (The proxy's control-plane HTTP client is the
one additive exception, because it may be handed an intermediate.)

### Certificate SANs

The verified name is the **host in the connection string** — the short Service name
(`sardeenz-redis`, `sardeenz-postgres`) or the FQDN if that is what you dial. The certificate must
carry it as a SAN. There is no server-name knob for either data store, exactly as for the
control-plane hops.

### Managed Valkey or PostgreSQL with a public CA

Change only the connection string. Leave `SARDEENZ_SERVICE_CA_PATH` unset for that hop and the
client verifies against the host trust store; or, if the knob is set for another hop, add the public
roots to the combined bundle above. A private CA without the bundle fails the handshake — that is
the intended closed state.

### Self-managed Valkey on OpenShift (service-ca)

This is an operator change; `deployment/prereq/` is untouched (M24 D2). Annotate the Valkey Service
so the operator issues a serving certificate:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: sardeenz-redis
  annotations:
    service.beta.openshift.io/serving-cert-secret-name: sardeenz-redis-serving-cert
```

Mount the generated Secret (`tls.crt`, `tls.key`) and the namespace service CA into the Valkey pod,
then serve TLS on the same port and keep authentication on. Create one further Secret of your own —
`sardeenz-redis-tls`, holding a single `valkey.conf` key (this is not the service-ca Secret, which
the operator owns) — and mount it read-only. Put the directives — `requirepass` included — in that
file and start the server from it: an `--requirepass "…"` argument would put the password in the
pod's argv, readable through `ps` and `/proc/<pid>/cmdline` by anything that can exec in the
container.

```conf
# /etc/valkey/valkey.conf, from the sardeenz-redis-tls Secret (never a command-line flag)
port 0
tls-port 6379
tls-cert-file /etc/valkey/tls/tls.crt
tls-key-file /etc/valkey/tls/tls.key
tls-ca-cert-file /etc/valkey/service-ca/service-ca.crt
# No client certificate: the Sardeenz clients authenticate with AUTH only.
tls-auth-clients no
requirepass <the password already in the sardeenz-redis-credentials Secret>
```

```bash
valkey-server /etc/valkey/valkey.conf
```

`tls-auth-clients no` is required, not a relaxation: the four consumers present no client
certificate, so a server demanding one would refuse every connection; reachability
(NetworkPolicy) and `requirepass` remain the controls. Point the `sardeenz-redis-credentials`
Secret at `rediss://…` and the four consumers pick it up on their next rollout.

### Non-OpenShift / cert-manager

Issue a certificate whose `dnsNames` include the short Service name and
`sardeenz-redis.<namespace>.svc`, and place the issuing CA in the mounted service-CA bundle path
(the existing `sardeenz-dashboard-service-ca` ConfigMap, or an equivalent operator-managed ConfigMap
at the same path). Otherwise the flow is identical to the service-ca case.

### PostgreSQL

Append `sslmode=verify-full` to `SARDEENZ_DATABASE_URL`. The control plane turns
`SARDEENZ_SERVICE_CA_PATH` into that URL's `sslrootcert`, which `pg` reads as `ssl.ca`; a URL that
already carries its own `sslrootcert` keeps it. `verify-full` is the documented mode — it verifies
both the chain and the host name. `prefer`, `require`, `verify-ca` and `no-verify` are accepted
because `pg` accepts them, but they are weaker (and `pg` warns about the legacy ones); do not use
them for a new deployment. Confirm TLS is in use from a control-plane connection:

```sql
SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid();
```

### Rotation and failure

Certificates and bundles are read at process start (`pg` re-reads `sslrootcert` when it opens a new
connection, but the supported path is the same). Rotating either means updating the store
certificate and the bundle, then `oc rollout restart` the four consumer Deployments. Failure is
loud, never a downgrade: on a fresh install an opted-in consumer waits up to 120 s for the bundle
(ADR-041 §6) before the read fails; an unreadable `SARDEENZ_SERVICE_CA_PATH` then stops the client at
construction with a message naming the variable; a readable but non-PEM bundle stops the proxy at startup
(`TlsTrust::from_path` parses it) and fails the Node clients' TLS handshake at connect, still
closed. No code path sets `rejectUnauthorized: false`, relaxes rustls verification or falls back to
plaintext for an opted-in URL. A fresh install whose CA ConfigMap lands after the pod may restart
the pod once; the restart loop ends when the file appears.

### What stays plaintext

The shipped PoC Valkey and PostgreSQL and their manifests (`deployment/prereq/`, M24 D2), the
CP→worker, BFF→proxy inference and proxy→runner hops (ADR-031), and the control-plane admin
listener `:3001`.

## Module store write protection

The `sardeenz-modules` PVC (the module store) is write-protected by a cluster-scoped
`ValidatingAdmissionPolicy` that rejects Pods mounting the claim read-write unless they run as
one of the two exempt ServiceAccounts (`sardeenz-librarian`, which builds and publishes modules,
and `sardeenz-control-plane`, which imports them); every other Pod, workers included, must mount
it `readOnly`. The mechanism and its inline fallbacks are documented in
[`deployment/sif-runner/module-pvc-write-protection.yaml`](../../deployment/sif-runner/module-pvc-write-protection.yaml)
and [ADR-017](../architecture/adrs/adr-017-runner-image-pipeline.md).

Protection ships active: the policy's binding selects namespaces labeled
`sardeenz.io/module-guard=enforce`, which the `sardeenz` Namespace from `deployment/prereq/`
carries on a stock install. Removing the label is the explicit opt-out:

```bash
oc label namespace <namespace> sardeenz.io/module-guard-
```

Admission requires ValidatingAdmissionPolicy support: OpenShift 4.17+ / Kubernetes 1.30+. On
older clusters the binding is rejected at apply time and no protection exists.

As with the NetworkPolicy labels above, the guard is only as strong as the RBAC controlling who
may patch the Namespace object: anyone who can remove the `sardeenz.io/module-guard` label (or
edit the binding) can switch protection off. Restrict Namespace-object writes the same way you
restrict Pod creation — labels alone are not a namespace boundary.

## Model weights trust boundary

The `sardeenz-weights` PVC holds the model directories every worker loads, and **write access to
it is equivalent to code execution on every GPU worker**. Anyone who can write a weights
directory can put a pickle-based checkpoint in it, and loading that checkpoint runs arbitrary code
inside the runner process on the node. Two further inputs in the same trust class are documented
risks, not refusals: a `runtimeModule` the operator explicitly names (the worker execs the SIF
the control plane selects) and `--trust-remote-code` passed through `engineArgs` (the engine
imports Python from the model repository — see #337).

Since #372 the platform owns **placement**, so the claim has one writer
([ADR-042](../architecture/adrs/adr-042-weights-placement.md)):

- **Single writer.** The control-plane Deployment mounts `sardeenz-weights` read-write; every
  worker mounts it `readOnly`, and `deployment/sif-runner/weights-pvc-write-protection.yaml` — a
  `ValidatingAdmissionPolicy` with `failurePolicy: Fail`, the same shape as the module guard —
  denies any other Pod a read-write mount, exempting only the `sardeenz-control-plane`
  ServiceAccount. Both guards are active through the one namespace label
  `sardeenz.io/module-guard: enforce` (`deployment/prereq/namespace.yaml`); removing that label is
  the explicit opt-out and disables **both**. (A Helm install selects the release namespace by name
  instead, so there is no label to apply or remove; the opt-out is `moduleGuard.enabled=false` —
  see the [chart README](../../deployment/helm/sardeenz/README.md).) The policy's header documents the fallback (worker
  `readOnly` mounts + restricted RBAC) for clusters without admission policies.
- **Digest-pinned, hardened placement.** `POST /api/v1/weights/placements` (proxied by the
  dashboard BFF, authorised by the BFF-only `SARDEENZ_WEIGHTS_API_TOKEN`) pulls one OCI artifact
  whose reference must carry `@sha256:<digest>` and whose single layer is a tar (optionally gzip;
  the reader sniffs the gzip magic). The bytes are length- and digest-checked while they stream
  into a hardened extractor: path traversal, absolute paths, symlinks/hardlinks/device/FIFO
  entries, non-zero directory sizes, duplicate names, more than 10 000 entries and more than
  4 × the layer's declared size (or `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES`) all reject the
  whole artifact.
- **One atomic promotion.** Extraction happens in `<weights>/.staging/<name>.<random>` on the
  claim (never `/tmp`, which is an `emptyDir` — a cross-filesystem rename fails `EXDEV`), the
  sidecar is written and fsynced there, and a single `rename(2)` makes the directory visible. A
  failed, timed-out or cancelled pull removes only its staging directory. A re-place into an
  existing name is refused; the platform never deletes or replaces a placed directory.
- **Provenance is recorded, never verified.** `.sardeenz-weights.json` inside the placed directory
  holds `{ reference, digest, actor, placedAt }`; `GET /api/v1/weights/provenance?path=` returns
  it and a directory without one answers `404` ("placed before platform placement"). It is not a
  signature, it grants nothing, and `actor` is the asserted audit identity (ADR-035).
- **Publishing stays external.** Build the artifact with `cd <modeldir> && oras push <ref> .` — no
  trailing slash (that prefixes every entry with the directory name) and **no symlinks** (ORAS
  archives them and the reader refuses them). Review the digest before placing it.
- **Residuals.** A compromised BFF still holds the placement credential and can write weights; the
  guard narrows and records the path, it does not remove that risk. Integrity is the OCI digest
  only — the platform does **not** sign model weights (ADR-032, #284) — so reviewing the digest
  you place is a human step. If the control plane cannot write the claim, the fix is a pod-level
  `securityContext.fsGroup`/`supplementalGroups` from the cluster overlay (see below), never a
  relaxed SCC.

The air-gapped runner catalog moved off the claim for the same reason: mount `runners.yaml` from a
ConfigMap at `/etc/sardeenz/catalog/runners.yaml` (`readOnly`) and point
`SARDEENZ_RUNNER_CATALOG_URL=file:///etc/sardeenz/catalog/runners.yaml` at it — the weights volume
is platform-written only and the guard denies a read-write mount.

### Format policy

Both runner shims scan the model directory at startup and refuse **pickle-based** weight files
unless the model opted in. The match is on the file suffix, case-insensitive, and the scan is
recursive over **every** entry below the model directory — dot-directories (`.cache`, `.w`, …)
and caches such as `__pycache__` included — because Hugging Face's `subfolder=` and a
`model-settings.json` `parameters.uri` can point at any directory inside it, so pruning any of
them would leave a reachable load path unscanned. The walk is metadata-only: it lists names and
never opens a file. Symlinked directories are not followed, so nothing beneath them is scanned.
On MLServer a link whose target lies outside the model directory is not a load path either: the
model directory's own `model-settings.json` supplies `parameters.uri`, which the shim resolves
with its real path and refuses when it lands outside. The vLLM shim has no such uri check, so
there a symlinked directory pointing outside remains reachable through load paths the walk cannot
see — a `pytorch_model.bin.index.json` `weight_map` entry naming `link/model.bin`, or
`--subfolder=link` passed through `engineArgs`. That residual needs no code change, only the
premise stated above: creating the link requires write access to the weights directory, which is
already equivalent to code execution on every worker.

| Refused without the opt-in                                                                   | Allowed                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `.bin` (including `pytorch_model.bin`), `.pt`, `.pth`, `.ckpt`, `.pkl`, `.pickle`, `.joblib` | `.safetensors`, `.onnx`, `.gguf`, `.msgpack`, `.h5` / `.keras` (HDF5), `.npy` / `.npz`, `.bst` (XGBoost binary — not a pickle), any `.json` |

Two consequences worth stating explicitly:

- A directory holding **both** a `.safetensors` artifact and a `pytorch_model.bin` copy is
  refused — the presence of the pickle is enough. Delete the pickle copy, or opt in.
- `pytorch_model.bin.index.json` is allowed while its `.bin` shards are not: the index is a
  plain JSON manifest, the shards are pickles. The same applies to the sklearn family — `.joblib`
  and `.pkl` require the opt-in; `.bst` and `model.json` do not.

### The opt-in

`allowUnsafeWeights` on the deploy request (a warning-labelled switch in the deploy form) is off
by default. When set, it is persisted on the model record so every later start — restart,
add-instance, capacity reclamation — keeps it, and the worker delivers it to the runner as
`SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1` (`--cleanenv` means the SIF inherits nothing else). The runner
shim is the enforcement point: without the variable it refuses the model, naming every offending
relative path plus both spellings of the opt-in. Only `1` and `true` (case-insensitive) enable it;
`yes`, `on` and any other value are denied.

When the refusal fires, the deploy fails while starting and the reason is the runner's startup
log — open it from the deploy-logs modal or `GET /api/v1/models/:name/startup-logs`.

### The control plane's early refusal is advisory

`POST /api/v1/models` and `PUT /api/v1/models/:name` also refuse a pickle-based `modelPath` with a
`400` when the opt-in is absent, so the operator gets the answer at the form instead of a failed
start. This is a courtesy, not the guarantee: the control plane's own view of
`SARDEENZ_WEIGHTS_DIR` may be a different mount from the worker's (and it fails open on an
unreadable directory so it cannot mask the engine's real error). The shim inside the SIF always
re-checks and its answer is authoritative.

Since #370 the check also touches the filesystem. The submitted `modelPath` and the weights root
are both resolved with `realpath(2)` and containment is re-checked on the real paths, so a symlink
inside the root that points outside it is refused even though the syntactic check passes. While
the root is readable, a path that is absent (after one 250 ms retry, for CephFS attribute-cache
lag) or that directly contains no documented weights marker is refused with a `400`; the
per-model `allowUnsafeWeights` flag skips the marker check only, never absence or containment.
When the root is not readable the check fails open with a single `weights-validation-skipped`
warning at `warn` level and the deploy proceeds — the shim's own error is then the operator's
answer.

## Container securityContexts and SCC capabilities

Every Sardeenz workload container hardens its own `securityContext`: no privilege escalation
and all Linux capabilities dropped. The control plane, proxy, dashboard, Postgres, and Valkey
containers also run with `runAsNonRoot: true`. The control-plane and proxy containers run with
`readOnlyRootFilesystem: true` and a scratch `emptyDir` mounted at `/tmp`: the control plane's
`HOME=/tmp/sardeenz` and any temporary files live there, while persistent data stays on the
modules/weights PVCs and the SIF importer's temp files stay inside the (writable) modules
claim and the weights placement's staging directories stay inside the (writable) weights claim
(ADR-042). The control plane is therefore read-write on exactly two claims — `sardeenz-modules`
and `sardeenz-weights` — and both are guarded by admission policies that exempt it by
ServiceAccount.

Those two mounts are the only reason the control plane needs write permission on shared storage.
The shipped manifests set no pod-level `securityContext`, so the claims are written under the
platform's group-0 convention like the other Sardeenz pods; on a cluster where the control plane's
assigned UID/GID cannot create a directory under `/weights` (CephFS ownership differs), the fix is
a pod-level `securityContext.fsGroup` or `supplementalGroups` set to the claim's owning GID in the
cluster's own Kustomize overlay — a numeric, cluster-specific value. It must not be resolved by
relaxing the control plane's SCC or by widening the admission guard. The proxy pod sets `automountServiceAccountToken: false` — it never calls the
Kubernetes API, so the default ServiceAccount carries no token into the pod. The control
plane, dashboard, and librarian keep their ServiceAccount tokens: the control plane for
leader-election Leases, the dashboard for its Prometheus bearer token and OAuth
subject-access checks, the librarian for the image-build API. The worker keeps its
ServiceAccount for the SCC binding, but its agent makes no Kubernetes API calls. The worker
container's `runAsNonRoot: true` makes the SCC's non-root UID policy self-enforcing at the
pod level: a root-`USER` image fails fast instead of silently running as UID 0. The
librarian's `build-oci` init container matches its `publish-sif` sibling (no privilege
escalation, all capabilities dropped).

The `sardeenz-sif-runner` SCC grants **no added capabilities**. It is
`restricted-v2` with two deliberate relaxations beyond stock: seccomp `Unconfined`, so Apptainer
can create its in-container user namespace, and `fsGroup: RunAsAny`, so the worker and librarian
pods can request `fsGroup: 0` for a group-writable `/scratch`. `supplementalGroups: MustRunAs` is
deliberately **tighter** than stock (`RunAsAny`): OpenShift assigns the namespace's allocated
supplemental group and a pod may not request any other, so neither the worker nor the librarian can
carry an arbitrary supplementary group. Validated on OKD (worker and librarian admitted, Apptainer
exec/build still working, one engine served a completion, one librarian Job succeeded) in #315.
`deployment/sif-runner/scc.yaml` carries the rationale, as does
[ADR-016](../architecture/adrs/adr-016-sif-worker-security-posture.md). All runner ports
(worker management 9100; runner management `9101 + 4n` and HTTP engine `9102 + 4n` for
`n = 0…31`, per the flow table above) are above 1024, so `NET_BIND_SERVICE` was dead weight and
is not granted: no `allowedCapabilities` key is present and `requiredDropCapabilities: [ALL]`
remains.
