**Spec (2026-12-21)**

## Summary

Static guard ensuring the ADR-048 cache bypass (`no-cache-filters: runtime` on the `runtime` stage) remains in effect on every publish for `control-plane` and `dashboard` and stays absent on `proxy`/`worker-base`. Extends `tests/container-images/verify-runtime-packaging.mjs` only; workflows and Dockerfiles are read-only reference.

## Why

ADR-048 moved from “waiting for a point release promotes fixes into `node:22-slim`’s `bookworm` main” to applying `bookworm-security` at build time in the `runtime` stage (`apt-get update --error-on=any && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y …`). A `RUN` whose text does not change is served from the GHA layer cache, so both publish workflows pass `no-cache-filters: runtime` (`docker/build-push-action` `noCacheFilters` matrix value → `no-cache-filters:` input) to force the `runtime` stage to rebuild on every publish. Without a guard, deleting the matrix value or misspelling the stage silently ships the old package set (51 fixable rows at baseline run `49621887359`). This issue is the recurring guard required by ADR-048 Decision 4; see plan v2 §4.3 and milestone #38 wave 3.

## Where

- **Modified (single file):** `tests/container-images/verify-runtime-packaging.mjs` — add workflow-matrix guard + self-check fixtures alongside existing `assertRuntimeAppliesSecurityUpdates` / `parseStages` harness. Verified at `39ee22f`: file exists, ~768 lines, already self-registers in CI.
- **Read-only (must not be edited in this issue):**
  - `.github/workflows/publish-images.yml` — merge-triggered matrix under `jobs.images.strategy.matrix.include` (roles `proxy`, `control-plane` with `noCacheFilters: runtime`, `dashboard` with `noCacheFilters: runtime`, `worker-base` without it) and build step `no-cache-filters: ${{ matrix.noCacheFilters }}` at ~line 280.
  - `.github/workflows/publish-platform-images.yml` — dispatch matrix under `jobs.services.strategy.matrix.include` (`proxy`, `control-plane`+`noCacheFilters: runtime`, `dashboard`+`noCacheFilters: runtime`) plus `no-cache-filters: ${{ matrix.noCacheFilters }}` and separate `worker-base`/`worker` jobs with no such field.
  - `containers/control-plane/Dockerfile` — `FROM base AS runtime` at line 48, upgrade block at lines 72-81 (`apt-get update --error-on=any && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold …`).
  - `containers/dashboard/Dockerfile` — `FROM base AS runtime` at line 54, same upgrade spelling at lines 70-71.
  - `.github/workflows/ci.yml` — `quality` job step `node tests/container-images/verify-runtime-packaging.mjs` at line ~126 (self-registration, no new CI wiring).
