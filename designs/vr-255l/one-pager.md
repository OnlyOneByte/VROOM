# vr-255l: FK index ratchet on both engines (one-pager)

Follow-up from audit vr-92lg (proposed in vr-5nnf and vr-y1hy). vr-rrhm, now on the base, added
the 8 missing FK lookup indexes (`drizzle/0070`, `drizzle-pg/0042`). This ticket adds a test that
stops a new FK column from arriving without an index. Size S, backend only, **test-only**: no
schema, migration, budget or allowlist-file change.

## Problem

Nothing stops the next FK child column from shipping without an index. Every FK action (CASCADE,
SET NULL) and every lookup on such a column scans the whole table, across every account on the
server. On SQLite that runs under the one write lock. vr-rrhm fixed the 8 known gaps, but only a
ratchet keeps the count from growing again.

## Change

One new file: `backend/src/db/__tests__/foreign-key-indexes.test.ts` (179 lines, cap is 800). A
draft is already on the branch so the TPM can read it. It passes, 12 tests in 5.6 s.

1. **Collecting FKs and their leading index**, one adapter per engine behind a small
   `Engine { exec, foreignKeys }` interface. Each FK becomes `{ column: 'table.column', led }`:
   - SQLite (`openMigratedDatabase()`, all `drizzle/` migrations): for each table in
     `sqlite_master`, `PRAGMA foreign_key_list` (row `seq = 0` is the child's first column),
     `PRAGMA index_list` filtered to `partial = 0`, `PRAGMA index_info` `seqno = 0` for the
     leading column, plus `PRAGMA table_info` `pk = 1` for the primary key's leading column.
   - Postgres (PGlite through `pgliteScope().migrated()`, all `drizzle-pg/` migrations): one
     query over `pg_constraint` (`contype = 'f'`, schema `public`) joined to `pg_attribute` on
     `conkey[1]`, with `EXISTS pg_index WHERE indkey[0] = conkey[1] AND indpred IS NULL`. The PK
     index is a `pg_index` row, so it counts without a special case.
   - Unique indexes count as a lookup index, as do non-unique ones. Only partial indexes, and
     indexes where the column isn't first, are rejected. This is what AC1 asks for.
2. **Allowlist** `FK_INDEX_ALLOWLIST: Record<'table.column', reason>` at the top of the file. It
   holds the 14 columns that fail today, the same 14 on both engines (probed: 80 FKs on 48
   tables, none multi-column):

   | Column | Reason |
   |---|---|
   | community_collector.added_by | single-row server table |
   | driver_backfills.created_by | short-lived undo batches, a few per car |
   | permission_overrides.set_by | provenance only, a few overrides per member |
   | role_assignments.granted_by | provenance only, a few assignments per member |
   | server_invites.created_by, .used_by | small server table of admin invites |
   | server_settings.ai_llm_provider_id, .ai_vision_provider_id, .community_collector_url_by, .updated_by | single-row server table |
   | share_notifications.person_id | only scanned on account delete; reads go through user_id |
   | trip_drafts.user_id | at most one short-lived draft per car |
   | vehicle_drivers.created_by | provenance only, a few drivers per car |
   | vehicle_shares.financials_shown_by | provenance only, a few shares per car |

3. **Tests, run once per engine** (`describeEngine('SQLite' | 'Postgres')`, a fresh migrated DB
   each time):
   - every FK child column leads a non-partial index or the PK, unless allowlisted (AC1);
   - every allowlisted entry is still an unindexed FK, so a stale entry fails and the list only
     shrinks (AC2). An entry whose column or FK no longer exists counts as stale too;
   - detector self-tests in a scratch DB: `DROP INDEX trips_driver_idx` gets reported as
     `trips.driver_id`; a partial replacement index, or a composite one the column isn't first in,
     still gets reported; `server_ai_usage.user_id` (led only by the composite PK) counts as led;
     a probe table with a two-column FK is judged by its first column only.
4. **Fail-first (AC3)**: with the `trips_driver_idx` line removed from scratch copies of
   `drizzle/0070` and `drizzle-pg/0042`, 8 of the 12 tests fail on both engines. The main test
   reports `trips.driver_id`, and the three self-tests that drop that index fail too. With the
   files restored, all 12 pass, and `git status` shows them unchanged.

## Not changed

- No schema, migration, `query-budgets.json` or debt file (AC4).
- Postgres runs on PGlite in the normal suite, like `migration-0069/0070.test.ts`. There's no
  `TEST_DB=postgres` file and no `postgres-suites.txt` entry.
- Adding indexes for any of the 14 allowlisted columns is out of scope. The stale-entry test
  makes whoever adds one delete its line.

## Rollout

Test-only. It runs in the normal backend suite in CI. A future PR that adds an FK without an
index fails with the `table.column` name, and the fix is either an index or an allowlist line
with a reason, both visible in review.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| 1 | Test-only ratchet in `src/db/__tests__/`, both engines in one file through an `Engine` adapter | two-way (the ticket specifies it) | Delete or split the file | nothing |
| 2 | Allowlist of the 14 current gaps lives in the test file, keyed `table.column` with a reason | two-way (the ticket specifies it) | Move to a JSON allowlist later | nothing |
| 3 | A unique index, or the PK, that the column leads counts as its index; partial and non-leading ones don't | two-way | Tighten the predicate (e.g. reject unique) and re-probe | nothing |
| 4 | Stale-entry check: an allowlisted column that is now indexed, or no longer an FK, fails | two-way (the ticket specifies it) | Relax to a warning | nothing |
| 5 | Postgres proof on PGlite in the normal suite, not a `TEST_DB=postgres` file | two-way | Add the file to `postgres-suites.txt` | nothing |
| 6 | Self-tests mutate a fresh migrated DB (`DROP INDEX trips_driver_idx`, probe tables), never the files | two-way | Change the probe index name if vr-rrhm's index is ever renamed | nothing |

## Questions for the TPM

- Are the 14 allowlist reasons acceptable as written, or should any of them get an index in a
  follow-up ticket instead (for example `trip_drafts.user_id` or `share_notifications.person_id`)?
- Is PGlite in the normal suite enough Postgres evidence, as it was for vr-rrhm?
