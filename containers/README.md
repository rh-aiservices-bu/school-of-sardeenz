# containers/

Container image definitions for Sardeenz. The following image and artifact roles live here:

| Kind               | Directory                      | What it is                                                                                                           |
| ------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Service images** | `control-plane/`, `dashboard/` | The TypeScript services, deployed as normal K8s workloads.                                                           |
| **Worker image**   | `worker/`                      | Deployable worker: compiled TypeScript worker agent layered on `worker-base`, running in `apptainer` mode.           |
| **Worker base**    | `worker-base/`                 | Reusable Apptainer/FUSE/Node base for `worker/` and the librarian SIF conversion stage, with `cosign` for source-image verification; it has no worker-agent code. |
| **Runner images**  | `runners/<engine>/<version>/`  | Version-specific images that **become SIFs** (for example, `runners/vllm/0.21.0/`).                                  |

See [ADR-015](../docs/architecture/adrs/adr-015-sif-runtime-packaging.md) (SIF runtime delivery),
[ADR-016](../docs/architecture/adrs/adr-016-sif-worker-security-posture.md) (worker security
posture), and [ADR-017](../docs/architecture/adrs/adr-017-runner-image-pipeline.md) (build &
supply chain). Implementation plan: [`docs/project/phase4.md`](../docs/project/phase4.md).

## Canonical Quay repositories

Tags are omitted below. Platform releases should use a release tag; build inputs and deployment
overlays should prefer digest-pinned references once the image has been published.

| Role                   | Repository                                                  | Content                      |
| ---------------------- | ----------------------------------------------------------- | ---------------------------- |
| Routing proxy          | `quay.io/rh-aiservices-bu/sardeenz-proxy`                   | Deployable OCI image         |
| Control plane          | `quay.io/rh-aiservices-bu/sardeenz-control-plane`           | Deployable OCI image         |
| Dashboard and BFF      | `quay.io/rh-aiservices-bu/sardeenz-dashboard`               | Deployable OCI image         |
| Worker base            | `quay.io/rh-aiservices-bu/sardeenz-worker-base`             | Build/runtime base OCI image |
| Worker                 | `quay.io/rh-aiservices-bu/sardeenz-worker`                  | Deployable OCI image         |
| vLLM runner source     | `quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm`      | Intermediate OCI image       |
| MLServer runner source | `quay.io/rh-aiservices-bu/sardeenz-runner-images/mlserver`  | Intermediate OCI image       |
| vLLM runner SIFs       | `oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm`     | Versioned SIF/ORAS artifacts |
| MLServer runner SIFs   | `oras://quay.io/rh-aiservices-bu/sardeenz-runners/mlserver` | Versioned SIF/ORAS artifacts |

For future engines, use `sardeenz-runner-images/<engine>` for the intermediate OCI image and
`sardeenz-runners/<engine>` for the distributed SIF artifacts. These are nested Quay repository
names, not filesystem directories.

### Base-image pinning

Two layers, two rules — do not mix them:

- **Build inputs.** Every `FROM` in a `Dockerfile`/`Containerfile` this repository builds is pinned
  by **tag plus digest**: `FROM node:22-slim@sha256:<64 hex> AS base`. The human tag stays in front
  of the digest so a reader knows what is pinned. Stage aliases (`FROM base AS deps`), `ARG`-driven
  references (`FROM ${WORKER_BASE_IMAGE}`) and `scratch` are not pinnable and are exempt. Any other
  unpinned `FROM` fails `tests/container-images/verify-image-pins.mjs`
  (`make verify-image-pins`; CI runs it in the `quality` job).
