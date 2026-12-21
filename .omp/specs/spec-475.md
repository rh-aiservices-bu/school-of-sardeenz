**Spec (2026-12-21)**

## Summary

Add the newest publishable vLLM runner line — **vLLM 0.31.0 rhaiv.7** on top of `quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7` — as a templated copy of `containers/runners/vllm/0.26.0/` with every build-time value re-derived from the live base. This replaces the 0.34/0.35 image-definition work from #450; the 0.34/0.35 trio (#451/#452/#453) remains parked in Backlog with `waiting for upstream image` until rhaiv builds appear.

## Why

Milestone M34 #38 "Runner engine lines and GPU-less simulation" plan v2 §1 and §3 wave 2 require the latest rhaiv-published vLLM engine so the platform catalog can offer a current CUDA 13 line without waiting for an unpublished upstream. The 0.31.0 base is the newest `quay.io/vllm/vllm-cuda` tag whose index manifest exists today (verified 2026-12-21; newest tag `0.31.0_rhaiv.7` at index digest `sha256:96e33b87c4c120a011b4e9e5da6e6329c269bf60bd7806ca1d550ebdcf9985a9`, amd64 image + attestation manifest, same shape as `0.26.0_rhaiv.9`). Replacing the blocked 0.34/0.35 work keeps the runner catalog current and exercises the Containerfile assertion template (§8.2) and kvcached co-tenancy path before the ADR-048 guard (#461) and semver sweep (#462) close the milestone.

## Where

