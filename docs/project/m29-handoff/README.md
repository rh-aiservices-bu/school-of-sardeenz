# M29 hand-off state (temporary — delete before the milestone PR)

This folder lets the M29 run (`/implement-milestone M29`) be resumed from a fresh cloud session
or a workstation if the original environment is lost. It is refreshed as work progresses.

- Branch: `milestone-M29`, pushed to `claude/hopeful-mendel-ie15z6`.
- `decisions.md` — project-lead decisions 1–14, overnight operating rules, and orchestrator
  calls (`O<n>`). Authoritative.
- `plan.md` — wave plan. `followups.md` — items routed to later issues / the PR text.
- `blueprint-<N>.md` — implementation blueprints for issues not yet integrated.
- `wip-<N>.patch` — the issue branch's diff against the milestone branch at the time of writing
  (`git apply docs/project/m29-handoff/wip-<N>.patch` on a branch cut from `milestone-M29` at
  the SHA named below). Issue branches themselves are local-only (session may push only to
  `claude/hopeful-mendel-ie15z6`).

## Status

| Issue | State                                                                                                                       | Where                |
| ----- | --------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| #415  | integrated, accepted                                                                                                        | `c87902a`            |
| #416  | integrated, accepted after rework                                                                                           | `c4590cb`, `d6c30eb` |
| #419  | integrated, accepted                                                                                                        | `8f13e60`            |
| #417  | integrated, accepted; integration-test fix                                                                                  | `783fcee`, `d0b209e` |
| #418  | integrated, accepted                                                                                                        | `d38c6a2`            |
| #420  | integrated (3 review rounds); verification + acceptance pending                                                             | `5cab1d7`            |
| #422  | integrated, accepted (live end-to-end verified)                                                                             | `a1d5b59`            |
| #421  | integrated, accepted (lead to ratify O27)                                                                                   | `aaffa95`            |
| #423  | ACCEPTED (r1: deploy PASS; conformance M1 = process-only O27 PR blocker, lows fixed in `39e341f`, no r2 run); verified PASS | `e49cc16`            |
| #424  | built (`3629221` on `feat/424-rebalancing-verification`, not pushed); in review; part 3 owner-run                           | —                    |

> **#424 safeguard:** its unmerged commit is saved as `patches/0001-*.patch` (base `78c901b`). To resume elsewhere: `git worktree add .claude/worktrees/issue-424 -b feat/424-rebalancing-verification 78c901b && git -C .claude/worktrees/issue-424 am ../../../docs/project/m29-handoff/patches/0001-*.patch`.

## Running the integration suite locally

No services in the cloud container by default. Start private ones (as root, data dir must be
traversable by `postgres`):

```bash
D=$(mktemp -d /tmp/pg.XXXX); chmod 755 $D; chown postgres $D
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D $D/pg -A trust -U sardeenz && \
  /usr/lib/postgresql/16/bin/pg_ctl -D $D/pg -o '-p 55433 -k $D' -l $D/pg.log start && sleep 2 && \
  /usr/lib/postgresql/16/bin/createdb -h $D -p 55433 -U sardeenz sardeenz"
redis-server --port 56380 --daemonize yes
SARDEENZ_DATABASE_URL=postgresql://sardeenz@127.0.0.1:55433/sardeenz \
SARDEENZ_REDIS_URL=redis://127.0.0.1:56380 npm run test:integration -w @sardeenz/control-plane
```