- **Deployable references.** Tags and digests are pinned in the environment **overlay only** — see
  [Pin a tag or digest](../deployment/README.md#pin-a-tag-or-digest). The base manifests keep
  `:latest` on purpose (#247).

A moved tag is not by itself a base change that helps. `node:22-slim` tracks bookworm **main**, so a
security-only version in `bookworm-security` reaches the **base** only when a point release promotes
it into main — a base rebuild can be package-identical. It still leaves the **image** without
waiting for that point release, because the `runtime` stage applies `bookworm-security` at build
time (below). Before pinning a new digest, read the candidate
base's **package versions**: resolve the index to its `linux/amd64` child and read
`var/lib/dpkg/status` from the last layer that carries it (distroless has one file per package under
`/var/lib/dpkg/status.d/`), and compare index digests to index digests, never an index to a child
manifest. 2026-12-15: a moved `node:22-slim` tag carried Node 22.24.0 and not one package version
change, so nothing closed.

**The `runtime` stage applies the security archive at build time**
([ADR-048](../docs/architecture/adrs/adr-048-build-time-security-updates.md)). Both service images
run `apt-get update --error-on=any && apt-get upgrade` against the `bookworm-security` suite the
base already configures, as root and before their `USER`, so a fixable finding in that suite
leaves the image without waiting for a point release to promote it into main; the flag fails the
layer when any configured index cannot be fetched, instead of warning and upgrading on stale
lists. Both publish workflows pass `no-cache-filters: runtime` for these two roles, so every
publish rebuilds that stage past the GitHub Actions layer cache and re-runs the transaction — the
other stages stay cached, and a cached `runtime` layer would otherwise ship the old package set
build after build. The base digest still pins what the base contributed; the **published digest** —
signed and scanned — records the package set that actually shipped. Consequence to plan for: every
publish needs builder-side egress to `deb.debian.org`/`security.debian.org`, the same commit can
build a different package set later, and provenance is proved by the image's inventory artifact,
not by the tag or the base digest. `tests/container-images/verify-runtime-packaging.mjs` fails a
service Dockerfile whose `runtime` stage lost the refresh; it cannot prove the image contents —
the Trivy scan does.

Freshness is Dependabot's job: the existing `docker` entries cover every pinned directory
([`.github/dependabot.yml`](../.github/dependabot.yml); the fetcher recognises `Containerfile` too).
That registry and the catalog closure are executed by
`tests/container-images/verify-dependabot-coverage.mjs` (`make verify-dependabot-coverage`, a CI
`quality` step): a new version directory without an entry, a dangling entry, or a shipped
`runners.yaml` entry that maps to no registered build directory fails with the path named.
Two manual-bump exceptions have **no** Dependabot entry by decision —
`containers/runners/vllm/0.21.0/` (the catalog is retiring that image) and
`containers/runners/vllm/0.24.0/` (the runner entries track the catalog's current versions per the
#233 decision) — so their base digests move by hand on the next catalog change; and `node:22-slim`
is pinned identically in `containers/control-plane/Dockerfile` and
`containers/dashboard/Dockerfile`, so one bump must touch both files (Dependabot opens one PR per
directory).

### Publishing platform images from GitHub

The manually triggered `Publish platform images` workflow builds and pushes the five lightweight
platform images: proxy, control plane, dashboard, worker base, and worker. Runner engine images and
SIFs are deliberately excluded because they use the OpenShift librarian pipeline.

Configure these GitHub Actions repository secrets:

- `QUAY_ROBOT_SARDEENZ_USERNAME`: full Quay robot username, for example
  `rh-aiservices-bu+sardeenz-publisher`;
- `QUAY_ROBOT_SARDEENZ_TOKEN`: that robot account's token.

The robot needs write permission on the five platform repositories in the table above. From the
Actions UI, select **Publish platform images**, choose the Git ref under **Run workflow**, and enter
the common OCI tag. The equivalent GitHub CLI command is:

```bash
gh workflow run publish-platform-images.yml --ref dev -f tag=latest
```

The workflow publishes `linux/amd64` images. It builds the three services in parallel, publishes
`worker-base`, and then builds `worker` from the exact base digest produced by that run — after
verifying that digest's cosign signature.

Both workflows scan and sign every image (ADR-030, ADR-036). In the manual workflow every push
lands on a staging tag, `<tag>-staging`: Trivy scans that digest three times, and a **CRITICAL**
vulnerability that has a fix fails the run, while only CRITICAL/HIGH findings **that have an
upstream fix** are uploaded to GitHub code scanning; the full unfiltered scan of the same digest
is kept as a workflow artifact (30 days). Suppression stays `.trivyignore.yaml` only: every entry
must declare an `expired_at` date, which Trivy enforces and the packaging guard rejects an entry
without. Only if the scan passes is the
digest signed — keyless with cosign, so the signature records this workflow's OIDC identity and no
signing key is stored anywhere — and only then does the requested tag move onto that exact digest
with `docker buildx imagetools create` (a manifest copy, so the digest and the signature over it are
unchanged). **The requested tag therefore only moves after the scan gate and the signature**: a
rejected run leaves it pointing at the previous image and leaves `<tag>-staging` behind for
inspection. The per-merge workflow keeps its immutable 7-char sha tags — those are not a deployed
reference. The worker job verifies the cosign signature of the worker-base it builds from and aborts
on an unsigned or foreign base.

**A tag published by the workflow points at a scanned, signed digest.** Verify it before pinning it
into an overlay:

```bash
cosign verify \
  --certificate-identity-regexp '^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  quay.io/rh-aiservices-bu/sardeenz-proxy@sha256:<digest>
```

Renaming either publish workflow changes the identity string — that string _is_ the trust anchor.
Verification needs Fulcio/Rekor reachability; an air-gapped mirror verifies at import time.

Pinning one of these tags — or a digest — in an environment overlay, and rolling the four platform
Deployments out, is the operator half: see
[Platform image publishing and rollout](../deployment/README.md#platform-image-publishing-and-rollout)
in the deployment guide. Runner images and SIFs are published by the librarian pipeline instead
(republish runbook: [`docs/usage/runner-catalog.md`](../docs/usage/runner-catalog.md#republishing-a-runner-and-recording-its-shim-source)).

## How a runner runtime is produced

Runner runtimes are **not** baked into the worker image and **not** Lmod modules (the superseded
Highlander/EasyBuild plan, ADR-004). Each runtime is a `Containerfile` here → an OCI image → an
ORAS-distributed **SIF** that an administrator imports onto the shared module volume:

```text
Git ref + containers/runners/<engine>/<version>/Containerfile
        │  OpenShift native Docker build
        ▼
   tagged OCI image + immutable registry digest
        │  librarian Job: apptainer build + optional sign + ORAS push (node-local scratch)
        ▼
   tagged SIF artifact in OCI registry
        │  target admin: Runner Catalog → Import
        ▼
   <engine>-<version>.sif on shared RWX module PVC
        │  worker: apptainer exec --nv … (squashfuse, read-only; verify when enabled)
        ▼
   Runner process serving the engine-runner contract + the engine
```

## Distributing ready-made SIFs (ORAS + catalog)

Rather than have every operator build SIFs, **official** runners are pushed to an OCI registry as
**ORAS** artifacts (`apptainer push <engine>-<version>.sif
oras://quay.io/rh-aiservices-bu/sardeenz-runners/<engine>:<tag>`) and
listed in a [`runners.yaml`](../runners.yaml) catalog. Operators **Import** them from the dashboard;
the control plane streams the digest-checked SIF layer onto the module store with byte-level
progress, then verifies its signature. See
[`docs/usage/runner-catalog.md`](../docs/usage/runner-catalog.md). The librarian
build/sign flow below remains for building your own SIFs.

Maintainers can launch the complete Git-ref → OCI image → signed ORAS SIF operation from the
parameterized OpenShift librarian Job; all heavy work stays in the build cluster.

Key rules:

- **Conversion is a librarian/CI step, never a serving worker.** It needs node-local scratch
  (`APPTAINER_TMPDIR` on an `emptyDir`, not the network volume — a network-FS tmp fails the
  hardlink-heavy OCI unpack with `unpriv.link … too many links`) and several GB of RAM.
- **Sign at build, verify at exec for production.** SIFs on an RWX volume bypass cluster image
  admission; the signature + locked module PVC close that gap (ADR-017). The publisher supports an
  explicit unsigned PoC mode, which requires verification to be disabled at import and exec.
- **kvcached (and other patched runtimes) need a custom image** — base engine + the kvcached
  wheel + `ENABLE_KVCACHED`/`KVCACHED_AUTOPATCH`. This is required for a plain container too, so
  it's SIF-neutral; it just makes the runner image a first-class, versioned artifact.

## Runner image layout and naming

- SIF filename: `<engine>-<version>.sif` (e.g. `vllm-0.21.sif`). Versioned, never `-latest`.
- Runner image directory: `runners/<engine>/<version>/`, where `version` is the exact upstream
  engine version supplied by that image (for example, `vllm/0.21.0/`).
- Keep each version's `Containerfile`, dependency pins, and compatibility notes together. Shared
  runner-contract shim code remains in `runners/<engine>/` at the repository root.
- Pin external inputs (base image tag, kvcached commit) in each runner's `Containerfile` and
  `README.md`; re-run the kvcached co-tenancy gate on any bump. Every base image is additionally
  pinned by digest (see "Base-image pinning" above).

## Adding a runner type

1. Create `containers/runners/<engine>/<version>/Containerfile` (+ `README.md`) — base engine
   image, any patches (as installed wheels/packages, not from-source where avoidable), runtime
   enablement env, and the runner-contract shim entrypoint.
2. Build and publish the OCI image + SIF via the parameterized OpenShift librarian Job.
3. Add/adjust the runner shim under `runners/<engine>/` so the SIF serves the
   [engine runner contract](../packages/contracts/specs/engine-runner.yaml).

## Runtime prerequisites (worker side)

OpenShift/OKD 4.15+ (tested on 4.21), `crun` runtime, a shared RWX StorageClass, the custom
seccomp SCC bound to the worker SA, and the `io.kubernetes.cri-o.Devices: "/dev/fuse"` pod
annotation. Full detail: [ADR-016](../docs/architecture/adrs/adr-016-sif-worker-security-posture.md)
and the [Phase 4 spike](../docs/project/phase4-apptainer-spike.md).
