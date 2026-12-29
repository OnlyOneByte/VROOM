# vr-yq3u: Postgres image 17.6 → 17.12 (one-pager)

## Problem
Dependabot #3556 bumps `services.postgres.image` in `docs/examples/docker-compose.postgres.yml`
from `postgres:17.6-alpine` to `postgres:17.12-alpine`. That file is the self-hoster's opt-in
Postgres overlay, so it is a deployment contract and needs an approved design before it merges.
Per vr-xpmt the pin stays exact (`<major>.<minor>-alpine`) and every copy moves together.

## Where the image lives (inventory)
`rg -n "postgres:1[0-9]"` over the repo, excluding node_modules:

| File | Line | Role | After |
|---|---|---|---|
| `docs/examples/docker-compose.postgres.yml` | 16 | the one real pin, what self-hosters run | `postgres:17.12-alpine` |
| `.github/workflows/ci-cd.yml` | 114-160, 220-223 | `postgres-image` job reads the tag from the compose file above and feeds `backend-postgres` and `postgres-move-smoke` services; no literal tag | unchanged, follows the file |
| `backend/src/__tests__/deployment-examples.test.ts` | 373 | fixture: a second service on the *same* image | `postgres:17.12-alpine` |
| same | 381 | fixture: a service on a *different* image (`16.1-alpine`) | unchanged on purpose |
| same | 401 | negative case: an unpinned tag without `-alpine` | `postgres:17.12` (still rejected) |

No other compose file, doc page, README or workflow names a postgres tag. `docker-compose.yml`
(SQLite) has no Postgres service.

## Approach
Keep Dependabot's one-line change; move the two same-image test fixtures with it so no 17.6
tag remains. No workflow edit: CI already reads the image from the compose file, so CI on this PR
runs the Postgres suites, lock tests and SQLite→Postgres move smoke against 17.12.

## Self-hoster impact
- 17.6 → 17.12 is a minor release inside major 17: same on-disk format, no `pg_upgrade`, no
  dump/restore. `docker compose pull && up -d` restarts on the existing `vroom-postgres` volume.
- `PGDATA` stays `/var/lib/postgresql/data` in the 17.x images (the path change is 18+), so the
  volume mount is unchanged.
- Downgrade back to 17.6 is possible on the same data directory (minor releases share the
  format), which is why the bump is reversible.
- Risk to confirm: some 17.x minor release notes recommend a REINDEX for specific index types
  after upgrading. VROOM uses default btree indexes on text/integer columns; the TPM should
  confirm against the upstream 17.7–17.12 release notes (the container has no network to read
  them) before the "no action needed" release-note line ships.

## Release note
"Postgres image 17.6 → 17.12 (minor; no action needed)" — in the PR body; release-drafter builds
release notes from PRs, and the repo has no CHANGELOG file.

## Rollout
Merge into `dev` with the next release. CI green on the PR is the proof (Postgres suites + move
smoke run on the new image). No migration, no env var, no layout change.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Pin `postgres:17.12-alpine` exactly in the example compose file | two-way (what the ticket specifies; minor in-major, data dir format unchanged) | one-line revert; self-hosters who pulled can run 17.6 on the same volume | nothing |
| Leave `.github/workflows/ci-cd.yml` unchanged; CI keeps reading the tag from the compose file | two-way | none | nothing |
| Move same-image test fixtures to 17.12; keep the `16.1-alpine` different-image fixture | two-way | edit test fixtures | nothing |
| Release note says "no action needed" | two-way, pending TPM check of upstream REINDEX advisories | edit release notes | nothing |
