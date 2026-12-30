# Plain dates A3: dual write and backfill of insurance term dates (one-pager)

Release N's slice of the plain-dates work (vr-13c, wave A). From N on, every write of the six legacy
instant columns also writes the day column vr-A2 added next to it, and a backfill fills the
days for rows written before N or by an N−1 server. Nothing reads the day columns in N. Backup
5.0.0, the read switch, the Sheets layout, the contract and other date fields are later tickets.

D1 and D3–D6 of the wave-A HLD (`designs/plain-dates/hld.md`, PR #3502) stand as approved. This
page doesn't reopen them, and every rule it needs is written out here. The decisions below are new.

| Legacy column (integer seconds; `bigint` on Postgres) | Day column (vr-A2) | Provenance column (new here) |
|---|---|---|
| `insurance_terms.start_date` | `start_day` | `start_day_from` |
| `insurance_terms.end_date` | `end_day` | `end_day_from` |
| `insurance_terms.cancelled_on` | `cancelled_day` | `cancelled_day_from` |
| `insurance_terms.first_due_date` | `first_due_day` | `first_due_day_from` |
| `insurance_term_vehicles.added_on` | `added_day` | `added_day_from` |
| `insurance_term_vehicles.removed_on` | `removed_day` | `removed_day_from` |

`*_day` stands for whatever names vr-A2 committed. Each `*_day_from` is a nullable column of the
same type as its legacy column. One additive migration in N adds them, plus the staleness triggers
from (b), on both engines (`drizzle/` and `drizzle-pg/`). `drizzle/0042_audit_events.sql` and
`drizzle-pg/0014_audit_events.sql` set the precedent for hand-written triggers in a migration.

## The pair rule and the zone rule

A day and its `_from` make up a **pair**, and a pair is always written as one unit:
`day = calendarDayIn(instant, zone)` (`utils/time-zone.ts:53`) and `from = instant`, or both NULL
when the instant is NULL. A pair is **valid** when it matches the row's current legacy instant:

```sql
valid(x) := x_day_from IS NOT DISTINCT FROM x AND (x_day IS NULL) = (x IS NULL)
```

The same SQL runs on both engines. `IS [NOT] DISTINCT FROM` needs SQLite 3.39 or later, and Bun
ships 3.54.1. The check never compares day values. All writers below keep one invariant:
**`x_day_from` is either NULL or equal to `x`**. A `from` that holds some other instant never
reaches disk.

**Zone precedence.** This is a decision made on this page. The HLD file isn't in this checkout,
so this page doesn't claim the HLD set the rule. The rule copies the one reminders already ship
(`docs/architecture.md:298-311`):

1. An N request that carries a zone: the body's `timeZone`.
2. An N request with no zone: `UTC`. A bare `YYYY-MM-DD` input is parsed as UTC midnight
   (`dateInput`, `utils/validation.ts:70`), so UTC gives back the day the client typed. Reminders
   store `UTC` in the same case.
3. A write that has no request zone in hand (the backfill, structured sync without a valid start
   pair, restore, seed): the policy owner's stored `users.time_zone`, taken from
   `insurance_policies.user_id` (for a car link, through its term's policy). That's the zone the
   reminder scheduler already runs each account in. When the zone is NULL or fails
   `isValidTimeZone` (`utils/time-zone.ts:1`), `UTC` is used.

`ruleZone(ownerTimeZone)` in `insurance/term-days.ts` implements step 3, and every caller below
uses that one function.

## (a) Write paths and the zone each one uses

Helpers live in `backend/src/api/insurance/term-days.ts`. `datePair(instant, zone)` returns
`{ day, from }`. `withDayPairs(values, zone)` adds a pair for each of the six keys that a values
object holds, including keys set to `null`. Every path sends its values through one of these, so
a legacy key is never written without its pair in the same `SET` or `VALUES`.

| # | Path (engine) | File:line | Legacy columns | How N also writes the pair, and its zone |
|---|---|---|---|---|
| 1 | Create policy, add term (SQLite; Postgres fallback) | `insurance/repository.ts:262`, `:483` | start, end | `withDayPairs(values, dayZone)` |
| 2 | Update term (SQLite; fallback) | `insurance/repository.ts:601-627` (`setFields`) | start, end | `withDayPairs(setFields, dayZone)`, so only keys being set get a pair |
| 3 | Term-car insert (SQLite; fallback) | `insurance/repository.ts:101` (`insertJunctionRows`) | added, removed: not listed, so DB default NULL | nothing to add: the pair columns default to NULL too, and NULL/NULL is valid |
| 4 | Term-car insert (Postgres one-statement) | `insurance/write-statement.ts:307-316` (`tvInserts` → `tv_ins`) | added, removed: not listed, DB default NULL | same as row 3. `insertSelectFields` lists only term, car and premium, so no instant is written |
| 5 | Term-car reset (Postgres one-statement) | `insurance/write-statement.ts:319-323` (`tvResets`) | added, removed → NULL | NULL pairs in the same `assignments(...)` |
| 6 | Create, add, update term (Postgres one-statement) | `insurance/fast-routes.ts:79-130` → `insurance/write-plan.ts:72` (`NEW_TERM_DEFAULTS`: cancelled, first_due NULL), `:84` (`newTermValues`), `:267` (`termSetFields`) → `insurance/write-statement.ts:271` (`termCtes`) | start, end, cancelled, first_due | `withDayPairs(…, dayZone)` inside `newTermValues` and `termSetFields`. The defaults get NULL pairs. The planned term state carries the pairs, so row 8 sees them |
| 7 | Structured sync (SQLite; fallback) after create, add, update **and delete** | `insurance/structured-sync.ts:91`, `:247` (`termValues`). Callers: `routes.ts:262`, `:399`, `:454`, and `:503` (`syncStructuredInsurance(remaining)` on the surviving terms after a delete) | first_due | see "first_due" below |
| 8 | Structured sync (Postgres one-statement) | `insurance/write-model.ts:200-211` (`applySync` → `termValues` → `setTerm`). Callers: `write-plan.ts:186`, `:233`, `:379`, and `:391-406` (`planDeleteTerm`, the surviving terms) | first_due | same `termValues` as row 7 |
| 9 | Restore, merge and replace, ZIP and Sheets (both) | `sync/restore.ts:870`, `:881`; rows from `sync/insurance-upgrade.ts:128` and `sync/restore.ts:498` | all six | `withDayPairs` with `ruleZone(restoring account's zone)`. An incoming day or `_from` is never trusted, and the backup format is unchanged |
| 10 | Dev seed | `scripts/seed.ts:302`, `:304` | start, end | `withDayPairs` with `UTC` |

**first_due (rows 7 and 8, including the zone-less delete).** `termValues` sets
`first_due_date = start_date`, and it now also returns the `first_due` pair:

- When the term's start pair is valid, the start pair is copied as it is. The day stays in the
  zone that wrote the start, whichever request did.
- When it isn't, for example a term an N−1 server inserted, `datePair(start_date,
  ruleZone(ownerTimeZone))` is used. Sync never returns a NULL pair for a non-NULL instant.

`changed()` (`structured-sync.ts`, `write-model.ts`) also compares `first_due_day` and
`first_due_day_from`, so sync repairs an invalid `first_due` pair even when the instant hasn't
moved. The owner's zone comes from data sync already loads, so delete needs no request zone. The
fallback adds `users.time_zone` for `policy.userId` to the `Promise.all` at `structured-sync.ts:235`.
The one-statement path adds it to the snapshot `ownedSnapshot` (`fast-routes.ts:65`) reads, carried
on `PolicyState.policy`. A delete's sync therefore writes the same day for a surviving term on
both engines.

These touch no legacy date column and stay as they are: `insurance/details-write.ts:209`
(deductible and limit), the share updates at `structured-sync.ts:258`, and the row deletes
themselves (`transfers/accept-records.ts:242`, `repository.ts:85`, `:95`, `:725`, the `term_del`
and `tv_del` CTEs). The surviving rows a delete leaves behind are covered by rows 7 and 8. The
test-only raw insert at `test-helpers/sweep-records.ts:103` stays legacy-only on purpose, because
that's what an N−1 row looks like.

**Request zone vs pricing zone.** The request zone is the body's `timeZone`, parsed by
`knownTimeZoneOrNone` (`fast-routes.ts:44-47`) and taken off the body at `routes.ts:250`, `:381`,
`:426` and `fast-routes.ts:79`, `:99`, `:118`. The PWA always sends it
(`frontend/src/lib/services/insurance-api.ts:38`, `:52`, `:63`). The pricing zone is the one given
to `assertTermFits` and `fits`. On an update it is `undefined` exactly when `termEditPricing`
returns a `premium`. That happens only when the term already has premium expense rows and the
pricing inputs, `totalCost`, `monthlyCost`, `startDate` and `endDate`, are all unchanged
(`term-pricing.ts:54-60` `samePricing`, `:79-82`). Premium is then taken from the stored rows, and
`routes.ts:444` passes `undefined` into `repository.updateTerm` (whose `timeZone` parameter is
therefore the pricing zone). `write-plan.ts:311` passes `undefined` into `fits` the same way. That
request can still carry `startDate` and `endDate`, resent with the same instants. `setFields`
(`repository.ts:603-604`) and `termSetFields` then write `start_date` and `end_date`, so their
pairs need a zone even though pricing has none.

Each route therefore resolves `dayZone` = the request's `timeZone`, else `UTC` (precedence 1–2)
once, and passes it on its own path: as a new `dayZone` argument to `create`, `addTerm` and
`updateTerm`, and as `dayZone` on `CreateInput`, `AddTermInput` and `TermEditInput`. Pairs use
only `dayZone`, so no pricing branch can move or drop a day.

## (b) Telling an N−1 write from an N write

N−1's Drizzle schema doesn't list `*_day` or `*_day_from`, so it never writes them. N writes a
legacy key only together with its pair. Comparing `from` with the instant tells most cases apart,
but not an N−1 write that changes A → B → A: `from` would still read A. So N's migration adds a
**staleness trigger** that clears a pair whenever its instant changes without a matching `from`
in the same statement:

```sql
-- SQLite, one per legacy column (shown for start_date)
CREATE TRIGGER insurance_terms_start_day_stale AFTER UPDATE OF start_date ON insurance_terms
WHEN NEW.start_date IS NOT OLD.start_date AND NEW.start_day_from IS NOT NEW.start_date
BEGIN UPDATE insurance_terms SET start_day = NULL, start_day_from = NULL WHERE id = NEW.id; END;
-- insurance_term_vehicles: WHERE term_id = NEW.term_id AND vehicle_id = NEW.vehicle_id

-- Postgres, one BEFORE UPDATE OF <its legacy columns> FOR EACH ROW function per table
IF NEW.start_date IS DISTINCT FROM OLD.start_date
   AND NEW.start_day_from IS DISTINCT FROM NEW.start_date THEN
  NEW.start_day := NULL; NEW.start_day_from := NULL;
END IF;  -- … same for each legacy column; RETURN NEW
```

The trigger's own `UPDATE` sets no legacy column, so it can't fire itself again. The backfill
writes only pair columns, so it never fires the trigger either.

| Writer and change | Row afterwards | Result |
|---|---|---|
| N−1 changes an instant, same calendar day or not | trigger: day and `from` NULL | invalid, so the stale day is gone, not kept |
| N−1 changes A → B → A | NULL after the first write; the second changes the instant again with `from` NULL ≠ A, so it stays NULL | invalid; the old day doesn't come back |
| N−1 sets an instant to NULL | NULL/NULL | valid and correct |
| N−1 inserts a row | pair columns NULL (their default) | invalid when the instant isn't NULL |
| N−1 leaves an instant out, or writes back the value it held | trigger doesn't fire; pair unchanged | still valid. The day came from exactly that instant |
| N writes, including when the day stays the same | `from = instant` in the same `SET`, so the trigger's `WHEN` is false | valid. N never NULLs a day because it "didn't change", and the backfill skips valid pairs, so an N day stands until its instant changes |

This is how both engines behave. On SQLite the AFTER trigger runs inside the writing statement,
under the single writer lock, including when an N−1 process and an N process share the file
during a cut-over. On Postgres the BEFORE trigger rewrites the row version that statement
commits, so no commit can carry a new instant with an old `from`. That holds under READ
COMMITTED and inside the one-statement CTE (row 6) alike. Neither engine relies on session state,
and N−1 needs no change: the trigger lives in the database, so it also guards N−1 servers that
run after N's migration.

## (c) Backfill

Code: `backend/src/db/plain-date-backfill.ts` exports `PLAIN_DATE_BACKFILL_VERSION = 1` and
`plainDateBackfillSteps(chunkSize = 500)`. That's a generator that yields drizzle `sql` built only
from `sql.identifier` names (rendered with `?` or `$n` for each dialect) and receives the rows each
read returns. Two short drivers run it: `runPlainDateBackfillSync(db: bun:sqlite Database)` and
`runPlainDateBackfill(all: (q: SQL) => Promise<Row[]>)`.

| Table | Read (one chunk) | Cursor | Update key |
|---|---|---|---|
| `insurance_terms` | `t.id`, and for each column the instant and `from`, plus `p.user_id` and `u.time_zone` (join `insurance_policies` → `users`); `WHERE t.id > :cursor AND NOT (valid(start_date) AND valid(end_date) AND valid(cancelled_on) AND valid(first_due_date)) ORDER BY t.id LIMIT :n` | last `id` read | `id` |
| `insurance_term_vehicles` | `tv.term_id`, `tv.vehicle_id`, the two instants and their `from`, plus the owner and zone (join `insurance_terms` → `insurance_policies` → `users`); `WHERE (tv.term_id, tv.vehicle_id) > (:t, :v) AND NOT (valid(added_on) AND valid(removed_on)) ORDER BY tv.term_id, tv.vehicle_id LIMIT :n` | last `(term_id, vehicle_id)` read | `(term_id, vehicle_id)`, the primary key |

The first chunk leaves out the cursor predicate. Keyset cursors over the primary key stay correct
while rows are added or deleted mid-run, because there's no `OFFSET`, and both engines support the
row-value comparison. A table is done when a chunk comes back empty. The zone is
`ruleZone(u.time_zone)` (precedence 3). A NULL instant gives a NULL pair.

**Guarding against a change after the read.** Each row in the chunk gets one `UPDATE` of its own,
outside any transaction:

```sql
UPDATE insurance_terms SET
  start_day      = CASE WHEN g_start THEN :day   ELSE start_day      END,
  start_day_from = CASE WHEN g_start THEN :read_start ELSE start_day_from END
  -- … one CASE pair for each column that was invalid when read
WHERE id = :id AND (g_start OR …)
  AND EXISTS (SELECT 1 FROM insurance_policies p JOIN users u ON u.id = p.user_id
              WHERE p.id = insurance_terms.policy_id AND p.user_id = :read_owner
                AND u.time_zone IS NOT DISTINCT FROM :read_zone)
-- g_x := x IS NOT DISTINCT FROM :read_x AND x_day_from IS NOT DISTINCT FROM :read_from
-- insurance_term_vehicles: the EXISTS joins insurance_terms on term_id first
```

The day written is a function of only two inputs, the instant and the owner's zone. The update
commits only while both still hold their read values and `from` hasn't moved:

- **Legacy-only A → B → A between the read and the update, same owner and zone.** The trigger
  leaves `from` NULL, so the guard passes, and the day written is `calendarDayIn(A, zone)`. A fresh
  read would compute the same value, because the output doesn't depend on what happened in
  between. That's correct, not stale.
- **The same ABA while the owner switches zone** (for example through `reminders/routes.ts:331`
  `rememberTimeZone`), or while the policy changes owner: the `EXISTS` fails, zero rows change,
  and the pair stays invalid.
- **An N dual write in between,** with any instant, including A again: it sets `from = instant`,
  which isn't NULL. `g_x` fails, so N's pair is kept.
- **Any other legacy change in between:** the instant differs, and `g_x` fails.

On Postgres under READ COMMITTED the target row is re-checked against its newest committed
version. The `EXISTS` sees the zone as of the statement's start. A zone change that commits later
counts as happening after the backfill, which matches the rule for every pair: a day is fixed when
it is written, and no pair is re-derived because a zone changed. Rows that are skipped are counted
and stay invalid, so they're never trusted. The cursor moves on regardless, so a run always ends,
and the next boot picks the skipped rows up.

**Idempotency.** The output depends only on (instant, owner zone), and a run touches only invalid
pairs. A second run finds no candidates and writes nothing. When two runs overlap (two Postgres
instances booting together), they race only through the guards: both write the same value, or the
second write matches zero rows. No "done" marker exists to fall out of step.

**Where it runs: at every boot, after migrations and before the server listens.** On SQLite that's
in `boot.ts` `STARTUP.sqlite.start`, after `migrate` and `foldUserEmailCase` (`boot.ts:59-61`), on
the synchronous `bun:sqlite` handle. On Postgres it's in `startPostgres`, after `start.migrate()`
and `connect()` and before `refreshPlannerStats` (`boot.ts:33-43`), on the async session. Once
every pair is valid, a run costs one empty read per table. If it fails, it logs a warning and boot
carries on: N reads no day, and the next boot retries. Rows are selected by `valid()`, not by a
version marker, so no intermediate release is required. Every release up to the contract ticket
keeps the dual write, the triggers and the boot run. An install that jumps from N−1 straight to
N+k gets the run at N+k's first boot. N−1 writes that land after the last N instance has booted
are made invalid by the trigger and filled at the next boot. No worker is needed: nothing in N
reads the day, and the read switch inherits the same boot run.

## (d) Templates: `migratedImage()` and `migratedPglite()`

- `backend/src/db/__tests__/migration-helpers.ts:157`: the cache key becomes
  `` `${dir}\0${PLAIN_DATE_BACKFILL_VERSION}\0${hash}` ``. After `applyMigrationsUpTo`, and only when
  `dir === MIGRATIONS_DIR`, it calls `runPlainDateBackfillSync(source)` before `serialize()`.
  The custom folders in `migration-helpers.test.ts` have no insurance tables, so they skip it.
  `openMigratedDatabase(dir?)` still returns a `Database` synchronously.
- `backend/src/db/__tests__/start-pglite.ts:69-87`: `snapshotKey(folder, migrations)` adds
  `PLAIN_DATE_BACKFILL_VERSION`. The `buildDataDir` prepare step runs `migrate`, then, only when
  `migrationsFolder === PG_MIGRATIONS`, runs `runPlainDateBackfill` over `drizzle(engine)`.
  `migratedPglite(folder?)`, `pgliteScope().migrated` and `withPglites` keep their signatures.

On empty templates the run does nothing, but it still executes the real SQL against the real
schema and triggers. Column drift therefore fails the template build, and a test database matches
what boot leaves. Bump `PLAIN_DATE_BACKFILL_VERSION` whenever the steps' SQL or output changes, so
cached templates rebuild.

## (e) Rollback to N−1

**Kept:** every legacy value. N writes the six instants exactly as N−1 would: the pair is extra,
and no legacy value is computed from a day. The `*_day` and `*_day_from` columns, their values,
the triggers and the migration journal row all stay. Drizzle skips migrations it doesn't know,
N−1 never selects or writes the new columns, and nothing in this slice is destructive. Because
the triggers live in the database, they keep working under N−1. Pairs on rows N−1 doesn't touch
stay valid and correct.

**Lost:** freshness, not data. Every instant N−1 changes gets its pair cleared by the trigger in the
same statement, including an A → B → A round trip, so no stale or revived day survives the
rollback. Rows N−1 inserts have NULL pairs. After re-upgrading, the next N boot fills them with
precedence 3, so a day N had taken from the request zone is replaced by the owner-zone day once
N−1 has changed that instant. Rows N−1 deletes, or replaces through its own restore, take their
pairs with them. Nothing a user sees changes, because no release up to the read switch reads days.

## (f) Tests per engine

A ✓ in both columns means the suite runs on SQLite (`bun run test`) and on Postgres through PGlite
(listed in `src/test-helpers/postgres-suites.txt`). On Postgres the insurance suites run both the
one-statement path and the fallback, forced with `transactionPathSwitch()`
(`insurance/__tests__/transaction-path.ts`). Every test asserts the day value and the `from` value
as two separate expectations. A regression that sets `from` but leaves the day NULL, or writes the
wrong day, fails on the day assertion even when the pair passes `valid()`.

Fixture used throughout: Auckland local noon on 15 Jan 2025 is `A = 2025-01-14T23:00Z`. Its day is
`2025-01-15` in `Pacific/Auckland` and `2025-01-14` in UTC. The owner's `users.time_zone` is NULL
(so UTC) unless a test sets it.

| Test (new unless noted) | What it proves | SQLite | Postgres |
|---|---|---|---|
| `insurance/__tests__/term-days-dual-write.test.ts`, writes | Create, add and update with `timeZone: Pacific/Auckland` store `start_day = '2025-01-15'` and `start_day_from = A` (rows 1, 2, 6). No zone → `'2025-01-14'`. Car inserts and resets (rows 3–5) leave NULL/NULL | repository path | one-statement + fallback |
| same file, preserved premium | Create in Auckland with a `totalCost`, so premium expense rows exist. First assert that `termEditPricing(previous, rows, request).premium` is defined for the next request, which pins the branch. Then PUT the same `startDate`/`endDate` instants with `timeZone: Pacific/Auckland` and no pricing change. The update succeeds (the fit check ran with no zone), `start_day = '2025-01-15'`, `start_day_from = A`, and the premium rows keep their ids and amounts | repository path | one-statement + fallback |
| same file, same-day N change | Update the start from A to Auckland 09:00 on the same day (`2025-01-14T20:00Z`). `start_day_from` becomes the new instant and `start_day` stays `'2025-01-15'`, so the day is unchanged and the pair still valid | ✓ | one-statement + fallback |
| same file, first_due | After create, `first_due_day`/`_from` equal the start pair. A term inserted by raw legacy SQL (N−1 shape) with owner zone `Pacific/Auckland`, then an N edit that doesn't send `startDate`: `first_due_day = '2025-01-15'` and `first_due_day_from = A` (owner rule). Deleting a sibling term (routes.ts:503, write-plan.ts:391-406) repairs the surviving N−1 term's `first_due` pair the same way, with no request zone | ✓ | one-statement + fallback |
| same file, sweep | For each insurance body in `test-helpers/route-bodies.ts`, snapshot both tables before the request and compare after. Only rows the request inserted, or whose legacy instants changed, are asserted. Each must be valid and have `day = calendarDayIn(instant, requestZone ?? 'UTC')`, or for `first_due` the start day (or the owner-rule day when the start pair is invalid). The legacy-only fixture row from `sweep-records.ts:103` stays out of the assertion unless a request writes it | ✓ | ✓ |
| `db/__tests__/plain-date-trigger.test.ts` | Raw legacy `UPDATE`s as N−1 issues them: a same-day change, a NULL-ing, and A → B → A after an N Auckland write. Each leaves the pair NULL (NULL/NULL for the NULL case). After the ABA and a backfill, `start_day = '2025-01-14'`, not the revived `'2025-01-15'`. An N write that keeps the instant doesn't fire the trigger. Covers all six columns | ✓ | ✓ |
| `db/__tests__/plain-date-backfill.test.ts` | Legacy-only `INSERT`/`UPDATE` → invalid → backfilled to the owner-rule day. NULL and invalid zones → UTC. An N day whose request zone differs from the owner zone survives a backfill | ✓ | ✓ |
| same file, cursor | Chunk size 2 across chunk boundaries. Several cars on one term, so the `(term_id, vehicle_id)` cursor carries over within one `term_id`. A row inserted behind the cursor waits for the next run | ✓ | ✓ |
| same file, guards | Step the generator and change the row between the read and the update: (1) legacy A → B → A, same zone → day = `calendarDayIn(A, zone)`, row counted as written; (2) the same ABA plus the owner's zone set to Auckland → 0 rows, pair still invalid, and the next run writes `'2025-01-15'`; (3) an N dual write back to A → 0 rows, N's pair kept; (4) a legacy change to B → 0 rows; (5) the policy changing owner → 0 rows | ✓ | ✓ |
| same file, idempotency | A second run writes 0 rows, and the table dump is byte-identical. Two interleaved runs end in the same state | ✓ | ✓ |
| `sync/__tests__/restore-merge.test.ts` (extend) | Restored rows get pairs from the owner rule, with the day value asserted. A forged `*_day` or `*_day_from` in the archive is ignored | ✓ | ✓ |
| `db/__tests__/migration-startup.test.ts` (extend) | SQLite boot backfills a file DB that holds legacy-only rows. A failing backfill logs and boot carries on | ✓ | — |
| `db/__tests__/migration-startup.test.ts` (extend, Postgres case) | `startPostgres` with PGlite backfills before it returns | — | ✓ |
| `db/__tests__/migration-helpers.test.ts` (extend) | `openMigratedDatabase()` is still sync. The key changes with `PLAIN_DATE_BACKFILL_VERSION`. Custom folders still build | ✓ | — |
| `db/__tests__/start-pglite.test.ts` (extend) | The `migratedPglite` key changes with the version. Custom folders still build. The template has the new columns and the trigger function | — | ✓ |
| `insurance/__tests__/insurance-two-connections.test.ts` (extend; `test:postgres-locks`) | On real Postgres, a backfill update racing an N term update commits only N's pair, and a legacy update racing the backfill leaves the pair invalid | — | ✓ |

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Per-column provenance `*_day_from` (nullable, same type as legacy); valid iff equal to the instant NULL-safely and the day is NULL exactly when the instant is | two-way | a later additive migration drops the six columns on each engine. Their values derive from the legacy columns, so nothing is lost, and no API or export reads them | nothing |
| Staleness triggers (SQLite AFTER UPDATE OF, Postgres BEFORE UPDATE OF) clear a pair when its instant changes without a matching `from` | two-way | a later migration drops the triggers and the function. The migration guard only protects migrations already on `main`, and those can't be edited | nothing; the read switch and the contract can keep them or drop them |
| Zone precedence: request zone, else UTC for N requests; owner `users.time_zone`, else UTC, when no request zone is in hand | two-way | change `ruleZone` and bump `PLAIN_DATE_BACKFILL_VERSION`. To re-derive days already written, a migration NULLs every `*_day_from` and the next boot fills them all. That replaces request-zone days with the new rule's days, the same loss as (e). Nothing reads days before the read switch | nothing |
| Day from `dayZone`, passed separately from the pricing zone | two-way | code only | nothing |
| `first_due` pair: copy a valid start pair, else the owner rule; `changed()` compares the pair | two-way | code only | nothing |
| Backfill at every boot, selected by `valid()`, no done marker, no worker | two-way | code only; a worker can be added later | nothing |
| Per-row `UPDATE` guarded on (instant, `from`, owner, owner zone) as read; chunk 500; keyset cursors | two-way | code only | nothing |
| One generator with sync and async drivers; templates run it for the app's own folders; version in both keys | two-way | test helpers only | nothing |
| Restore and seed derive pairs and ignore incoming day fields | two-way | code only; the backup format is untouched | nothing |
| A failed backfill at boot only warns | two-way | code only | nothing |

No new one-way decision.

Rejected alternatives:

- **Comparing day values.** It can't tell an N write that keeps the day from an N−1 write.
- **Provenance without a trigger** (the previous draft). An N−1 A → B → A round trip makes an old
  day valid again.
- **A trigger that computes the day.** SQLite can't evaluate IANA zones.
- **A row-wide revision counter.** It would need a trigger anyway, and it adds a column per table
  for nothing more than "`from` is NULL" already says.
- **An `updated_at` stamp.** N−1 sync writes don't bump it, car links have none, and it has
  one-second resolution.
- **A one-shot done marker.** It misses N−1 writes that land after the run, and it would need an
  intermediate release.
