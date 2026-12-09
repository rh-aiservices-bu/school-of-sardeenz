# ADR-042: The Control Plane Is the Only Writer of the Weights Claim, Through a Digest-Pinned Single-Layer Tar

## Status

Accepted. Implements [#372](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/372)
(I4a of M24). Amends [ADR-022](adr-022-fail-closed-service-tokens.md) (a third fail-closed token)
and extends [ADR-032](adr-032-pickle-weights-refusal.md) (which stays accepted: the format refusal
is unchanged, and this record adds **recording**, not verification). The dashboard surface is #373;
the discovery/validation half of #284 is #370. The reader/format choice below is the verdict of the
timeboxed spike `.omp/reports/spike-weights-reader-372.md` (scratchpad; not shipped).

## Context

The `sardeenz-weights` PVC holds the model directories every worker loads, and write access to it is
equivalent to code execution on every GPU worker — a writer can drop a pickle checkpoint into a
model directory or add a `pytorch_model.bin.index.json` whose `weight_map` reaches one
([`deployment-security.md`](../../usage/deployment-security.md)). [ADR-032](adr-032-pickle-weights-refusal.md)
narrows the *load* path (pickle suffixes refused unless the model opts in) but records that the
platform establishes **no integrity and no provenance** for the weights it loads, and until now an
operator placed directories on the claim with external tooling (a manual PVC mount, `oc debug`, a
sidecar job). Nothing recorded what was placed, from where, or by whom, and nothing enforced a single
writer.

Weights are also the largest artifacts the platform handles (a real model layer measured in the spike
at 2.2 GB), the registry protocol is the one the SIF importer already speaks, and the control plane
already runs `readOnlyRootFilesystem: true` with an `emptyDir` at `/tmp` — so a `/tmp` staging area
would break the atomic promotion (`rename(2)` across filesystems fails `EXDEV`).

## Decision

### 1. Placement is a control-plane operation: leader-only, server-side, one atomic rename

`POST /api/v1/weights/placements` starts an asynchronous job on the **leader**: it resolves the
artifact's manifest, streams its single layer while hashing it against the pinned digest, extracts
it into `<weights>/.staging/<name>.<uuid>` **on the claim**, writes the `.sardeenz-weights.json`
sidecar inside that staging directory, fsyncs it, and promotes the directory into `<weights>/<name>`
with exactly one `rename(2)`. A failed, timed-out or cancelled job removes only its staging
directory: a partially extracted tree is never renamed and is never visible. `DELETE …/{id}`
cancels; the status store is a shared Redis value (`{prefix}:weights:placements`, in-flight rows
plus the last 20 terminal ones) that every replica serves, so an id a previous leader was still
working on is resolved `FAILED` (`interrupted by leader change`) by the new leader instead of
answering `404`.

The name is validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, so placement can only ever
create a direct child of the weights root — never `.staging`, never a path with a separator.
Replacing or deleting a placed directory is out of scope; a re-place into an existing name is
refused (`409`, `details.reason: directory-exists`), and the final `rename` re-checks the
destination rather than falling back to `rm`/copy. Discovery already filters dot-directories
before any `stat`, so `.staging` never appears in a listing.

### 2. Artifact shape: exactly two tar media types, gzip by magic byte, digest-pinned only

The reference must carry `@sha256:<64 hex>`; a mutable tag is refused before any network call. The
manifest must have `schemaVersion: 2` and exactly one layer whose media type is one of:

- `application/vnd.oci.image.layer.v1.tar`
- `application/vnd.oci.image.layer.v1.tar+gzip`

SIF, Docker rootfs, `+zstd` and index types are rejected, and so are multi-layer artifacts
(modelcars) — the documented publisher is `oras push <ref>`, not a Containerfile build. The
declared media type is **advisory**: the reader sniffs the gzip magic (`1f 8b`) and decodes
accordingly. The publisher recipe, and its two traps, are operator documentation:
`cd <modeldir> && oras push <ref> .` (a trailing slash prefixes every entry with the directory
name) and **remove symlinks first** (ORAS archives them and this reader refuses them).

### 3. The hardened reader (the spike's verdict)

`tar-stream` is pinned **exactly at `3.3.0`** (no caret) and used **as a parser only** — it never
touches the filesystem, follows no links and creates nothing — driving our own sink
(`control-plane/src/services/weights-extract.ts`). The fallback, if the dependency is ever
rejected, is a hand-rolled reader; the spike judged `tar-stream` safer precisely where a
hand-rolled parser is weakest (checksum, PAX, GNU long names, base-256 sizes), and recorded the
cost: MIT/Apache-2.0, **0 advisories ever**, and a 400-mutant fuzz run with no crash and no hang.
The spike measured 5 packages; the committed lock tree resolves 15 (~7.2 MB on disk) because
`tar-stream` declares `bare-fs` as a dependency and `bare-fs@4` pulls its `bare-*` family
(`bare-events`, `bare-stream`, `bare-path`, `bare-url`, `teex`, `text-decoder`, …) — inert under
Node (the package's `imports` map routes `fs` to the Node builtin; the `bare-*` stack is the Bare
runtime shim) but installed into the control-plane image by `npm ci`, so it is part of the image's
scanner surface and must be re-measured if the pin moves. `node-tar` was rejected (three-day-old
major rewrite at spike time, 21 historical traversal/symlink advisories, and defaults that strip
absolute paths, create symlinks and ignore trailing garbage).

The sink's rules, each with a named test:

| Rule | Behaviour |
| --- | --- |
| Path confinement | entry names are normalised (POSIX, one leading `./` stripped, empty/`.` segments dropped); a `..` segment, an absolute path, a NUL, an empty result for a **file**, or a result whose `relative()` from the staging root starts with `..` rejects the whole artifact |
| Entry types | only regular files and directories; symlink, hardlink, character/block device, FIFO and contiguous files are refused by type, and a non-empty `linkname` on **any** entry is refused |
| No overwrite | files are opened `O_CREAT|O_EXCL|O_WRONLY` (0644), directories `mkdir` 0755; one namespace across files and directories, so a duplicate name rejects |
| Entry count | ≤ 10 000 entries, counted per header before any allocation |
| Uncompressed bytes | ≤ 4 × the layer's declared size, intersected with `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES` when set; the declared total is checked before an entry's bytes are consumed and every chunk against the running total before it is written |
| Malformed archive | truncated data, a bad checksum and garbage after the end marker surface from the parser and fail the job |
| gzip | decoded in-process with `node:zlib` through the same counters |
| Abort | the job's cancel (and the deadline) aborts the signal, checked at every header and chunk |

Residuals, recorded rather than solved: the media type can lie (hence the sniff); `node:zlib`
accepts concatenated gzip members and the reader counts their entries against the same bounds; a
concatenated tar archive is parsed as more bounded entries instead of being rejected (a naive gap
detector false-positives on legitimate PAX/GNU archives); `oras push <dir>/` prefixes entries and
archives symlinks, hence the documented recipe and symlink hygiene; and there is no signature over
the artifact beyond its digest (ADR-032 non-goal).

### 4. The writer principal and its dedicated credential

The control plane Deployment mounts `sardeenz-weights` **read-write** and every worker mounts it
`readOnly`; `deployment/sif-runner/weights-pvc-write-protection.yaml` (a
`ValidatingAdmissionPolicy`, same shape and `failurePolicy: Fail` as the module guard) denies any
other Pod a read-write mount, exempting only `spec.serviceAccountName:
sardeenz-control-plane`. It reuses the existing namespace label `sardeenz.io/module-guard:
enforce`: the label means "Sardeenz admission guards are active", and removing it disables both
guards (the fallback — documented worker `readOnly` mounts and restricted RBAC — is in the policy's
header). CP write permission on the claim is a cluster fact, not a manifest assumption: if the CP
UID cannot create `<weights>/<name>`, the fix is a pod-level `securityContext.fsGroup` /
`supplementalGroups` supplied by the cluster overlay, never a `deployment/prereq/**` change and
never a relaxed SCC.

The write route is authorised by a **third fail-closed token**, `SARDEENZ_WEIGHTS_API_TOKEN`
(ADR-022 decision 1): blank at config load throws unless `SARDEENZ_ALLOW_UNAUTHENTICATED_API=true`,
and a blank value with the escape hatch makes every placement answer `503 PLACEMENT_FAILED` instead
of accepting anything. The dashboard BFF is its only holder and proxies placement behind its own
admin authz; the shared `SARDEENZ_API_TOKEN` — which the unauthenticated proxy also holds — keeps
read-only access to `GET /api/v1/weights`, `GET /api/v1/weights/placements[/…]` and
`GET /api/v1/weights/provenance`. The shared hook skips exactly the two weights write paths and
accepts the weights token nowhere else.

### 5. Provenance: recorded, never verified

The sidecar is `{ reference, digest, actor, placedAt }` (`digest` is the single layer's sha256 — the
bytes on disk; the reference carries the manifest digest). It is written and fsynced **before** the
rename, so a visible directory always carries its record. It is not a signature, it grants nothing,
and the `actor` is the asserted identity from the audit context (ADR-035: any non-GET is
attributed, never authenticated). `GET /api/v1/weights/provenance?path=` returns it; a missing,
truncated or hand-edited sidecar is a `404` ("placed before platform placement"), never a `500`.
Sidecars are not read by any authorization path.

### 6. Air-gapped catalog moves off the claim (D12)

The documented air-gapped procedure mounted `runners.yaml` on the weights volume, which the guard
now denies. It moves to a ConfigMap-mounted `readOnly` file at
`/etc/sardeenz/catalog/runners.yaml` (`SARDEENZ_RUNNER_CATALOG_URL=file://…`); the weights volume
becomes platform-written only.

## Consequences

- The claim gains exactly one read-write writer, and every visible directory was either placed
  through the API (carrying its sidecar) or placed by an operator before this feature (no sidecar,
  `404` provenance). Nothing "repairs" the latter silently.
- Progress and terminal outcomes are observable through the status endpoints and the
  `WEIGHTS_PLACEMENT_{STARTED,PROGRESS,COMPLETED,FAILED,CANCELLED}` cluster events; a status does
  not survive a leader change.
- Residual risk: **a compromised BFF remains a weights writer** — it holds the token and proxies
  the call. The blast radius is narrowed (only accounts with admin authz can trigger it, the
  artifact must be digest-pinned and single-layer, every step is logged and recorded), not removed.
  The registry in a reference is **request-supplied**, not operator-curated (the SIF importer's
  registry comes from `runners.yaml`): a weights-token holder can aim the pull at any `https:` host,
  so the leader's outbound fetch is an SSRF/probing primitive — inherent to a pull feature. The
  mounted `auth.json` credentials only ever go to a host that file names, and the manifest and
  token bodies are streamed under fixed byte caps, so a registry that omits `content-length`
  cannot make the leader buffer an unbounded body.
- There is no signature over the artifact beyond the digest: a registry compromise cannot swap the
  bytes under a *pinned* digest undetected (the hash is verified), but it can serve a different,
  separately digest-pinned artifact, and a submitter can be talked into pinning that one — the
  *review* of a digest is a human step.
- CephFS `rename(2)` semantics between `.staging` and the final name, the VAP's CEL behaviour on a
  real cluster, and the CP UID's write permission are cluster-verified facts (owner-run); the
  reader, the bounds and the lifecycle are unit-tested locally.
- Building and publishing the artifact stays **external to the platform**: the platform owns
  placement, not artifact production.

## Non-goals

- Deleting or replacing a placed directory (uninstall stays out of scope).
- Hugging-Face-source pulling (descoped in the #284 decision).
- Weight signature verification, or any integrity claim beyond the OCI digest (ADR-032).
- Registry TLS trust changes: an internal-registry CA remains the SIF importer's pre-existing
  limitation.
- Non-regular/non-directory tar entry types, `/tmp` staging, and any second writer.