- **Explicitly out of scope:** `package.json`, `package-lock.json` (owned by #462), any Dockerfile edit, any workflow edit.

## Constraints

- **Lockfile-free:** no `package.json` / `package-lock.json` change. Reuse existing dev dependency `yaml@2.9.0` (already in root `package.json:devDependencies`) or the existing line-scanner `parseStages()` pattern (`tests/container-images/verify-runtime-packaging.mjs:130-160`). The plan decision (2026-12-21, H2) makes `package*.json` exclusive to #462.
- **Self-registering:** no addition to `.github/workflows/ci.yml`. The quality job already runs `node tests/container-images/verify-runtime-packaging.mjs`; this issue’s assertions are covered by that invocation.
- **Ceiling (ADR-048):** prove instruction text + workflow matrix only — never image contents or cache behaviour. The published Trivy inventory (`trivy-*-full-sarif` artifact) proves the image; the static guard catches a deleted layer, a dropped `--error-on=any` / `--force-confdef` / `--force-confold` / `--no-install-recommends` / `DEBIAN_FRONTEND=noninteractive` token, a swallowed `||`/`;`, an upgrade-after-install reorder, or a refresh moved after the effective `USER`.
- **Stage spelling:** the stage name is exactly `runtime` (`FROM base AS runtime`). Do not rename or alias; workflows’ `no-cache-filters` filters by that string.
- **Do not scope workflows by string grep of filenames:** assert on parsed matrix entries, not on presence of a filename substring in the workflow text.
- **Prettier/CHANGELOG:** not owned by this issue. CHANGELOG block (`### Added — #461`) and prettier are carried by #462.

## Design

Follow the existing guard idioms in `tests/container-images/verify-runtime-packaging.mjs`:

1. **Helpers to reuse (path:line exemplars at 39ee22f):**
   - `parseStages(containerfile)` at `tests/container-images/verify-runtime-packaging.mjs:131` — splits on line continuations (`\`), builds `Map<string, string[]>` keyed by `AS <alias>` lower-cased; asserts every `FROM` is aliased, every instruction belongs to a stage. Exemplar:
     ```js
     // tests/container-images/verify-runtime-packaging.mjs:135-155
     pending = `${pending} ${continued ? line.slice(0, -1) : line}`.trim();
     stages.set(current, []);
     stages.get(current).push(instruction);
     ```
   - `assertRuntimeAppliesSecurityUpdates(containerfile, label)` at `:355` — already enforces the Dockerfile half: exactly one `RUN` in `runtime` with `apt-get update` + `apt-get upgrade`, `--error-on=any` on the update segment, `DEBIAN_FRONTEND=noninteractive` inline, both `-o Dpkg::...` options, `--no-install-recommends` + `-y`, `&&`-only chaining, `apt-get clean && rm -rf /var/lib/apt/lists/*` tail, before effective `USER`. Keep it; do not replace.
   - `expectPackagingRejected(containerfile, expectedFragment, check)` at `:160` — negative-control helper; reuse for workflow matrix negative cases.
   - Fixture pattern at `:470-510` for `securityRefreshFixture` / `securityRefreshInstruction` and `assert…` + `expectPackagingRejected` self-checks.

2. **New assertion — workflow matrix cache bypass (add to same file):**

   ```js
   // New function signature (modelled on assertRuntimeAppliesSecurityUpdates)
   function assertPublishWorkflowsBypassRuntimeCache(workflowText, label)
   // called twice: once per publish-images.yml, once per publish-platform-images.yml
   ```

   Behaviour:
   - **Parse, do not grep.** Prefer `yaml@2.9.0` (`import { parse } from 'yaml'`) — already in devDependencies — or extend the `parseStages`-style scanner to extract `jobs.*.strategy.matrix.include` rows and the `no-cache-filters:` build-step input. Decision: either is acceptable; lockfile-free (Q8 resolved in plan v2, §4.3 + §7/Q8). If scanning text, tolerate whitespace/comment variance but fail closed on structural drift.
   - **Allow-list Sets (Q9 resolved, M3):**
     ```js
     const WITH_RUNTIME = new Set(['control-plane', 'dashboard']); // must have noCacheFilters === 'runtime'
     const WITHOUT_RUNTIME = new Set(['proxy', 'worker-base']);     // must have absent/undefined, never a value
     ```
     For each workflow:
     - `role ∈ WITH_RUNTIME` ⇒ the `include` entry carries `noCacheFilters: runtime` (YAML value `"runtime"`) and the `docker/build-push-action` step carries `no-cache-filters: ${{ matrix.noCacheFilters }}` (workflow literal, not a role-specific string).
     - `role ∈ WITHOUT_RUNTIME` ⇒ the `include` entry has no `noCacheFilters` key at all (absent/undefined), and the step’s `no-cache-filters:` either absent or only the matrix expression is tolerated if the matrix value is undefined — treat any non-empty literal as failure.
     - Any role not in either Set ⇒ fail (`fail closed on new role`). Message must name the unexpected role and state the allow-lists, mirroring existing `assert()` style: `` `${label}: unexpected publish role '${role}' — update WITH_RUNTIME / WITHOUT_RUNTIME allow-lists` ``.
   - **Assert the build-step input exists** where the matrix declares it. For `publish-images.yml` (`jobs.images.steps`) and `publish-platform-images.yml` (`jobs.services.steps`), find the step with `uses: docker/build-push-action@…` and assert `with['no-cache-filters'] === '${{ matrix.noCacheFilters }}'` (exact literal after YAML parse). A hard-coded `runtime` literal on the step is rejected — it would pass the wrong role.
   - **Dockerfile stage spelling:** reuse/extend the existing `assertRuntimeAppliesSecurityUpdates` coverage; add an explicit `assert(parseStages(controlPlaneDockerfile).has('runtime'), '… must declare runtime stage')` and same for dashboard (already implied by current checks, but make the stage-name assertion explicit for the cache-filter contract).

3. **Ceiling comment:** Add a header comment above the new function, same voice as `assertRuntimeAppliesSecurityUpdates` at `:354-359`:
   ```
   // #461 (ADR-048): both publish workflows must pass no-cache-filters: runtime for their
   // service roles (control-plane/dashboard). A static read cannot prove the cache behaviour —
   // the publish run's inventory does — but it catches a deleted matrix value, a misspelled
   // stage, or a new role that was not classified.
   ```

4. **Fixtures + self-checks (same file, inline):**
   - Construct minimal YAML fixtures (as strings) covering:
     - **Positive:** publish-images fixture with four include rows (`proxy` bare, `control-plane`/`dashboard` with `noCacheFilters: runtime`, `worker-base` bare) + build step `no-cache-filters: ${{ matrix.noCacheFilters }}`; publish-platform-images fixture with three service rows (`proxy` bare, two with filter).
     - **Negative:** (a) `control-plane` row loses `noCacheFilters`; (b) `proxy` row gains `noCacheFilters: runtime`; (c) build step `no-cache-filters` literal changed to `runtime` or removed; (d) unexpected new role `api` without allow-list entry — each via `expectPackagingRejected(fixture, expectedFragment, assertPublishWorkflowsBypassRuntimeCache)` with the same `expectedFragment` wording the assertion emits.
   - Positive fixtures must call `assertPublishWorkflowsBypassRuntimeCache(positiveFixture, '<fixture>')` without throwing; negative fixtures must be routed through `expectPackagingRejected`.

5. **No branching on file existence:** Both workflows exist at 39ee22f; assert their presence with `readFileSync` outside the function (as existing code does for `containers/control-plane/Dockerfile` at `:540`).

## Dependencies

- **Depends on:** #475 (wave 2). The Containerfile template (`containers/runners/vllm/0.31.0/Containerfile` copied from `0.26.0`) proves the `FROM … AS runtime` idiom the guard names; landing before it would pin the guard on an unproven template. No code dependency beyond the template precedent — but sequencing is mandated by the milestone order `#413 → #475 → #461 → #462` (§3).
- **Blocks:** #462 (wave 4). #462’s sequencing proof (re-run publish after the guard is on the branch) is only unambiguous once this guard is green; otherwise “0 fixable rows” could be a cached `runtime` layer (plan v2 §4.4/H3). #462 must publish with this file on the milestone branch.
- **Shared groundwork this issue builds:** none new — it consumes `parseStages` / `expectPackagingRejected` harness from earlier waves. It adds the workflow-matrix harness future work can reuse.

## Validation

- [ ] `node tests/container-images/verify-runtime-packaging.mjs` exits 0 on the checkout (the CI step at `.github/workflows/ci.yml:126` `quality` job).
- [ ] Inline positive fixtures pass; each negative fixture is rejected with the expected fragment (same no-op-guard pattern used for `assertTrivySuppressionsExpire` at `:55-70` and `assertRuntimeAppliesSecurityUpdates` at `:460-500`).
- [ ] `make verify-runtime-packaging` or direct `node` invocation green; `make lint` / `make typecheck` green (touched file is JS with no new types, but gates still run).
- [ ] Manual negative probes (run once, do not commit):
  - Delete `noCacheFilters: runtime` from one `control-plane` include row in a temp copy of `publish-images.yml` → script must fail naming `control-plane` and `WITH_RUNTIME`.
  - Add `noCacheFilters: runtime` to `proxy` row → script must fail naming `proxy` and `WITHOUT_RUNTIME`.
  - Introduce a fake role `api` with no allow-list entry → script must fail with `unexpected publish role 'api'`.
- [ ] No new `package.json` / `package-lock.json` diff (`git diff -- --stat` shows only `tests/container-images/verify-runtime-packaging.mjs`).
- [ ] `git diff` shows no edits to `.github/workflows/publish-images.yml`, `.github/workflows/publish-platform-images.yml`, `containers/control-plane/Dockerfile`, `containers/dashboard/Dockerfile`.
- [ ] CI `quality` job (`typecheck / lint / test`) green on the PR — the `verify-runtime-packaging` step at `ci.yml:126` exercised the new assertions.

## References

- `docs/architecture/adrs/adr-048-build-time-security-updates.md` — Decision 1 cache bypass (`no-cache-filters: runtime` per service role) and Decision 4 static-guard ceiling; why 51 fixable rows → 0 after upgrade.
- `docs/architecture/adrs/adr-030-platform-image-signing-and-scanning.md` (as amended by ADR-048) — digest pins the base, published digest records the set; scan/sign non-goal.
- `.github/workflows/publish-images.yml` — matrix `include` rows (line ~210-240) and `no-cache-filters: ${{ matrix.noCacheFilters }}` step (line ~280); trust anchor comment.
- `.github/workflows/publish-platform-images.yml` — `services` matrix `include` (line ~40-60) and same step literal; `worker-base`/`worker` jobs have no filter.
- `containers/control-plane/Dockerfile:48,72-81` and `containers/dashboard/Dockerfile:54,70-71` — `FROM base AS runtime` stage and inline `DEBIAN_FRONTEND=noninteractive … --error-on=any … --force-confdef/--force-confold` spelling.
- `tests/container-images/verify-runtime-packaging.mjs:131,160,354-570` — `parseStages`, `expectPackagingRejected`, `assertRuntimeAppliesSecurityUpdates` + fixtures exemplar this issue extends.
- `.github/workflows/ci.yml:126` — `quality` job self-registration for this guard (no new wiring).
- `package.json:devDependencies` `yaml@2.9.0` — available parser (or use `parseStages` scanner; no new dep).
- `.omp/plans/m34-plan.md §4.3, §3, §7/Q8-Q10` — wave 3 design brief, allow-list Sets, lockfile-free decision.
- Baseline: publish run `49621887359` (`9c1c4a4`) artifacts `trivy-*-full-sarif` — 51 fixable rows per service image before ADR-048.

## Open questions

None. Q8 (YAML parse vs text scan) resolved: reuse `yaml@2.9.0` or `parseStages`-style scanner, lockfile-free. Q9 (no-other-role scope) resolved: allow-list `Set(['control-plane','dashboard'])` present / `Set(['proxy','worker-base'])` absent, fail closed on new role. Q10 (CI wiring) resolved: self-registering at `ci.yml:126`. Any new ambiguity → `**Decision (YYYY-MM-DD): …**` comment before wave 3.

## Proposed pipeline

`full` — `area/security` with executable behaviour: a failing CI guard on the publish path (wrong matrix value, misspelled `runtime` stage, or unclassified new role breaks `ci.yml:126` `quality` job). No spike or boundary add-ons; hard trigger `.github/**` read scope, not a union-based downgrade.
