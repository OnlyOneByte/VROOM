# vr-drlu: plain index on vehicle_transfers.vehicle_id

Size S, area backend/data. Comes from audit vr-92lg (vr-5nnf). It is stacked after vr-rrhm (SQLite 0070, Postgres 0042).

## Problem
The only index on `vehicle_transfers.vehicle_id` is the partial unique index
`vehicle_transfers_pending_idx` (`WHERE status = 'pending'`). An FK action can't use a partial index,
so `DELETE FROM vehicles WHERE id = ?` scans the whole of `vehicle_transfers` to apply the FK's
ON DELETE action. SQLite's EXPLAIN QUERY PLAN shows `SCAN vehicle_transfers`.

## Change (already built on the branch, waiting for this approval)
1. **Schema.** `backend/src/db/sqlite/schema.ts:917` adds
   `index('vehicle_transfers_vehicle_idx').on(table.vehicleId)`. The Postgres schema mirrors it.
   `vehicle_transfers_pending_idx` and the other two indexes stay as they are.
2. **Migrations.** There is one additive migration per engine, each a single statement:
   - `backend/drizzle/0071_vehicle_transfers_vehicle_idx.sql`:
     ``CREATE INDEX IF NOT EXISTS `vehicle_transfers_vehicle_idx` ON `vehicle_transfers` (`vehicle_id`);``
   - `backend/drizzle-pg/0043_vehicle_transfers_vehicle_idx.sql`:
     `CREATE INDEX IF NOT EXISTS "vehicle_transfers_vehicle_idx" ON "vehicle_transfers" USING btree ("vehicle_id");`
   - drizzle-kit generated the snapshots (`meta/0071_snapshot.json`, `meta/0043_snapshot.json`) and the
     `_journal.json` entries offline. The only hand edit adds `IF NOT EXISTS`, the same as 0070/0042.
3. **File-size offset.** The index adds a line, and schema.ts may not grow past its shrink-only
   allowlist entry of 1217. The fix is a same-DDL refactor: `booleanFlag(name, default)` in
   `backend/src/db/sqlite/columns.ts` stands for `integer(name, { mode: 'boolean' }).notNull().default(d)`,
   and it replaces that pattern in 25 SQLite columns. That takes schema.ts to 1214, and the allowlist goes down to 1214.
   The DDL is unchanged: after the refactor, `bun run db:generate` and `db:generate:pg` both report "No schema changes".
4. **Test.** `backend/src/db/__tests__/migration-0071.test.ts` has these blocks:
   - The SQLite block migrates to 0070, seeds, then applies 0071. It checks that the index is plain,
     not partial, not unique, and leads with vehicle_id. It checks that the pending index is kept, that
     no column changed and that rows are kept. The plan for `DELETE FROM vehicles WHERE id = ?` must
     not contain `SCAN vehicle_transfers` and must use `vehicle_transfers_vehicle_idx`. The FK action
     must still clear the transfer's vehicle, and applying the migration twice must change nothing.
   - The PGlite block covers 0043 the same way (pg_index / pg_indexes), except the query plan.
   - The test runs in the normal suite, like migration-0070.test.ts, so `postgres-suites.txt` is unchanged.

## Not changed
Backup format, fixtures, restore, query-budgets.json, route code. Nothing is dropped or altered.

## Risks
- Building the index locks `vehicle_transfers` while it runs. The table is small (one row per
  transfer), so the build is near-instant.
- Migration number collision. 0071/0043 sit directly on vr-rrhm's 0070/0042. If another migration lands
  on dev first, this one gets renumbered before merge (two-way, the PR is unmerged).

## Decisions
| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| Add plain index `vehicle_transfers_vehicle_idx (vehicle_id)` with additive migrations 0071 / 0043 | one-way once on main (migrations on main can't be edited). Additive only, and reversed by a later DROP INDEX migration | one new migration | nothing: no data reshaped, backups unaffected |
| `CREATE INDEX IF NOT EXISTS` (hand edit of drizzle-kit output) | two-way | edit before merge | nothing |
| Offset line growth with the `booleanFlag` helper (same DDL, verified by db:generate "No schema changes") | two-way | inline the helper again | nothing |
| Lower the schema.ts allowlist from 1217 to 1214 | two-way | raise it in a later PR (shrink-only rule) | nothing |
| Keep vehicle_transfers_pending_idx (the uniqueness of pending transfers depends on it) | two-way (ticket-specified) | n/a | nothing |
