# Database Migration SOP

A `backend/src/db/sqlite/schema.ts` change is not done until a migration exists for it, in `backend/drizzle/` and in `backend/drizzle-pg/` (`bun run db:generate:pg`).

## Generating a migration

From `backend/`:

```
bun run db:generate
```

This writes `backend/drizzle/000N_*.sql`, `backend/drizzle/meta/000N_snapshot.json`, and an entry
in `backend/drizzle/meta/_journal.json`. Commit all three with the schema change.

Review the generated SQL before committing:

- drizzle-kit infers destructive statements (`DROP TABLE`, `DROP COLUMN`) from anything absent
  from the schema.
- It diffs against the **highest-numbered snapshot present in `meta/`**, so that snapshot must
  describe the current `schema.ts` — otherwise a generate re-emits DDL that already shipped. A
  hand-written DDL migration therefore needs a hand-written snapshot too (a data-only migration
  changes no schema and needs none). `migration-general.test.ts` guards the snapshot chain. With
  the chain intact, `db:generate` on an unchanged schema writes nothing and prints "No schema
  changes, nothing to migrate".

`runMigrations()` in `backend/src/boot.ts` applies pending migrations at every startup —
local `bun run dev`, prod, and `createTestApp()`. There is no manual apply step; `bun run db:init`
just invokes it standalone (plus `--seed` via `bun run db:seed`).

`runMigrations()` calls `migrateDatabase()` in `backend/src/db/boot.ts`, which starts the database
the target names. On SQLite, after the migrations, it also runs `foldUserEmailCase()` from
`backend/src/db/connection.ts`, which folds every `users.email` with `toLowerCase()`, the same fold
signup uses, because SQLite's `lower()` only folds A–Z. Postgres startup (`startPostgres()`) runs
no such fold. If two or more SQLite accounts fold to the same email, startup stops before changing
any email and lists their user ids; migrations that already ran stay applied. Change `users.email`
for all but one id in each group (see Production for running SQL) and restart.

## Rules

- **Never `drizzle-kit push`.** It diffs the live DB and applies the diff with no row in
  `__drizzle_migrations`, so the database and the migration folder silently disagree; with
  `strict: true` in `drizzle.config.ts` it also prompts to drop whatever it believes you removed.
- Never hand-edit a *generated* migration. Fix the schema and regenerate.
- Migrations are append-only. Never delete or renumber a migration that is on `main`; reverse
  it with a new one. The only exception is the release squash below, and it touches `dev`-only
  migrations alone.
- **Every constraint must live in `schema.ts`.** A hand-written `CREATE UNIQUE INDEX` appended to a
  migration file is invisible to drizzle-kit: it is absent from the snapshot, so the next
  regenerate neither preserves nor drops it — it simply never knows it existed. Partial indexes are expressible: `uniqueIndex(...).on(...).where(sql\`…\`)`.
- Drizzle decides what to apply by comparing each `_journal.json` `when` against the newest
  `created_at` in `__drizzle_migrations`, and applies everything greater. A hand-written migration
  (a data backfill that drizzle-kit cannot generate) therefore needs a journal entry whose `when`
  is higher than the previous entry's — a lower one is skipped forever on any DB that stops at the
  preceding migration.
- A data backfill that changes a column's *declared* type must also change `schema.ts` and ship a
  snapshot. An `UPDATE`-only backfill rewrites values and leaves the stored column type alone, and
  SQLite's loose typing hides the mismatch with `schema.ts`.
- Do not modify `__drizzle_migrations` by hand except to recover a DB bootstrapped by `drizzle-kit push`
  (see Production).

## Release squash

`main` is what production has applied. The migrations added on `dev` since the last release
are folded into one milestone migration per database before the release PR, so a release ships
one migration per database instead of one per PR.

