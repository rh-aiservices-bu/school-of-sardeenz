# OpenShift runner image publisher

This directory contains the reproducible build pipeline for runner artifacts. One parameterized
OpenShift Template creates an ordinary Kubernetes `Job` that coordinates two heavy cluster-side
operations:

```text
Git repository + branch/tag/commit
  -> OpenShift native Docker build -> tagged OCI image + immutable digest
  -> Apptainer conversion -> optional SIF signature -> tagged ORAS artifact
```

Nothing is built on the administrator's workstation. The OpenShift build service gets its own
CPU, memory, and ephemeral-storage budget for the Containerfile build. The Job then gets separate
node-local scratch for OCI-to-SIF conversion. A GPU is not required.

## Files

| File                              | Purpose                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| `job.yaml`                        | OpenShift Template containing the parameterized `batch/v1` publishing Job.                       |
| `params.example.env`              | Copyable per-build parameters, including the Git ref and both destination tags.                  |
| `serviceaccount.yaml`             | Librarian ServiceAccount, SCC grant, and permissions to create/observe one-off OpenShift Builds. |
| `registry-secret.example.yaml`    | Shape of the Docker-config Secret shared by the native build and Apptainer.                      |
| `signing-key-secret.example.yaml` | Optional private signing-key Secret shape.                                                       |
| `kustomization.yaml`              | Installs the long-lived ServiceAccount and RBAC only.                                            |
| `scripts/build-runner-sif.sh`     | Coordinates the OpenShift OCI build and SIF stage.                                               |
| `scripts/build-sif.sh`            | Converts, optionally verifies the source and signs/verifies the SIF, and pushes it.              |

## Parameters

The parameters normally changed for every build are:

| Parameter           | Example                                                      | Meaning                                                           |
| ------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| `PIPELINE_NAME`     | `vllm-021-rc1-20260908`                                      | Unique Job and OpenShift Build name.                              |
| `GIT_URI`           | `https://github.com/rh-aiservices-bu/school-of-sardeenz.git` | Source repository.                                                |
| `GIT_REF`           | `feature/new-vllm`                                           | Branch, tag, or commit SHA to build.                              |
| `CONTEXT_DIR`       | `.`                                                          | Repository-relative build context; `.` means the repository root. |
| `CONTAINERFILE`     | `containers/runners/vllm/0.21.0/Containerfile`               | Path relative to `CONTEXT_DIR`.                                   |
| `OCI_REPOSITORY`    | `quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm`       | OCI destination without a tag.                                    |
| `OCI_TAG`           | `0.21-rc1`                                                   | Explicit OCI image tag.                                           |
| `SIF_NAME`          | `vllm-0.21-rc1`                                              | SIF filename stem.                                                |
| `ORAS_REPOSITORY`   | `quay.io/rh-aiservices-bu/sardeenz-runners/vllm`             | SIF artifact destination without scheme/tag.                      |
| `ORAS_TAG`          | `0.21-rc1`                                                   | Explicit ORAS artifact tag.                                       |
| `SIGN_SIF`          | `false`                                                      | Sign and verify before pushing. Defaults to `false` for PoC use.  |
| `COSIGN_VERIFY`     | `false`                                                      | Verify the source OCI image's own signature before conversion ([ADR-040](../../docs/architecture/adrs/adr-040-librarian-source-image-verification.md)). |
| `COSIGN_IDENTITY_REGEXP` | `^https://github\.com/…/publish-(platform-)?images\.yml@refs/heads/dev$` | Keyless identity trusted for that signature; defaults to this repository's publish workflows on `dev`. |
| `COSIGN_OIDC_ISSUER` | `https://token.actions.githubusercontent.com`               | OIDC issuer of the keyless certificate.                           |
| `COSIGN_KEY`        | *(empty)*                                                    | Path to a cosign public key instead of the keyless identity, e.g. `/etc/sardeenz/signing/cosign.pub`. |
| `SIF_BUILDER_IMAGE` | `quay.io/rh-aiservices-bu/sardeenz-worker-base@sha256:...`   | Image containing Apptainer, FUSE helpers **and cosign** (worker-base). |