- **New:** `containers/runners/vllm/0.31.0/Containerfile` — templated from `containers/runners/vllm/0.26.0/Containerfile:1-50` (FROM pin, build-time assertion RUN, `kvcached-builder` stage with driver stub + offline wheels, `runtime` stage with offline install, runtime ENV, `COPY runners/vllm` + `pip install`, `CMD`).
- **New:** `containers/runners/vllm/0.31.0/README.md` — pin table templated from `containers/runners/vllm/0.26.0/README.md:10-28` (Base image, Base OCI index, Upstream vLLM, Python, CUDA toolkit, CUDA driver stub RPM, kvcached commit, posix_ipc/wrapt) plus Build and Runtime notes sections.
- **Conditionally modified (only if V1-pin boundary moves vs 0.26 — see Design and Open questions):**
  - `runners/dev-worker/src/apptainer-launcher.ts:29-32` `VLLM_MODEL_RUNNER_V1_MODULES` (currently `{ 'vllm-0.24': true, 'vllm-0.26': true }`).
  - `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` `vLLM kvcached runner compatibility` describe block (currently rule `0.24 <= v < 0.34 → pin present`; the body text "after #451" is stale — the file at `39ee22f` still reads `0.34` as upper bound; #475 must adjust if 0.31 is the new boundary).
  - `runners/dev-worker/src/__tests__/apptainer-launcher.test.ts` negative case for the new module key.
- No other files: `runners.yaml` (catalog), `scripts/publish-runner-sif.sh`, `.github/workflows/publish-*.yml`, `containers/control-plane/Dockerfile`, `containers/dashboard/Dockerfile`, `control-plane/migrations/**`, `packages/contracts/**`, and `package.json`/`package-lock.json` are untouched by this issue (see Constraints). `CHANGELOG.md` is owned by #462 per plan v2 decision — not this issue — but the PR description for this wave still states the image-not-built-by-agent caveat.

## Constraints

- **No catalog/publish/Gate 9d in this issue.** `runners.yaml` entry, `scripts/publish-runner-sif.sh` invocation, and the co-tenancy gate (Gate 9d) are explicitly out of scope (issue body `> Catalog / publish / Gate 9d are not in scope`). File a follow-up publish issue (like #453) or batch it when the librarian flow is ready. Do not add an `image:` line to `runners.yaml:34-130` and do not edit `publish-runner-sif.sh:60-80` `case "$RUNNER/$VERSION"` table.
- **Base facts are a snapshot; re-verify at PR time.** The tag `quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7` and index digest `sha256:96e33b87c4c120a011b4e9e5da6e6329c269bf60bd7806ca1d550ebdcf9985a9` are verified 2026-12-21. If the tag is re-pushed, the index digest drifts. Before landing, re-run `quay.io/v2/vllm/vllm-cuda/tags/list` and fetch the index manifest (`Accept: application/vnd.oci.image.index.v1+json`) to confirm the digest still resolves to an amd64 image + attestation manifest (same shape as `0.26.0_rhaiv.9`). Do not copy the digest blindly.
- **Values re-derived, not copied.** Every assertion value in the new Containerfile (CUDA major/minor, `cuda-toolkit` package version, `vllm` version, `torch.version.cuda` prefix, Python interpreter path, `cuda-driver-devel` RPM version, `posix_ipc`/`wrapt` presence) must be measured from a `podman run --rm quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7@sha256:…` probe or an in-image `microdnf repoquery`/`python -c` inspection, not copied from `containers/runners/vllm/0.26.0/Containerfile:14-19`.
- **Unified kvcached pin.** Keep `KVCACHED_VERSION=92c512d6970b1cbe0dc858ca9c64c6711e161481` (2026-12-14). Re-verify `VLLM_ALL_RANGE` covers 0.31.x (currently `>=0.20.0,<0.35.0.dev0 || 0.35.0rc0 || 0.35.0`) — do not bump the pin or change the range string without a separate decision.
- **No migration.** `control-plane/migrations/` ends at `012-measured-memory` (M33). M34 consumes none; next free is `013` (plan v2 §3 G7).
- **No `package.json`/`package-lock.json` change.** `package*.json` is exclusive to #462 per plan v2 decision `**Decision (2026-12-21): #461 lockfile-free — reuse existing yaml@2.9.0 dev dep or structural scan; no new deps.**`; #475 must not add a devDependency (e.g. `yaml`) and must not touch the lockfile — its guard in #461 reuses the existing `yaml@2.9.0` dev dep already in `package.json`.
- **Repo invariants that apply:**
  - ADR-030 decision 1: every `FROM` is `name:tag@sha256:<64>` (tag kept for readability); `tests/container-images/verify-image-pins.mjs` enforces it in CI `quality` job.
  - ADR-048 decision 4: the `runtime` stage name is `runtime` and carries the `apt-get update --error-on=any && apt-get upgrade` guard — #475 does not edit platform Dockerfiles, but its new Containerfile must not confuse the guard's scope (the guard scopes to `containers/control-plane/Dockerfile` and `containers/dashboard/Dockerfile` only).
  - `AGENTS.md` Branching: milestone branch `milestone/m34-runner-sim-0-31` from `dev @ 39ee22f`, no force-push.
  - `AGENTS.md` Package manager: npm, never pnpm.

## Design

Follow `containers/runners/vllm/0.26.0/Containerfile:1-50` and `containers/runners/vllm/0.26.0/README.md:1-60` as the exact template. Re-derive every value from the live 0.31.0 base; the 0.26.0 block below is the exemplar to copy structurally, not literally.

### 1. Containerfile — FROM pin

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:11`:
```
FROM quay.io/vllm/vllm-cuda:0.26.0_rhaiv.9@sha256:a16d7271e3f717a26b6eb5041757e5c7d4488ec8ff8df89e14f481730e7addfe AS vllm-base
```

**For 0.31.0:**
```
FROM quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7@sha256:96e33b87c4c120a011b4e9e5da6e6329c269bf60bd7806ca1d550ebdcf9985a9 AS vllm-base
```
Header comment must cite the snapshot date (2026-12-21), the provenance shape (OCI index with amd64 image + attestation manifest, same as `0.26.0_rhaiv.9`), and the re-resolve note ("re-resolve the index digest at PR time via `quay.io/v2/vllm/vllm-cuda/tags/list` + index manifest; do not copy blindly if the tag is re-pushed"). The digest is the **index** digest, not a single-arch manifest digest — same pin discipline as 0.26.0 README table row `Base OCI index`.

### 2. Containerfile — build-time assertions

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:14-19`:
```
RUN test "${CUDA_MAJOR}.${CUDA_MINOR}" = "13.0" && \
    python3.12 -c 'from importlib.metadata import version; assert version("cuda-toolkit") == "13.0.2"; assert version("vllm").split("+")[0] == "0.26.0"' && \
    python3.12 -c 'import torch; assert torch.version.cuda and torch.version.cuda.startswith("13.0")' && \
    command -v nvcc c++ make ninja >/dev/null && \
    test -f /usr/include/python3.12/Python.h
```

**For 0.31.0:** same shape, values re-derived from the live base:

| Assertion | Probe inside the base | Expected for the rhaiv 0.31 line (re-verify, do not hard-code guess) |
|---|---|---|
| `CUDA_MAJOR.CUDA_MINOR` | `echo $CUDA_MAJOR.$CUDA_MINOR` or `env \| grep CUDA` | `13.0` — same generation as 0.26; if the base moved to 13.2 the assertion must change and the Containerfile header must record the new component. |
| `cuda-toolkit` package version | `python3.12 -c 'from importlib.metadata import version; print(version("cuda-toolkit"))'` | `13.0.2` pattern; re-derive exact patch — the driver-devel RPM must match this exact build. |
| `vllm==0.31.0` | `python3.12 -c 'from importlib.metadata import version; print(version("vllm"))'` then `split("+")[0]` | `0.31.0` |
| `torch.version.cuda` prefix | `python3.12 -c 'import torch; print(torch.version.cuda)'` | `13.0` prefix (`startswith("13.0")`) |
| Build toolchain | `command -v nvcc c++ make ninja` | must succeed — base must supply CUDA compiler, gcc/g++, make, Ninja |
| Python headers | `test -f /usr/include/python3.12/Python.h` (or the interpreter the base actually carries) | If the base is still py3.12, path is `/usr/include/python3.12/Python.h`; if it moved to py3.14 (like the parked 0.35 line), path and `python3.X` invocations move accordingly — re-derive from `which python3.*` + `ls /usr/include/python*/Python.h`. Record the observed interpreter minor in the Containerfile header and README pin table. |

If any assertion fails, the build must fail early (same contract as 0.26.0) — do not soften to a warning.

### 3. Containerfile — driver stub RPM derivation

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:21-35`:
```
ARG CUDA_DRIVER_DEVEL_VERSION=13.0.96-1
RUN microdnf install -y git cuda-driver-devel-13-0-${CUDA_DRIVER_DEVEL_VERSION} && microdnf clean all && test -e "${CUDA_HOME}/lib64/stubs/libcuda.so"
```

**For 0.31.0:** install only `cuda-driver-devel-13-0-*` matching the base's exact `cuda-toolkit` component build in a throwaway `kvcached-builder` stage; do not add a second CUDA-devel stack or NCCL packages to the runtime image. Derive the RPM version from inside the live base:

```bash
podman run --rm quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7 microdnf repoquery cuda-toolkit cuda-driver-devel
# then pick the driver-devel build whose version matches the cuda-toolkit component, e.g. 13.0.96-1 pattern
```

Probe that `test -e "${CUDA_HOME}/lib64/stubs/libcuda.so"` holds after install. If the base's package manager is `dnf` not `microdnf` (unlikely for the rhaiv line but possible if the base was rebuilt on a different UBI minor), record the observed manager and keep the instruction's intent (install git + matching driver stub, verify stub path).

### 4. Containerfile — posix_ipc / wrapt offline wheels

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:37-46` and `README.md:24` row `posix_ipc / wrapt 1.3.2 / 2.4.0`:
```dockerfile
ARG POSIX_IPC_VERSION=1.3.2
ARG WRAPT_VERSION=2.4.0
RUN python3.12 -m pip wheel --no-build-isolation --wheel-dir /wheels "posix_ipc==${POSIX_IPC_VERSION}" "wrapt==${WRAPT_VERSION}" && ...
```

Unlike `containers/runners/vllm/0.24.0/Containerfile:1-40` (which shipped both wheels pre-installed and only built kvcached), the 0.26.0 base omitted them so the builder builds both. For 0.31.0:

- Probe `podman run --rm quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7 python3.12 -c 'import posix_ipc, wrapt; print(posix_ipc.__version__)'` (or `pip show posix_ipc wrapt`).
- If absent (expected, same generation as 0.26), keep `ARG POSIX_IPC_VERSION=1.3.2` / `ARG WRAPT_VERSION=2.4.0` and the `pip wheel --wheel-dir /wheels` + `pip install --no-index --find-links=/wheels` pattern exactly as in 0.26.0 (determinism — even if pre-installed, keep offline install and document the observation in a Containerfile comment).
- If present, still build offline wheels for determinism and document "base already ships X at Y; wheels rebuilt offline for pin control" in the README's Reason column.

### 5. Containerfile — kvcached pin and VLLM_ALL_RANGE re-verify

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:29-37`:
```dockerfile
ARG KVCACHED_VERSION=92c512d6970b1cbe0dc858ca9c64c6711e161481
...
RUN git init kvcached && cd kvcached && git remote add origin https://github.com/ovg-project/kvcached.git && git fetch --depth 1 origin "${KVCACHED_VERSION}" && git checkout FETCH_HEAD && python3.12 -m pip wheel . --no-build-isolation --wheel-dir /wheels
```

Keep the unified pin `92c512d6970b1cbe0dc858ca9c64c6711e161481` (2026-12-14, supports vLLM 0.20–0.35.0). Re-verify coverage from the live kvcached checkout:

```bash
git fetch origin 92c512d6970b1cbe0dc858ca9c64c6711e161481 && git show FETCH_HEAD:setup.cfg | grep -i VLLM_ALL_RANGE
# or setup.py / pyproject.toml — current value: >=0.20.0,<0.35.0.dev0 || 0.35.0rc0 || 0.35.0
```

If the range still covers `0.31.x` (true for the 2026-12-14 pin), record the observed value in the Containerfile header comment and proceed. If the pin was bumped upstream since, record the new range and do not silently exclude 0.31. The Containerfile comment must keep the `unified pin across the three vLLM runner images (post-v0.1.6; kvcached supports vLLM >=0.20, tested to 0.34)` rationale, updated to note 0.31 is within the range and that the kvcached co-tenancy gate must be re-run whenever this pin or the base image changes.

Runtime install: `COPY --from=kvcached-builder /wheels/ /wheels/` then `python3.12 -m pip install --no-cache-dir --no-index --find-links=/wheels kvcached && rm -rf /wheels` (same as 0.26.0 `runtime` stage).

### 6. Containerfile — runtime ENVs, shim, CMD

**Exemplar** `containers/runners/vllm/0.26.0/Containerfile:48-55`:
```dockerfile
ENV ENABLE_KVCACHED=true KVCACHED_AUTOPATCH=1 VLLM_USE_V2_MODEL_RUNNER=0 HF_HUB_OFFLINE=1
COPY runners/vllm /opt/sardeenz-vllm-runner
RUN python3.12 -m pip install --no-cache-dir /opt/sardeenz-vllm-runner
CMD ["python3.12", "-m", "sardeenz_vllm_runner", "--help"]
```

**For 0.31.0:**

- Always: `ENABLE_KVCACHED=true` (or `1` — keep the issue body's `1` spelling; 0.26 uses `true`, both are accepted by kvcached; record which spelling the new file uses and why), `KVCACHED_AUTOPATCH=1`, `HF_HUB_OFFLINE=1`. `HF_HUB_OFFLINE=1` is intentional because weights are pre-staged; the worker redirects writable caches to `/scratch` at `apptainer exec` time (same as 0.26.0 Runtime notes).
- Conditionally: `VLLM_USE_V2_MODEL_RUNNER=0` — see next section. The Containerfile must not set it blindly; its presence is decided by the V1-pin Decision (blocking wave 2, next section).
- Shim: `COPY runners/vllm /opt/sardeenz-vllm-runner` then `python3.12 -m pip install --no-cache-dir /opt/sardeenz-vllm-runner` (build context is repo root, same as all vLLM lines — `podman build -f containers/runners/vllm/0.31.0/Containerfile -t quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm:0.31.0-rhaiv.7 .`). Engine endpoints confirmed on 0.31: `/health`, `/sleep`, `/wake_up`, `/memory-report` keep their level semantics (same contract as `runners/vllm/sardeenz_vllm_runner/__main__.py`); a shim import smoke `python3.12 -m sardeenz_vllm_runner --help` must succeed in `make test-python`.
- `CMD` identical to 0.26.0 (adjust `python3.12` to the observed interpreter minor if the base moved).

### 7. V1-pin Decision — blocking wave 2

Plan v2 §4.2 and issue body §5 state: whether `VLLM_USE_V2_MODEL_RUNNER=0` is kept depends on whether 0.31 still ships Model Runner V1 (kvcached only patches the V2 path from vLLM 0.28 onwards; 0.26 forces V1; 0.34 removed V1). The probe result determines both the Containerfile ENV and whether `runners/dev-worker/src/apptainer-launcher.ts:29-32` needs a change.

**Do not start Containerfile implementation before this Decision is posted on #475.** The Decision is the gap until posted (see Open questions). Template per plan v2 §4.2:

```markdown
**Decision (YYYY-MM-DD): V1-pin for 0.31 — probe `podman run --rm quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7 env | grep VLLM_USE_V2` (or base-internal `python -c 'import vllm.config...'` check) observed <env value or "unset" with V1 code paths present/absent>; Containerfile <keeps/omits> `VLLM_USE_V2_MODEL_RUNNER=0` at <line>; `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` range <unchanged — 0.24 <= v < 0.34> or <updated to new boundary 0.24 <= v <= 0.31 or 0.24 <= v < 0.31 — cite exact lines>.**
```

Reference the probe in the Containerfile header comment (same line as the FROM pin rationale). The Decision also records the observed `vllm` package version string and `torch.version.cuda` prefix to close the "expected py3.12/CUDA 13.0" assumption with evidence.

### 8. Conditional worker wiring (only if V1-pin boundary changes)

If the Decision finds 0.31 **still supports V1** (same as 0.26), the Containerfile keeps `VLLM_USE_V2_MODEL_RUNNER=0` and no worker file changes beyond the new `containers/runners/vllm/0.31.0/` directory. The manifest test at `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` already covers `0.24 <= v < 0.34` so 0.31 is automatically in range; add the new version to the `modelRunnerV2Versions` scan (it auto-discovers via `readdirSync(containers/runners/vllm)` filtering `major > 0 || minor >= 24`), verify the negative case in `apptainer-launcher.test.ts` does not false-pass on the new key, and note that `VLLM_MODEL_RUNNER_V1_MODULES` does not need a new key for the Containerfile ENV — the image bakes the pin. If the Decision determines the shim's allow-list should also list `vllm-0.31`, add it to `VLLM_MODEL_RUNNER_V1_MODULES` for symmetry with `0.24`/`0.26` and document the Containerfile + launcher pin are intentionally redundant (Containerfile is the source; launcher is the fallback for an already-published SIF per 0.26.0/README.md Runtime notes last bullet).

If the Decision finds 0.31 **already removed V1** (like 0.34), omit `VLLM_USE_V2_MODEL_RUNNER=0` from the Containerfile ENV, do not add `vllm-0.31` to `VLLM_MODEL_RUNNER_V1_MODULES`, and update the manifest test's range rule to reflect that 0.31 is the first non-V1-pinned version (e.g. `0.24 <= v < 0.31 → pin present`, `0.31 <= v < 0.34 → no pin`; cite the exact line numbers after edit). Also add the negative case in `apptainer-launcher.test.ts` proving 0.31 is not in the map.

Either path must keep `kvcached`'s `VLLM_ALL_RANGE` re-verification (it still covers 0.31 either way — the pin change is about Model Runner selection, not kvcached compatibility).

### 9. README.md

Templated from `containers/runners/vllm/0.26.0/README.md:1-70`:

- Title `vLLM 0.31.0 rhaiv.7 runner`, intro paragraph noting OCI build input for the librarian pipeline (converted to SIF, launched with `apptainer exec --nv`; not deployed as a container directly).
- Pin table with rows: Base image `quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7`, Base OCI index `sha256:96e33b87…` (re-resolved at PR time), Upstream vLLM `0.31.0`, Python `3.12` (or observed minor), CUDA toolkit `13.0.2` + `torch 2.11.0+cu130` pattern (re-derived; do not copy 0.26.0's torch pin blindly — record observed torch version), CUDA driver stub RPM `cuda-driver-devel-13-0-13.0.96-1` pattern (re-derived), kvcached commit `92c512d…` unified pin, posix_ipc/wrapt `1.3.2 / 2.4.0` (or observed if base contents differ). Each Reason column cites the same rationale as 0.26.0 (e.g. "Downstream rhaiv.7 build of vLLM 0.31.0", "Immutable pin; amd64 runtime image only").
- Build section: `podman build -f containers/runners/vllm/0.31.0/Containerfile -t quay.io/rh-aiservices-bu/sardeenz-runner-images/vllm:0.31.0-rhaiv.7 .` with note that build context is repo root, librarian `CONTAINERFILE=containers/runners/vllm/0.31.0/Containerfile` and versioned OCI/SIF/ORAS tags (`vllm-0.31` as SIF/module name), and that `runners.yaml` entry is added only after publication (digest-pinned ORAS reference).
- Runtime notes: writable caches under `/scratch`, `HF_HUB_OFFLINE=1` intentional, `ENABLE_KVCACHED`/`KVCACHED_AUTOPATCH` hooks + `wrapt` importable, `VLLM_USE_V2_MODEL_RUNNER=0` note conditional on V1-pin Decision (state which case the README documents and cite the Decision date), and the re-run Gate 9d reminder (`Re-run the kvcached co-tenancy gate whenever this pin or the base image changes.`).

Run `npx prettier --check containers/runners/vllm/0.31.0/README.md` (prettier on touched markdown per plan v2 M2; `.env.example` is not prettified).

## Dependencies

- **Blocked by (#413) — wave 2 after wave 1.** `runners/dev-worker/src/config.ts:4` `WorkerMode` + `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` V1-pin rule share the same `npm run test -w @sardeenz/dev-worker` suite. #413 extends the enum with `sim` mode and may change the invalid-mode error message in `config.test.ts`; #475 must not race it. Every wave re-runs `npm run test -w @sardeenz/dev-worker` + `typecheck -w @sardeenz/dev-worker` even when the diff is `containers/**`-only (plan v2 M1). #413 builds shared groundwork `WorkerMode`/`resolveMode()`/`envList()` and the 4-port block once; #475 reuses it only indirectly via the manifest test harness.
- **Unblocks nothing in-milestone.** #461 (guard) and #462 (semver bump) do not depend on the 0.31 image; the next runner image trio (#451/#452/#453) stays parked in Backlog with `upstream-blocked` until quay publishes 0.34+/0.35+ rhaiv tags — this issue does not unblock them.
- **No catalog/publish in this issue** — the follow-up publish (like #453) is out of scope and will consume the new `containers/runners/vllm/0.31.0/` as its build input.

## Validation

- [ ] `containers/runners/vllm/0.31.0/Containerfile` exists and parses: `podman build --dry-run` or at minimum `hadolint`/`dockerfile_lint` equivalent; every `RUN` body passes `bash -n` (extract `RUN` heredocs and `RUN` inline bodies, feed to `bash -n`; failures fail the check). The file header cites the probe date and the V1-pin Decision.
- [ ] `containers/runners/vllm/0.31.0/README.md` exists with a complete pin table (8 rows: base image, index digest, upstream vLLM, Python, CUDA toolkit + torch CUDA, driver stub RPM, kvcached commit, posix_ipc/wrapt) plus Build and Runtime notes; `npx prettier --check containers/runners/vllm/0.31.0/README.md` passes.
- [ ] Offline wheel step simulated in a throwaway venv: `python3.12 -m pip wheel --no-build-isolation --wheel-dir /tmp/wheels "posix_ipc==1.3.2" "wrapt==2.4.0"` + `git init kvcached && git fetch --depth 1 origin 92c512d… && git checkout FETCH_HEAD && python3.12 -m pip wheel . --no-build-isolation --wheel-dir /tmp/wheels` succeeds; `python3.12 -m pip install --no-index --find-links=/tmp/wheels kvcached` + `python3.12 -c 'import kvcached; print(kvcached.__version__)'` succeeds.
- [ ] `VLLM_ALL_RANGE` re-verified from the checked-out kvcached tree covers `0.31.x` (`>=0.20.0,<0.35.0.dev0 || 0.35.0rc0 || 0.35.0` at `92c512d`); log the observed value in the PR.
- [ ] Digest and toolchain facts re-verified at PR time: `quay.io/v2/vllm/vllm-cuda/tags/list` contains `0.31.0_rhaiv.7`; index manifest for that tag resolves to `sha256:96e33b87…` (or the updated digest is recorded with a re-resolve note); `CUDA_MAJOR.MINOR`, `cuda-toolkit`, `vllm==0.31.0`, `torch.version.cuda` prefix, `nvcc c++ make ninja`, `Python.h` path, and driver-devel RPM version are measured from the live base and match the Containerfile assertions. PR description states the re-verification date and the observed values; the Containerfile is not landed on copied 0.26.0 values alone.
- [ ] If V1-pin Decision says keep pin: Containerfile keeps `VLLM_USE_V2_MODEL_RUNNER=0`; manifest test `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` passes for `vllm-0.31` without a range change. If omit: Containerfile omits the ENV, `VLLM_MODEL_RUNNER_V1_MODULES` at `runners/dev-worker/src/apptainer-launcher.ts:29-32` excludes `vllm-0.31`, manifest test range updated, negative case in `apptainer-launcher.test.ts` updated. Either path: `npm run test -w @sardeenz/dev-worker` green and `npm run typecheck -w @sardeenz/dev-worker` green (every wave, per M1).
- [ ] `make test-python` + import smoke `python3.12 -m sardeenz_vllm_runner --help` green (engine endpoints `/health`, `/sleep`, `/wake_up`, `/memory-report` keep level semantics — shim contract unchanged on 0.31).
- [ ] `make lint` (`npx eslint` on changed paths), `npx tsc --build` / `npm run typecheck -w @sardeenz/dev-worker`, and `npx prettier --check` on touched markdown all green. `make typecheck test` at repo root green (Full gate, per `docs/development/agent-profile.md` Hard triggers `containers/**`).
- [ ] PR states: "Image is not built by the agent (no container runtime); the librarian builds it." The PR does not claim a local OCI build or SIF conversion.
- [ ] `scripts/publish-runner-sif.sh --help` still lists the supported versions table (it will not include 0.31 until the follow-up publish issue updates its `case "$RUNNER/$VERSION"` — this issue must not edit that table).
- [ ] No `package.json`/`package-lock.json` diff in this issue's commit (lockfile exclusivity to #462).

## References

- `containers/runners/vllm/0.26.0/Containerfile:1-50` — Containerfile template (FROM pin, build-time assertions, driver stub, offline wheels, kvcached builder, runtime ENV, shim install, CMD); copy shape, re-derive values.
- `containers/runners/vllm/0.26.0/README.md:10-50` — README pin table, Build and Runtime notes template.
- `containers/runners/vllm/0.24.0/Containerfile:11-20` — second exemplar (older 0.24 line, `posix_ipc`/`wrapt` pre-installed contrast — shows why 0.26/0.31 build offline wheels).
- `runners.yaml:34-130` — catalog schema and existing `vllm-0.21`/`0.24`/`0.26` entries (`engine`, `runnerType`, `version`, `image: oras://…@sha256:…`, `shimSource`, `sifName`, `protocol: openai`) — pin pattern to reuse in the follow-up publish, not in this issue.
- `runners/dev-worker/src/apptainer-launcher.ts:29-32` `VLLM_MODEL_RUNNER_V1_MODULES` — kvcached Model Runner V1 pin map (comment `Keep in sync with containers/runners/vllm/<version>/Containerfile`); conditional edit per V1-pin Decision.
- `runners/dev-worker/src/__tests__/deployment-manifest.test.ts:190-215` — manifest test that asserts `VLLM_USE_V2_MODEL_RUNNER=0` per versioned Containerfile; conditional range update.
- `runners/dev-worker/src/__tests__/apptainer-launcher.test.ts` — negative case for V1-pin allow-list.
- `scripts/publish-runner-sif.sh:60-80` — runner/version → Containerfile + Quay repo mapping (not edited in this issue; follow-up publish adds 0.31.0).
- `docs/architecture/adrs/adr-030-platform-image-signing-and-scanning.md` decision 1 — digest pin rule (`name:tag@sha256:<64>`), `verify-image-pins.mjs` enforcement, Dependabot freshness, worker-base pairing.
- `docs/architecture/adrs/adr-048-build-time-security-updates.md` — amends ADR-030's provenance sentence; defines `runtime` stage `apt-get update --error-on=any && apt-get upgrade` guard and `no-cache-filters: runtime` bypass; ceiling is workflow matrix + instruction text, not image contents.
- `.omp/plans/m34-plan.md` v2 §4.2 + G4 — plan decisions for #475: templated from 0.26.0, FROM pin + re-resolve note, build-time assertions, driver stub derivation, posix_ipc/wrapt wheels, kvcached pin + `VLLM_ALL_RANGE` re-verify, runtime ENVs, V1-pin Decision template blocking wave 2 (cite verbatim: `**Decision (YYYY-MM-DD): V1-pin for 0.31 — probe … observed <value>; Containerfile <keeps/omits> VLLM_USE_V2_MODEL_RUNNER=0 at <line>; deployment-manifest.test.ts range <unchanged — 0.24<=v<0.34> or <updated to new boundary> — cite exact lines>.**`), wave 2 after #413, no catalog/publish.

## Open questions

- **V1-pin for 0.31 — Decision pending until live base probe is posted.** Plan v2 §4.2 G4: whether 0.31 still ships Model Runner V1 (and therefore whether `VLLM_USE_V2_MODEL_RUNNER=0` stays in the Containerfile and whether `deployment-manifest.test.ts:190-215` range changes) is unknown until `podman run --rm quay.io/vllm/vllm-cuda:0.31.0_rhaiv.7 env | grep VLLM_USE_V2` (or equivalent in-image `vllm.config` import check) is run against the live base. This issue must not start Containerfile implementation before `**Decision (YYYY-MM-DD): V1-pin for 0.31 …**` is posted on #475 with the exact probe command, observed value, chosen Containerfile ENV line, and test-range delta. Until then this spec stays `Proposed pipeline: full` but blocked on that Decision for the conditional worker wiring path.

## Proposed pipeline

`full` — `containers/**` is a Hard trigger per `docs/development/agent-profile.md` (mapped to generic `Infra/CI: containers/**`; any file under `containers/runners/vllm/0.31.0/` forces Full regardless of diff size). Milestone union is Full via #475 even if per-issue sizing were smaller. Add-ons: none beyond the pipeline label (no contracts migration, no auth, no `control-plane/migrations/**` — but review must confirm the V1-pin conditional does not introduce a `deployment-manifest.test.ts` regression across waves).
