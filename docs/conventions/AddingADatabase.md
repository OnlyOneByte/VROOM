# Adding a database

VROOM runs on SQLite by default, or on Postgres when `DATABASE_URL` is a `postgres://` URL.
Each database is one entry in `DATABASES` (`backend/src/db/dialect/registry.ts`). Code outside
`backend/src/db/` asks what the database can do, through `dbCapabilities()` and
`ACTIVE_DATABASE` in `backend/src/db/dialect/active.ts`, and writes SQL through the helpers in
`backend/src/db/dialect/`. One file outside `db/`, `api/auth/lucia.ts`, still asks which
database is running. The ratchet tolerates it, and row 10 of the checklist covers it.

A third database is a bounded job, not a free one. Drizzle has no query builder that works on
every database, so the repositories are written against one builder type and each database
gets its own copy of the tables. In practice the candidates are the databases Drizzle has a
core for: MySQL and MariaDB (`drizzle-orm/mysql-core`). Proof that a database works comes from
the contract kit and the Postgres-style CI lane, not from the type checker.

## Checklist

| # | Where | What |
|---|---|---|
| 1 | `db/dialect/registry.ts` | A `DatabaseTarget` variant, `{ kind: '<name>'; … }`. Add it first: see [the target type](#the-target-type). |
| 2 | `db/dialect/registry.ts` | A `DATABASES` entry: `label`, `description`, `urlHint`, `schemes`, `target`, `describe`, `sql`, `upkeep`, `errorCodes` and `capabilities`. Setting every capability flag is covered [below](#capability-flags). |
| 3 | `db/dialect/sql.ts` | A `DialectSql` implementation: dates in UTC, JSON arrays, typed parameters, JSON merge patch, adding missing JSON entries, the JSON results (`jsonAggregate`, `jsonTuple`, `jsonRecord`, `jsonEquals`), and `writerLock` (return `null` if the database needs none). |
| 4 | `db/<name>/schema.ts` | The table twins, built from `db/sqlite/schema.ts` the way `db/pg/schema.ts` builds the Postgres ones. |
| 5 | `drizzle-<name>/`, `drizzle.<name>.config.ts`, `package.json` | A migration folder and its drizzle config, next to `drizzle/` and `drizzle-pg/`, and a `db:generate:<name>` script like `db:generate:pg`. `test-helpers/migration-guard.ts` checks only `drizzle/` and `drizzle-pg/`, and `MIGRATION_DIRS` in `test-helpers/migration-squash.ts` (used by `db:squash`) lists only those two, so add the new folder to both. |
| 6 | `db/async-<name>.ts` | A connection adapter with the same transaction contract as `db/async-postgres.ts`: `mode: 'read' \| 'write'`, nested transactions as savepoints, raw `BEGIN`/`COMMIT` refused, and late queries refused and reported. |
| 7 | `db/boot.ts` | A `STARTUP` entry: `start` (open, migrate, finish setup) and `healthy`. The type requires one per database. `start` gets a Postgres driver factory today, so the new database needs its own way for tests to inject a driver. |
| 8 | `db/` dialect branches | Each of these picks between SQLite and Postgres today. Give the new database its own branch: `schema.ts` (which table twins) and `dialect/index.ts` (`rawAll`, `typed`, column defaults, `refreshPlannerStats`), where it would otherwise get SQLite's branch. `connection.ts` refuses the SQLite handle with a message that names Postgres. `app-context.ts` needs a sibling of `createPostgresAppContext`. |
| 9 | `db/dialect/index.ts` error codes | `codeOf()` accepts only `SQLITE_*` codes and five-character SQLSTATEs, and `looksLikeDriverError()` knows only `SQLITE_` and `ERR_POSTGRES`. A driver with other codes, such as MySQL's `ER_DUP_ENTRY` (errno 1062), needs both taught to read them. Otherwise `classifyDbError` returns null and a constraint violation becomes a 500, whatever `errorCodes` says. |
| 10 | Ratchet-tolerated site | `api/auth/lucia.ts` picks the Lucia adapter and session table, and its `sessionFromRow` call fails type-checking until the new name is handled. |
| 11 | `test-helpers/provider-contracts/database-subjects.ts` | A contract subject that opens a fresh, migrated database. `DATABASE_SUBJECTS` is typed per database, so type-checking fails until it exists. |
| 12 | Test harness and CI | The Postgres lane is switched on by `TEST_DB=postgres`: `test-helpers/preload.ts` picks the test `DATABASE_URL` from it, and `ON_POSTGRES` in `test-helpers/http-client.ts` and `test-helpers/test-db.ts` picks the test database and its migrations. Add a `TEST_DB` value for the new database there, a script like `test:postgres-suites`, and a CI lane like Backend Tests (Postgres) that runs `test-helpers/postgres-suites.txt` against it. Test files that read `ON_POSTGRES` or `TEST_DB` treat every other value as SQLite (`git grep -l "ON_POSTGRES\|TEST_DB" backend/src` lists them), so each needs a branch for the new database. The Postgres lane runs PGlite in the test process; a database with no in-process build, such as MySQL, needs a service container in the CI job. |
| 13 | Docs | `docs/deployment.md` (the `DATABASE_URL` form and an example compose file), `architecture.md` and the README. |

The hidden `database` provider descriptors (`api/providers/domains/database/registry.ts`)
and `DIALECT_SQL` are built from `DATABASES`, so they need no edit.

## The target type

`DatabaseTarget` is a union with one variant per database. `STARTUP` in `db/boot.ts`, and each
descriptor's `target` and `describe`, take the variant whose `kind` matches the entry's name.
Without a variant, the entry's `target`, its `describe` and its `STARTUP` entry are all typed
against `never`. The errors then point at those places, not at the missing variant. So add the
variant before anything else.

## Capability flags

Every flag must be set, and must say what the database really does. The contract kit checks
each one against behaviour where it can.

| Flag | Meaning | SQLite | Postgres | Checked by |
|---|---|---|---|---|
| `insertionOrder` | `'rowid'` if rows sort by a hidden insertion counter, `'id'` to sort by the id column | `rowid` | `id` | the kit's insertion-order test |
| `walCheckpoint` | The database has a write-ahead log to checkpoint. `upkeep.checkpoint` and `upkeep.forceCheckpoint` are set exactly when this is true. Only SQLite can set it today: `checkpointWAL()` in `db/connection.ts` runs on the SQLite handle and reads SQLite's result shape. | true | false | the kit's WAL checkpoint test |
| `oneStatement` | A write can run inside a `WITH` clause, so the one-statement fast paths run. Those paths are written in Postgres SQL, so set it only if they all pass on the new database. | false | true | the kit's one-statement test, and the parity tests on each fast path |
| `rowLocks` | `SELECT … FOR UPDATE` and its weaker forms take row locks | false | true | the kit's row-lock test |
| `opensAtStartup` | The database opens only in `runMigrations`, so `appContext()` refuses before startup. Maintenance scripts run startup first. | false | true | `db/__tests__/postgres-scripts.test.ts` |

`query-budgets.test.ts` counts round trips on both databases. A database with
`oneStatement: false` takes the slower multi-statement paths, so it needs its own budgets.

## Don't rename a label

`label` is shown to people ("SQLite at …", "Postgres at …"), and the admin health endpoint also
sends `label.toLowerCase()` as `database`. The frontend types that field as
`'sqlite' | 'postgres'` (`frontend/src/lib/services/admin-api.ts`). Renaming an existing label
breaks that value without a type error. `api/admin/__tests__/admin-health.test.ts` catches it. When you add a
database, add its lowercase label to that frontend type and to the list in that test.

## Rules outside `db/`

- Branch on `dbCapabilities()` or `ACTIVE_DATABASE`, never on `ACTIVE_DIALECT` or
  `dialectFromUrl()`. `backend/src/__tests__/db-handle-imports.test.ts` counts both names
  outside `db/`, and its tolerated counts only go down.
- Write SQL through a `db/dialect/` helper. Add one there instead of a branch in a repository.
  `sqlite-only-sql.test.ts` keeps SQLite-only and Postgres-only SQL inside `db/dialect/`.
- Type handles as `AppDb`, `AppTx` or `AppHandle` from `db/handle.ts`.

## Tests

The contract kit (`test-helpers/provider-contracts/database.ts`, run from
`provider-contracts.test.ts`) runs against each subject. It checks:
- the migrations build every table of the SQLite reference schema;
- each `DialectSql` helper gives the same answer on shared fixtures;
- error codes classify as unique, foreign-key and not-null from the database's own table;
- transaction semantics: commit, rollback, nested savepoints, raw transaction control refused,
  late queries refused, and the read and write modes. The kit expects the adapter to throw the
  error classes the existing adapters share: `TransactionRolledBackError`,
  `RawTransactionControlError` and `TransactionEndedError` from `db/async-sqlite.ts`, and
  `UnsupportedTransactionOptionError` from `db/handle.ts`. Import them; don't define new ones;
- the upkeep queries run and the health check answers 1;
- the capability flags match behaviour.

Then run the Postgres suite list against the new database, and add its lane to CI.