`CLI_IMAGE`, Secret names, and OCI/SIF resource budgets also have parameters. Inspect them with:

```bash
oc process --parameters -f deployment/librarian/job.yaml
```

## One-time setup

The commands below assume the namespace is `sardeenz` and you are logged in with `oc`.

### 1. Create the namespace and runtime prerequisites

```bash
oc new-project sardeenz                         # omit if it already exists
oc apply -f deployment/sif-runner/scc.yaml
oc apply -k deployment/librarian/
```

The librarian uses the same validated rootless Apptainer posture as Sardeenz workers: OpenShift
4.15+, `crun`, unprivileged user namespaces, seccomp `Unconfined`, and `/dev/fuse` supplied by the
CRI-O device annotation. It is not privileged and receives no added Linux capabilities.

`SIF_BUILDER_IMAGE` must already be available to the cluster. Use `worker-base`, built as described
in `containers/worker-base/README.md`, and prefer its digest-pinned reference. This is intentionally
the base rather than the deployable `sardeenz-worker` image: SIF conversion needs Apptainer and
FUSE, but not the TypeScript worker agent. The bootstrap image is small compared with the runner
images and changes infrequently.

### 2. Install the pipeline scripts

Create or update the ConfigMap whenever either script changes:

```bash
oc create configmap sardeenz-librarian-scripts \
  --from-file=build-sif.sh=scripts/build-sif.sh \
  --from-file=build-runner-sif.sh=scripts/build-runner-sif.sh \
  --dry-run=client -o yaml -n sardeenz | oc apply -f -
```

### 3. Create the registry Secret

The same Docker configuration is used by OpenShift to push the OCI image and by Apptainer to pull
that digest and push the SIF. The token therefore needs push access to both destination
repositories and pull access to the newly built OCI image.

For one registry account:

```bash
oc create secret docker-registry sardeenz-librarian-registry \
  --docker-server=quay.io \
  --docker-username='<robot account>' \
  --docker-password='<token>' \
  --docker-email='unused@example.com' \
  -n sardeenz
```

For multiple registries, create a `kubernetes.io/dockerconfigjson` Secret from a Docker config
containing every required registry:

```bash
oc create secret generic sardeenz-librarian-registry \
  --type=kubernetes.io/dockerconfigjson \
  --from-file=.dockerconfigjson=/path/to/config.json \
  -n sardeenz
```

The Job also lists this Secret under `imagePullSecrets`. This allows private CLI or
`SIF_BUILDER_IMAGE` pulls when their registry credentials are present in the same config.

### 4. Optional: configure SIF signing

Signing is disabled by default. For the current PoC, skip this step and keep `SIGN_SIF=false`.
The pipeline invokes `apptainer push --allow-unsigned`.

To enable signing later:

```bash
apptainer key newpair
apptainer key export --secret --armor <fingerprint> sardeenz-sif-signing.private.asc
apptainer key export --armor <fingerprint> sardeenz-sif-signing.pub

oc create secret generic sardeenz-sif-signing-key \
  --from-file=private.asc=sardeenz-sif-signing.private.asc \
  -n sardeenz
```

Add `--from-literal=passphrase='<passphrase>'` when the private key is encrypted. Distribute the
public key to the control plane and workers as described in `deployment/sif-runner/README.md`, then
run with `SIGN_SIF=true`.

Unsigned catalog imports require `SARDEENZ_VERIFY_SIF=false` on both the control plane and workers.
Use that only in a trusted PoC environment; an unsigned SIF bypasses the integrity check normally
applied before import and execution.

### 5. Optional: verify the source OCI image before conversion

`SIGN_SIF` signs the SIF the pipeline produces; it does not check the OCI image that SIF was built
from. `COSIGN_VERIFY=true` adds that check — `cosign verify` runs against the digest-pinned source
image **before** `apptainer build`, and any failure (unsigned, wrong identity, tampered, no
`cosign` in the builder image) aborts the Job with nothing converted, signed or published
([ADR-040](../../docs/architecture/adrs/adr-040-librarian-source-image-verification.md)).

