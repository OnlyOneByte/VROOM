# Plain dates A3: dual write and backfill of insurance term dates (one-pager)

Release N's slice of the plain-dates work (vr-13c, wave A). From N on, every write of the six legacy
instant columns also writes the day column vr-A2 added next to it, and a backfill fills the
days for rows written before N or by an N−1 server. Nothing reads the day columns in N. Backup
5.0.0, the read switch, the Sheets layout, the contract and other date fields are later tickets.

D1 and D3–D6 of the wave-A HLD (`designs/plain-dates/hld.md`, PR #3502) stand as approved. This
page doesn't reopen them. The decisions below are new.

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

A day and its `_from` make up a **pair**, and a pair is always written as one unit: a day and
`from = instant`, or both NULL when the instant is NULL. A pair is **valid** when it matches the
row's current legacy instant:

```sql
valid(x) := x_day_from IS NOT DISTINCT FROM x AND (x_day IS NULL) = (x IS NULL)
```

The same SQL runs on both engines. `IS [NOT] DISTINCT FROM` needs SQLite 3.39 or later, and Bun
ships 3.54.1. The check never compares day values. All writers below keep one invariant:
**`x_day_from` is either NULL or equal to `x`**. A `from` that holds some other instant never
reaches disk.

**Where a day comes from.** N writes take the day from the request, and D3 applies only to
backfilled legacy rows.

- **An N request:** `calendarDayIn(instant, dayZone)` (`utils/time-zone.ts:53`), where `dayZone`
  is the body's `timeZone`, or `UTC` when the body has none. A zone-less body's bare `YYYY-MM-DD`
  is parsed as UTC midnight (`dateInput`, `utils/validation.ts:70`), so its UTC day is the day the
  client sent. That day is authoritative: nothing re-derives it while its instant stands.
- **A legacy row** (written before N or by an N−1 server, so its pair is invalid), and only such
  a row: the day D3 gives. That covers the boot backfill in (c), the `first_due` fallback when the
  term's start pair is invalid, and restored archive rows, which carry no day.
  `backfillDay(instant, ownerTimeZone)` in `insurance/term-days.ts` is D3's one implementation,
  and all three call it. `ownerTimeZone` is the policy owner's `users.time_zone`
  (`db/sqlite/schema.ts:46`, the only per-account zone the schema holds), reached through
  `insurance_policies.user_id` (for a car link, through its term's policy). If D3 doesn't use a
  zone, the function ignores it, and the zone lock and guard in (c) cost one share lock per owner.

**D3, the approved backfill zone rule.** D3 is set, with its ambiguous-hour rule, in the wave-A
HLD (`designs/plain-dates/hld.md`, PR #3502). This page cites D3 rather than restating it, so the
HLD stays its one source and the two texts can't drift apart. This slice relies on one property
only: `backfillDay` is a pure function of the instant and, at most, the owner's stored zone. If D3
names any other stored input, (c) locks and guards it the same way as the zone. The build ticket
copies D3's worked cases, ambiguous hour included, into `D3_CASES` in (f) as literals, so the
tests check D3's own days and never recompute them.

## (a) Write paths and the zone each one uses

Helpers live in `backend/src/api/insurance/term-days.ts`. `datePair(instant, zone)` returns
`{ day, from }`. `withDayPairs(values, zone)` adds a pair for each of the six keys that a values
object holds, including keys set to `null`. `withBackfillPairs(values, ownerTimeZone)` does the
same with `backfillDay` for the legacy rows of row 9. Every path sends its values through one of these, so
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
| 9 | Restore, merge and replace, ZIP and Sheets (both) | `sync/restore.ts:870`, `:881`; rows from `sync/insurance-upgrade.ts:128` and `sync/restore.ts:498` | all six | `withBackfillPairs(values, ownerTimeZone)`, which calls `backfillDay` (D3) for each key held: an archive row is a legacy row with no request day. An incoming day or `_from` is never trusted, and the backup format is unchanged |
| 10 | Dev seed | `scripts/seed.ts:302`, `:304` | start, end | `withDayPairs` with `UTC`, as a zone-less N request |

**first_due (rows 7 and 8, including the zone-less delete).** `termValues` sets
`first_due_date = start_date`, and it now also returns the `first_due` pair:

- When the term's start pair is valid, the start pair is copied as it is. The day stays in the
  zone that wrote the start, whichever request did.
- When it isn't, the term is a legacy row (for example one an N−1 server inserted), so D3
  applies: `{ day: backfillDay(start_date, ownerTimeZone), from: start_date }`. Sync never
  returns a NULL pair for a non-NULL instant.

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

Each route therefore resolves `dayZone` = the request's `timeZone`, else `UTC` ("An N request"
above) once, and passes it on its own path: as a new `dayZone` argument to `create`, `addTerm` and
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
statement returns. It yields chunk reads, which run outside a transaction, and owner steps: `begin`,
the lock statements, the guarded `UPDATE`s and `commit`, which the driver runs as one transaction.
Two short drivers run it: `runPlainDateBackfillSync(db: bun:sqlite Database)`, which opens it with
`BEGIN IMMEDIATE`, and `runPlainDateBackfill(db: async drizzle session)`, which uses
`db.transaction` at READ COMMITTED.

| Table | Read (one chunk) | Cursor | Update key |
|---|---|---|---|
| `insurance_terms` | `t.id`, and for each column the instant and `from`, plus the owner `p.user_id` (join `insurance_policies`); `WHERE t.id > :cursor AND NOT (valid(start_date) AND valid(end_date) AND valid(cancelled_on) AND valid(first_due_date)) ORDER BY t.id LIMIT :n` | last `id` read | `id` |
| `insurance_term_vehicles` | `tv.term_id`, `tv.vehicle_id`, the two instants and their `from`, plus the owner (join `insurance_terms` → `insurance_policies`); `WHERE (tv.term_id, tv.vehicle_id) > (:t, :v) AND NOT (valid(added_on) AND valid(removed_on)) ORDER BY tv.term_id, tv.vehicle_id LIMIT :n` | last `(term_id, vehicle_id)` read | `(term_id, vehicle_id)`, the primary key |

The first chunk leaves out the cursor predicate. Keyset cursors over the primary key stay correct
while rows are added or deleted mid-run, because there's no `OFFSET`, and both engines support the
row-value comparison. A table is done when a chunk comes back empty. The day is D3's:
`backfillDay(instant, zone)`, with the zone read under the lock below. A NULL instant gives a NULL
pair. Every row the backfill writes is a legacy row, so D3 is the only rule it applies.

**Guarding against a change after the read.** The chunk's rows are grouped by owner, in owner id
order, and each group is one short transaction:

```sql
-- 1. Lock in the shared order, the owner's preferences row first (Postgres only: FOR SHARE)
SELECT 1 FROM user_preferences WHERE user_id = :owner FOR SHARE;
-- 2. Then the owner's users row, which holds the zone; this read is the zone used
SELECT time_zone AS zone FROM users WHERE id = :owner FOR SHARE;
-- 3. One UPDATE per row of the group, with days computed as backfillDay(:read_x, :zone)
UPDATE insurance_terms SET
  start_day      = CASE WHEN g_start THEN :start_day  ELSE start_day      END,
  start_day_from = CASE WHEN g_start THEN :read_start ELSE start_day_from END
  -- … one CASE pair for each column that was invalid when read
WHERE id = :id AND (g_start OR …)
  AND EXISTS (SELECT 1 FROM insurance_policies p JOIN users u ON u.id = p.user_id
              WHERE p.id = insurance_terms.policy_id AND p.user_id = :owner
                AND u.time_zone IS NOT DISTINCT FROM :zone)
-- g_x := x IS NOT DISTINCT FROM :read_x AND x_day IS NULL AND x_day_from IS NULL
-- insurance_term_vehicles: the EXISTS joins insurance_terms on term_id first
```

On SQLite the two lock reads have no `FOR SHARE`. `BEGIN IMMEDIATE` takes the one write lock
before them, so SQLite writes are already serialized. The `UPDATE` commits a pair only while
three things hold: the legacy instant is still the one read, the owner's zone is still the one the
day was computed with, and the day and `from` are still NULL.

**Lock order.** Preferences come first, as in every guarded path (`docs/architecture.md:208-222`,
rank 2), so a currency change (`settings/repository.ts:253`, `no key update`) or a restore
(`row-locks.ts:149`, `update`) either waits for the short owner transaction or makes it wait,
before either side holds anything else. Insurance writes take the same row with `key share`
(`insurance/write-statement.ts:493`), which doesn't conflict. The `users` row comes next, before any
car or insurance row. Nothing that writes `users` holds an insurance row while it waits: the
zone write (`reminders/repository.ts:391`) is one autocommit statement, the account purge locks
the `users` row (`auth/deletion-purge.ts:137-147`) while it holds cars but no insurance row, and
its cascade reaches the policies only at the `users` delete (`:327`), and the
auth, signup and admin updates touch no insurance row. The term and car-link rows the `UPDATE`s
lock come last, as rows under a car do. So the owner step adds no wait cycle. An owner with no
preferences row locks none at step 1, and the `users` row still pins the zone.

**Why no wrong day can commit.** The day written is `backfillDay(A, Z)`, where `A` is the instant
the guard just matched and `Z` the zone held under the lock. It is correct whenever the row, at
the moment the `UPDATE` commits, still holds instant `A` with a NULL pair and its owner still has
zone `Z`. That's exactly what a backfill run at that moment would compute.

- **SQLite.** Between `BEGIN IMMEDIATE` and `COMMIT` no other connection or process can write, and
  that includes an N−1 server sharing the file during a cut-over. A change before `BEGIN`,
  whether an ABA, a zone change or an N write, is already committed. The zone read sees it, and
  the guard sees the row's current instant and pair. So the `UPDATE` writes the current day or
  matches zero rows. A change after `BEGIN` waits for `COMMIT` (busy timeout), so it comes after
  the backfill.
- **Postgres: the zone changes while the `UPDATE` waits** (the interleaving: invalid A, owner UTC,
  an N−1 transaction holding the term row lock with A → B → A, and a zone change to Auckland). The
  zone change is an `UPDATE users`, which needs a lock that conflicts with the backfill's
  `FOR SHARE`. If it committed before step 2, step 2 reads Auckland: under READ COMMITTED a
  locking read waits for an in-flight update and returns the newest committed version. The
  `UPDATE`'s snapshot, taken later, sees Auckland too, and the day is D3's for Auckland. If it
  starts after step 2, it waits until the backfill commits. The order is then N−1's ABA, the
  backfill with UTC, and only then the zone change. That's the serial outcome of a backfill run
  just before the change, and no pair is re-derived because a zone changed later. In neither case
  can the `EXISTS` see a zone the lock doesn't hold.
- **Postgres: an instant changed A → B → A while the `UPDATE` waits** on N−1's term row lock.
  When N−1 commits, Postgres re-checks the guard on the newest row version. The trigger left the
  pair NULL at B, and it stayed NULL at A, so `g_x` holds. The zone is pinned, so the day is
  `backfillDay(A, Z)`, the same as a backfill that starts after the ABA. If N−1 rolls back, the
  row is unchanged and the same holds.
- **An N dual write in between,** on either engine and with any instant, including A again: it
  sets day and `from`, so `x_day IS NULL AND x_day_from IS NULL` fails and N's pair is kept.
- **Any other legacy change in between:** the instant differs from `:read_x`, and `g_x` fails.
  A change of the policy's owner makes `p.user_id = :owner` fail.

Rows that are skipped are counted and stay invalid, so they're never trusted. The cursor moves on
regardless, so a run always ends, and the next boot picks the skipped rows up.

**Idempotency.** The output depends only on the instant and the owner's zone, and a run touches
only invalid pairs. A second run finds no candidates and writes nothing. When two runs overlap (two
Postgres instances booting together), their owner steps for one owner share the `FOR SHARE` locks
and meet at the row lock. The second re-checks `x_day IS NULL` after the first commits and matches
zero rows. No "done" marker exists to fall out of step.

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
D3, so once N−1 has changed an instant, the day N took from the request is replaced by D3's day
for the new instant. Rows N−1 deletes, or replaces through its own restore, take their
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
unless a test sets it. A legacy row's expected day is never computed in a test: it is the literal
from `D3_CASES` (`insurance/__tests__/d3-cases.ts`), a table of (instant, owner zone, day) copied
from D3's text, including its ambiguous-hour cases.

| Test (new unless noted) | What it proves | SQLite | Postgres |
|---|---|---|---|
| `insurance/__tests__/term-days.test.ts` | `backfillDay` returns each `D3_CASES` day, including the ambiguous hour and a NULL owner zone. `datePair(A, 'Pacific/Auckland')` is `{ day: '2025-01-15', from: A }` | ✓ | ✓ |
| `insurance/__tests__/term-days-dual-write.test.ts`, writes | Create, add and update with `timeZone: Pacific/Auckland` store `start_day = '2025-01-15'` and `start_day_from = A` (rows 1, 2, 6). No zone → `'2025-01-14'`. Car inserts and resets (rows 3–5) leave NULL/NULL | repository path | one-statement + fallback |
| same file, preserved premium | Create with `timeZone: UTC` and a `totalCost`, so premium expense rows exist, and assert `start_day = '2025-01-14'` first. Then assert that `termEditPricing(previous, rows, request).premium` is defined for the next request, which pins the branch. Then PUT the same `startDate`/`endDate` instants with `timeZone: Pacific/Auckland` and no pricing change. The update succeeds (the fit check ran with no zone), `start_day` moves to `'2025-01-15'` with `start_day_from = A` (and the end pair likewise), so a no-op that skipped the pair fails, and the premium rows keep their ids and amounts | repository path | one-statement + fallback |
| same file, same-day N change | Update the start from A to Auckland 09:00 on the same day (`2025-01-14T20:00Z`). `start_day_from` becomes the new instant and `start_day` stays `'2025-01-15'`, so the day is unchanged and the pair still valid | ✓ | one-statement + fallback |
| same file, first_due | After create, `first_due_day`/`_from` equal the start pair. A term inserted by raw legacy SQL (N−1 shape) with owner zone `Pacific/Auckland`, then an N edit that doesn't send `startDate`: `first_due_day` is the `D3_CASES` day for (A, Auckland) and `first_due_day_from = A`, because the start pair is invalid. Deleting a sibling term (routes.ts:503, write-plan.ts:391-406) repairs the surviving N−1 term's `first_due` pair the same way, with no request zone | ✓ | one-statement + fallback |
| same file, sweep | For each insurance body in `test-helpers/route-bodies.ts`, snapshot both tables before the request and compare after, one entry per (row key, column) date pair: `id` or `(term_id, vehicle_id)`, times its legacy columns. A pair counts as written when its row is new, or when its instant, day or `from` differs from before. Only written pairs are asserted, each on its own: valid, and `day = calendarDayIn(instant, requestZone ?? 'UTC')`, or for `first_due` the start day when the start pair is valid, else the `D3_CASES` day. Untouched pairs on the same row aren't asserted. So the add-term body (`route-bodies.ts:92-98`) on the policy seeded at `sweep-records.ts:98-106` passes: the surviving legacy term's `first_due` pair is written and asserted, and its untouched, still-invalid start and end pairs are not. A rewrite to the same instant in a new zone shows no instant diff, so the preserved-premium test covers that case | ✓ | ✓ |
| `db/__tests__/plain-date-trigger.test.ts` | Raw legacy `UPDATE`s as N−1 issues them: a same-day change, a NULL-ing, and A → B → A after an N Auckland write. Each leaves the pair NULL (NULL/NULL for the NULL case). After the ABA the pair is NULL/NULL, so N's `'2025-01-15'` isn't revived. A backfill then writes the `D3_CASES` day for A with `from = A`. An N write that keeps the instant doesn't fire the trigger. Covers all six columns | ✓ | ✓ |
| `db/__tests__/plain-date-backfill.test.ts` | Legacy-only `INSERT`/`UPDATE` → invalid → backfilled to the `D3_CASES` day, with `from` equal to the instant. An N day whose request zone differs from the owner zone survives a backfill | ✓ | ✓ |
| same file, cursor | Chunk size 2 across chunk boundaries. Several cars on one term, so the `(term_id, vehicle_id)` cursor carries over within one `term_id`. A row inserted behind the cursor waits for the next run | ✓ | ✓ |
| same file, guards | Step the generator and change things between the chunk read and the owner step: (1) legacy A → B → A, same zone → the `D3_CASES` day for (A, UTC), row counted as written; (2) the same ABA plus the owner's zone set to Auckland → the day for (A, Auckland), because the zone is read under the lock; (3) an N dual write back to A → 0 rows, N's pair kept; (4) a legacy change to B → 0 rows; (5) the policy changing owner → 0 rows. Then step to just after the lock reads and change the zone through the test's own handle on the database, so the guard is all that stands between it and the `UPDATE`: 0 rows, pair still invalid | ✓ | ✓ |
| same file, SQLite writer lock | Hold the generator inside an owner step. A second `bun:sqlite` connection on the same file, with `busy_timeout` 0, gets `SQLITE_BUSY` on both a legacy `UPDATE` of the term and an `UPDATE users SET time_zone`. After `COMMIT` both succeed, and the pair the backfill wrote is cleared by the trigger for the instant change and kept for the zone change | ✓ | — |
| same file, lock order | Every owner step's statements, in order: the preferences lock, then the `users` lock, then the `UPDATE`s. On Postgres the two locks carry `FOR SHARE` | ✓ | ✓ |
| same file, idempotency | A second run writes 0 rows, and the table dump is byte-identical. Two interleaved runs end in the same state | ✓ | ✓ |
| `sync/__tests__/restore-merge.test.ts` (extend) | Restored rows get pairs from D3, with the `D3_CASES` day asserted. A forged `*_day` or `*_day_from` in the archive is ignored | ✓ | ✓ |
| `db/__tests__/migration-startup.test.ts` (extend) | SQLite boot backfills a file DB that holds legacy-only rows. A failing backfill logs and boot carries on | ✓ | — |
| `db/__tests__/migration-startup.test.ts` (extend, Postgres case) | `startPostgres` with PGlite backfills before it returns | — | ✓ |
| `db/__tests__/migration-helpers.test.ts` (extend) | `openMigratedDatabase()` is still sync. The key changes with `PLAIN_DATE_BACKFILL_VERSION`. Custom folders still build | ✓ | — |
| `db/__tests__/start-pglite.test.ts` (extend) | The `migratedPglite` key changes with the version. Custom folders still build. The template has the new columns and the trigger function | — | ✓ |
| `insurance/__tests__/insurance-two-connections.test.ts` (extend; `test:postgres-locks`) | On real Postgres, with three connections. (1) The review interleaving: invalid A, owner UTC. N−1 opens a transaction with A → B → A and holds it. The backfill takes its locks, and its `UPDATE` waits. A zone change to Auckland is then sent, and it waits too (checked in `pg_stat_activity` as `wait_event_type = 'Lock'`). N−1 commits, then the backfill commits the day for (A, UTC) with `from = A`, and only then does the zone change commit. (2) The zone change commits before the backfill's lock read → the day for (A, Auckland). (3) An N term update racing the backfill → only N's pair. (4) A legacy update to B racing it → the pair stays invalid. (5) A currency change and an insurance write racing a backfill → no 40P01 | — | ✓ |

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Per-column provenance `*_day_from` (nullable, same type as legacy); valid iff equal to the instant NULL-safely and the day is NULL exactly when the instant is | two-way | a later additive migration drops the six columns on each engine. Their values derive from the legacy columns, so nothing is lost, and no API or export reads them | nothing |
| Staleness triggers (SQLite AFTER UPDATE OF, Postgres BEFORE UPDATE OF) clear a pair when its instant changes without a matching `from` | two-way | a later migration drops the triggers and the function. The migration guard only protects migrations already on `main`, and those can't be edited | nothing; the read switch and the contract can keep them or drop them |
| N request day from `dayZone` (the body's `timeZone`, else UTC), passed separately from the pricing zone | two-way | code only. It changes only later writes; days already stored stay as their requests set them, and nothing re-derives them | nothing |
| D3 used only for legacy rows (backfill, `first_due` with an invalid start pair, restore), through one `backfillDay` | two-way | code only. D3 itself is approved, not decided here | nothing |
| `first_due` pair: copy a valid start pair, else D3; `changed()` compares the pair | two-way | code only | nothing |
| Backfill at every boot, selected by `valid()`, no done marker, no worker | two-way | code only; a worker can be added later | nothing |
| One transaction per owner: preferences `FOR SHARE`, then `users` `FOR SHARE` (SQLite: `BEGIN IMMEDIATE`), then per-row `UPDATE`s guarded on the instant as read, the zone as locked, the owner, and a NULL day and `from`; chunk 500; keyset cursors | two-way | code only. A zone change waits at most one owner step | nothing |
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
