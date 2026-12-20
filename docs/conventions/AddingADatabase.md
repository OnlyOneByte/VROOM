# Adding a database

VROOM runs on SQLite by default, or on Postgres when `DATABASE_URL` is a `postgres://` URL.
Each database is one entry in `DATABASES` (`backend/src/db/dialect/registry.ts`). Code outside
`backend/src/db/` never asks which database is running. It asks what the database can do,
through `dbCapabilities()` and `ACTIVE_DATABASE` in `backend/src/db/dialect/active.ts`, and it
writes SQL through the helpers in `backend/src/db/dialect/`.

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
| 3 | `db/dialect/sql.ts` | A `DialectSql` implementation: dates in UTC, JSON arrays, typed parameters, JSON merge patch, adding missing JSON entries, and `writerLock` (return `null` if the database needs none). |
| 4 | `db/<name>/schema.ts` | The table twins, built from `db/sqlite/schema.ts` the way `db/pg/schema.ts` builds the Postgres ones. |
| 5 | `drizzle-<name>/` and `drizzle.<name>.config.ts` | A migration folder and its drizzle config, next to `drizzle/` and `drizzle-pg/`. |
| 6 | `db/async-<name>.ts` | A connection adapter with the same transaction contract as `db/async-postgres.ts`: `mode: 'read' \| 'write'`, nested transactions as savepoints, raw `BEGIN`/`COMMIT` refused, and late queries refused and reported. |
| 7 | `db/boot.ts` | A `STARTUP` entry: `start` (open, migrate, finish setup) and `healthy`. The type requires one per database. |
| 8 | `db/` dialect branches | Each of these picks between SQLite and Postgres today, and a third database would silently get SQLite's branch. Give it its own: `schema.ts` (which table twins), `dialect/index.ts` (`rawAll`, `typed`, column defaults, `refreshPlannerStats`), `connection.ts` (the SQLite handle guard) and `app-context.ts` (`createPostgresAppContext`). |
| 9 | Ratchet-tolerated sites | `api/auth/lucia.ts` picks the Lucia adapter and session table. The JSON aggregation in `reminders/repository.ts`, `sync/status-read.ts` and `transfers/accept-records.ts`, and the JSON equality in `reminders/claim-expectation.ts`, test for Postgres. Each needs the new database's form until the JSON helpers in #3297 replace them. |
| 10 | `test-helpers/provider-contracts/database-subjects.ts` | A contract subject that opens a fresh, migrated database. `DATABASE_SUBJECTS` is typed per database, so type-checking fails until it exists. |
| 11 | CI | A lane like Backend Tests (Postgres), running `test-helpers/postgres-suites.txt` against the new database. |
| 12 | Docs | `docs/deployment.md` (the `DATABASE_URL` form and an example compose file), `architecture.md` and the README. |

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
| `walCheckpoint` | The database has a write-ahead log to checkpoint. `upkeep.checkpoint` and `upkeep.forceCheckpoint` are set exactly when this is true. | true | false | the kit's WAL checkpoint test |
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
database, add its lowercase label to that frontend type.

## Rules outside `db/`

- Branch on `dbCapabilities()` or `ACTIVE_DATABASE`, never on `ACTIVE_DIALECT` or
  `dialectFromUrl()`. `backend/src/__tests__/db-handle-imports.test.ts` counts both names
  outside `db/`, and its tolerated counts only go down.
- Write SQL through a `db/dialect/` helper. Add one there instead of a branch in a repository.
  `sqlite-only-sql.test.ts` keeps SQLite-only SQL inside `db/dialect/`.
- Type handles as `AppDb`, `AppTx` or `AppHandle` from `db/handle.ts`.

## Tests

The contract kit (`test-helpers/provider-contracts/database.ts`, run from
`provider-contracts.test.ts`) runs against each subject. It checks:
- the migrations build every table of the SQLite reference schema;
- each `DialectSql` helper gives the same answer on shared fixtures;
- error codes classify as unique, foreign-key and not-null from the database's own table;
- transaction semantics: commit, rollback, nested savepoints, raw transaction control refused,
  late queries refused, and the read and write modes;
- the upkeep queries run and the health check answers 1;
- the capability flags match behaviour.

Then run the Postgres suite list against the new database, and add its lane to CI.