The shipped defaults trust this repository's own keyless CI identity — the string ADR-030 decision 5
pins — so enabling it is one parameter:

```bash
-p COSIGN_VERIFY=true
-p COSIGN_IDENTITY_REGEXP='^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$' \
-p COSIGN_OIDC_ISSUER=https://token.actions.githubusercontent.com
```

What it does **not** cover: an image this Job built itself in its `build-oci` stage. Nothing inside
OpenShift carries a Sigstore identity, so such an image has no signature to verify and enabling the
flag would fail every run; that path is trusted transitively through the pinned Git ref and the
build's output digest. Leave `COSIGN_VERIFY=false` there (the default), and turn it on whenever the
source image came from a publisher you can name.

For a cluster that cannot reach Fulcio/Rekor, or that signs runner images with its own key, use the
key instead of the identity: add the public key to the signing Secret
(`--from-file=cosign.pub=cosign.pub` when creating it), then pass
`-p COSIGN_VERIFY=true -p COSIGN_KEY=/etc/sardeenz/signing/cosign.pub`. `COSIGN_KEY` and the two
identity parameters are mutually exclusive; a half-configured trust anchor is refused, never
silently skipped.

Registry credentials: `cosign` reads its own (`DOCKER_CONFIG`/`~/.docker/config.json`), not
`APPTAINER_AUTH_FILE`. The public Quay repositories need no credentials to verify; a private source
registry needs a Docker config in the publish-sif container.

## Run the pipeline

For a known runner/version, `scripts/publish-runner-sif.sh <runner> <version>` resolves the
Containerfile and Quay destinations, submits the Job for the current commit, follows it, and
prints the SIF digest and the `runners.yaml` entry (`--dry-run` renders the Job offline, `--help`
lists the options). The parameter-file path below remains the general form.

Use a unique `PIPELINE_NAME` for every attempt. This example builds the vLLM runner from a feature
branch, publishes an explicitly tagged OCI image, and publishes an unsigned pre-release SIF:

The shortest reproducible path is a parameter file:

```bash
cp deployment/librarian/params.example.env /tmp/vllm-021-rc1.env
# Edit the copy: use a unique PIPELINE_NAME and set the branch, destinations/tags,
# SIF name, and real SIF_BUILDER_IMAGE digest.

oc process -f deployment/librarian/job.yaml \
  --param-file=/tmp/vllm-021-rc1.env \
  | oc create -f - -n sardeenz
```

The equivalent fully expanded command is:

```bash
PIPELINE_NAME="vllm-021-rc1-$(date +%Y%m%d%H%M%S)"

oc process -f deployment/librarian/job.yaml \
  -p PIPELINE_NAME="$PIPELINE_NAME" \
  -p GIT_URI=https://github.com/rh-aiservices-bu/school-of-sardeenz.git \
  -p GIT_REF=feature/new-vllm \
  -p CONTEXT_DIR=. \
  -p CONTAINERFILE=containers/runners/vllm/0.21.0/Containerfile \
  -p OCI_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm \
  -p OCI_TAG=0.21-rc1 \
  -p SIF_NAME=vllm-0.21-rc1 \
  -p ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
  -p ORAS_TAG=0.21-rc1 \
  -p SIGN_SIF=false \
  -p SIF_BUILDER_IMAGE=quay.io/rh-aiservices-bu/sardeenz-worker-base@sha256:<digest> \
  | oc create -f - -n sardeenz
```

Follow the complete pipeline from the Job log:

```bash
oc logs -f "job/$PIPELINE_NAME" -c build-oci -n sardeenz
oc logs -f "job/$PIPELINE_NAME" -c publish-sif -n sardeenz
```

The first stage reports the exact source commit and digest-pinned OCI reference. The second stage
reports the pushed ORAS reference. OpenShift retains the native Build for diagnostics, while the
completed Job is automatically removed after seven days.

