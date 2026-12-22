# ADR-048: Platform Images Apply the Distribution's Security Archive at Build Time

## Status

Accepted. Implements [#454](https://github.com/rh-aiservices-bu/school-of-sardeenz/issues/454).
Amends [ADR-030](adr-030-platform-image-signing-and-scanning.md): decision 1's provenance sentence,
the "frozen per digest" consequence, the base-bump remedy in the costs list and the Non-goals line.
Decisions 2–9 — the scan set, the fixable-CRITICAL gate, `.trivyignore.yaml`, the keyless signature,
the trust anchor, the scope, promotion by digest, the air-gap rule and the worker-base pairing — are
unchanged: scanning, signing and pinning are untouched, and the only CI change is a layer-cache
filter on the two publish workflows (decision 1). #449 takes a later free ADR number.

## Context

Both Debian-based platform images (`sardeenz-control-plane`, `sardeenz-dashboard`) are built from
`node:22-slim` pinned at `sha256:bb1bfa8e…` (Node 22.24.0). Four measured facts shape this decision:

- **The images carry fixable findings the base cannot shed.** The first publish on that pin
  (workflow run `49621887359`, 2026-12-15, `9c1c4a4`; artifacts `trivy-dashboard-full-sarif` and
  `trivy-control-plane-full-sarif`) reports **51 fixable rows per image — 16 HIGH / 25 MEDIUM / 10
  LOW — with byte-identical row sets**. Every row sits on one of 16 packages in five families
  (`libpam*` ×4, `libc6`/`libc-bin`, the `util-linux` family ×8, `libzstd1`, `zlib1g`), and each
  row's `Fixed Version` is already published in Debian's security archive.
- **The base tracks a frozen suite.** `node:22-slim` follows bookworm **main**, whose `Release`
  reads `Version 12.15` with a `Date` of 2026-07-11; the base's own deb822
  `/etc/apt/sources.list.d/debian.sources` already lists `bookworm`, `bookworm-updates` **and**
  `bookworm-security`, so no source configuration is needed.
- **The archive already has the fixes.** `bookworm-security`'s `Release` is dated 2026-12-16 and
  carries a seven-day `Valid-Until`; its `main/binary-amd64/Packages.xz` holds every fixed version
  above.
- **A rebuild does not carry them.** M30's base bump moved both Dockerfiles to a new `node:22-slim`
  index and moved **not one package version** (88 packages, zero change), because a security upload
  reaches the image only when a point release promotes it into main. Waiting is not a mechanism.

Computed against the base's `var/lib/dpkg/status` and the three indexes (`logs/m35-probe.sh`,
gitignored, this checkout; 2026-12-16): **18 of the 88 packages move, all from
`bookworm-security`** — the 16 above plus `login`/`passwd`. No `Conflicts`/`Breaks`; every
dependency is installed or inside the 18, so against the 2026-12-16 index `apt-get upgrade` holds
nothing back — a future upload whose upgrade needs a package removed would be held back and surfaces
as a residual row under decision 3.

## Decision

1. **The `runtime` stage applies the distribution's security archive in one apt transaction.** Both
   service images run, as root and before the effective `USER`:

   ```dockerfile
   RUN apt-get update --error-on=any && \
       DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
           -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold && \
       apt-get clean && rm -rf /var/lib/apt/lists/*
   ```

   `--error-on=any` is what makes the refresh fail-closed: a plain `apt-get update` only warns
   when an individual index fails to fetch and still exits 0, so the upgrade would run on stale
   lists and ship the old package set. The base's `apt` (2.6.2) supports the flag.

   The control-plane image keeps its `ca-certificates`/`wget`/apptainer installs **after** the
   upgrade and inside the same instruction, so the layer never installs a package it is about to
   re-version. Never `dist-upgrade` (`full-upgrade`, `autoremove` or a hand-picked `--only-upgrade`
   set either). `--no-install-recommends` shapes newly pulled dependencies only; it does **not**
   bound the move set, which the archive decides. The two dpkg options are mandatory rather than
   decorative: the move set carries conffiles (`libpam-modules`, `login`, `passwd`, `util-linux`)
   and debconf postinsts (libc), and a noninteractive build that stalls on a prompt fails the layer.
   `DEBIAN_FRONTEND` is inline on the command — an `ENV` would persist into the service image and
   into every later `RUN`. The base digest is unchanged: the image is built from the same base and
   applies the archive's current versions on top of it.

   The layer has to actually run. A `RUN` whose instruction text does not change is served from the
   GitHub Actions layer cache (`cache-from: type=gha`), so a cached build would skip the transaction
   and quietly ship the old package set on every later publish. Both publish workflows therefore
   pass `no-cache-filters: runtime`, per service role, so the `runtime` stage is rebuilt on every
   publish and re-runs the apt transaction; every other stage stays cached. This is where ADR-030
   is amended beyond its recorded text. Decision 1 had pinned the `FROM` digests and was silent on
   build inputs and the publish wiring; the Non-goals line read "Base-refresh automation beyond
   Dependabot." Build-time archive application and the cache bypass are therefore additions to the
   decision, not a reading of it — a cache hit is exactly the silent skip the decision exists to
   prevent. Package
   integrity does not rest on the transport either: the deb822 sources fetch the suites over plain
   HTTP, and apt verifies the signed `InRelease`/`Packages` against the archive keyring the pinned
   base digest freezes.

