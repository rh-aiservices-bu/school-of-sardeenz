# Sardeenz Helm chart

Installs the whole Sardeenz stack — routing proxy, control plane, admin dashboard, GPU worker and,
for evaluation, a bundled PostgreSQL and Valkey — into one namespace.

New to Sardeenz? Start with the [installation guide](../../../docs/usage/installation.md): it covers
prerequisites, the one-command installer, and deploying a first model. This page is the chart
reference.

## Requirements

| Requirement                         | Why                                                                                       |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| OpenShift / OKD **4.17+**           | The supported target. Plain Kubernetes 1.30+ is experimental (see below).                 |
| Helm **3.14+**                      | Chart `apiVersion: v2`.                                                                   |
| Cluster-admin for the first install | The chart creates a SecurityContextConstraints and two ValidatingAdmissionPolicies.       |
| A **ReadWriteMany** StorageClass    | Runner files and model weights are shared by every worker (CephFS/ODF, NFS, EFS).         |
| A node with an NVIDIA GPU           | The worker requests `nvidia.com/gpu` (NVIDIA GPU Operator). Without one it stays Pending. |
| User-workload monitoring (optional) | For dashboard charts and alerts; otherwise set `monitoring.enabled=false`.                |

## Install

```bash
helm upgrade --install sardeenz deployment/helm/sardeenz \
  --namespace sardeenz --create-namespace \
  --set storage.modules.storageClassName=<rwx-storage-class> \
  --set storage.weights.storageClassName=<rwx-storage-class> \
  --set-file sifVerification.publicKey=<runner-signing-key.pub>
```

Replace the last line with `--set sifVerification.enabled=false` to run **unsigned** runners on a
trusted evaluation cluster. One of the two is required: with verification on and no key, the worker
refuses to start.

Helm prints the next steps (dashboard URL, how to read the generated admin password).
[`deployment/install.sh`](../../install.sh) wraps this command with cluster checks, rollout
waiting and automatic `dashboard.publicUrl` detection.

Install **one release per namespace** and name it anything: resource names are fixed
(`sardeenz-*`) because the admission policies, NetworkPolicies and service URLs reference them.
The cluster-scoped objects (`sardeenz-sif-runner` SCC, the two admission policies) are also
fixed-name, so a second install on the same cluster must set `openshift.createScc=false` and
`moduleGuard.enabled=false` — and the first install's policies must then select both namespaces
(`moduleGuard.selector=label` plus the label on each namespace).

## What the chart adds over the Kustomize bases

The chart renders the same resources as `kustomize build deployment/`; a CI gate
([`tests/deployment/verify-helm-chart.mjs`](../../../tests/deployment/verify-helm-chart.mjs))
compares the two on every change. On top of that, by default it:

- **generates the Secrets** (service tokens, dashboard admin password, database and Valkey
  passwords, inference API key) and keeps them stable across upgrades;
- **creates the dashboard Route**;
- **derives namespace-dependent settings** — the control-plane URL the proxy and dashboard verify
  TLS against, RoleBinding subjects — from the release namespace;
- **generates the worker NetworkPolicy** from the same three values as the worker's port
  environment, so the two cannot drift;
- **activates PVC write protection for the release namespace by name**, with no label to remember.

## Values

The most used values. [`values.yaml`](values.yaml) documents every one.

### Images

| Value                      | Default                    | Purpose                                                                      |
| -------------------------- | -------------------------- | ---------------------------------------------------------------------------- |
| `image.registry`           | `quay.io/rh-aiservices-bu` | Registry and organisation of the four platform images.                       |
| `image.tag`                | `latest`                   | Tag for all four. Pin a release tag or 7-char commit sha.                    |
| `image.pullPolicy`         | `Always`                   | Use `IfNotPresent` only with a pinned digest.                                |
| `image.pullSecrets`        | `[]`                       | Existing pull Secrets, e.g. `[{name: my-secret}]`.                           |
| `<component>.image.tag`    | `''`                       | Per-component tag override (`controlPlane`, `proxy`, `dashboard`, `worker`). |
| `<component>.image.digest` | `''`                       | Pin by digest (`sha256:…`); wins over the tag.                               |

### Storage

| Value                                      | Default        | Purpose                                             |
| ------------------------------------------ | -------------- | --------------------------------------------------- |
| `storage.modules.storageClassName`         | `''`           | **ReadWriteMany** class for runner SIF files.       |
| `storage.modules.size`                     | `50Gi`         |                                                     |
| `storage.weights.storageClassName`         | `''`           | **ReadWriteMany** class for model weights.          |
| `storage.weights.size`                     | `100Gi`        | Size it for the models you plan to place.           |
| `storage.keepOnUninstall`                  | `true`         | Keep all PVCs (and their data) on `helm uninstall`. |
| `postgresql.storage.*`, `valkey.storage.*` | `10Gi` / `5Gi` | Volumes of the bundled data stores (ReadWriteOnce). |

