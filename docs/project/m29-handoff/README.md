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

| Issue | State                                                                                      | Where                        |
| ----- | ------------------------------------------------------------------------------------------ | ---------------------------- |
| #415  | integrated, accepted                                                                       | `c87902a`                    |
| #416  | integrated, accepted after rework                                                          | `c4590cb`, `d6c30eb`         |
| #419  | integrated, accepted                                                                       | `8f13e60`                    |
| #417  | integrated, accepted; integration-test fix                                                 | `783fcee`, `d0b209e`         |
| #418  | integrated, accepted                                                                       | `d38c6a2`                    |
| #420  | integrated (3 review rounds); verification + acceptance pending                            | `5cab1d7`                    |
| #422  | review passed (round 2); integrates after #421                                             | `wip-422.patch` vs `d0b209e` |
| #421  | implementing (see blueprint-421.md; local worktree branch feat/421-rebalancer off 5cab1d7) | —                            |
| #423  | not started (needs #421)                                                                   | —                            |
| #424  | not started (parts 1–2 after #421; part 3 owner-run on a cluster)                          | —                            |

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
