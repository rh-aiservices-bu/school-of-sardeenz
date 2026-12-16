# deployment/

Everything needed to run Sardeenz on OpenShift/OKD. **First install? Follow the
[installation guide](../docs/usage/installation.md)** — it covers prerequisites, the installer and
deploying a first model. This page is the reference for the manifests themselves and for
installing with Kustomize.

## Three ways to install

| Method                      | Command                                                      | Secrets                | Guide                                                    |
| --------------------------- | ------------------------------------------------------------ | ---------------------- | -------------------------------------------------------- |
| **Installer** (recommended) | `deployment/install.sh --namespace <ns> …`                   | Generated              | [Installation](../docs/usage/installation.md)            |
| **Helm chart**              | `helm upgrade --install sardeenz deployment/helm/sardeenz …` | Generated, or your own | [`helm/sardeenz/README.md`](helm/sardeenz/README.md)     |
| **Kustomize**               | `oc apply -k deployment/overlays/<env>/`                     | You create them        | [Install with Kustomize](#install-with-kustomize), below |

All three produce the same resources. The Kustomize bases are the reviewed source of truth; the
Helm chart mirrors them, and `make verify-helm-chart` (a CI gate) fails when the two differ
([ADR-046](../docs/architecture/adrs/adr-046-helm-chart-alongside-kustomize.md)). The installer is
a wrapper around the chart.

## Cluster prerequisites

- Self-managed OpenShift/OKD **4.17+** (tested on 4.21). The worker's `/dev/fuse` path works from
  4.15, but the PVC write-protection admission policies need 4.17.
- The `crun` container runtime (the OpenShift default).
- A shared **ReadWriteMany** StorageClass (CephFS/ODF is the target; EFS is proven).
- Rights to create a custom SCC and ValidatingAdmissionPolicies (cluster admin).
- A GPU node exposing `nvidia.com/gpu` (NVIDIA GPU Operator).

## Conventions

- **Kustomize bases are plain YAML**, one file per resource kind where practical, aggregated by a
  `kustomization.yaml` under `deployment/<component>/` and overlaid per environment.
- **The Helm chart** lives in `helm/sardeenz/` and changes together with the base it mirrors.
- **Namespace:** default `sardeenz`. Kustomize sets it through the overlay's `namespace:` field;
  Helm uses the release namespace.
- **Naming:** every resource is prefixed `sardeenz-` (e.g. the `sardeenz-sif-runner` SCC, the
  `sardeenz-worker` ServiceAccount/Deployment, the `sardeenz-modules`/`sardeenz-weights` PVCs); the
  exception is the `sardeenz` Namespace object itself (see `prereq/`). Names are fixed in both
  formats because policies and URLs reference them.

## Layout

```
deployment/
├── install.sh              # installer: cluster checks + Helm install + rollout wait
├── helm/sardeenz/          # Helm chart (mirrors the bases below)
├── kustomization.yaml      # Kustomize: full stack composition
├── README.md               # this file
├── control-plane/          # API Deployment, Service, Lease RBAC, catalog mounts, policy
├── dashboard/              # React frontend + BFF Deployment and Service
├── prereq/                 # Namespace + evaluation-grade PostgreSQL + Valkey
├── proxy/                  # routing proxy Deployment and inference/admin Services
├── sif-runner/             # worker security posture + worker Deployment
├── librarian/              # SIF build/sign/convert Job + signing keys
└── monitoring/             # ServiceMonitors + PrometheusRule alerts for user-workload monitoring
```

Each Kustomize directory is independently deployable. The root Kustomization composes the full
stack; the Librarian's parameterized publishing Job remains a separately processed Template.

## Install with Kustomize

Unlike the installer and the chart, Kustomize generates nothing: you create the Secrets, write an
overlay for your namespace, apply it, and create the Routes.

The manifests provide single-replica PostgreSQL and Valkey instances for evaluation. They are
not an HA production database design.

### 1. Create the Secrets

Choose a namespace and create the required Secrets out of band:

```bash
SARDEENZ_NAMESPACE=school-of-sardeenz
oc new-project "$SARDEENZ_NAMESPACE" # omit if it already exists

set +x
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
API_TOKEN="$(openssl rand -hex 32)"
WORKER_TOKEN="$(openssl rand -hex 32)"
WEIGHTS_API_TOKEN="$(openssl rand -hex 32)"
INFERENCE_API_KEY="$(openssl rand -hex 32)"
ADMIN_PASSWORD="$(openssl rand -hex 24)"
JWT_SECRET="$(openssl rand -hex 32)"
REDIS_PASSWORD="$(openssl rand -hex 24)"

oc create secret generic sardeenz-postgres-credentials \
  --from-literal=POSTGRESQL_USER=sardeenz \
  --from-literal=POSTGRESQL_PASSWORD="$POSTGRES_PASSWORD" \
  --from-literal=POSTGRESQL_DATABASE=sardeenz \
  --from-literal=SARDEENZ_DATABASE_URL="postgresql://sardeenz:${POSTGRES_PASSWORD}@sardeenz-postgres:5432/sardeenz" \
  -n "$SARDEENZ_NAMESPACE"

oc create secret generic sardeenz-redis-credentials \
  --from-literal=REDIS_PASSWORD="$REDIS_PASSWORD" \
  --from-literal=SARDEENZ_REDIS_URL="redis://:${REDIS_PASSWORD}@sardeenz-redis:6379" \
  -n "$SARDEENZ_NAMESPACE"

oc create secret generic sardeenz-service-tokens \
  --from-literal=SARDEENZ_API_TOKEN="$API_TOKEN" \
  --from-literal=SARDEENZ_WORKER_TOKEN="$WORKER_TOKEN" \
  --from-literal=SARDEENZ_WEIGHTS_API_TOKEN="$WEIGHTS_API_TOKEN" \
  --from-literal=SARDEENZ_PROXY_INFERENCE_API_KEY="$INFERENCE_API_KEY" \
  -n "$SARDEENZ_NAMESPACE"

oc create secret generic sardeenz-dashboard-auth \
  --from-literal=AUTH_MODE=simple \
  --from-literal=ADMIN_USERNAME=admin \
  --from-literal=ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  --from-literal=JWT_SECRET="$JWT_SECRET" \
  -n "$SARDEENZ_NAMESPACE"

# Store the generated admin password securely before clearing these shell variables.
unset POSTGRES_PASSWORD API_TOKEN WORKER_TOKEN WEIGHTS_API_TOKEN INFERENCE_API_KEY ADMIN_PASSWORD JWT_SECRET REDIS_PASSWORD
```

`SARDEENZ_WEIGHTS_API_TOKEN` is **required**: the control plane refuses to start without it
(ADR-022/ADR-042 fail-closed) and the dashboard BFF refuses too outside `AUTH_MODE=none`. The BFF
is its only holder and proxied weights placement authorises with it; the shared `SARDEENZ_API_TOKEN`
keeps read-only access to the weights routes. Rotate it by updating the Secret and rolling the
control plane **and** the dashboard together.

`SARDEENZ_PROXY_INFERENCE_API_KEY` is optional: omit that `--from-literal` (and the generator
line) to leave the proxy's inference port keyless, as before. Both the proxy and the dashboard BFF
read this one Secret key (the BFF's env var is `SARDEENZ_INFERENCE_API_KEY`), so the playground
keeps working when the key is enabled. Rotate without downtime by listing two comma-separated keys,
rolling the proxy and dashboard, then removing the old one — see
[`proxy/README.md`](proxy/README.md#inference-api-key).

Real registry credentials remain in `sardeenz-librarian-registry`, created as described in
[`librarian/README.md`](librarian/README.md). The control plane also uses that Docker configuration
when importing from a private ORAS catalog repository.

### 2. Write an overlay

The checked-in bases default to namespace `sardeenz`. For another namespace, or to set a
StorageClass, pin images or change sizes, create a local, untracked overlay such as:

```yaml
# deployment/overlays/school-of-sardeenz/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

namespace: school-of-sardeenz

resources:
  - ../../prereq
  - ../../control-plane
  - ../../proxy
  - ../../dashboard
  - ../../sif-runner
  - ../../librarian
  - ../../monitoring # ServiceMonitors + PrometheusRule alerts; see "Monitoring and alerts" below

patches:
  # Required whenever the namespace is not `sardeenz`: the proxy and the dashboard verify the
  # control plane's TLS certificate against this host name, which contains the namespace.
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: sardeenz-proxy
      spec:
        template:
          spec:
            containers:
              - name: proxy
                env:
                  - name: SARDEENZ_CONTROL_PLANE_URL
                    value: https://sardeenz-control-plane.school-of-sardeenz.svc:3000
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: sardeenz-dashboard
      spec:
        template:
          spec:
            containers:
              - name: dashboard
                env:
                  - name: SARDEENZ_CONTROL_PLANE_URL
                    value: https://sardeenz-control-plane.school-of-sardeenz.svc:3000
  # The two shared volumes need a ReadWriteMany StorageClass.
  - target: { kind: PersistentVolumeClaim, name: 'sardeenz-(modules|weights)' }
    patch: |-
      - op: add
        path: /spec/storageClassName
        value: ocs-storagecluster-cephfs
```

Applying this overlay also creates the control-plane and proxy ServiceMonitors; the control
plane's scrape target is its admin listener (`SARDEENZ_CONTROL_PLANE_ADMIN_ADDR`, default
`0.0.0.0:3001`, which serves `/metrics` plus the `/healthz`/`/readyz` the kubelet probes use).
The `librarian/` base contributes only the ServiceAccount and its SCC-`use` Role/RoleBinding — its
publishing Job still runs out of band (see [`librarian/README.md`](librarian/README.md)).

### 3. Apply

```bash
oc apply -k deployment/overlays/school-of-sardeenz/
# Module write-protection ships active (Namespace resource in prereq/). Verify:
oc get namespace "$SARDEENZ_NAMESPACE" -o jsonpath='{.metadata.labels.sardeenz\.io/module-guard}{"\n"}'
# -> enforce

oc rollout status deployment/sardeenz-postgres -n "$SARDEENZ_NAMESPACE"
oc rollout status deployment/sardeenz-redis -n "$SARDEENZ_NAMESPACE"
oc rollout status deployment/sardeenz-control-plane -n "$SARDEENZ_NAMESPACE"
oc rollout status deployment/sardeenz-proxy -n "$SARDEENZ_NAMESPACE"
oc rollout status deployment/sardeenz-dashboard -n "$SARDEENZ_NAMESPACE"
oc rollout status deployment/sardeenz-worker -n "$SARDEENZ_NAMESPACE"
```

If applying over a namespace that already exists fails with a field-ownership conflict on the
Namespace's `metadata.labels`, apply the label directly
(`oc label namespace "$SARDEENZ_NAMESPACE" sardeenz.io/module-guard=enforce --overwrite`) rather
than retrying a whole kustomization with `--force-conflicts`, which can seize ownership of fields
your overlay patches. The next `oc apply -k` then records the namespace cleanly.

The worker requests one GPU and will remain Pending until a suitable node is available. Patch
image tags/digests, PVC StorageClasses, capacities, replicas, and resources in the local overlay
for the target cluster.

The worker also refuses to start until it has a SIF signing public key or verification is
explicitly disabled — see [Unsigned PoC runners](#unsigned-poc-runners) and
[`sif-runner/README.md`](sif-runner/README.md#sif-signing-public-key).

### 4. Expose the dashboard

Create the Routes and set the dashboard's public URL as described under
[External access](#external-access), then continue with
[Log in](../docs/usage/installation.md#log-in) and
[Deploy your first model](../docs/usage/installation.md#deploy-your-first-model) in the
installation guide.

## Monitoring and alerts

The `monitoring/` base ships the control-plane and proxy ServiceMonitors (scrape interval 15 s) and
`sardeenz-alerts`, a `PrometheusRule` with 26 alerts split into the `sardeenz.proxy` and
`sardeenz.control-plane` groups. OpenShift user-workload monitoring picks up the ServiceMonitors and
the namespace-local rules; no extra selector label is needed (the kustomization adds
`app.kubernetes.io/part-of: sardeenz`). Every rule links to one of the fixed anchors of the operator
runbook, [`docs/usage/operations.md`](../docs/usage/operations.md).

Leader-only gauges (`models_total`, `workers_total`, `device_memory_bytes`,
`instance_state_age_seconds`, `recovery_stalled`, `pool_bytes`) are written only inside the
leader-gated reconciliation tick, so a follower exports no series for them and a demoted leader
keeps its last value. Every rule reading one of them gates on
`sardeenz_control_plane_leader_is_leader`; counters need no gate (a follower's counters contribute
0 to `rate()`/`increase()`). The rebalancing gauges (`rebalance_breaker_open`,
`rebalance_pressured_devices`) are zeroed on followers every tick; the breaker rule still reads the
leader's series, and only while the effective mode is `automatic`.

| Alert                                            | Condition                                                          | Severity | Runbook anchor                             |
| ------------------------------------------------ | ------------------------------------------------------------------ | -------- | ------------------------------------------ |
| `SardeenzProxyScrapeFailing`                     | `up` is 0 (or absent) for a proxy pod                              | critical | `#admin-listener-and-metrics`              |
| `SardeenzProxyRedisDisconnected`                 | `sardeenz_proxy_redis_connected` is 0 for 2 m                      | critical | `#routing-map-health`                      |
| `SardeenzProxyRoutingMapStale`                   | routing-map sync age > 120 s                                       | warning  | `#routing-map-health`                      |
| `SardeenzProxyCircuitBreakerOpen`                | a runner endpoint's breaker open for 5 m                           | warning  | `#routing-map-health`                      |
| `SardeenzProxyWakesFailing`                      | wake triggers with `result="failed"` > 0.01/s                      | warning  | `#readiness`                               |
| `SardeenzProxyWakeHerdFastFail`                  | any parked herd fast-failed in 10 m                                | warning  | `#readiness`                               |
| `SardeenzProxyParkingSaturation`                 | parked / per-model limit > 0.8                                     | warning  | `#proxy-saturation-and-parking-rejections` |
| `SardeenzProxyParkingLimitRejections`            | > 5 `parking_limit_reached` 503s in 10 m                           | warning  | `#proxy-saturation-and-parking-rejections` |
| `SardeenzProxyParkingTimeouts`                   | > 5 `parking_timeout` 503s in 10 m                                 | warning  | `#proxy-saturation-and-parking-rejections` |
| `SardeenzProxyOverloaded`                        | `overloaded` 503s > 0.01/s                                         | warning  | `#proxy-saturation-and-parking-rejections` |
| `SardeenzProxyBodyBudgetExhausted`               | > 5 `body_budget` 503s in 10 m                                     | warning  | `#proxy-saturation-and-parking-rejections` |
| `SardeenzProxyNotReady`                          | > 5 `model_unavailable` 503s in 10 m                               | warning  | `#readiness`                               |
| `SardeenzProxyAllEndpointsUnhealthy`             | any `all_endpoints_unhealthy` 503 in 10 m                          | warning  | `#routing-map-health`                      |
| `SardeenzControlPlaneScrapeFailing`              | `up` is 0 (or absent) for a control-plane pod                      | critical | `#admin-listener-and-metrics`              |
| `SardeenzControlPlaneNoLeader`                   | every replica reports follower for 2 m                             | critical | `#leader-loss`                             |
| `SardeenzControlPlaneLeaseFailures`              | > 3 lease failures in 15 m                                         | warning  | `#leader-loss`                             |
| `SardeenzControlPlaneReconciliationStalled`      | a leader exists but no tick in 5 m                                 | critical | `#leader-loss`                             |
| `SardeenzControlPlaneReconciliationErrors`       | a reconciliation step errors on the leader                         | warning  | `#redis-loss-and-recovery`                 |
| `SardeenzControlPlaneRecoveryStalled`            | an unadopted ledger row is stalled                                 | warning  | `#stalled-recovery`                        |
| `SardeenzControlPlaneInstanceLedgerGuardRefused` | row guard or runner sweep refused to act                           | warning  | `#instance-ledger-guard`                   |
| `SardeenzControlPlaneWorkersOffline`             | a worker OFFLINE for 10 m                                          | warning  | `#readiness`                               |
| `SardeenzControlPlaneInstanceStateStuck`         | oldest PENDING/STARTING/DRAINING/STOPPING instance > 900 s         | warning  | `#stalled-recovery`                        |
| `SardeenzControlPlanePoolPressure`               | kvcached used/total > 0.9 (silent when no device reports a pool)   | warning  | `#memory-pool-pressure`                    |
| `SardeenzControlPlaneRebalanceBreakerOpen`       | rebalancing breaker open on the leader in `automatic` mode for 5 m | warning  | `#automatic-rebalancing`                   |
| `SardeenzControlPlaneRebalanceNoTarget`          | a pressure episode found no relocation target (30 m window)        | warning  | `#automatic-rebalancing`                   |
| `SardeenzControlPlaneWakeSlow`                   | p95 wake duration > 120 s                                          | warning  | `#readiness`                               |

`tests/deployment/verify-prometheus-rules.mjs` is the local and CI gate (the `monitoring` job of
`ci.yml` runs it, then `promtool check rules` on the extracted groups with a pinned,
checksum-verified `promtool`):

```bash
node tests/deployment/verify-prometheus-rules.mjs
# verified 26 alerts, 22 metrics
node tests/deployment/verify-prometheus-rules.cases.mjs
# Verified the rule gate rejects test-only metric literals (13/13 fixture cases).
```

`verify-prometheus-rules.cases.mjs` runs the gate against a throwaway copy of the two source trees
with fixture metric literals planted in test and production positions; it exists so the
test-source exclusion below cannot rot into "ignore everything" without failing.

### Add or change an alert

- **New metric first.** A gauge or counter must be declared where the component declares its other
  metrics (`proxy/src/health/metrics.rs` `describe_metrics()`, `control-plane/src/health/metrics.ts`)
  and emitted at a real site; the verify script resolves every name in an expression against a
  quoted literal in `proxy/src/**` or `control-plane/src/**` and fails on a name nothing defines.
  Test sources are not emission sites: `__tests__/`, `*.test.ts`/`*.spec.ts` files and Rust items
  behind `#[cfg(test)]` are excluded, so a literal that only exists in a test does not count.
  Only cluster-provided series are exempt (`up`, `kube_*`); extend that allowlist deliberately, never
  to paper over a missing metric.
- **Then the rule.** Add it to the right group, with `labels.severity`, `labels.component`,
  `annotations.summary`, `annotations.description` and a `runbook_url` pointing at one of the
  operator page's fixed anchors (an anchor that is not a heading there fails the gate). If the
  expression reads a leader-only gauge, gate it on `sardeenz_control_plane_leader_is_leader` — the
  script checks that too. Add the table row above and bump `expectedAlerts` in the script when the
  set size changes.

### Cluster-gated load test

This step needs a cluster and is recorded in the issue report, not reproduced in CI (no kustomize
step in CI):

```bash
oc apply -k deployment/monitoring/
oc get prometheusrule sardeenz-alerts -n "$SARDEENZ_NAMESPACE" -o name
# Observe -> Alerting -> Rules shows the two groups. Drive one rule to `pending`:
oc scale deployment/sardeenz-proxy -n "$SARDEENZ_NAMESPACE" --replicas=0
# SardeenzProxyScrapeFailing becomes `pending` once its `for: 5m` starts (target gone => absent).
```

## Platform image publishing and rollout

The checked-in bases run `:latest` for the four platform workloads (proxy, control-plane,
dashboard, worker); `worker-base` is a build input for the worker image, not a workload. A release
is therefore two moves: publish a tag, then pin it per environment and roll the pods out. How CI
builds and pushes the five platform images (secrets, robot, build order) is documented in
[`containers/README.md`](../containers/README.md#publishing-platform-images-from-github); this
section is the operator half.

### What CI publishes

- `.github/workflows/publish-images.yml` runs on every merge to `dev`, builds **only the impacted**
  images, and tags each with the merge commit's 7-char sha (`${SHA::7}` — the `git log --oneline`
  form, e.g. `sardeenz-proxy:5bb4090`). It never pushes `:latest`.
- `.github/workflows/publish-platform-images.yml` is manual and applies **one tag to all five**
  platform images (proxy, control-plane, dashboard, worker-base, worker) from the chosen ref; this
  is the only way `:latest` is produced. Build order and digest pairing are documented in
  [`containers/README.md`](../containers/README.md#publishing-platform-images-from-github); the
  path→image impact map is the header comment of `.github/workflows/publish-images.yml`.
- Consequence: pin in the overlay — never edit the base's `:latest`.

### Publish a release

```bash
# the recurring case: refresh the moving tag the bases follow
gh workflow run publish-platform-images.yml --ref dev -f tag=latest

# seed all five images at one git sha (e.g. a release commit) so one overlay pin covers the stack
gh workflow run publish-platform-images.yml --ref dev -f tag=<sha>
```

`-f tag=` is validated as an OCI tag; any tag you intend to pin works (`latest`, a 7-char sha, a
release tag such as `0.2.0`). `-f tag=<sha>` publishes **only** that sha tag: it does not move
`latest`, which matters for the worker-base prerequisite under "Prerequisites and failure modes".
Re-running replaces the tag; the digest may change when the rebuilt manifest differs (digests are
content-addressed). Since ADR-048 a re-publish of the same ref can also yield a new digest: the
service images re-apply `bookworm-security` in their `runtime` stage at build time
([ADR-048](../docs/architecture/adrs/adr-048-build-time-security-updates.md)), so the content is the
ref plus whatever the archive then carried. Pin and record the digest for a settled release — never
assume a ref→digest mapping is stable. Each run pushes to
`<tag>-staging` first and promotes the requested tag by digest only after the Trivy gate and the
cosign signature, so a failed run leaves the tag untouched and the staging tag behind for
inspection. With `imagePullPolicy: Always`, the next rollout picks up whatever the tag now points at
(see "Roll out").

### Pin a tag or digest

Pin in the environment overlay's `kustomization.yaml` with Kustomize's `images:` transformer. `name`
is the tag-less image name as written in the base; `newTag` and `digest` are mutually exclusive per
entry (`name` applies to every workload that uses that repository — the four platform repositories
are distinct, so give one entry each):

```yaml
# deployment/overlays/<env>/kustomization.yaml
images:
  - name: quay.io/rh-aiservices-bu/sardeenz-proxy
    newTag: '5bb4090' # a sha tag publish-images.yml already pushed
  - name: quay.io/rh-aiservices-bu/sardeenz-control-plane
    digest: sha256:<manifest-list-digest>
```

A `newTag` is convenient while following a sha; a `digest` is what makes a rollout reproducible
once the tag is settled (the tag/digest guidance is in
[`containers/README.md`](../containers/README.md#canonical-quay-repositories)). The images are
manifest lists (a `linux/amd64` image plus an attestation), so pin the **list/index** digest:

```bash
skopeo inspect --format '{{.Digest}}' docker://quay.io/rh-aiservices-bu/sardeenz-proxy:<tag>

# cluster tooling only: --filter-by-os makes a manifest list readable; .listDigest is the index
# digest the `digest:` field wants (.image is null)
oc image info quay.io/rh-aiservices-bu/sardeenz-proxy:<tag> \
  --filter-by-os=linux/amd64 -o json | jq -r .listDigest
```

`skopeo inspect` is the same form [`docs/usage/runner-catalog.md`](../docs/usage/runner-catalog.md)
uses for runner images; the Quay UI/API shows the same manifest digest. Without `--filter-by-os`,
`oc image info` errors on a manifest list.

Verify the signature before you pin the digest (ADR-030): every platform image is cosign-signed by
digest in CI before the requested tag moves — each push goes to `<tag>-staging`, Trivy gates it, the
digest is signed, and only then is the tag promoted by digest — so a tag published by the workflow
always points at a scanned, signed digest. Note the `<role>` in the repository name — the regexp's
identity is the same for both publish workflows:

```bash
cosign verify \
  --certificate-identity-regexp '^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  quay.io/rh-aiservices-bu/sardeenz-proxy@sha256:<manifest-list-digest>
```

One caveat: the bases set `imagePullPolicy: Always`, which needs registry reachability at pod start.
For an air-gapped cluster, pin a `digest` and set `imagePullPolicy: IfNotPresent` on that workload in
the same overlay (patch it, or add a second overlay layer).

### Roll out

Apply the overlay; a changed tag or digest changes the Pod template, so the rollout starts by
itself:

```bash
oc apply -k deployment/overlays/<env>/
```

A same-tag republish leaves `oc apply -k` a no-op, so restart the four platform Deployments
instead:

```bash
oc rollout restart deployment/sardeenz-proxy deployment/sardeenz-control-plane \
  deployment/sardeenz-dashboard deployment/sardeenz-worker -n "$SARDEENZ_NAMESPACE"
```

With `Always` the new pods re-resolve the tag; under the old `IfNotPresent` a restart alone could
bring back the node-cached image, which is why the policy changed. Then verify the rollout and the
image reference the pods were created from:

```bash
oc rollout status deployment/sardeenz-proxy -n "$SARDEENZ_NAMESPACE" --timeout=5m
oc rollout status deployment/sardeenz-control-plane -n "$SARDEENZ_NAMESPACE" --timeout=5m
oc rollout status deployment/sardeenz-dashboard -n "$SARDEENZ_NAMESPACE" --timeout=5m
oc rollout status deployment/sardeenz-worker -n "$SARDEENZ_NAMESPACE" --timeout=5m

oc get pod -l app.kubernetes.io/name=sardeenz-proxy -n "$SARDEENZ_NAMESPACE" \
  -o jsonpath='{range .items[*]}{range .status.containerStatuses[*]}{.image}{"\n"}{end}{end}'
```

For a digest pin, `.image` prints the `@sha256:` reference from the overlay and pod template.
`oc describe pod`'s `Image ID` is the runtime's local image ID (the image config digest), not the
registry manifest digest, so do not compare it with `skopeo inspect`; for a tag follow, the evidence
is that the pod is newly created after the restart and `Always` forced a registry re-resolve.

For a one-off patch there is an imperative alternative (`oc apply -k` overwrites it on the next
run, so the overlay remains the declarative path):

```bash
oc set image deployment/sardeenz-proxy proxy=quay.io/rh-aiservices-bu/sardeenz-proxy:<tag> \
  -n "$SARDEENZ_NAMESPACE"
```

Plan for disruption: `sardeenz-control-plane` runs **two replicas** with `RollingUpdate`
(`maxSurge: 1`, `maxUnavailable: 0`) and a PodDisruptionBudget (`minAvailable: 1`). Readiness is
"Redis + Postgres reachable", not "holds the leader Lease": a follower is Ready and answers the
leader-gated routes with `503 NOT_LEADER` before doing any work, which the proxy's wake trigger and
the dashboard BFF retry on a fresh connection (ADR-037). So a rollout surges a second pod, waits for
its readiness, and the Lease moves to it when the old pod exits (its SIGTERM handler releases it), or
within one lease duration after a hard kill — no operator intervention. A node drain evicts one pod
and costs that same leader handover, not a request loss. `sardeenz-worker` is still `strategy:
Recreate` (it holds an exclusive GPU). A worker rollout terminates **every runner
on that worker**; the 60 s `terminationGracePeriodSeconds` drains in-flight runners (the agent
SIGTERMs each runner, which drains vLLM). Restart the worker when model disruption is acceptable, or
stop models first through the control plane. The proxy runs **two replicas** with a
PodDisruptionBudget (`minAvailable: 1`) and soft topology spread across nodes, so a node drain
evicts one pod while the survivor keeps serving, and a rollout surges one pod (the default
RollingUpdate math is `maxSurge: 1`, `maxUnavailable: 0`), gates it on `/readyz`, then drains the
old one through a 5 s `preStop /drain` on the admin port (the image is distroless — no shell to
`sleep` in) and a 180 s grace period: in-flight SSE streams and parked requests shorter than the
derived ~165 s in-process shutdown deadline (`SARDEENZ_PARKING_TIMEOUT_SECS` +
`SARDEENZ_PROXY_SHUTDOWN_DRAIN_SECS`) complete, longer streams are cut with a `WARN` — a
readiness-gated handover with no planned outage, subject to the image pull succeeding. See
[`proxy/README.md`](proxy/README.md#high-availability-and-graceful-shutdown). The dashboard keeps
the default RollingUpdate with one replica: the replacement pod starts alongside the old one (the
default `maxSurge` rounds up to one pod), must pass its readiness probe, and only then is the old
pod removed — a readiness-gated handover with no planned outage, subject to the image pull
succeeding.

### Upgrade order: control plane before proxy

The supported mixed-version rollout order, the forward-only migration model behind it, and the
enum exception (protocol values are a coordinated release, not a rolling-upgrade-safe addition)
moved to the operator runbook:
[`docs/usage/operations.md`](../docs/usage/operations.md#upgrade-and-migration-order).

### Prerequisites and failure modes

**`worker-base:latest` must exist and be signed.** The per-merge worker job builds
`FROM worker-base:<sha7>` when the base was rebuilt in the same run, otherwise it resolves
`worker-base:latest` (`.github/workflows/publish-images.yml`, "Resolve worker-base digest") and then
verifies that digest's cosign signature against this repository's publish workflows on `dev`
("Verify worker-base signature"). A worker-only merge therefore fails at that step when `:latest`
has never been published, and it fails the same way when `:latest` carries no signature or a
foreign one — a moved tag cannot be laundered into a signed worker. A `latest` published before
#266 predates signing, so republish it before the first worker-only merge. Seed it once (and again
after any base change you want worker-only merges to pair with):

```bash
gh workflow run publish-platform-images.yml --ref dev -f tag=latest
```

`-f tag=<sha>` does **not** satisfy this — it writes the sha tag only. Check:

```bash
skopeo inspect --format '{{.Digest}}' \
  docker://quay.io/rh-aiservices-bu/sardeenz-worker-base:latest
```

**A tag or digest that does not exist.** Kustomize never contacts the registry, so `oc apply -k`
and the render succeed; at the cluster the Pod goes `ErrImagePull` → `ImagePullBackOff`. A plain
`oc rollout status` never returns on that rollout (`--timeout=0s`, the default, waits forever); with
the `--timeout=5m` from "Roll out" above it blocks until the timeout and then reports failure. There
is no fallback to another tag — fix the overlay and re-apply.

**A sha tag that was never published.** The per-merge workflow only builds impacted images, so the
merge a sha comes from may not have touched every component. Publish all five at that sha, then pin
it:

```bash
gh workflow run publish-platform-images.yml --ref dev -f tag=<sha>
```

**Air-gapped / unreachable registry.** With `imagePullPolicy: Always`, pod start needs registry
reachability — see the caveat under "Pin a tag or digest".

This covers the platform images. Runner images and SIFs are a different pipeline: the republish
runbook is "Republishing a runner and recording its shim source" in
[`docs/usage/runner-catalog.md`](../docs/usage/runner-catalog.md#republishing-a-runner-and-recording-its-shim-source)
and "Republishing the vLLM runner (shim provenance)" in
[`deployment/librarian/README.md`](librarian/README.md#republishing-the-vllm-runner-shim-provenance).
Deploy-only checks (real re-resolution, `ImagePullBackOff` timing, the image-reference check, worker
restart disruption) are proved by the first rollout after a republish; nothing in this section can
be exercised in the dev container.

## Unsigned PoC runners

The checked-in control-plane and worker bases verify SIF signatures. If the Librarian published
unsigned artifacts for the current PoC, disable verification explicitly on both consumers before
importing or running them:

```bash
oc set env deployment/sardeenz-control-plane SARDEENZ_VERIFY_SIF=false \
  -n "$SARDEENZ_NAMESPACE"
oc set env deployment/sardeenz-worker SARDEENZ_VERIFY_SIF=false \
  -n "$SARDEENZ_NAMESPACE"
```

Restore verification before using signed production artifacts.

## External access

Never expose the control plane, proxy admin Service, worker agent, or runner ports. On OpenShift,
create edge-terminated Routes for the dashboard and, when direct inference access is required, the
proxy's inference Service:

```bash
oc create route edge sardeenz-dashboard --service=sardeenz-dashboard --port=http \
  --insecure-policy=Redirect -n "$SARDEENZ_NAMESPACE"
oc create route edge sardeenz-proxy --service=sardeenz-proxy --port=inference \
  --insecure-policy=Redirect -n "$SARDEENZ_NAMESPACE"

DASHBOARD_URL="https://$(oc get route sardeenz-dashboard \
  -n "$SARDEENZ_NAMESPACE" -o jsonpath='{.spec.host}')"
oc set env deployment/sardeenz-dashboard SARDEENZ_PUBLIC_URL="$DASHBOARD_URL" \
  -n "$SARDEENZ_NAMESPACE"
```

The shipped NetworkPolicies allow Route traffic to the dashboard and (if created) the proxy
inference Service; the control plane, proxy admin Service, worker agent, and runner ports have
no router/external ingress rule — they are reachable only from the in-cluster sources listed in
[`docs/usage/deployment-security.md`](../docs/usage/deployment-security.md).

See [`docs/usage/deployment-security.md`](../docs/usage/deployment-security.md) before exposing the
stack outside a trusted evaluation environment.