### Workers and GPUs

| Value                 | Default                             | Purpose                                                       |
| --------------------- | ----------------------------------- | ------------------------------------------------------------- |
| `worker.replicas`     | `1`                                 | One worker pod per GPU block; scale up to add GPUs.           |
| `worker.resources`    | 16–32 Gi RAM, `nvidia.com/gpu: '1'` | `limits."nvidia.com/gpu"` is the GPU count of one worker.     |
| `worker.tolerations`  | `[]`                                | Add the toleration for tainted GPU nodes.                     |
| `worker.nodeSelector` | `{}`                                | Pin workers to GPU nodes.                                     |
| `worker.maxRunners`   | `32`                                | Models one worker can host at once (sizes the port envelope). |
| `worker.runnerTypes`  | `vllm,mlserver`                     | Runner families the worker may launch.                        |

### Security

| Value                             | Default  | Purpose                                                                                                    |
| --------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `sifVerification.enabled`         | `true`   | Verify runner signatures at import and at exec.                                                            |
| `sifVerification.publicKey`       | `''`     | Public key to verify against (`--set-file`). Empty = bring your own ConfigMap.                             |
| `secrets.create`                  | `true`   | Generate the Secrets. `false` = you create them first (see below).                                         |
| `secrets.inferenceApiKey.enabled` | `true`   | Require an API key on the inference port.                                                                  |
| `secrets.dashboard.authMode`      | `simple` | `simple` (one admin account) or `oauth` (OpenShift login).                                                 |
| `networkPolicy.enabled`           | `true`   | Namespace default-deny plus per-flow allow rules.                                                          |
| `moduleGuard.enabled`             | `true`   | Admission policies that make the runner and weights volumes read-only to everything but the control plane. |

### Access

| Value                      | Default | Purpose                                                       |
| -------------------------- | ------- | ------------------------------------------------------------- |
| `routes.dashboard.enabled` | `true`  | Edge-terminated Route for the dashboard.                      |
| `routes.inference.enabled` | `false` | Route for the inference API (OpenAI-compatible and OIP).      |
| `routes.*.host`            | `''`    | Custom hostname; empty = cluster-assigned.                    |
| `dashboard.publicUrl`      | `''`    | The dashboard's public `https://` origin. Required for OAuth. |

### Tuning

Each component takes an `env` map of plain environment variables — the tunables documented in
[`docs/usage/operations.md`](../../../docs/usage/operations.md) and the component configuration
files. Values must be strings:

```bash
--set-string controlPlane.env.SARDEENZ_REBALANCE_DEFAULT_MODE=advisory \
--set-string proxy.env.SARDEENZ_PARKING_TIMEOUT_SECS=300 --set proxy.terminationGracePeriodSeconds=360
```

Do not use `env` for a variable the chart already sets from another value or from a Secret
(`SARDEENZ_VERIFY_SIF`, `SARDEENZ_*_URL`, tokens, ports): the pod would carry the name twice.

## Secrets

With `secrets.create=true` (the default) the chart writes four Secrets. A value you leave empty is
generated once (64 hex characters) and read back from the cluster on every upgrade, so
`helm upgrade` never rotates it. To rotate, set the value explicitly and roll the pods that use it.