1. On a branch from fresh `origin/dev`, with `origin/main` fetched, run from `backend/`:

   ```
   bun run db:squash <milestone_name>
   ```

   For each of `drizzle/` and `drizzle-pg/` it takes the journal entries after `origin/main`'s
   (stopping if `main`'s entries are not an exact prefix), and replaces them with one entry:
   - `NNNN_<milestone_name>.sql`, NNNN being the first squashed index, holding the squashed
     files' SQL in order, joined by `--> statement-breakpoint`. Backfills and hand-written DDL
     survive as written; nothing is regenerated.
   - The newest squashed snapshot, renamed to `NNNN_snapshot.json`, with `prevId` pointing at
     `main`'s newest snapshot. The other squashed snapshots are deleted.
   - The journal `when` is the highest squashed `when`. Production, which stopped at `main`'s
     last migration, applies it; a database that already ran the whole cycle skips it. The
     guard keeps every `dev` migration's `when` above `main`'s last one, so this holds. If it
     ever did not, the script raises the milestone's `when` to one above `main`'s, and a
     database that ran the whole cycle would then apply the milestone again and fail.

   A cycle of fewer than two migrations is left alone.
2. Fold the squashed migrations' `migration-NNNN.test.ts` files into one test for the
   milestone: apply up to `main`'s last migration, seed, apply the milestone.
3. Run the backend suite on SQLite and Postgres, and open the PR against `dev`. It must change
   no schema; CI's guard rebuilds both databases from the base and from the head and fails on
   any difference.
4. A local database that ran only part of the cycle tries to apply the whole milestone and
   fails on the DDL it already has, so delete and recreate it.

The guard runs in Backend Tests on every PR, push and merge-queue run (`bun run
db:check-migrations --shipped <ref> [--base <ref>]`; the shipped ref is `origin/main`, or the
previous `main` on a push to `main`):

- every journal entry, SQL file and snapshot on `main` must be byte-identical on the branch;
- every migration newer than `main` must have a journal `when` newer than `main`'s last one,
  or production would skip it;
- a PR that removes migrations must rebuild the same tables, columns, indexes, constraints,
  triggers, functions and views as its base on both databases;
- a merge of `main` into `dev` that brings in a hotfix migration must keep the SQL of every
  `dev`-only migration of its base byte-for-byte (under any name, so renumbering is fine), and
  must build the same schema as `main`'s migrations followed by those `dev` migrations.
  Renumbering gives each `dev` migration a new `when` above the hotfix's, so a local
  database that already ran them applies them again and fails: recreate it.

## Testing migrations

Tests live in `backend/src/db/__tests__/` and apply raw SQL to an in-memory SQLite DB — no disk,
no app startup. `migration-helpers.ts` provides `loadMigrations`, `applyMigration`,
`applyMigrationsUpTo`, `getTables`, `getColumnNames`, `getIndexNames`, `countRows`, `seedCoreData`.
`migration-general.test.ts` applies the full set in sequence, asserts the resulting table list
against the one derived from `schema.ts` itself (set equality both ways, so no hand-maintained
list to update) plus FK cascades, and checks the journal/snapshot bookkeeping.
`migration-000N.test.ts` covers one migration each; `migration-general.test.ts` fails by tag on any
migration missing its file. `migration-0000.test.ts` pins the baseline's table and index
inventories as set equality — that is what catches a lost index.

`schema-invariants.test.ts` holds what the database *enforces*, independent of which migration
introduced it: every partial index's predicate, every FK's delete action, every column default. Put
a new constraint's behaviour there, not in the migration's own file — it outlives the migration.

For a new migration, add `migration-000N.test.ts` asserting that it applies cleanly and that new
constraints/indexes exist, and that data seeded by `seedCoreData` after
`applyMigrationsUpTo(db, migrations, N - 1)` survives `applyMigration(db, migrations[N])`.

```bash
bun test --timeout 30000 src/db/__tests__/          # or the whole suite via `bun run validate`
```

## Backup / restore / sync impact

Every table and column is exported, validated, and restored through hand-maintained lists. Run
`bun test --timeout 30000 src/api/sync src/api/providers` after a schema change — drift guards
(`backup-table-coverage`, `restore-table-coverage`, `sheets-header-coverage`) fail by name on each
list you missed. What they point at:

| File | What to update |
|---|---|
| `backend/src/config.ts` | `TABLE_SCHEMA_MAP` + `TABLE_FILENAME_MAP`. A new table's CSV must also go in `OPTIONAL_BACKUP_FILES` — existing backups do not contain it, and a required-but-absent file fails the whole restore. |
| `backend/src/types.ts` | `BackupData` and `ParsedBackupData`. |
| `backend/src/api/sync/backup-read.ts` | `createBackup()` holds no per-table query: it picks a snapshot reader. Read the table in both, `readBackupInOneStatement()` (Postgres, one statement) and `readBackup()` (SQLite, one read transaction). |
| `backend/src/api/sync/backup-format.ts` | Check the table's FKs in `validateReferentialIntegrity()`. |
| `backend/src/api/sync/restore.ts` | `insertBackupData()` (FK order), `deleteUserData()`, and the per-table count in `ImportSummary`. |
| `backend/src/api/providers/services/google-sheets-service.ts` | `SHEET_HEADERS` (one entry per table, covering every column) and `SHEET_TABS` (the title of each tab, keyed like `SHEET_HEADERS`; `SHEET_NAMES` is derived from it and consumed by `createSpreadsheet` and `ensureRequiredSheets`). The `updateSpreadsheetWithUserData()` write fan-out is typed `Record<table key, rows>` and `readSpreadsheetData()` loops over `SHEET_TABS` and reads each tab with `readSheetData()`, both keyed by `SHEET_TABS`; `sheets-header-coverage.test.ts` guards the written tabs. |

`exportAsZip()` in `backup-service.ts` needs no per-table edit: its `backupEntries()` writes one CSV
for every snapshot key that has an entry in `TABLE_SCHEMA_MAP` and `TABLE_FILENAME_MAP`.
`backup.ts` holds no code of its own; it is a barrel that only re-exports from `backup-format.ts`,
`backup-read.ts`, `backup-service.ts` and `money-rescale.ts`.

`coerceRow()` in `backup-format.ts` derives CSV-string → JS-value coercion from Drizzle column
metadata, so most new columns need no mapping. Two cases to confirm with a round-trip test:

- `NOT NULL` boolean (e.g. `expenses.missedFillup`): empty CSV cells coerce to `false` via the
  generic `SQLiteBoolean` branch, and `createInsertSchema()` may reject `null` even when the column
  has a DB default.
- JSON column: `coerceRow` parses JSON strings, so the export must serialize the value as JSON,
  not `[object Object]`.

Round-trip tests live in `backend/src/api/sync/__tests__/`. See `BackupRestore.md`
for the coercion and validation pipeline in detail.

## SQLite-only and Postgres-only SQL

SQLite is the default database, and the server also runs on Postgres when `DATABASE_URL`
is a `postgres://` or `postgresql://` URL. Every construct only one of them understands belongs in
one place, `backend/src/db/dialect/`, where each database has its own version. Write these there,
as a helper, never inline in a repository or route.

SQLite-only:

- functions: `json_each`, `json_patch`, `json_group_array`, `strftime`, `unixepoch`,
  `julianday`, `randomblob`;
- `json_array(…)` and `json_object(…)`: Postgres has functions with these names, but they take
  different arguments, so the ratchet counts them too;
- `rowid`, `INSERT OR …`, `PRAGMA`, `sqlite_master`, and `SQLITE_*` error codes;
- `CROSS JOIN … ON` (Postgres rejects it; write `JOIN … ON`);
- `` sql`0` `` / `` sql`1` `` as a boolean;
- raw driver calls such as `db.all(sql…)`.

Postgres-only:

- functions: `json_agg`, `json_build_*`, `jsonb_*`, `json_object_agg`, `to_json`, `row_to_json`,
  and the `json_*` readers such as `json_array_elements`, `json_typeof` and `json_object_keys`
  (`json_array_length` exists on both, so it is not counted);
- `::jsonb` casts and `LATERAL` joins.

For JSON results use the dialect helpers: `jsonAggregate`, `jsonTuple`, `jsonRecord` and
`jsonEquals` (see `backend/src/db/dialect/sql.ts`).

`backend/src/__tests__/sqlite-only-sql.test.ts` enforces this. Its `BASELINE` holds today's count
per file and construct. A new site, or a higher count, fails with the file named. When you move a
site into the dialect layer, the test asks you to lower or delete its baseline entry.

CI's `Backend Tests (Postgres)` job runs three steps. The first two run on an
in-process Postgres (PGlite); the third runs against a real Postgres server, a service container
on the image `docs/examples/docker-compose.postgres.yml` pins, which the job reads from that file.
If any one fails, the job fails. `bun run test:postgres-suites` runs every backend suite listed in
`backend/src/test-helpers/postgres-suites.txt` under `TEST_DB=postgres`. `bun run test:postgres`
runs the raw analytics, insights and odometer SQL on Postgres. It captures each query on the seeded
SQLite garage, copies the tables into an in-process Postgres (PGlite), and compares the rows.
A query that fails is listed in `EXPECTED_FAILURES` with the issue that fixes it. A new failure,
or a listed one that now passes, fails the run. `bun run test:postgres-locks` runs the row-lock and
connection-pool tests, which need more than one real connection: the `*-two-connections.test.ts` files it
lists, `src/db/__tests__/postgres-pool-server.test.ts` and every `*race-server.test.ts` file. CI
points them at the service with `POSTGRES_LOCK_TEST_URL`; to run them locally, set it to the URL of a Postgres
server whose user may create databases, since each file creates a fresh one. Without it they skip,
but the script sets `REQUIRE_POSTGRES_LOCK_TEST=1`, so its run fails naming the variable instead. A
race test that fails on the real server fails the job.

## Production

- Prod runs `runMigrations()` on startup, so migrations deploy with the next container build.
  `backend/Dockerfile` copies `backend/drizzle/` and `backend/drizzle-pg/` into the image —
  uncommitted migration files do not ship.
- Recovering a DB bootstrapped with `drizzle-kit push` (no migration history): insert the already-applied
  migrations' rows before deploying new ones. The prod image ships no `sqlite3` binary, so run this
  against the mounted volume from the host. The path is the host side of the data volume
  (`DATA_PATH`, `./data` in the example stack):
  ```
  sqlite3 ./data/vroom.db "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('<sha256>', <when>);"
  ```
  `<sha256>` is `shasum -a 256 <migration_file>` and `<when>` is that migration's `when` from
  `_journal.json`. Only the highest `created_at` is consulted, so it gates every lower-numbered
  migration too.
