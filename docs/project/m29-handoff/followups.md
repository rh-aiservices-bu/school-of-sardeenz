- From #415: L1 remove duplicated RebalanceStateChangedData comment in packages/contracts/.redocly.lint-ignore.yaml header (→ #423); L2 add format: uuid to RebalanceStateChangedData.recommendationId (→ #421). PR text: generated ModelDeploymentRequest.allowAutoMove required in TS (optional on wire); policy single-value enum vs issue "const"; identical-source-placement is 400 not 409 on apply.
- Flaky test: weights-extract.test.ts "entry-count-bound refuses more than 10 000 entries" ~4.5s vs 5s default under load → file backlog issue.
- From #416: system:* k8s usernames forwarded by BFF logged as service (documented); cross-script homoglyphs not folded (out of scope).
- From #418 blueprint: docs/usage/operations.md migration table ('The nine files') needs rows for 010 and 011 (→ #423).
- From #417 blueprint: settings table already exists in 001 (no updated_by); 010 adds the column via ALTER. INTEGRATION ORDER: #417 must be squash-merged BEFORE #418 (migrations apply only versions > max applied). PR text: report the issue-vs-code difference.
- #421: read allowAutoMove via repository or COALESCE(allow_auto_move,true) in SQL; consider auditing flag changes (deployment param source).
- Project-wide: control-plane server.ts setErrorHandler maps Fastify FST_ERR_CTP_* 4xx (malformed/empty JSON, **proto**) to 500 INTERNAL_ERROR — file backlog issue.
- #422 BFF: PUT mode requireRole('admin'); GET admin-readonly; actor only from verified session; pass through 400/503; SSE no change.
- From #419 acceptance: stale doc comments in runners/dev-worker/src/registration.ts:241-242,252-255 and **tests**/response-types.ts:66 omit the fleet-detected condition (→ #423); ADR/issue text should note configured fleet never nvml, partial read → simulated (→ #423). #420/#421 acceptance: consumers must check isMeasured(b) && !b.stale.
- Filed #426 (FST_ERR_CTP → 500) and #427 (weights-extract flake) in Backlog.
- (#422 blueprint) #423: add "Rebalancing" to dashboard/AGENTS.md src/pages/ row; i18n.md namespace table also lacks the existing `weights` row.
- (#422) PR note: e2e cannot cover the read-only role (harness runs AUTH_MODE=none); covered by BFF route + component tests.
- (#420 blueprint → #421) pass shared `placement` (index.ts:115) into policy; populate lastInferenceAt like reconciliation.ts:619-627; holdsByDevice from getReservationHolders; wrap MoveInitiationService.isBusy (throws when unbound); detector.reset() on leadership change.
- (#420 → #423) .env.example + deployment + docs for the 7 SARDEENZ_REBALANCE_* vars (and #417's mode var).
- Integration suite CAN run locally: private postgres16 + redis-server (see fix-417-v1.md for commands). Use it in every verification.
- (#418 accept) ModelDetail RTL test for both allowAutoMove branches + e2e mock echoing false (→ #423 or later); fallback-data flags show defaults (LOW, sibling flags too); audit log lacks boolean flag changes (pre-existing).
- (#420 r3 → #421) pass ledger episodes to the detector oldest-first (first row per device survives); rebuild the stored episode list from `open` (which includes `opened`) rather than deleting rows by match; `duplicates` = rows to drop, records untouched; survivor may be in `closed` on the same tick. Handle `escalated` (update the row's signal/figures; dismissal persists per O2).
- CHANGELOG prettier nit at the #417 entry line ~56 (pre-existing; fix at wrap-up consolidation).
- (#420 accept → #421) fix DetectorResult doc comment (rebalance-policy.ts ~:80-82): survivor may be in `closed` on the same tick; document "first row per device in input order survives".
- (#420 accept → #423 + lead) upgrade note: installs with SARDEENZ_POOL_PRESSURE_ENABLED=true and threshold ≤80 fail to boot until SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT is lowered; qualify ADR-045 line ~116 "an upgrade changes no behaviour".
- (#421 r1, deferred) DISMISSED→EXPIRED on episode close double-counts metrics and loses dismissal history (LOW-3); apply-in-off for ≤1 tick (L3); refused automatic start retried each tick adds an audit line per tick (L4 → #423 ops doc); Postgres-outage behaviour (O27) → #423 ops doc; advisory flapping risk → #423 ops doc.
- (#421 r2 lows, not fixed) N1 cached no-target reused after step-4 lifted exclusion (one-tick false warning); N2 breaker transitions announced while frozen + pressured gauge stale while frozen; N3 debounce counters kept through outage (doc in #423); N4 spec 500 description for apply should mention O28 case (→ #423 api docs/spec wording); nit reconciliation.ts:360-366 stale "reads as off" comment; two error log lines per tick during outage. → candidate follow-up issue at wrap-up.
- (#421 → PR text) apply calls start() without actor (human recorded by request audit line + initiatedBy); a stale PROPOSED can be applied during a Postgres outage (frozen); O29 pauses automatic starts while any MoveOperation exists.
- (#421 verify) rebalance_mode metric help text says 'off while settings store unreachable' — now frozen per O27 (wording fix; candidate follow-up issue); failure cooldown is per (model,target) per decision 3 — #423 docs must say so (issue table says per model).
- (#421 accept → #423 docs) document: frozen (O27) not visible on the gauge, logs only; O29 pauses automatic for the length of any manual move (no reason in GET); per-(model,target) failure cooldown; apply 500 (N4) wording; rebalance_mode metric help.
- Filed #429 (rebalancer follow-ups: refusal backoff L4, N1, N2, metric help, DISMISSED→EXPIRED accounting).
- Filed #430 (rebalancing page follow-ups).

## Wrap-up conditions from #423 acceptance (2026-12-11)

1. PR body lists O27 ratification as a **merge blocker** (ADR-045 says "Accepted" while D7 freeze is pending; if rejected, code + five docs change; settle reconciliation.ts:360 comment and metrics.ts:214 help text in the same pass).
2. Consolidate CHANGELOG: fold #415, #417–#422 per-issue entries into the consolidated ADR-045 entry (several now false: "no route or behaviour exists yet", "No balancing behaviour yet"); keep #416 `system:`-actor change as its own `### Changed` entry; add dev merge hash (O41) when known.
3. Re-check "verified by #424" claims in ADR-045, AGENTS.md, status.md, CHANGELOG once #424 is integrated.
4. Pad the M29 row in docs/project/status.md (prettier); nit: root AGENTS.md "Next: … those four issues" ambiguity.

## #424 deferred lows (review r3, 2026-12-11) — gate doc docs/project/m29-rebalancing-gate.md

- L-a: the Gate 2 BFF check (step G) is prose; wrap it in a waitfor loop (immediate run prints 000, 200 after ~3 s).
- L-b: step 2 failed-request rule fails any non-2xx outside the move window (load-induced 400s/timeouts before a move would FAIL); the issue only asks to record cutover failures. Owner to settle when running Gate 3.
- L-c: step 2 "early episode recorded as no-target" wording — say to keep load on; a proposal follows once models are ACTIVE 300 s.
- L-d: Gate 2 env table describes SARDEENZ_REBALANCE_MIN_ACTIVE_SECS as "no minimum episode age" (it filters candidates).

## #424 acceptance notes (2026-12-11)

- N1: gate doc Caveats sentence garbled (~:647-648). N2: scenario 5 FAILED branch treats only ERROR as terminal (never runs). N3: scenario 1 does not show B (not A) finished the move (optional, skipped).
- Fix before PR: L-b (failed-request rule), N1, and the "verified by #424" overstatement in AGENTS.md:102 and ADR-045 Status.
- CHANGELOG "covers 92" — confirm against the PR's CI line.
- Lesson: blueprints that prescribe a recipe should dry-run it and define pass criteria when asking for verdicts.