| Secret                          | Keys                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sardeenz-service-tokens`       | `SARDEENZ_API_TOKEN`, `SARDEENZ_WORKER_TOKEN`, `SARDEENZ_WEIGHTS_API_TOKEN`, optional `SARDEENZ_PROXY_INFERENCE_API_KEY`                               |
| `sardeenz-dashboard-auth`       | `AUTH_MODE`, `JWT_SECRET`, then `ADMIN_USERNAME` + `ADMIN_PASSWORD` (simple) or `OAUTH_CLIENT_ID` + `OAUTH_CLIENT_SECRET` + `OAUTH_ISSUER_URL` (oauth) |
| `sardeenz-postgres-credentials` | `SARDEENZ_DATABASE_URL`, and for the bundled database `POSTGRESQL_USER`, `POSTGRESQL_PASSWORD`, `POSTGRESQL_DATABASE`                                  |
| `sardeenz-redis-credentials`    | `SARDEENZ_REDIS_URL`, and for the bundled Valkey `REDIS_PASSWORD`                                                                                      |

If you set `secrets.redisPassword` or `secrets.postgresPassword` yourself, use letters and digits
only: the bundled Valkey image rejects other characters.

**GitOps (Argo CD, Flux with `helm template`) and external secret managers:** set
`secrets.create=false` and create the four Secrets above yourself, with those names and keys,
before the first sync. Rendering without cluster access cannot read back generated values, so it
would generate new ones on every render.

The generated Secrets carry `helm.sh/resource-policy: keep`: `helm uninstall` leaves them, because
a re-install against the kept database volume needs the same password.

## Production data stores

The bundled PostgreSQL and Valkey are single-replica, with no backups. For production use managed
or operator-run services:

```bash
--set postgresql.enabled=false \
--set secrets.externalDatabaseUrl='postgresql://user:pass@db.example.com:5432/sardeenz?sslmode=verify-full' \
--set valkey.enabled=false \
--set secrets.externalRedisUrl='rediss://:pass@cache.example.com:6379'
```

TLS options for both connection strings:
[Encrypting data-store connections](../../../docs/usage/deployment-security.md#encrypting-data-store-connections).

## OpenShift login (OAuth)

```bash
--set secrets.dashboard.authMode=oauth \
--set secrets.dashboard.oauth.clientId=sardeenz \
--set secrets.dashboard.oauth.clientSecret=<OAuthClient secret> \
--set secrets.dashboard.oauth.issuerUrl=https://oauth-openshift.apps.example.com/oauth \
--set dashboard.publicUrl=https://sardeenz.apps.example.com \
--set routes.dashboard.host=sardeenz.apps.example.com
```

Create the `OAuthClient` and grant users the `sardeenz-admin` / `sardeenz-admin-readonly` Roles as
described in [OpenShift OAuth RBAC](../../../docs/usage/openshift-rbac.md).

## Upgrade

```bash
helm upgrade sardeenz deployment/helm/sardeenz --namespace sardeenz --reuse-values --set image.tag=<new-tag>
```

`--reuse-values` keeps what you set at install; without it, pass your values again. A changed tag
rolls the pods; after republishing the **same** tag, restart them instead:

```bash
oc rollout restart deployment/sardeenz-control-plane deployment/sardeenz-proxy \
  deployment/sardeenz-dashboard deployment/sardeenz-worker -n sardeenz
```

A worker restart stops every model on that worker. The supported version order (control plane
before proxy) is in the
[operator runbook](../../../docs/usage/operations.md#upgrade-and-migration-order).

**Moving from a Kustomize install:** Helm refuses to adopt objects it did not create. Either
uninstall the Kustomize stack first (keep the PVCs and Secrets, then install with
`secrets.create=false`), or label and annotate the existing objects for adoption
(`app.kubernetes.io/managed-by=Helm`, `meta.helm.sh/release-name`, `meta.helm.sh/release-namespace`).

## Uninstall

```bash
helm uninstall sardeenz --namespace sardeenz
```

This removes the workloads and the cluster-scoped objects but **keeps** the volumes and Secrets.
For a full wipe:

```bash
oc delete pvc sardeenz-modules sardeenz-weights sardeenz-postgres sardeenz-redis -n sardeenz
oc delete secret sardeenz-service-tokens sardeenz-dashboard-auth \
  sardeenz-postgres-credentials sardeenz-redis-credentials -n sardeenz
```

## Plain Kubernetes (experimental)

`openshift.enabled=false` drops the SCC, the Routes and the service-ca annotations. This path is
**not tested**: the worker's Apptainer launch path is validated on CRI-O with the OpenShift SCC
only. You must provide what OpenShift otherwise supplies:

1. A `kubernetes.io/tls` Secret named `sardeenz-control-plane-serving-cert` (or
   `controlPlane.tls.secretName`) whose certificate names `sardeenz-control-plane.<namespace>.svc`
   — for example from cert-manager.
2. A ConfigMap `sardeenz-dashboard-service-ca` with the issuing CA under the key `service-ca.crt`.
3. An Ingress or Gateway for the `sardeenz-dashboard` Service (port 4000), and matching
   `networkPolicy.ingressNamespaceSelector` / `networkPolicy.monitoringNamespaceSelector` labels.
4. A Prometheus the dashboard can query: `dashboard.prometheus.url`, and
   `dashboard.prometheus.tenancy=false` unless it is a Thanos Querier tenancy endpoint. Set
   `monitoring.enabled=false` when the Prometheus Operator CRDs are absent.
5. A container runtime that lets an unprivileged pod open `/dev/fuse` and run with an unconfined
   seccomp profile.

## Changing the chart

The Kustomize bases in `deployment/` remain the reviewed source of truth
([ADR-046](../../../docs/architecture/adrs/adr-046-helm-chart-alongside-kustomize.md)). Change the
base first, mirror it in the template, then run the gate:

```bash
make verify-helm-chart   # needs helm and kustomize on PATH
```

Bump `version` in `Chart.yaml` on every chart change, and copy
`deployment/monitoring/prometheusrule.yaml` over `files/prometheusrule.yaml` when the alerts change.