Useful failure diagnostics:

```bash
oc describe "job/$PIPELINE_NAME" -n sardeenz
oc get "build/$PIPELINE_NAME-oci" -o yaml -n sardeenz
oc logs "build/$PIPELINE_NAME-oci" -n sardeenz
```

After publishing, resolve the ORAS tag to its registry manifest digest and put the digest-pinned
reference in `runners.yaml`; the catalog intentionally rejects mutable-only references.

### Republishing the vLLM runner (shim provenance)

Revendoring the runner shim (`runners/vllm`) means republishing every vLLM runner image so their
`shimSource` — the commit the catalog advertises and the control plane records in the module sidecar
at import — matches the tree. Use new `rc2` tags: the catalog pins `rc1` digests, and a tag must stay
immutable once published.

| engine | CONTAINERFILE                                  | OCI_TAG    | ORAS_TAG   | SIF_NAME    |
| ------ | ---------------------------------------------- | ---------- | ---------- | ----------- |
| 0.21   | `containers/runners/vllm/0.21.0/Containerfile` | `0.21-rc2` | `0.21-rc2` | `vllm-0.21` |
| 0.24   | `containers/runners/vllm/0.24.0/Containerfile` | `0.24-rc2` | `0.24-rc2` | `vllm-0.24` |
| 0.26   | `containers/runners/vllm/0.26.0/Containerfile` | `0.26-rc2` | `0.26-rc2` | `vllm-0.26` |

`SIF_NAME` is the **catalog stem** (`vllm-0.21`), not the tag — `params.example.env` ships
`vllm-0.21-rc1`, which is not the catalog's `sifName`; do not copy it. One job per row, each with a
unique `PIPELINE_NAME`:

```bash
PIPELINE_NAME="vllm-021-rc2-$(date +%Y%m%d%H%M%S)"
oc process -f deployment/librarian/job.yaml \
  -p PIPELINE_NAME="$PIPELINE_NAME" \
  -p GIT_URI=https://github.com/rh-aiservices-bu/school-of-sardeenz.git \
  -p GIT_REF=<release sha> \
  -p CONTEXT_DIR=. \
  -p CONTAINERFILE=containers/runners/vllm/0.21.0/Containerfile \
  -p OCI_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm \
  -p OCI_TAG=0.21-rc2 \
  -p SIF_NAME=vllm-0.21 \
  -p ORAS_REPOSITORY=quay.io/rh-aiservices-bu/sardeenz-runners/vllm \
  -p ORAS_TAG=0.21-rc2 \
  -p SIGN_SIF=false \
  -p SIF_BUILDER_IMAGE=quay.io/rh-aiservices-bu/sardeenz-worker-base@sha256:<digest> \
  | oc create -f - -n sardeenz
```

Then read the provenance and digest out of the job:

```bash
oc logs job/<PIPELINE_NAME> -c publish-sif -n sardeenz | grep -E 'Source commit|Catalog source'
skopeo inspect --format '{{.Digest}}' docker://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.21-rc2
```

`Source commit` (written to `git-commit` by `scripts/build-runner-sif.sh`) is the new `shimSource`.
Bump `image:` **and** `shimSource:` together in `runners.yaml` on `main`, then re-import and verify —
the full runbook, including the staleness check script, is in
[docs/usage/runner-catalog.md](../../docs/usage/runner-catalog.md#republishing-a-runner-and-recording-its-shim-source).

## Resource tuning

The defaults give the native OCI build 2 CPU, 8/16 GiB memory, and 50/100 GiB requested/limited
ephemeral storage. SIF conversion gets 2 CPU, 8/16 GiB memory, and 60/100 GiB scratch. Override the
corresponding `OCI_BUILD_*` or `SIF_BUILD_*` parameters when a runner needs more.

OCI unpack is hardlink-heavy. SIF scratch must remain node-local `emptyDir`; do not point
`APPTAINER_TMPDIR` at RWX/NFS storage.
