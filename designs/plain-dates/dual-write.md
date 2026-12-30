# Plain dates A3: dual write and backfill of insurance term dates (one-pager)

Release N's slice of the plain-dates work (vr-13c, wave A). From N on, every write of the six legacy
instant columns also writes the day column vr-A2 added next to it, and a backfill fills the
days for rows written before N or by an N−1 server. Nothing reads the day columns in N. Backup
5.0.0, the read switch, the Sheets layout, the contract and other date fields are later tickets.

D1 and D3–D6 of the wave-A HLD (`designs/plain-dates/hld.md`, PR #3502) stand as approved. Where
this page relies on the HLD's zone rule, it restates it. The decisions below are new.

| Legacy column (integer seconds; `bigint` on Postgres) | Day column (vr-A2) | Provenance column (new here) |
|---|---|---|
| `insurance_terms.start_date` | `start_day` | `start_day_from` |
| `insurance_terms.end_date` | `end_day` | `end_day_from` |
| `insurance_terms.cancelled_on` | `cancelled_day` | `cancelled_day_from` |
| `insurance_terms.first_due_date` | `first_due_day` | `first_due_day_from` |
| `insurance_term_vehicles.added_on` | `added_day` | `added_day_from` |
| `insurance_term_vehicles.removed_on` | `removed_day` | `removed_day_from` |

`*_day` here means whatever names vr-A2 committed. Each `*_day_from` is a nullable column of the
same type as its legacy column, added for both engines by one additive migration in N
(`drizzle/` and `drizzle-pg/`).

## The pair rule

A day and its `_from` make up a **pair**. A pair is written as one unit: `day = calendarDayIn(instant, zone)`
(`utils/time-zone.ts:53`) and `from = instant`, or both NULL when the instant is NULL. A pair is
**valid** when `from` equals the current legacy instant, NULL-safely. Expressed as a
column-to-column check that runs on both engines:

```sql
invalid(x) := (x_day_from IS NULL) <> (x IS NULL) OR x_day_from <> x
```

The pair's validity depends only on what the row holds now. It never compares day values, so it
works the same when the day doesn't change.

## (a) Write paths and the zone each one uses

Shared helpers go in `backend/src/api/insurance/term-days.ts`. `datePair(instant, zone)` returns
`{ day, from }`. `withDayPairs(values, zone)` adds a pair for each of the six keys present in a
values object, including keys set to `null`. Every path below sends its values through that
helper, so a legacy key is never written without its pair in the same `SET` or `VALUES`.

| # | Path (engine) | File:line | Legacy columns | How N also writes the pair |
|---|---|---|---|---|
| 1 | Create policy, add term (SQLite; Postgres fallback) | `insurance/repository.ts:262`, `:483` | start, end | `withDayPairs` on the insert values |
| 2 | Update term (SQLite; Postgres fallback) | `insurance/repository.ts:601-627` (`setFields`) | start, end | `withDayPairs(setFields)`, so only the keys being set get a pair |
| 3 | Term-car links (both) | `insurance/repository.ts:101` (`insertJunctionRows`) | added, removed (left NULL) | nothing to add: NULL with a NULL `from` is a valid pair |
| 4 | Structured sync (SQLite; fallback) | `insurance/structured-sync.ts:91`, `:247` (`termValues`) | first_due | `first_due` pair = the term's start pair (`first_due_date = start_date`). It is copied when that pair is valid. When the start pair is invalid (an N−1 write), `termValues` writes a NULL pair, which is invalid on purpose, so the backfill derives both pairs with the same owner-zone rule. `changed()` compares the `_from` too |
| 5 | One-statement create, add, update (Postgres) | `insurance/fast-routes.ts:79-130` → `insurance/write-plan.ts:72` (`NEW_TERM_DEFAULTS`: cancelled, first_due NULL), `:84` (`newTermValues`), `:267` (`termSetFields`) → `insurance/write-statement.ts:271` (`termCtes`) | start, end, cancelled, first_due | `withDayPairs` inside `newTermValues` and `termSetFields`. The defaults get NULL pairs. The planned term state carries the pairs |
| 6 | One-statement structured sync (Postgres) | `insurance/write-model.ts:200-211` (`applySync` → `termValues`) | first_due | same `termValues` as row 4 |
| 7 | One-statement car reset (Postgres) | `insurance/write-statement.ts:319-323` (`tvResets`) | added, removed → NULL | NULL pairs in the same `assignments(...)` |
| 8 | Restore, merge and replace, ZIP and Sheets (both) | `sync/restore.ts:870`, `:881`; rows from `sync/insurance-upgrade.ts:128` and `sync/restore.ts:498` | all six | the insert maps call `withDayPairs` with the backfill zone rule (owner = the restoring account). An incoming day or `_from` is never trusted. The backup format is unchanged |
| 9 | Dev seed | `scripts/seed.ts:302`, `:304` | start, end | `withDayPairs` with UTC |

These touch no legacy date column, so they don't change: `insurance/details-write.ts:209`
(deductible and limit), the share updates in `structured-sync.ts:258`, and the deletes in
`transfers/accept-records.ts:242`, `repository.ts:85`, `:95` and `:725`. The test-only raw insert in
`test-helpers/sweep-records.ts:103` stays legacy-only on purpose, because that's the shape of an
N−1 row.

**Request zone vs pricing zone.** The request zone is the body's `timeZone`, as parsed by
`knownTimeZoneOrNone` (`fast-routes.ts:44-47`) and taken off the body at `routes.ts:250`, `:381`,
`:426` and `fast-routes.ts:79`, `:99`, `:118`. The PWA always sends it
(`frontend/src/lib/services/insurance-api.ts:38`, `:52`, `:63`) along with local-noon instants
(`InsuranceTermForm.svelte:317`). The pricing zone is the one given to `termBillingMonths` and
`effectiveTermCost`. When the request carries an explicit premium it is deliberately `undefined`
(`routes.ts:444` into `repository.updateTerm`, `write-plan.ts:311` into `fits`), so the
repository's `timeZone` parameter *is* the pricing zone. Each route therefore resolves
`dayZone = timeZone ?? 'UTC'` once and passes it separately: as a new `dayZone` argument to
`create`, `addTerm` and `updateTerm`, and as `dayZone` on `CreateInput`, `AddTermInput` and
`TermEditInput`. Pairs use only `dayZone`, so changing pricing can never move a day. A request with
no zone gets UTC, the zone a bare `YYYY-MM-DD` input (`dateInput`, `utils/validation.ts:70`) is
parsed in. That matches how reminders treat a request without a zone (`docs/architecture.md:309-310`).

## (b) Telling an N−1 write from an N write

N−1 has no knowledge of `*_day` or `*_day_from`. Its Drizzle schema doesn't list them, so it
never writes them. N writes a legacy key only together with its pair. The two cases differ in
what the row holds afterwards:

- **N−1 changes an instant** (any value, same calendar day or not): `from` still holds the old
  instant, so `invalid(x)` is true. The stale day is never treated as current: the backfill
  re-derives it, and the later read switch can use the same predicate.
- **N−1 inserts a row:** `from` is NULL while the instant isn't, so the pair is invalid. The
  exception is a NULL instant, where the NULL/NULL pair is valid and correct.
- **N−1 leaves an instant alone, or writes back the exact value it held:** the pair stays valid.
  The day was derived from exactly that instant, so it is still right.
- **N writes**, including a write whose day doesn't change: it always sets `from = instant`
  with the day, so the pair is valid. Nothing ever nulls a day because the day "didn't change".
  The backfill only touches invalid pairs (see (c)), so an authoritative N day, derived from the
  request zone, is never overwritten or erased while its instant stands.

Both engines behave the same way, because the signal is in-row data and no trigger or session
state is involved. SQLite: each `UPDATE` is atomic under the single writer lock, including when an
N−1 and an N process share the file during a cut-over. Postgres (READ COMMITTED): a concurrent
`UPDATE` re-checks its `WHERE` against the newest row version, so the guards in (c) see a commit
that raced them. The one-statement path (row 5) writes the pair inside the same CTE as the
instant, so it can't commit one without the other.

## (c) Backfill

Code: `backend/src/db/plain-date-backfill.ts` exports `PLAIN_DATE_BACKFILL_VERSION = 1` and
`plainDateBackfillSteps(chunkSize = 500)`, a generator that yields drizzle `sql` built from
`sql.identifier` names only (rendered with `?` or `$n` per dialect) and receives the rows each read
returns. Two short drivers run it: `runPlainDateBackfillSync(db: bun:sqlite Database)` and
`runPlainDateBackfill(all: (q: SQL) => Promise<Row[]>)`.

| Table | Read (one chunk) | Cursor | Update key |
|---|---|---|---|
| `insurance_terms` | join `insurance_policies` → `users` for `users.time_zone`; `WHERE t.id > :cursor AND (invalid(start_date) OR invalid(end_date) OR invalid(cancelled_on) OR invalid(first_due_date)) ORDER BY t.id LIMIT :n` | last `id` read | `id` |
| `insurance_term_vehicles` | join `insurance_terms` → `insurance_policies` → `users`; `WHERE (tv.term_id, tv.vehicle_id) > (:t, :v) AND (invalid(added_on) OR invalid(removed_on)) ORDER BY tv.term_id, tv.vehicle_id LIMIT :n` | last `(term_id, vehicle_id)` read | `(term_id, vehicle_id)` (the primary key) |

The first chunk leaves out the cursor predicate. Keyset cursors over the primary key stay correct
while rows are added or deleted mid-run (no `OFFSET`), and both engines support the row-value
comparison. A table is done when a chunk comes back empty.

**Zone rule (approved, restated):** the day comes from the instant in the policy owner's
`users.time_zone` (`insurance_policies.user_id`; for a car link, the owner of its term's policy).
If that zone is NULL or isn't a valid IANA zone (`isValidTimeZone`), UTC is used. A NULL instant
gives a NULL pair.

**Guarding against a change after the read.** Each row in the chunk gets one `UPDATE`, run on its
own (no transaction):

```sql
UPDATE insurance_terms SET
  start_day      = CASE WHEN g_start THEN :day ELSE start_day END,
  start_day_from = CASE WHEN g_start THEN :read_start ELSE start_day_from END
  -- … one CASE pair for each column that was invalid when read
WHERE id = :id AND (g_start OR …)
-- g_x := x = :read_x AND x_day_from = :read_from
--        (`IS NULL` in place of `= :value` for a NULL read; JS chooses, so the SQL is the same on both engines)
```

A column is written only while both its instant and its `from` are still what the chunk read. A
newer N−1 write changes the instant and fails the guard. A newer N write sets `from` to the
instant, and since the read pair was invalid, `from` was different from the read instant, so it
fails too. That includes an ABA write back to the same instant. Skipped rows are counted and left
for the next run. The cursor moves on regardless, so a run always finishes.

**Idempotency.** The output depends only on (instant, owner zone), and a run touches only invalid
pairs. A second run finds no candidates and writes nothing. Two runs at once (two Postgres
instances booting together) race only through the guards: the loser's `UPDATE` matches zero rows.
There is no "done" marker to get out of step.

**Where it runs: at every boot, after migrations and before the server listens.** On SQLite it runs
in `boot.ts` `STARTUP.sqlite.start`, after `migrate` and `foldUserEmailCase` (`boot.ts:59-61`), on
the synchronous `bun:sqlite` handle. On Postgres it runs in `startPostgres` after
`start.migrate()` and `connect()` and before `refreshPlannerStats` (`boot.ts:33-43`), on the async
session. Once every pair is valid, a run is one empty read per table. If it fails, it logs a
warning and boot carries on: N reads no day, and the next boot retries. Selection comes from the
`invalid` predicate, not from a version marker, so no intermediate release is required. Every
release up to the contract ticket keeps the dual write and the boot run. An install that jumps
from N−1 straight to N+k gets the run at N+k's first boot. N−1 writes that land after the last N
instance has booted stay invalid (detected, never trusted) until the next boot. There's no worker:
nothing in N reads the day, so finishing at boot is enough, and the read switch inherits the same
boot run.

## (d) Templates: `migratedImage()` and `migratedPglite()`

- `backend/src/db/__tests__/migration-helpers.ts:157`: the cache key becomes
  `` `${dir}\0${PLAIN_DATE_BACKFILL_VERSION}\0${hash}` ``. After `applyMigrationsUpTo`, and only
  when `dir === MIGRATIONS_DIR`, it calls `runPlainDateBackfillSync(source)` before `serialize()`.
  Custom folders in `migration-helpers.test.ts` have no insurance tables, so they skip it.
  `openMigratedDatabase(dir?)` still returns a `Database` synchronously.
- `backend/src/db/__tests__/start-pglite.ts:69-87`: `snapshotKey(folder, migrations)` adds
  `PLAIN_DATE_BACKFILL_VERSION`. The `buildDataDir` prepare step runs `migrate` and then, only when
  `migrationsFolder === PG_MIGRATIONS`, `runPlainDateBackfill` over `drizzle(engine)`.
  `migratedPglite(folder?)`, `pgliteScope().migrated` and `withPglites` keep their signatures.

On empty templates the run is a no-op, but it runs the real SQL against the real schema. Any
column drift therefore fails the template build, and a test database matches what boot leaves.
Bump `PLAIN_DATE_BACKFILL_VERSION` whenever the steps' SQL or output changes, so cached templates
rebuild.

## (e) Rollback to N−1

**Kept:** every legacy value. N writes the six instants exactly as N−1 would (the pair is extra,
and no legacy value is computed from a day). The `*_day` and `*_day_from` columns and their values
also stay. N−1 never selects or writes them, and its inserts leave them NULL, which is allowed. The
migration journal row stays too: drizzle skips migrations it doesn't know, and nothing in this
slice is destructive.

**Lost:** freshness, not data. Pairs on rows that N−1 edits or inserts become invalid. They are
detected and re-derived at the next N boot, but with the owner-zone rule, so a day N had taken from
the request zone is replaced once N−1 changes its instant. Rows N−1 deletes, or replaces through
its own restore, take their pairs with them. Nothing user-visible changes, because no release up to
the read switch reads days.

## (f) Tests per engine

A ✓ in both columns means the suite runs on SQLite (`bun run test`) and on Postgres via PGlite
(listed in `src/test-helpers/postgres-suites.txt`). On Postgres the insurance suites run both the
one-statement path and the fallback, forced with `transactionPathSwitch()`
(`insurance/__tests__/transaction-path.ts`).

| Test (new unless noted) | What it proves | SQLite | Postgres |
|---|---|---|---|
| `insurance/__tests__/term-days-dual-write.test.ts` | Paths 1, 2, 4–7 write valid pairs. The day follows the request zone (`Pacific/Auckland` local noon) on an update with an explicit premium, where the pricing zone is `undefined`. No zone → UTC day. `first_due` pair = start pair | repository path | one-statement + fallback |
| same file, sweep | After every insurance body in `test-helpers/route-bodies.ts`, `count(*) WHERE invalid(x)` is 0 for all six columns (guard for a future write path) | ✓ | ✓ |
| `db/__tests__/plain-date-backfill.test.ts` | Legacy-only `UPDATE`/`INSERT` (raw SQL, as N−1 writes) → invalid → backfilled. A same-day instant change is still caught. An N day whose request zone differs from the owner zone survives a backfill. Zone rule: owner zone, NULL or invalid zone → UTC | ✓ | ✓ |
| same file, cursor | chunk size 2 across chunk boundaries. Several cars on one term, so the `(term_id, vehicle_id)` cursor carries over within a `term_id`. A row inserted behind the cursor waits for the next run | ✓ | ✓ |
| same file, guards | Using the generator, change the row between the read and the update: N−1-style instant change, N-style pair write, ABA back to the read instant. Each leaves the row alone and is counted as skipped | ✓ | ✓ |
| same file, idempotency | A second run writes 0 rows and the table dump is byte-identical. Two interleaved runs end in the same state | ✓ | ✓ |
| `sync/__tests__/restore-merge.test.ts` (extend) | Restored rows have valid pairs from the owner-zone rule. A forged `*_day` or `*_day_from` in the archive is ignored | ✓ | ✓ |
| `db/__tests__/migration-startup.test.ts` (extend) | SQLite boot backfills a file DB that holds legacy-only rows. A failing backfill logs and boot carries on | ✓ | — |
| `db/__tests__/migration-startup.test.ts` (extend, Postgres case) | `startPostgres` with PGlite backfills before returning | — | ✓ |
| `db/__tests__/migration-helpers.test.ts` (extend) | `openMigratedDatabase()` is still sync. The key changes with `PLAIN_DATE_BACKFILL_VERSION`. Custom folders still build | ✓ | — |
| `db/__tests__/start-pglite.test.ts` (extend) | The `migratedPglite` key changes with the version. Custom folders still build. The template has the new columns | — | ✓ |
| `insurance/__tests__/insurance-two-connections.test.ts` (extend; `test:postgres-locks`) | On real Postgres, a backfill update racing an N term update commits only the N pair | — | ✓ |

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Per-column provenance `*_day_from` (nullable, same type as legacy), valid iff equal NULL-safely | two-way | A later additive migration drops the six columns on each engine. Values can be derived from the legacy columns, so nothing is lost. No API or export reads them | nothing; trigger-based or marker-based schemes stay possible |
| Day from the request zone, passed as its own `dayZone`; no zone → UTC. Never the pricing zone | two-way | code only; nothing reads days in N | nothing |
| `first_due` pair copies the start pair | two-way | code only | nothing |
| Backfill at every boot, selected by `invalid()`, no done marker, no worker | two-way | code only; could add a worker later | nothing |
| Per-row `UPDATE` guarded on (instant, `from`) as read; chunk 500; keyset cursors | two-way | code only | nothing |
| One generator, sync and async drivers; templates run it for the app's own folders; version in both keys | two-way | test helpers only | nothing |
| Restore and seed derive pairs; incoming day fields are ignored | two-way | code only; the backup format is untouched | nothing |
| Boot failure in the backfill only warns | two-way | code only | nothing |

No new one-way decision. Rejected: comparing day values (it can't tell a write that keeps the day
from an N−1 write, which is the case (b) requires); triggers (SQLite and Postgres `UPDATE OF` can't
tell whether the day was also in the `SET`, so a trigger either keeps stale days or erases N's); an
`updated_at` stamp (N−1 sync writes don't bump it, car links have none, and it has one-second
resolution); a one-shot done marker (it misses N−1 writes after the run and would need an
intermediate release).
