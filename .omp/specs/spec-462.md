**Spec (2026-12-21)**

## Summary

Close the fixable npm finding `CVE-2026-137201` (MEDIUM) on `semver@7.7.4` that appears in the published control-plane and dashboard images' production dependency tree (via `fastify@5.12.8`) by bumping the resolved semver to `>=7.8.6`, with no base-image digest change and no new Trivy suppression.

## Why

The M35 baseline publish (run `49621887359`, 2026-12-15) left the Debian fixable set at 0/0; the 2026-12-16 dry-run publish for #454 (run `49817243406`) surfaced one new fixable npm row in **both** service images:

```
Package: semver  Installed: 7.7.4  CVE-2026-137201  Fixed: 5.7.3, 6.3.2, 7.8.6
```

This is post-M35 advisory drift, not a regression from the ADR-048 build-time upgrade. Closing it restores the Milestone M34 goal of a clean post-publish inventory (0 fixable rows) and unblocks the milestone merge. Plan: `/workspace/.omp/plans/m34-plan.md` §4.4 (M34 Goal + G6); roadmap: Milestone M34 #38 (wave 4 of 4).

## Where

All paths verified at base `dev@39ee22f`.

- **Primary (must change):**
  - `package-lock.json:8928-8935` — `node_modules/semver` `version: "7.7.4"` → `>=7.8.6` (lockfile is the build input for both service images and the worker; `containers/control-plane/Dockerfile:12-32` and `containers/dashboard/Dockerfile:12-32` `COPY package.json package-lock.json ./` + `npm ci`).
  - `package.json:33` — `overrides: { "dotenv": "^17.0.0", "monaco-editor": { "dompurify": "3.5.1" } }` — optionally gains one narrow entry if the range bump is insufficient (see Design). This is the only `package.json` edit in M34; #461 is lockfile-free per Decision 2026-12-21.
