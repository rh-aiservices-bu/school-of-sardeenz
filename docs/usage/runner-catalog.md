# Runner catalog

The runner catalog lets operators browse a curated list of engine runners and **import** them
(pull their SIF onto the shared module store) from the dashboard — no need to build SIFs yourself.

After importing MLServer, follow [Deploying models with MLServer](mlserver-models.md) for supported
formats, model directory layout, and `model-settings.json` examples.

## Import a runner

1. Open **Runner Catalog** in the dashboard. Each card is one runner version; **Refresh** re-reads
   the catalog.
2. Select **Import** on the runner you want. The card shows download progress, then `IMPORTED`.
3. Deploy a model with it: on **Models → Deploy Model**, choose the matching **Runner Type** and
   pick the imported runner as **Runtime Module**.

An **update available** marker means the catalog now offers a newer build of a runner you
imported; **Re-import** installs it. **Uninstall** removes a runner no running model uses.

Imports verify the runner's signature against the public key the installation was given. If an
import fails on verification, see [Unsigned SIFs](#unsigned-sifs-experimentation-only). A catalog
hosted in a private registry needs a pull credential — the `sardeenz-librarian-registry` Secret
described in [`deployment/control-plane/`](../../deployment/control-plane/README.md#what-the-import-path-needs).

The rest of this page is reference: how the catalog and imports behave in detail, the
configuration variables, publishing your own runners and writing your own catalog.

## How it works

- **Official runners** are built + signed, then pushed to an OCI registry as **ORAS** artifacts
  (`apptainer push my.sif oras://quay.io/rh-aiservices-bu/sardeenz-runners/<engine>:<tag>`).
- A **catalog** file (`runners.yaml`) lists the available runners (title, description, engine,
  version, ORAS image, `sifName`, tags, `protocol`, `entrypoint`, …). `protocol` (required:
  `openai` | `oip`) names the proxy protocol family the runner's models are invoked under —
  `openai` for OpenAI-compatible engines (vLLM), `oip` for KServe V2 Open Inference Protocol
  engines (MLServer). `entrypoint` (optional argv) is the verbatim command the worker execs inside
  the SIF to launch the runner's management shim, falling back to the worker's
  `SARDEENZ_RUNNER_ENTRYPOINT` when absent. See [ADR-021](../architecture/adrs/adr-021-protocol-family-path-prefixes.md).
  The worker rejects start requests whose `entrypoint` argv fails its allowlist (issue #238),
  derived from the worker's configured `SARDEENZ_RUNNER_ENTRYPOINT`:
  the argv is accepted when it equals the configured vector verbatim, or — only when that
  vector has the canonical 3-element `<exec> -m <module>` shape — when it is a
  `<exec> -m <m>` invocation with the same exec0 and `m` one of the known shim modules
  (`sardeenz_vllm_runner`, `sardeenz_mlserver_runner`, plus the configured module); anything
  else gets `400`. Consequences: a non-`-m` configured override disables the `-m` family
  entirely (only the override vector itself is accepted — an operator running both vLLM and
  MLServer entries must keep a `-m` vector such as the shipped default); a brand-new shim
  module beyond the known two needs a worker release to join `KNOWN_SHIM_MODULES` — configuring
  `SARDEENZ_RUNNER_ENTRYPOINT` with the canonical `-m` shape admits the two known shims plus the
  configured module; a non-`-m` override admits only the override vector itself, so
  entrypoint-less catalog entries inherit it; and the shipped vLLM catalog entries carry no
  `entrypoint`, so they inherit the configured default — swapping that default to a non-vLLM shim
  breaks them.
  To run a custom or newly-cataloged shim, set `SARDEENZ_RUNNER_ENTRYPOINT` on the worker so the
  module joins the allowlist (no worker release needed, subject to the `KNOWN_SHIM_MODULES`
  caveat above).
  The default catalog is the official
  [`school-of-sardeenz/runners.yaml`](https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml);
  point `SARDEENZ_RUNNER_CATALOG_URL` at your own to customize. The repo-root
  [`runners.yaml`](../../runners.yaml) is the dev source and the schema reference. The **worker**
  reads the same variable with the same default and the same `https`-only gate as the control
  plane, loads it once at startup (restart the worker after changing it), and logs a warning for
  every advertised runner type it cannot resolve.
  The worker's fetch follows no redirects and refuses a response over 1 MiB, so point it at the
  catalog's final URL (the official raw URL does not redirect). The control plane's fetch enforces
  the same 1 MiB cap (it still follows redirects), surfacing an over-cap response as the
  `CATALOG_FETCH_FAILED` 502.
- The **control plane** loads the catalog, cross-references the module store, and serves a merged
  view (which entries are imported, whether an update is available, and any module-store SIFs not
  in the catalog). Manual **Refresh** bypasses HTTP and intermediary caches so a mutable catalog URL
  is re-read from its origin. The dashboard shows when that fetch completed and also refreshes live
  via the event stream during imports. The snapshot and any in-flight import state are held in Redis
  (`{prefix}:catalog:*`), so every control-plane replica serves the same view and a **Refresh** on
  one replica is visible from all. While an import runs its marker is refreshed on every progress
  event and by a best-effort heartbeat while the importing replica still leads, so a slow layer pull
  or the signature-verification step never lets it lapse mid-import; an interrupted import stops
  showing as in progress after five minutes. Imports are owned by the **leader** process: a
  duplicate **Import** on the same replica reports the running import's progress instead of starting
  a second one — including a request for a different catalog id that a refresh mapped to the same
  SIF file, which reports `IMPORTING` at the live percentage and starts nothing — and the guard
  holds until the import's final status write completes. An **Uninstall** issued while that import
  is running answers `409 MODULE_IN_USE` ("import is in progress"), and an **Import** issued while
  the module is being removed answers the same ("an uninstall is in progress"), so a publish and a
  removal never interleave on one path; retry once the operation finishes. Each import's status
  marker is keyed by the **destination SIF file**, not by catalog id, and the page binds it to the
  entry that currently owns that file — so a catalog refresh that reassigns an id cannot show one
  entry another's percentage, and a removal clears only its own file's marker. A replica that has
  stopped leading answers `503 NOT_LEADER` to **Import** and **Uninstall** rather than launching,
  deleting or writing catalog state, and it re-checks leadership immediately before every file
  change and status write that follows an await — including once the module directory is prepared
  and again immediately before the pull starts, so an import that was admitted while leading does
  not begin its download after a demotion — and before the completion/removal event — so a
  replica demoted mid-operation stops instead of deleting files, clearing a status or announcing a
  result it can no longer vouch for (a demotion inside the final check can still complete a file
  rename). The shared status key is display data only, so a replica that stops being the leader
  stops refreshing it: a handoff mid-import can leave a stale percentage on the page until it
  expires. A stored snapshot recorded from a different `SARDEENZ_RUNNER_CATALOG_URL` is discarded on
  the next load and refetched from the configured source, even though the snapshot itself has no
  expiry — and a snapshot fetched over plaintext `http://` while `SARDEENZ_ALLOW_INSECURE_CATALOG`
  was set is rejected on every load and refresh once that opt-out is turned off.
- **Import** resolves the digest-pinned OCI manifest, streams its single SIF layer directly onto
  the module store with byte-level progress, verifies the layer digest and SIF signature, and
  publishes it atomically. The imported image digest — and, when the catalog entry declares a
  `shimSource`, the git commit of the runner-shim tree the image was built from — is recorded in a
  `<sifName>.sif.metadata.json` sidecar (`schemaVersion: 2`). The dashboard marks an update
  available when the catalog advertises a different digest for the same engine version, **or** when
  it advertises a `shimSource` that the imported module did not record (legacy `schemaVersion: 1`
  sidecar, or a module imported before the catalog declared a source) or recorded differently;
  **Re-import** installs it and records the new provenance. Such a module is flagged once, until
  re-imported. A catalog without `shimSource` (e.g. mlserver) keeps digest-only semantics. Legacy
  SIFs without sidecar metadata are conservatively marked as having an update until re-imported
  once. **Uninstall** deletes both files (blocked with `409` while a runner started from the SIF is
  running, or while an import for that entry is in progress).
  The [librarian build pipeline](../../deployment/librarian/) remains for building your own SIFs.

## Configuration

| Var                               | Purpose                                                                                                                                                                                                          | Default                               |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `SARDEENZ_RUNNER_CATALOG_URL`     | Catalog source — http(s) URL, local path, or `file://` (control plane and worker)                                                                                                                                | official `school-of-sardeenz` raw URL |
| `SARDEENZ_ALLOW_INSECURE_CATALOG` | Allow an `http://` (plaintext) catalog source (control plane and worker). Off by default — a plaintext catalog can be rewritten in transit. Prefer `https://` or a local path/`file://` instead of enabling this | `false`                               |
| `SARDEENZ_MODULES_DIR`            | Shared module store path                                                                                                                                                                                         | `/modules`                            |
| `SARDEENZ_SIF_IMPORTER`           | `oras` (real OCI SIF stream + verification) or `stub` (explicit dev/test placeholder that cannot execute)                                                                                                        | `oras`                                |
| `SARDEENZ_VERIFY_SIF`             | `apptainer verify` SIFs — at catalog import (control plane) and at exec (worker). Set `false` for unsigned experimentation only (see below)                                                                      | `true`                                |
| `APPTAINER_AUTH_FILE`             | Docker-format registry credential file used by OCI imports; credentials are sent only after an HTTPS registry authentication challenge                                                                           | unset (public registries only)        |

Air-gapped clusters: mount `runners.yaml` from a ConfigMap at `/etc/sardeenz/catalog/`
(`catalog: runners.yaml` → `runners.yaml`, `readOnly: true`) and set
`SARDEENZ_RUNNER_CATALOG_URL=file:///etc/sardeenz/catalog/runners.yaml` (a plain path works too).
Do **not** put it on the weights volume: since #372 that claim is platform-written only and the
`sardeenz-weights` admission guard denies any Pod except the control plane a read-write mount
([ADR-042](../architecture/adrs/adr-042-weights-placement.md)). A worker that cannot reach its
catalog still starts, but advertises `kvCacheElasticSharing: false` for every runner type and logs
one `[dev-worker] … catalog …` warning per unresolved type — which means Phase 5 co-location never
engages for that worker.

ORAS image references (`image: oras://...`) in the catalog must be digest-pinned
(`oras://<registry>/<repo>:<tag>@sha256:<digest>`). A mutable tag can be repointed after a catalog
entry was reviewed, silently changing what gets pulled onto the module store; entries without a
digest are skipped (logged) rather than imported. `scripts/build-sif.sh` enforces the same
digest-pinning requirement on its `--image` input.

Deployment requirements (RW module mount, `sardeenz-control-plane` SA, apptainer in the image,
signing public key) are in [`deployment/control-plane/`](../../deployment/control-plane/).

## Publishing an official runner (maintainers)

1. Build + sign the runner SIF (see [`containers/runners/vllm/0.21.0`](../../containers/runners/vllm/0.21.0) and the
   [librarian pipeline](../../deployment/librarian/), or `apptainer build` + `apptainer sign`).
2. Push it via ORAS: `apptainer push <engine>-<version>.sif oras://quay.io/rh-aiservices-bu/sardeenz-runners/<engine>:<tag>`.
3. Add an entry to the catalog `runners.yaml` (schema in the repo-root sample). `sifName` by
   convention follows the `<engine>-<version>` shape and must match `^[A-Za-z0-9_.-]+$` (it becomes
   the `runtimeModule` a worker execs).
4. Sign SIFs with the key whose **public** half is distributed to workers and the control plane, so
   `apptainer verify` trusts them at import and exec.
5. Register `containers/runners/<engine>/<version>` in `.github/dependabot.yml` so its base images
   keep getting update PRs: a `docker` entry with
   `directory: /containers/runners/<engine>/<version>` (the fetcher recognises `Containerfile`).
   Skip this only for a version deliberately left unregistered like `vllm` 0.21.0/0.24.0 (the #233
   decision) — `make verify-dependabot-coverage`, run as a step of the CI `quality` job, fails with
   the directory named otherwise.

## Republishing a runner and recording its shim source

Use this when a runner **shim** (`runners/vllm` or `runners/mlserver`) changes and the published
runner images predate that change. `shimSource` in the catalog records the commit an image was
built from; the control plane writes it into the module sidecar at import and flags an imported
module whose provenance is missing or behind (#287).

The shortest path is one command, from the repository root:

```bash
scripts/publish-runner-sif.sh vllm 0.26          # submit, follow, print digest + catalog entry
scripts/publish-runner-sif.sh vllm 0.26 --dry-run
```

It builds the current commit (it must be pushed), derives the tag (`<version>-ci-<sha7>`),
resolves the digest-pinned `worker-base:latest`, submits the librarian Job, and ends with the
`image`/`shimSource` pair. `vllm 0.21|0.24|0.26` and `mlserver 1.7.1` are supported; `--help`
lists `--ref`, `--tag`, `--sign`, `--builder-image`, `--namespace` and `--no-follow`. The steps
below are the reference for what the Job does and for the catalog/manual path.

1. **Precondition: the shim change is merged**, and `GIT_REF` is the release commit (a sha, never a
   moving branch, for a release build). Then check the catalog against the tree:

   ```bash
   cd control-plane && node --import tsx scripts/check-catalog-shim-source.mts
   cd control-plane && node --import tsx scripts/check-catalog-shim-source.mts --strict
   ```

   One row per catalog entry (`id`, catalog source, current source, verdict) plus a
   `checked=… current=… stale=… unset=… unverified=… invalid=…` summary; `--strict` exits `1` when
   any entry is `stale`, `invalid` or `unverified`. Record the output in the release notes. The
   script is deliberately **not** wired into `make lint` or CI: published catalog digests lag `dev`
   by design (see #247). Its `--shim-path` defaults to `runners/vllm`; run it a second time with
   `--shim-path runners/mlserver` to check the MLServer entry (the flag takes one path per
   invocation).

2. **Publish one job per engine version with new `rc2` tags.** Never re-push an `rc1` tag — the
   catalog pins its digest, so a tag must be immutable after publication — and give each job a unique
   `PIPELINE_NAME`:

   | engine | CONTAINERFILE                                     | OCI_TAG     | ORAS_TAG    | SIF_NAME         |
   | ------ | ------------------------------------------------- | ----------- | ----------- | ---------------- |
   | 0.21   | `containers/runners/vllm/0.21.0/Containerfile`    | `0.21-rc2`  | `0.21-rc2`  | `vllm-0.21`      |
   | 0.24   | `containers/runners/vllm/0.24.0/Containerfile`    | `0.24-rc2`  | `0.24-rc2`  | `vllm-0.24`      |
   | 0.26   | `containers/runners/vllm/0.26.0/Containerfile`    | `0.26-rc2`  | `0.26-rc2`  | `vllm-0.26`      |
   | 1.7.1  | `containers/runners/mlserver/1.7.1/Containerfile` | `1.7.1-rc5` | `1.7.1-rc5` | `mlserver-1.7.1` |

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

   `SIGN_SIF=false` is the default; `true` needs a provisioned `SIGNING_SECRET` and a matching
   `SARDEENZ_VERIFY_SIF=true` on the control plane and the workers. Full parameter list and
   diagnostics: [`deployment/librarian/README.md`](../../deployment/librarian/README.md). A
   republish that adds a new `containers/runners/<engine>/<version>/` directory also needs its
   `.github/dependabot.yml` entry, as in step 5 of the publishing runbook above —
   `make verify-dependabot-coverage` fails otherwise.

3. **Read back provenance and digest.**

   ```bash
   oc logs job/<PIPELINE_NAME> -c publish-sif -n sardeenz | grep -E 'Source commit|Catalog source'
   skopeo inspect --format '{{.Digest}}' docker://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.21-rc2
   ```

   The `Source commit` value is the new `shimSource`; the manifest digest is the `@sha256:<digest>`
   the catalog needs (`catalog-service.ts` rejects an `image:` without one).

4. **Bump `image:` and `shimSource:` together** in `runners.yaml` on `main` (the official catalog URL
   is `https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml`),
   through a `chore/` branch and a PR. A rebuild changes the manifest digest, so both fields always
   move together.

5. **Re-import and verify.** Dashboard **Refresh**, then **Re-import** each vLLM card: the update
   labels clear, `Shim source:` shows the new commit, `GET /api/v1/catalog` returns
   `updateAvailable: false` with no `updateReason`, and
   `importedShimSource === catalogShimSource`. The sidecar
   (`cat $SARDEENZ_MODULES_DIR/vllm-0.26.sif.metadata.json`) shows `schemaVersion: 2` plus the
   `shimSource`.

6. **Symptom check.** Deploy two co-located vLLM models: every `/memory-report` device row carries
   `"attribution": "device"` and the dashboard shows deduped bars plus an "Other" residual. A stale
   shim reports device-wide consumption as if each runner owned it.

Related: platform runner image tags (#247). Platform **images** are Trivy-scanned and cosign-signed
by digest in CI ([ADR-030](../architecture/adrs/adr-030-platform-image-signing-and-scanning.md));
runner **SIFs** are signed with the apptainer keypair (ADR-017), not with cosign.

## Unsigned SIFs (experimentation only)

Signing/verification is defense-in-depth for a shared cluster, not a prerequisite for getting
runners working. During early experimentation — no CI, no librarian, no signing key yet — you can
skip it entirely and turn it back on later (it is a runtime toggle; nothing built now is wasted).

1. Use the parameterized librarian pipeline with `SIGN_SIF=false`, or build and push manually
   without `apptainer sign`:

   ```bash
   export APPTAINER_TMPDIR=/scratch APPTAINER_CACHEDIR=/scratch/cache
   apptainer build vllm-0.21.sif docker://quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm:0.21
   apptainer push --allow-unsigned vllm-0.21.sif \
     oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.21
   ```

2. Set `SARDEENZ_VERIFY_SIF=false` on **both** the control plane (skips verify after the OCI download)
   and the workers (skips verify before exec). Locally that is one line in `.env`, which drives both;
   on a cluster set the env var on the control-plane and worker Deployments.

Anyone with registry/store write access can then build and publish — no keys, no coordination.

> **Security trade-off.** Access control answers _who may write_; the signature answers _is this SIF
> byte-for-byte what was built_. With verification off, anything that gains write access (leaked
> credentials, a bad job, a half-written file) can run code on your GPUs unquestioned. SIFs on an RWX
> volume / ORAS artifacts also bypass the cluster's normal image-admission checks. Keep an unsigned
> instance inside a trusted sandbox, and re-enable `SARDEENZ_VERIFY_SIF` with a **shared signing key**
> (private half in CI/librarian, public half distributed to workers + the control plane — see
> [`deployment/librarian/`](../../deployment/librarian/)) before exposing or sharing the deployment.

### Example: an MLServer (OIP) entry

This catalog entry installs the runtime. Preparing model artifacts and selecting the correct file
are covered in the [MLServer model deployment guide](mlserver-models.md).

```yaml
- id: mlserver-1.7
  title: MLServer 1.7 (KServe V2)
  description: Seldon MLServer 1.7 — KServe V2 Open Inference Protocol, sklearn/HF/ONNX-backed.
  engine: MLServer
  runnerType: mlserver
  version: '1.7'
  image: oras://quay.io/rh-aiservices-bu/sardeenz-runners/mlserver:1.7@sha256:<digest>
  sifName: mlserver-1.7
  protocol: oip
  entrypoint: [python3, -m, sardeenz_mlserver_runner]
  supportedModelTypes: [PREDICTIVE, LLM, EMBEDDING]
```

## Authoring your own catalog

Copy `runners.yaml`, host it anywhere reachable (an internal URL, a Git raw URL, or a file mounted
into the control plane or the worker), and set `SARDEENZ_RUNNER_CATALOG_URL`.

Entries that fail validation are skipped, but a missing or invalid `protocol` is now a **loud,
surfaced** validation error — such entries are excluded from the imported list, reported in
`RunnerCatalogView.invalidEntries`, and shown in the dashboard's "some catalog entries were
skipped" warning, rather than silently dropped. This keeps an out-of-date or malformed catalog from
presenting as "no runners available" with no explanation.

Importing a runner whose `protocol` the **running proxy does not advertise** fails at import time
with an actionable "proxy upgrade required" (409) error — the proxy publishes its supported
protocol set at the `{prefix}:proxy:protocols` Redis key on every (re)connect, and catalog import
checks it as a forward-compat guard (fail-open when the key is absent, e.g. the proxy hasn't
started yet). See [ADR-021](../architecture/adrs/adr-021-protocol-family-path-prefixes.md).
