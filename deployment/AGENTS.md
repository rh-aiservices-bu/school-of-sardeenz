# Containers & Deployment — AGENTS.md

Covers `containers/` (image definitions) and `deployment/` (Kustomize manifests, the Helm chart
that mirrors them, and the installer).

**Read first:** [`containers/README.md`](../containers/README.md) (image kinds, how a runner image
becomes a SIF) and [`deployment/README.md`](README.md) (the three install paths, conventions, naming, cluster
prerequisites) and [`deployment/helm/sardeenz/README.md`](helm/sardeenz/README.md) (chart values).
**User-facing install guide:** [`docs/usage/installation.md`](../docs/usage/installation.md) — keep
it working when you change the installer, a chart default or a prerequisite. **Decisions:** [ADR-015](../docs/architecture/adrs/adr-015-sif-runtime-packaging.md)
SIF delivery, [ADR-016](../docs/architecture/adrs/adr-016-sif-worker-security-posture.md) worker
security, [ADR-017](../docs/architecture/adrs/adr-017-runner-image-pipeline.md) build/sign
pipeline, [ADR-018](../docs/architecture/adrs/adr-018-runner-catalog-oras-distribution.md) ORAS
catalog, [ADR-013](../docs/architecture/adrs/adr-013-secrets-management.md) secrets.
**Operator guides:** [`docs/usage/deployment-security.md`](../docs/usage/deployment-security.md),
[`docs/usage/runner-catalog.md`](../docs/usage/runner-catalog.md).

## Layout

| Path                                                 | What                                                                                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `containers/control-plane/`, `containers/dashboard/` | Service images (Dockerfile)                                                                                                               |
| `containers/worker/`                                 | Deployable worker: worker-base + compiled TypeScript worker agent                                                                         |
| `containers/worker-base/`                            | Reusable UBI + Apptainer + FUSE + Node base; no worker-agent code                                                                         |
| `containers/runners/<engine>/<version>/`             | Version-specific engine image converted to a SIF (`vllm`, `mlserver`)                                                                     |
| `deployment/control-plane/`                          | NetworkPolicy for the control plane                                                                                                       |
| `deployment/prereq/`                                 | Namespace + PoC PostgreSQL/Valkey (dated-tag + digest pins, manual bump in its README); namespace default-deny + redis/postgres allow NPs |
| `deployment/proxy/`, `deployment/dashboard/`         | Deployable application workloads, Services, and NetworkPolicies                                                                           |
| `deployment/sif-runner/`                             | Worker SCC, RBAC, PVCs, NetworkPolicy, Deployment, PVC write-protection                                                                   |
| `deployment/librarian/`                              | Parameterized OpenShift OCI + SIF + ORAS publishing Job                                                                                   |
| `deployment/monitoring/`                             | ServiceMonitors + PrometheusRule alerts for user-workload monitoring                                                                      |
| `deployment/helm/sardeenz/`                          | Helm chart mirroring the bases above (`ci/parity-values.yaml` = the gate's values)                                                        |
| `deployment/install.sh`                              | Installer: preflight checks + `helm upgrade --install` + rollout wait                                                                     |
| `scripts/build-sif.sh`                               | OCI image → optional signed SIF conversion/publish                                                                                        |
| `runners.yaml` (repo root)                           | Official runner catalog consumed by `SARDEENZ_RUNNER_CATALOG_URL`                                                                         |

## Rules

- **Kustomize bases are the source of truth; the Helm chart mirrors them (ADR-046).** Plain YAML,
  one resource per file, `sardeenz-` prefix, namespace set by the overlay. Every base change is
  mirrored in `deployment/helm/sardeenz/templates/` in the same PR, and `make verify-helm-chart`
  (needs `helm` + `kustomize`; the CI `helm` job) must pass — it compares the two renders resource
  for resource. Changed alerts: copy `monitoring/prometheusrule.yaml` over the chart's
  `files/prometheusrule.yaml`. Bump the chart `version` on every chart change.
- **Chart-only conveniences stay behind values** that `ci/parity-values.yaml` switches off
  (generated Secrets, Routes, keep-on-uninstall, the release-namespace guard selector). Add a new
  one the same way, with a scenario check in `tests/deployment/verify-helm-chart.mjs`.
- **The installer adds no resources.** `deployment/install.sh` only checks, calls Helm and waits;
  `tests/deployment/test-install.sh` (part of `make test-deployment`) covers its orchestration.
- **Security posture is a contract (ADR-016):** any change to the SCC, capabilities, seccomp,
  `/dev/fuse` annotation, or PVC write protection needs an ADR update and a note in
  `docs/usage/deployment-security.md` — in the base **and** the chart.
- **Runner images become SIFs:** a new `containers/runners/<engine>/<version>/` needs the shim
  package in `runners/<engine>/`, a `runners.yaml` entry (digest-pinned `image`, required
  `protocol`), a `docker` entry in `.github/dependabot.yml` for that directory (unless the version
  is a documented unregistered one like 0.21.0/0.24.0 — #233), and a gate in `tests/gates/` if it
  changes the launch path. `tests/container-images/verify-dependabot-coverage.mjs`
  (`make verify-dependabot-coverage`, a CI `quality` step) fails when the entry is missing or a
  shipped catalog entry has no registered build directory.
- **Production images are signed (ADR-017);** unsigned publishing is only for an explicitly
  verification-disabled PoC. Catalog entries remain digest-pinned even during a PoC.
- **NetworkPolicies allow-list ingress per flow against a namespace default-deny**
  (`deployment/prereq/networkpolicy.yaml` denies all ingress; component policies enumerate the
  allowed flows — flow table in `docs/usage/deployment-security.md`). Add an explicit rule per
  new flow; engine ports are allowed only from the proxy (`sif-runner/networkpolicy.yaml`);
  gRPC/metrics stay closed.
- Ports and env var names must match the code defaults (`control-plane/src/config.ts`,
  `runners/dev-worker/src/config.ts`, `proxy/src/config.rs`) — do not invent new ones here.