- **Milestone-owned wrap-up (this issue owns it, last wave):**
  - `CHANGELOG.md:7-18` — `[Unreleased]` block: single block with per-issue sub-bullets `### Added — #413`, `### Added — #475`, `### Fixed — #461`, `### Fixed — #462` covering the four waves. Exact shape per M33/M35 precedent (PR #470/#474).
  - Prettier targets if touched: `containers/runners/vllm/0.31.0/README.md` and `docs/development/setup.md` only — exclude `.env.example` (not prettified, shell-like).
- **Must NOT change:**
  - `containers/**` — no base digest bump; `containers/control-plane/Dockerfile:1` and `containers/dashboard/Dockerfile:1` stay `node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070`. The Debian fix (ADR-048) is orthogonal; this issue is npm-only.
  - `control-plane/package.json:13`, `dashboard/package.json:33` — keep `fastify: "^5.3.3"` / `"^5.12.8"` (resolved via lockfile); do not bump fastify itself to chase semver.
  - `.trivyignore.yaml:23` — stays `vulnerabilities: []`; no suppression for a fixable npm finding.
  - `.github/workflows/publish-images.yml`, `.github/workflows/publish-platform-images.yml` — read-only; guard wiring is #461's job.

## Constraints

- **No base digest change.** Both service Dockerfiles keep their `sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070` pin. The 51 Debian rows are already 0 via ADR-048; this issue does not touch apt/Dockerfile `runtime` stage.
- **Narrow override only.** If `npm update semver` cannot move past 7.8.6 because `fastify@5.12.8` declares `semver: "^7.6.0"` (`package-lock.json` `node_modules/fastify` dependencies), a broad `{ "overrides": { "semver": ">=7.8.6" } }` would also bump the unrelated dashboard/dev path `node_modules/@babel/core/node_modules/semver@6.3.2` (via `@babel/core@7.29.13 → semver ^6.3.1`) which is explicitly not affected per issue body and G6. Only the narrow form is allowed.
- **`.trivyignore.yaml` invariant:** `tests/container-images/verify-runtime-packaging.mjs:24-68` asserts every suppression declares `expired_at: YYYY-MM-DD`; empty list stays valid. This issue adds no entry.
- **CHANGELOG ownership:** This issue (wave 4, last) owns the single `[Unreleased]` block with per-issue sub-bullets; earlier waves do not edit `CHANGELOG.md` to avoid rebase churn.
- **Sequenced after guard:** The authoritative "0 fixable rows" proof must be collected **after** #461's guard is on the milestone branch (see Design/Validation), otherwise a cached `runtime` layer makes the inventory ambiguous.
- **Config invariants untouched:** No `**/config.ts`, no new `SARDEENZ_*` env, no migration (next free is `013`, but M34 consumes none — `control-plane/migrations/` ends at `011`/`012` from M33).

## Design

**Current tree (verified `39ee22f`):**

```
package.json:30-33  overrides: { dotenv, monaco-editor }  (no semver entry)
package-lock.json:8928  node_modules/semver  version 7.7.4  (root prod)
package-lock.json:3094  node_modules/fastify  version 5.12.8  dependencies.semver ^7.6.0
package-lock.json:224,268  node_modules/@babel/core → semver ^6.3.1  resolved 6.3.2 (not affected)
npm ls semver --all  control-plane: fastify@5.12.8 → semver@7.7.4 (prod)
                     dashboard: @babel/core → semver@6.3.2 (dev, not affected)
```

**Step 1 — try the non-override path first (exemplar: existing range already permits it):**

Run `npm update semver` (or `npm view fastify@5.12.8 dependencies.semver` to confirm range). Fastify declares `^7.6.0`, which already satisfies `>=7.8.6`, so `npm update` is expected to advance the resolved `semver@7.7.4` to `7.8.6` (or newer 7.x) without any `overrides` edit. Verify with `npm ls semver --all` — no `7.7.4` remains in any prod path, and `6.3.2` is unchanged.

Only if the installed `fastify@5.12.8` (or its published manifest) pins below the fix (e.g. `<=7.7.x`) does the fallback apply.

**Step 2 — fallback: narrow overrides (exemplar: `package.json:33` existing overrides shape):**

```json
// package.json — add inside existing "overrides", one entry, one comment
{
  "overrides": {
    "dotenv": "^17.0.0",
    "monaco-editor": { "dompurify": "3.5.1" },
    "fastify": { "semver": ">=7.8.6" }
  }
}
```

Inline comment (above the entry, `//` tolerated in JSONC read by npm, or adjacent `// ADR-036 follow-up #462: force semver >=7.8.6 until fastify moves; remove when fastify's semver range includes >=7.8.6` in the commit message if JSON comment is undesired — follow the `package.json:30-35` idiom where comments live in commit/PR description when JSON cannot carry them):

> `// ADR-036 follow-up #462: force semver >=7.8.6 until fastify moves; remove when fastify's published semver range includes >=7.8.6`

The narrow `{ fastify: { semver } }` form scopes the override to the fastify subtree, avoiding a bump of the unrelated `6.3.2` path. A broad `{ "semver": ">=7.8.6" }` is explicitly rejected (grouper risk #10, plan §4.4).

After adding, run `npm install` to regenerate `package-lock.json:8928` to `7.8.6` (or newer). Confirm `package-lock.json:224,268` `6.3.2` entries are unchanged.

**Step 3 — sequenced publish proof (H3):**

The inventory that proves "0 fixable rows" must be the **post-guard** publish. Either:

- Trigger a second `publish-platform-images.yml` dry-run **after** #461 is squashed onto `milestone/m34-runner-sim-0-31`, or
- Use the milestone PR's merge-triggered `publish-images.yml` run (its `trivy-*-full-sarif` artifacts are authoritative for the production-build path).

A pre-guard inventory is not acceptable: `no-cache-filters: runtime` (ADR-048) only guarantees a fresh apt transaction when the workflow matrix already carries `noCacheFilters: runtime` on both `control-plane` and `dashboard` rows (verified by #461's guard). Keep the local `npm ls semver --all` proof regardless of which publish run is cited.

**Unchanged vendor finding:**

`zlib1g CVE-2023-45853` (CRITICAL, vendor unfixed) remains in `.trivyignore.yaml:23` scope as "no entry" — report-only per ADR-036, gate stays green after this bump as before. The only rows that must reach 0 are the fixable semver rows.

**What this issue does not do:**

- No `containers/**` edit, no Dockerfile `FROM` digest change, no `deployment/**` manifest change.
- No catalog/SIF/worker-base change; `runners/dev-worker`, `proxy/`, `packages/contracts` are untouched.

## Dependencies

- **Blocked by:** #461 — Guard the publish workflows' runtime cache bypass (wave 3, `pipeline/full`). This issue is wave 4; #461 must be squashed and its `tests/container-images/verify-runtime-packaging.mjs` guard green on `milestone/m34-runner-sim-0-31` before this issue's Trivy proof is collected. Shared groundwork: #461's guard is self-registering via `.github/workflows/ci.yml:126` (`node tests/container-images/verify-runtime-packaging.mjs`) — no new wiring.
- **Blocks:** Milestone merge to `dev` — this is the last code wave; `CHANGELOG.md [Unreleased]` owned here is the merge gate.
- **Shared groundwork reused:** #413 builds `WorkerMode`/`config.ts` once; #475 builds Containerfile template once; #461 extends the verify harness once — this issue only triggers them (every wave re-runs `npm run test -w @sardeenz/dev-worker` + `typecheck`, per M1).
- **Does not block:** Parked trio #451/#452/#453 (`waiting for upstream image` in Backlog #28) — unrelated to npm supply chain.

## Validation

Checklist — all must pass:

- [ ] **Lockfile:** `npm ls semver --all` shows no `7.7.4` in any production path; `node_modules/semver` resolves to `7.8.6` or newer (e.g. `npm ls semver --all | grep -E "semver@7\.(7\.4|8\.[0-5])"` is empty); `6.3.2` path via `@babel/core` unchanged (`npm ls semver --all` still lists `semver@6.3.2` under `@babel/core`).
- [ ] **Static guard:** `node tests/container-images/verify-runtime-packaging.mjs` exits 0 — covers `.trivyignore.yaml:23` still valid, runtime packaging unchanged, and (after #461) the publish-workflow `noCacheFilters: runtime` allow-list `Set(['control-plane','dashboard'])` still green.
- [ ] **Type/lint/test:** `make lint` clean on touched paths, `npx tsc --build` (or `npm run typecheck -w @sardeenz/control-plane` / `-w @sardeenz/dashboard`) green, `npm test -w @sardeenz/control-plane` and `-w @sardeenz/dashboard` suites that depend on `fastify` still pass (no API break from semver bump; semver is a fastify-internal dep).
- [ ] **Publish inventory (authoritative, post-guard):** Both `trivy-control-plane-full-sarif` and `trivy-dashboard-full-sarif` artifacts from the post-#461 publish contain 0 rows with `fixedVersion` and `severity MEDIUM` matching `CVE-2026-137201` (equivalently: the full inventory's fixable count for that CVE is 0). Pre-guard artifacts are not acceptable. The gate (`severity: CRITICAL`, `ignore-unfixed: true`) stays green; `zlib1g CVE-2023-45853` may remain as an unfixed CRITICAL (vendor-owned per ADR-036 Non-goals).
- [ ] **Formatting scope:** `npx prettier --check` only on files this wave edited (`package.json`, `package-lock.json` is not prettified, `CHANGELOG.md`); no repo-wide prettier churn and no `.env.example` formatting (`docs/development/setup.md` and `containers/runners/vllm/0.31.0/README.md` only if touched, per Decision 2026-12-21 M2).
- [ ] **No digest change:** `grep -q "sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070" containers/control-plane/Dockerfile containers/dashboard/Dockerfile` still passes; `git diff --stat` shows no `containers/**` change.
- [ ] **Not locally verifiable:** The "0 fixable rows" verdict is publish-gated (workflow artifacts `trivy-*-full-sarif`, retention 30 days); local `npm ls` + `verify-runtime-packaging.mjs` prove the tree, not the image contents. Owner-run publish re-run is required.

Acceptance criterion (single sentence): Both service images' post-publish `trivy-*-full-sarif` inventories report 0 fixable rows for `semver CVE-2026-137201`, local `npm ls semver --all` shows no `7.7.4` in a prod path, the packaging guard is green, and no base digest changed.

## References

- Issue body #462 — CVE-2026-137201 MEDIUM, semver 7.7.4 via fastify@5.12.8, fixed 7.8.6, no affected 6.3.2, 0 fixable rows goal, no base digest change — the advisory and the tree it enters.
- `package.json:33` `overrides: { dotenv, monaco-editor }` — where the narrow override is added, if needed.
- `package-lock.json:8928` `node_modules/semver 7.7.4` + `3094` `fastify@5.12.8 dependencies.semver ^7.6.0` + `224,268` `semver@6.3.2` via @babel/core — why the bump is expected via range and why 6.3.2 must not move.
- `containers/control-plane/Dockerfile:1` / `containers/dashboard/Dockerfile:1` base pin `sha256:bb1bfa8e…` — must not change.
- `tests/container-images/verify-runtime-packaging.mjs:24-80` trivy suppression expiry + `assertRuntimeAppliesSecurityUpdates` ceiling — the guard that must stay green.
- `.trivyignore.yaml:23` `vulnerabilities: []` — stays empty; no fixable suppression.
- `.github/workflows/publish-images.yml:210-299` + `publish-platform-images.yml:60-121` matrix `noCacheFilters: runtime` + three Trivy scans (report/inventory/gate) — the publish that produces the authoritative `trivy-*-full-sarif` after #461.
- `CHANGELOG.md:7-18` `[Unreleased]` shape — single milestone block with per-issue sub-bullets, last wave owns it.
- `/workspace/.omp/plans/m34-plan.md` §4.4 + Decisions 2026-12-21 (H1 pipeline Full, H2 #461 lockfile-free, H3 sequenced publish, M2 CHANGELOG/prettier, H3 authoritative SARIF) — plan this spec implements.
- `/workspace/.omp/reports/grouper-m34.md` §1.1/§2.2/§4.1 #10-11 — pipeline sizing, lockfile exclusivity, override scoping.
- `/workspace/.omp/reports/plan-review-m34.md` H1-H3, M2-M3 — pipeline Full, lockfile ownership, sequenced proof, guard allow-list.
- `docs/architecture/adrs/adr-048-build-time-security-updates.md` — the Debian 0-row baseline this issue preserves; decision 1's `no-cache-filters: runtime` is #461's guard.
- `docs/architecture/adrs/adr-036-fixable-only-code-scanning.md` — CRITICAL/HIGH report-only, `limit-severities-for-sarif: true`, `ignore-unfixed: true`, inventory artifact vs gate.
- `docs/architecture/adrs/adr-030-platform-image-signing-and-scanning.md` — digest pins, three scans, keyless cosign, worker-base pairing; unchanged by this issue.
- `docs/development/agent-profile.md` Hard triggers (`**/config.ts`, `area/security`+behaviour → Full) + Verification + Wrap-up artifacts — why this issue is Full despite a small diff.
- Run `49621887359` (M35 baseline 51→0 Debian) and run `49817243406` (dry-run surfacing semver 7.7.4) — the before/after evidence this issue closes.

## Open questions

None. Q11 (semver mechanism) resolved to narrow `{ fastify: { semver: ">=7.8.6" } }` fallback; Q12 (pipeline label) resolved to `pipeline/full` per H1 `area/security`+behaviour; Q13 (CHANGELOG/prettier) resolved to #462 owns `[Unreleased]` with per-issue sub-bullets, prettier on `containers/runners/vllm/0.31.0/README.md` + `docs/development/setup.md` only, exclude `.env.example`.

## Proposed pipeline

`full` with `area/security`+`behaviour` — fixable npm advisory shipped in both service images' production tree, changes executable build input (`package-lock.json` → `production-dependencies` stage → Trivy-gated publish), requires 4-seat review (security+boundary) and post-guard publish proof per agent-profile.md Hard triggers; milestone union already Full via `containers/**` (#475).
