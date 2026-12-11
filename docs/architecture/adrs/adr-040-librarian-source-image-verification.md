# ADR-040: The Librarian Verifies a Source Image's Signature Before It Signs the SIF

## Status

Accepted. Implements [#138](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/138)
(M19 follow-up). Extends [ADR-017](adr-017-runner-image-pipeline.md) (runner build & supply chain)
and reuses the trust anchor of [ADR-030](adr-030-platform-image-signing-and-scanning.md) decision 5.
Resolves the two questions the issue left open: which container carries `cosign`, and which identity
is trusted.

## Context

`scripts/build-sif.sh` rejects mutable tags (#115) and signs the SIF it produces with the Sardeenz
apptainer keypair (ADR-017 decisions 3–4). Nothing checked the **source OCI image**: a poisoned but
digest-pinned image would be converted and then countersigned by this platform, so the SIF signature
vouched for bytes the platform never inspected. Three facts decide the shape of the fix:

- **Verification only has value where the build runs.** `apptainer build` and `cosign verify` must
  happen in the same container, before the conversion, so the binary has to be on the `PATH` of the
  container that runs `build-sif.sh`. That container is the librarian Job's `publish-sif` container,
  and it **is `worker-base`** (ADR-030 decision 6: "worker-base … is the base of the deployable
  worker and of the librarian SIF-conversion container"). A sidecar or init container cannot hand a
  binary over: the `cosign` release image is distroless (no shell, no `cp`), image volumes are not
  available on the OpenShift versions the platform supports, and a shared `emptyDir` needs a copier.
- **The only signing identity the project has is keyless CI.** ADR-030 decision 4 signs every
  platform image by digest with Sigstore keyless signing from
  `.github/workflows/publish-images.yml` / `publish-platform-images.yml` on `dev`; decision 5 pins
  that identity plus the OIDC issuer as the trust anchor. No private cosign key exists.
- **Runner images are not signed.** ADR-030 decision 6 keeps runner OCI images outside the cosign
  workflows: they are built by the OpenShift Docker build inside the librarian Job itself and their
  integrity is the SIF signature. Nothing inside OpenShift can produce a keyless signature — there is
  no OIDC issuer the Job can use — so an image this Job just built cannot satisfy any verifiable
  identity.

## Decision

1. **`cosign` ships in `worker-base`, pinned by version and SHA-256.** It is a static binary,
   checksum-verified in `containers/worker-base/Containerfile` from the pinned Sigstore release. The
   alternatives were rejected on cost, not on principle: a dedicated `sardeenz-librarian` image
   would duplicate the whole Apptainer/FUSE layer for one binary and add a second digest to keep in
   step with `worker-base` on every Apptainer update; an operator-supplied CLI image cannot inject a
   binary into the container that runs `apptainer build`. `SIF_BUILDER_IMAGE` stays a parameter, so
   an operator who prefers their own builder image still sets one — it must carry `cosign`.
2. **The trusted identity is the platform's own keyless CI identity**, the ADR-030 decision 5
   string, and it is the default the librarian Job passes:

   ```
   --certificate-identity-regexp '^https://github\.com/rh-aiservices-bu/school-of-sardeenz/\.github/workflows/publish-(platform-)?images\.yml@refs/heads/dev$'
   --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```

   One trust anchor for every image this repository publishes: renaming a publish workflow or
   signing from another ref changes the identity and breaks verification, which is the intent.
3. **A configured key is the supported alternative**, for a cluster that cannot reach Fulcio/Rekor
   (air-gap) or that signs runner images with a key of its own: `--cosign-key <public-key>`. Key and
   identity modes are mutually exclusive, and both are validated before any build work starts.
4. **Verification is opt-in per run and fail-closed once configured.** The Job parameter
   `COSIGN_VERIFY` (default `false`) turns it on; the trusted identity/issuer (or the key) is a
   parameter with the values above as defaults. When on, `build-sif.sh` runs `cosign verify` against
   the digest-pinned reference **before** `apptainer build`, and every failure — unsigned, wrong
   identity, tampered, or `cosign` absent from the image — aborts with a message naming the cause:
   nothing is converted, signed or published. When off, the script prints one line saying source
   verification is disabled, so a run's log always states which mode it ran in.
5. **Opt-in is deliberate, and it is the residual this ADR records.** A source image produced by the
   Job's own `build-oci` stage cannot carry a signature (Context, third fact); requiring one would
   fail every librarian run that builds what it converts. That path is trusted **transitively** — a
   pinned Git ref, an OpenShift build whose output digest the Job reads from the Build API — and
   verification exists for the case where the source came from anywhere else. When runner images
   gain a CI signing path, the Job's defaults already name the identity, so turning it on is a
   parameter change.
6. **Scope is the SIF source, not the SIF.** The apptainer keypair signature and the import/exec
   verification of the SIF (ADR-017, `SARDEENZ_VERIFY_SIF`) are unchanged.

## Consequences

- **Positive:** an operator can prove that the OCI image behind a published SIF was built and signed
  by this repository's CI, not merely that its digest was pinned; a tampered or unsigned source
  fails the build before anything is countersigned. The check lives in the script the tests already
  exercise (`tests/deployment/test-build-sif.sh`, with a fake `cosign` on `PATH`), so a regression
  that reorders or drops it reds `make test-deployment`.
- **Negative/costs:** `worker-base` — and therefore every worker image — grows by the `cosign`
  binary (roughly 120 MB) and gains its Go dependency tree as scan surface. `worker-base` is
  already the librarian's builder image and already ships Apptainer, Node and FUSE, so this is the
  cost of putting the tool where the build is; a fixable CRITICAL in a `cosign` dependency blocks a
  `worker-base` publish until the pin moves, which is ADR-030 decision 2 working as designed. Keyless
  verification needs Fulcio/Rekor and the registry's signature tag at runtime — the same online-only
  constraint as ADR-030 decision 8: an air-gapped cluster uses `--cosign-key` or trusts the
  mirror-verified digest. The library is no longer "minimal", which is the price of the control.
- **Residual:** with `COSIGN_VERIFY=false` (the default), a SIF can still be published from an
  unsigned source; the trust boundary for that path is the OpenShift build service and the
  librarian's registry robot credentials, not a signature.

## Non-goals

- Signing runner OCI images from inside OpenShift, or giving the librarian Job an OIDC identity.
- Verifying the SIF at import or exec (ADR-017/ADR-018, `SARDEENZ_VERIFY_SIF`).
- Signature enforcement at Kubernetes admission (the overlay pin + cluster policy, #247).
- Verifying the `worker-base` image the librarian itself runs from; CI already verifies that base
  before building the worker (ADR-030 decision 9), and the Job consumes a digest an operator pinned.
- A cosign key-management procedure for the configured-key mode — the operator's key is their own;
  the repository ships only the CLI plumbing.
