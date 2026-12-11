# M29 project-lead decisions (approved 2026-12-11) — authoritative, override issue text where they conflict

1. `allowAutoMove` is OPTIONAL on `ModelConfigurationUpdateRequest` (absent = keep stored value) and optional on `ModelDetail` like its siblings. Additive-only contract change.
2. Footprint: add a small exported helper in `control-plane/src/services/memory-budget.ts` returning runner-scope bytes for one instance on one device (device/unknown-scope rows never used). #420's "imported, not re-implemented" acceptance line is relaxed for this.
3. Failure cooldown follows ADR-045: a FAILED move puts the (model, target) pair into cooldown — the policy takes a per-model set of excluded targets. Cooldown after an APPLIED move stays model-wide. ADR text corrected in #423 if needed.
4. #416 adds a read-only `isBusy(modelName)` to the move initiator (in-flight claims), so the policy skips busy models instead of retrying every tick.
5. Mode `off`: exactly one write is allowed on the transition into `off` (expiring PROPOSED records); zero writes in steady state.
6. On leader failover/promotion the pressure detector is seeded from the ledger's open episodes (preserving `since` and dismissal suppression); only devices without an open episode re-earn debounce.
7. Postgres down: tick treats mode as `off`, gauge shows `off`; GET/PUT mode API answer 503 (no fabricated `source: default`).
8. #416: the control plane strips/rejects client-asserted actors with a `system:` prefix (x-sardeenz-actor). Optionally a distinct audit action (e.g. `autoMoveModelInstance`).
9. Manual apply while a system move is APPLYING is allowed (admin initiated); the automatic tick waits on any APPLYING record. Documented in #423.
10. ModelDetail page shows `allowAutoMove` next to `pinned`.
11. #417 GET returns threshold constants until #421 switches GET to config; #420 stays route-free.

Plan facts: migrations — #417 takes `010-settings.sql`, #418 takes `011-add-allow-auto-move.sql`. No Rust mirror change needed for M29 types (proxy doesn't mirror them) — verify, don't assume.

## Added during #420 review (project lead, 2026-12-11)

12. Signal escalation: when an open `kv-pool` episode's device crosses the device-memory threshold, the episode switches to `device-memory`, keeping its original `since` (min-active timer not reset). Extends "device-memory wins" to open episodes.
13. Target projection counts in-flight holds: project `(totalBytes − availableBytes) + footprint` (not measured `usedBytes + footprint`) against the release target. Amend ADR-045 D4 wording.
14. Per-device target ordering: the rebalancer orders candidate target devices by available bytes (emptiest first) via an optional placement hook used only by the rebalancer; other placement callers unchanged. Amend ADR-045 D4 ("the existing strategy decides" → per-device order).

## Overnight operating rules (project lead, 2026-12-11, before going AFK)

- Spec gaps: orchestrator decides the option most consistent with ADR-045 + the issue, records it here as "O<n> (orchestrator)", and lists it in the issue status comment and final summary. Anything touching an Accepted ADR, security posture, or a contract break waits for the lead.
- Review rounds: one extra (4th) fix+review round allowed before parking an issue.
- Flake #427: if weights-extract is the sole `make test` failure and passes on isolated re-run, count the gate as pass, stated explicitly.
- O1 (orchestrator, #420 r2 L3): with tensorParallel>1 the rebalancer ranks a worker by the free-byte sum of its N emptiest eligible devices (as implemented); no overshoot because each device still passes the projection. ADR-045 D4 wording clarified accordingly.
- O2 (orchestrator, #420 r2 L2 → #421): escalation kv-pool→device-memory does NOT clear a DISMISSED record; a dismissal suppresses proposals until the episode closes, and escalation keeps the same episode (same `since`). Escalation stays immediate/one-way as implemented.
- O3 (orchestrator, #420): SARDEENZ_REBALANCE_MIN_ACTIVE_SECS is bounded 0..86400 (issue said ">= 0"); fail-loud bound on a reviewer's suggestion.
- O4–O26 (orchestrator, #421 blueprint candidates A–W, accepted as written): see the top of blueprint-421.md (ledger CAS via in-process lock + rev Lua CAS; persist-failure keeps local copy dirty; no TTL; retention rules; record↔episode by device key; same-tick re-propose; standing PROPOSED executed in automatic; cross-episode model exclusion; finish listener for failure reasons; apply passes no actor to start() — the hook audit line records the human, initiatedBy from assertedActor; proposed counted for automatic too; one event per reason per tick; mode off: breaker transitions silent; config bounds cooldowns 0–86400, breaker threshold 1–100, window 1–86400; recommendationId audit target key; gauges zeroed on follower/reset; mode read once per tick; unbound isBusy = busy; RebalanceStateChangedData.recommendationId format: uuid).
- O27 (orchestrator, #421 r1 MEDIUM-2 — FLAG FOR LEAD): a settings-store read FAILURE (Postgres down, decision 7) is treated as "frozen", not as a transition to `off`: no new proposals, no automatic starts, in-flight APPLYING still settled, but PROPOSED/DISMISSED records and episodes are NOT expired/dropped and the detector is not reset. Only an explicit stored `off` performs decision 5's expiry. GET still answers 503 as decided. Rationale: one Postgres blip must not discard an admin's dismissal or re-send no-target warnings; decision 7's intent (no moves while the mode is unknown) is kept.
- O28 (orchestrator, #421 r1 sec M1): once `start()` has resolved inside apply, any later NOT_LEADER / CAS conflict is converted to a non-retryable 500 naming the replacementInstanceId (warning logged), honouring the contract promise that NOT_LEADER means "nothing moved".
- O29 (orchestrator, #421 r1 LOW-1): an automatic start additionally requires that no MoveOperation exists for any model (defence in depth for one-move-at-a-time if a ledger APPLYING record was lost); consistent with decision 9 ("the tick waits").
- O30–O40 (orchestrator, #424 blueprint candidates A–K, accepted as written): ff the #424 branch to milestone-M29; one new failover integration file with exactly five cases driving real ReconciliationService.tick() on two graphs; scenario 5 asserts APPLIED|FAILED never APPLYING; no harness change; dev recipe ordering for worker placement; dev settings 16GiB/5GiB/50%/40%/debounce 1/min-active 0/tick 5s; one no-target observation then off; screenshots in docs/project/assets/; no run note; README index line. CI target: integration total=92.