2. **The digest pins what the base contributed; the published digest records the package set that
   shipped.** The built image's package set is the base plus what the configured archives carried at
   build time, and the published digest — signed and scanned — is the record of the set that
   shipped. The same commit can therefore produce a different package set later. The
   counter-argument is recorded, not dismissed: the base digest stays the one build input the
   repository pins declaratively, so a regression in a _base_ package remains a base-digest question
   (M30's sweep), and the build-time upgrade only adds the archive's own uploads on top.
3. **The exit condition is the post-publish inventory, not a green build.** The fixable set of the
   published control-plane and dashboard inventories must be empty after the change; the baseline
   for the comparison is run `49621887359` with its artifacts. HIGH and MEDIUM findings are
   report-only ([ADR-036](adr-036-fixable-only-code-scanning.md)), so only the inventory artifact
   proves the drop. A residual row is recorded on the issue with the ecosystem and the suite that
   lacks the fix; a _new_ Debian advisory published before a build is re-triaged then, never
   predicted. CVE-2023-45853 on `zlib1g` stays unfixed by design (the upgrade moves the installed
   version, not the fix), so the fixable-CRITICAL gate still cannot fire and `.trivyignore.yaml`
   stays `vulnerabilities: []`.
4. **A static guard keeps the layer from disappearing.**
   `tests/container-images/verify-runtime-packaging.mjs` asserts, for both service Dockerfiles, that
   the `runtime` stage carries exactly one `RUN` with `apt-get update --error-on=any` and
   `apt-get upgrade -y --no-install-recommends`, with `DEBIAN_FRONTEND=noninteractive` inline, both
   dpkg options, the upgrade before any install, `&&`-chaining only (no `||`, no `;`), the
   cache/list purge after the upgrade, and the whole instruction before the effective `USER`. Its
   ceiling is stated in the file: a static read cannot prove the image contents — the Trivy
   inventory does; the guard catches a deleted layer, a dropped option and a swallowed failure.
5. **Scanning, signing, pinning and the gate are untouched.** This ADR adds no scan, no suppression
   and no exception: the five images, the three scans, the staging-tag-then-promote sequence, the
   keyless signature, the digest pins and the worker-base verification are exactly ADR-030
   decisions 2–9.

## Consequences

- **Positive:** the two service images leave the 51 fixable rows per image behind (0 expected on
  both) without a base migration; security fixes arrive with the next publish **because** the
  `runtime` stage is forced past the layer cache (decision 1) while the other stages stay cached,
  instead of waiting for a Debian point release; `#351`'s `libpam` criterion (`1.5.2-6+deb12u3`) is
  expected to be met by the mechanism, with no digest bump, once the published control-plane image's
  inventory reports it; and the published digest plus its inventory name the set that shipped.
- **Negative/costs:** the same commit can build a different package set later, so a reproduced build
  is not necessarily identical (decision 2); every publish needs builder-side egress to
  `deb.debian.org` and `security.debian.org`; every publish re-runs the whole `runtime` stage — the
  apt transaction and the instructions after it, tens of seconds per image — while the stages
  before `runtime` stay cached; a fixable CRITICAL whose fix the configured archives do not carry,
  or one `apt-get upgrade` holds back, fails that publish (intended — ADR-030 decision 2) and lands
  as a residual row under decision 3; and the guard proves the instruction, never the image, and
  does not read the workflows' cache filter — the publish run's inventory is that check.

## Alternatives considered and rejected

- **Snapshot-pinned upgrade** (`snapshot.debian.org` timestamps instead of the live suite). The
  security suite's `Release` carries a seven-day `Valid-Until`, so `Acquire::Check-Valid-Until` has
  to be disabled after a week — a pin nobody automates — the deb822 rewrite is a two-stanza
  substitution with a prefix-matching trap, and every publish gains a single-host, no-CDN
  dependency.
- **Targeted exact-version installs of the 16 packages.** It leaves the 25 MEDIUM and 10 LOW rows
  untouched, and it pins versions that vanish from the pool when Debian rotates an upload — a
  breakage with no security benefit.
- **A different base image.** It is its own provenance pass, with its own evidence and its own
  issue; and the argument that rejected waiting applies to swapping the vendor too.

## Non-goals

- No base-digest bump and no base-refresh automation beyond Dependabot.
- No `dist-upgrade`, no `full-upgrade`, no `autoremove`, no size work.
- No snapshot pin.
- No new Dependabot entry: Dependabot does not track apt packages, and the base digest stays its
  entry.
- No UBI9, worker-base or worker change (different package families).
- No change to `.github/workflows/publish-images.yml` or `publish-platform-images.yml` beyond the
  service roles' `no-cache-filters: runtime` (decision 1); no other workflow and no `Makefile`
  change.
