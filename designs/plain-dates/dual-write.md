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

## The pair rule and where a day comes from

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

Backfill days are computed by the owner-approved D3 rule (PR #3502, designs/plain-dates/hld.md), written here as d3Day(instant, ownerZone), including its ambiguous-hour rule.

**Where a day comes from.** N writes take the day from the request. D3 applies only to
backfilled legacy rows.

- **An N request:** the day the request gives for that field, by the form the client sent it in:
  - a **bare date** (the whole trimmed string is `YYYY-MM-DD`): that date, whatever `timeZone`
    the body also carries. `dateInput` (`utils/validation.ts:70`) coerces it to UTC midnight, so
    the day is computed as `calendarDayIn(instant, 'UTC')` (`utils/time-zone.ts:53`), which is the
    date sent. `startDate: '2025-01-15'` with `timeZone: 'America/Los_Angeles'` stores
    `start_date = 2025-01-15T00:00Z`, as today, and `start_day = '2025-01-15'`, not the
    `'2025-01-14'` that the zone would give. A date Bun rolls over (`'2025-02-30'` →
    `2025-03-02T00:00Z`) gets the day of the instant it stores, `'2025-03-02'`;
  - a **timestamp** (anything else `dateInput` accepts, such as the PWA's local-noon ISO string,
    `frontend/src/lib/utils/formatters.ts:196`): `calendarDayIn(instant, dayZone)`, where
    `dayZone` is the body's `timeZone`, or `UTC` when the body has none.

  The legacy instant is the one `dateInput` produces either way, so N stores the same
  `start_date` and `end_date` as N−1. That day is authoritative: nothing re-derives it while its
  instant stands.
- **A backfilled legacy row** (written before N or by an N−1 server, so its pair is invalid),
  and only such a row: `d3Day(instant, ownerZone)`. Three places backfill one: the boot backfill
  in (c), the `first_due` fallback when the term's start pair is invalid, and restored archive
  rows, which carry no day. `d3Day` in `insurance/term-days.ts` is the one implementation, and all
  three call it. `ownerZone` is the policy owner's `users.time_zone` as stored, NULL included
  (`db/sqlite/schema.ts:46`, the only per-account zone the schema holds), reached through
  `insurance_policies.user_id` (for a car link, through its term's policy). The build ticket copies
  D3's worked cases, ambiguous hour included, into `D3_CASES` in (f) as literals, so the tests pin
  `d3Day` to D3's own days.

## (a) Write paths and the zone each one uses

Helpers live in `backend/src/api/insurance/term-days.ts`. `datePair(instant, zone)` returns
`{ day, from }`. `withDayPairs(values, days)` adds a pair for each of the six keys that a values
object holds, including keys set to `null`. `days` is a `RequestDays`, `{ zone: dayZone,
bareDates: Set<'startDate' | 'endDate'> }`. The start or end key takes its pair with zone `UTC`
when its body field is in `bareDates` ("An N request" above), and every other key with `dayZone`.
`withBackfillPairs(values, ownerZone)` does the same with `d3Day` for the legacy rows of row 9. Every path sends its values through one of these, so
a legacy key is never written without its pair in the same `SET` or `VALUES`.

| # | Path (engine) | File:line | Legacy columns | How N also writes the pair, and its zone |
|---|---|---|---|---|
| 1 | Create policy, add term (SQLite; Postgres fallback) | `insurance/repository.ts:262`, `:483` | start, end | `withDayPairs(values, days)` |
| 2 | Update term (SQLite; fallback) | `insurance/repository.ts:601-627` (`setFields`) | start, end | `withDayPairs(setFields, days)`, so only keys being set get a pair |
| 3 | Term-car insert (SQLite; fallback) | `insurance/repository.ts:101` (`insertJunctionRows`) | added, removed: not listed, so DB default NULL | nothing to add: the pair columns default to NULL too, and NULL/NULL is valid |
| 4 | Term-car insert (Postgres one-statement) | `insurance/write-statement.ts:307-316` (`tvInserts` → `tv_ins`) | added, removed: not listed, DB default NULL | same as row 3. `insertSelectFields` lists only term, car and premium, so no instant is written |
| 5 | Term-car reset (Postgres one-statement) | `insurance/write-statement.ts:319-323` (`tvResets`) | added, removed → NULL | NULL pairs in the same `assignments(...)` |
| 6 | Create, add, update term (Postgres one-statement) | `insurance/fast-routes.ts:79-130` → `insurance/write-plan.ts:72` (`NEW_TERM_DEFAULTS`: cancelled, first_due NULL), `:84` (`newTermValues`), `:267` (`termSetFields`) → `insurance/write-statement.ts:271` (`termCtes`) | start, end, cancelled, first_due | `withDayPairs(…, days)` inside `newTermValues` and `termSetFields`. The defaults get NULL pairs. The planned term state carries the pairs, so row 8 sees them |
| 7 | Structured sync (SQLite; fallback) after create, add, update **and delete** | `insurance/structured-sync.ts:91`, `:247` (`termValues`). Callers: `routes.ts:262`, `:399`, `:454`, and `:503` (`syncStructuredInsurance(remaining)` on the surviving terms after a delete) | first_due | see "first_due" below |
| 8 | Structured sync (Postgres one-statement) | `insurance/write-model.ts:200-211` (`applySync` → `termValues` → `setTerm`). Callers: `write-plan.ts:186`, `:233`, `:379`, and `:391-406` (`planDeleteTerm`, the surviving terms) | first_due | same `termValues` as row 7 |
| 9 | Restore, merge and replace, ZIP and Sheets (both) | `sync/restore.ts:870`, `:881`; rows from `sync/insurance-upgrade.ts:128` and `sync/restore.ts:498` | all six | `withBackfillPairs(values, ownerZone)`, which calls `d3Day` for each key held: an archive row is a legacy row with no request day. An incoming day or `_from` is never trusted, and the backup format is unchanged |
| 10 | Dev seed | `scripts/seed.ts:302`, `:304` | start, end | `withDayPairs` with `{ zone: 'UTC', bareDates: ∅ }`, as a zone-less N request with timestamps |

**first_due (rows 7 and 8, including the zone-less delete).** `termValues` sets
`first_due_date = start_date`, and it now also returns the `first_due` pair:

- When the term's start pair is valid, the start pair is copied as it is. The day stays in the
  zone that wrote the start, whichever request did.
- When it isn't, the term is a legacy row (for example one an N−1 server inserted), and this
  backfills its `first_due` pair: `{ day: d3Day(start_date, ownerZone), from: start_date }`. Sync never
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

Each route therefore resolves its `RequestDays` once and passes it on its own path: as a new
`days` argument to `create`, `addTerm` and `updateTerm`, and as `days` on `CreateInput`,
`AddTermInput` and `TermEditInput` (one per term for a create). `zone` is the request's
`timeZone`, else `UTC`. `bareDates` is captured before `dateInput` coerces anything: the term
schemas in `insurance/validation.ts`, `createTermSchema` (`:44`, so also `addTermSchema` and each
of `createPolicySchema`'s terms) and `updateTermSchema` (`:53`), gain a `z.preprocess` step, with
the `timeZone` extension (`fast-routes.ts:42-44`) applied to the object inside it. The step
records which of `startDate` and `endDate` arrived as a bare-date string and puts that set on the
parsed term as `bareDates`, replacing any `bareDates` the body sent.
`dateInput` itself, and so every legacy instant, is unchanged. Pairs use only `days`, so no
pricing branch can move or drop a day.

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
the lock statements, the guarded `UPDATE`s (none for a skipped owner) and `commit`, which the
driver runs as one transaction.
Two short drivers run it: `runPlainDateBackfillSync(db: bun:sqlite Database)`, which opens it with
`BEGIN IMMEDIATE`, and `runPlainDateBackfill(db: async drizzle session)`, which uses
`db.transaction` at READ COMMITTED.

| Table | Read (one chunk) | Cursor | Update key |
|---|---|---|---|
| `insurance_terms` | `t.id`, and for each column the instant and `from`, plus the owner `p.user_id` (join `insurance_policies`); `WHERE t.id > :cursor AND NOT (valid(start_date) AND valid(end_date) AND valid(cancelled_on) AND valid(first_due_date)) ORDER BY t.id LIMIT :n` | last `id` read | `id` |
| `insurance_term_vehicles` | `tv.term_id`, `tv.vehicle_id`, the two instants and their `from`, plus the owner (join `insurance_terms` → `insurance_policies`); `WHERE (tv.term_id, tv.vehicle_id) > (:t, :v) AND NOT (valid(added_on) AND valid(removed_on)) ORDER BY tv.term_id, tv.vehicle_id LIMIT :n` | last `(term_id, vehicle_id)` read | `(term_id, vehicle_id)`, the primary key |

The first chunk leaves out the cursor predicate. Keyset cursors over the primary key stay correct
while rows are added or deleted mid-run, because there's no `OFFSET`, and both engines support the
row-value comparison. A table is done when a chunk comes back empty. The day is
`d3Day(instant, zone)`, with the zone read under the lock below. A NULL instant gives a NULL pair.
Every row the backfill writes is a legacy row, so D3 is the only rule it applies.

A **pass** is one walk of both tables from the first chunk to the empty one, and every boot runs
one pass ("Where it runs" below). A **skipped owner** is one whose owner step stops at a lock it
can't take at once, at step 1 or 2 below. A **skipped row** is one that step 3 can't lock at
once, while the rest of its owner's group goes on. Their rows stay invalid, the pass counts them
and moves on, and a later pass retries them, because its chunk reads select them again by `valid()`.

**Guarding against a change after the read.** The chunk's rows are grouped by owner, in owner id
order, and each group is one short transaction, its owner step. On Postgres no statement in it
waits for a lock: the account locks skip a held row, the target rows are locked with
`SKIP LOCKED` before any `UPDATE`, and each `UPDATE` touches only rows the step already holds. So
a purge, a restore, a currency change or an insurance write in progress never holds the backfill
up, and the backfill is never part of a wait cycle:

```sql
-- 1. The owner's preferences row first (Postgres only: FOR SHARE SKIP LOCKED)
SELECT 1 FROM user_preferences WHERE user_id = :owner FOR SHARE SKIP LOCKED;
-- 1b. Only when 1 returned no row, a plain read that takes no lock and waits for none:
SELECT 1 FROM user_preferences WHERE user_id = :owner;
--     a row here exists but is locked by someone else, so the owner is skipped
-- 2. The owner's users row, which holds the zone; this read is the zone used
SELECT time_zone AS zone FROM users WHERE id = :owner FOR SHARE SKIP LOCKED;
--     no row: the account row is locked (a purge, a zone write) or gone, so the owner is skipped
-- 3. The group's target rows, in key order (Postgres only: FOR NO KEY UPDATE SKIP LOCKED)
SELECT id FROM insurance_terms WHERE id IN (:ids) ORDER BY id FOR NO KEY UPDATE SKIP LOCKED;
--     insurance_term_vehicles: WHERE (term_id, vehicle_id) IN (:keys) ORDER BY term_id, vehicle_id
--     a key not returned is locked by another transaction (or already deleted): that row is
--     skipped, gets no UPDATE, and the rest of the group goes on
-- 4. One UPDATE per row of the group (Postgres: per row 3 returned), days d3Day(:read_x, :zone)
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

A skipped owner's step ends at the lock that skipped it: it runs no `UPDATE` and commits nothing.
A skipped row is the same at row level: it stays invalid, is counted, and a later pass retries it.
`FOR NO KEY UPDATE` is the lock the `UPDATE` would take anyway (it changes no key column), so it
conflicts with no `FOR KEY SHARE` that a car-link insert's foreign key takes on its term. No
unique index covers a pair column, so the `UPDATE` can't wait on another transaction's index
entry either.
On SQLite the owner step is unchanged: the two lock reads have no `FOR SHARE` and never skip (1b
isn't sent), step 3 isn't sent, and `BEGIN IMMEDIATE` takes the one write lock before them, so
SQLite writes are already serialized and the step waits its busy timeout like any other writer.

**The guard.** On both engines the `UPDATE` commits a pair only while three things hold: the
legacy instant is still the one read (`x IS NOT DISTINCT FROM :read_x`), the owner's zone is
still the zone used to compute the day (`u.time_zone IS NOT DISTINCT FROM :zone`, with
`p.user_id = :owner`), and the day is still NULL (`x_day IS NULL AND x_day_from IS NULL`). A pair
that fails any of them is left as it is.

**A purge.** The account purge takes the preferences row `FOR SHARE`, the cars, and then the
`users` row `FOR UPDATE` (`auth/deletion-purge.ts:74-81`, `:136-146`), and deletes the account at
`:307`, which cascades to its policies, terms and car links. Step 1 shares the purge's preferences
lock, and step 2 skips once the purge holds the `users` row. So the owner is skipped, never
waited on. Once the purge commits, the owner's rows are gone, and nothing is left to backfill: the
next pass's chunk reads don't return them. If the owner step took its locks first, the purge
waits for that one short step at `:136`. The step's `UPDATE`s change no key column, so they take
no foreign-key lock on the cars the purge holds, and nothing in the step waits for the purge.

**Lock order.** Preferences come first, as in every guarded path (`docs/architecture.md:208-222`,
rank 2), then the `users` row, then the term or car-link rows in key order, as rows under a car.
On Postgres every lock in the step is taken with `SKIP LOCKED`, and every `UPDATE` touches only a
row step 3 already holds, so no statement in the owner step ever waits for a lock. A currency
change (`settings/repository.ts:253`, `no key update`), a restore (`row-locks.ts:149`, `update`),
a purge or a zone write (`reminders/repository.ts:391`) that holds a conflicting account lock makes
the owner skip. An insurance write that holds a term or car-link row makes that row skip. Insurance
writes take the preferences row with `key share` (`insurance/write-statement.ts:493`), which
doesn't conflict, so they never make an owner skip. Any of them that comes after the step's locks
waits for that one short transaction, which itself waits for nothing. A deadlock needs every
transaction in its cycle to be waiting, and the owner step never is, so it is in no cycle,
whatever locks the other transaction holds and in whatever order it takes them.

That covers a term delete, whose fallback deletes term B and then syncs the surviving terms in the
same transaction (`insurance/routes.ts:498-503`), so it holds B and then updates surviving term A
for the `first_due` repair (`structured-sync.ts:245-247`); the one-statement delete
(`write-plan.ts:391-406`) touches the same rows in one statement. Say A and B are invalid legacy
terms of one policy in the same chunk, A first. If the delete holds B when step 3 runs, step 3
locks A and skips B; the backfill writes A and commits; the delete's `UPDATE` of A, if it reached
A meanwhile, waited only on that short step and then goes on, and B is gone with its delete (or, on rollback, a later pass fills
it). If step 3 ran first, it holds A and B, and the delete waits at its first lock on B until the
step commits. Neither order can raise `40P01`, and A's pairs end valid either way: the sync
copies or backfills A's `first_due` pair from the same instant and owner zone ("first_due" in
(a)). An owner with no preferences row locks none at
step 1 (1b finds none, so it isn't skipped), and the `users` row still pins the zone.

**Why no wrong day can commit.** The day written is `d3Day(A, Z)`, where `A` is the instant
the guard just matched and `Z` the zone held under the lock. It is correct whenever the row, at
the moment the `UPDATE` commits, still holds instant `A` with a NULL pair and its owner still has
zone `Z`. That's exactly what a backfill run at that moment would compute.

- **SQLite.** Between `BEGIN IMMEDIATE` and `COMMIT` no other connection or process can write, and
  that includes an N−1 server sharing the file during a cut-over. A change before `BEGIN`,
  whether an ABA (A → B → A), a zone change or an N write, is already committed. The zone read sees
  it, and the guard sees the row's current instant and pair: after an ABA by N−1 the trigger left
  the pair NULL at B and it stayed NULL at A, so the guard holds and the `UPDATE` writes
  `d3Day(A, Z)` for the current zone, or it matches zero rows. A change after `BEGIN` waits for
  `COMMIT` (busy timeout), so it comes after the backfill.
- **Postgres: the zone changes around the owner step** (the interleaving: invalid A, owner UTC,
  an N−1 transaction holding the term row with A → B → A, and a zone change to Auckland). The
  zone change is an `UPDATE users`, which needs a lock that conflicts with the backfill's
  `FOR SHARE`. If it committed before step 2, step 2 reads Auckland and the `UPDATE`'s snapshot,
  taken later, sees Auckland too, so the day is `d3Day(A, Auckland)`. If it's in flight at step 2,
  step 2 skips the owner, and a later pass reads the zone it commits. If it starts after step 2, it
  waits until the backfill commits, so the order is the backfill with UTC and only then the zone
  change. That's the serial outcome of a backfill run just before the change, and no pair is
  re-derived because a zone changed later. While N−1 holds the term row, step 3 skips it, so that
  row isn't written in this pass at all: a later pass, after N−1 commits, reads whatever zone then
  stands. In no case can the `EXISTS` see a zone the lock doesn't hold.
- **Postgres: an instant changed A → B → A by N−1 around the owner step.** If N−1's transaction
  is still open at step 3, it holds the row, so step 3 skips it and nothing is written; a later
  pass's chunk read and lock see the committed result. If N−1 committed before step 3, step 3
  locks the newest row version, and from then on no other transaction can change the row until
  the step commits. The `UPDATE`, a new READ COMMITTED statement, sees that version: the trigger
  left the pair NULL at B, and it stayed NULL at A, so `g_x` holds and the day is `d3Day(A, Z)`
  with the zone pinned, the same as a backfill that starts after the ABA. If N−1 rolls back, the
  row is unchanged and the same holds.
- **An N dual write in between,** on either engine and with any instant, including A again: it
  sets day and `from`, so `x_day IS NULL AND x_day_from IS NULL` fails and N's pair is kept.
- **Any other legacy change in between:** the instant differs from `:read_x`, and `g_x` fails.
  A change of the policy's owner makes `p.user_id = :owner` fail.

Rows a guard rejects, like a skipped owner's or a skipped row, are counted and stay invalid, so
they're never trusted. The cursor moves on regardless, so a pass always ends, and a later pass
picks them up.

**Idempotency.** The output depends only on the instant and the owner's zone, and a pass touches
only invalid pairs. A second pass finds no candidates and writes nothing. When two passes overlap
(two Postgres instances booting together), their owner steps for one owner share the `FOR SHARE`
account locks, which don't conflict with each other, so neither skips the owner. At step 3 the
second skips any row the first holds, and those rows are valid once the first commits. A row the
first reaches after the second has committed it fails the first's guard (`x_day` is set) and
matches zero rows. No "done" marker exists to fall out of step.

**Where it runs: at every boot, after migrations and before the server listens.** On SQLite that's
in `boot.ts` `STARTUP.sqlite.start`, after `migrate` and `foldUserEmailCase` (`boot.ts:59-61`), on
the synchronous `bun:sqlite` handle. On Postgres it's in `startPostgres`, after `start.migrate()`
and `connect()` and before `refreshPlannerStats` (`boot.ts:33-43`), on the async session. Once
every pair is valid, a run costs one empty read per table. Each boot's run is one pass, so an owner
skipped at one boot is retried at the next boot of any instance. If it fails, it logs a warning and boot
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
`d3Day(instant, ownerZone)`, so once N−1 has changed an instant, the day N took from the request is
replaced by the `d3Day` day for the new instant. Rows N−1 deletes, or replaces through its own restore, take their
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
unless a test sets it. `D3_CASES` (`insurance/__tests__/d3-cases.ts`) is a table of (instant,
owner zone, day) copied from D3's text, including its ambiguous-hour cases. `term-days.test.ts`
pins `d3Day` to it. The targeted tests below assert a legacy row's day as the `D3_CASES` literal.
The AC6 sweep compares every populated pair with `d3Day` itself, on a fixture where the
request day and the D3 day agree.

| Test (new unless noted) | What it proves | SQLite | Postgres |
|---|---|---|---|
| `insurance/__tests__/term-days.test.ts` | `d3Day` returns each `D3_CASES` day, including the ambiguous hour and a NULL owner zone. `datePair(A, 'Pacific/Auckland')` is `{ day: '2025-01-15', from: A }` | ✓ | ✓ |
| `insurance/__tests__/term-days-dual-write.test.ts`, writes | Create, add and update with `timeZone: Pacific/Auckland` store `start_day = '2025-01-15'` and `start_day_from = A` (rows 1, 2, 6). No zone → `'2025-01-14'`. Car inserts and resets (rows 3–5) leave NULL/NULL | repository path | one-statement + fallback |
| same file, bare dates | Create, add and update with `startDate: '2025-01-15'`, `endDate: '2026-01-15'` and `timeZone: America/Los_Angeles` store `start_date` = `2025-01-15T00:00Z` (the same legacy instant as before N) and `start_day = '2025-01-15'`, `start_day_from` = that instant, and the end pair likewise. The same bodies with `Pacific/Auckland` and with no zone store the same days. A body mixing a bare `startDate` with a timestamp `endDate` gives each its own rule. A `bareDates` key sent in the body is ignored | repository path | one-statement + fallback |
| same file, preserved premium | Create with `timeZone: UTC` and a `totalCost`, so premium expense rows exist, and assert `start_day = '2025-01-14'` first. Then assert that `termEditPricing(previous, rows, request).premium` is defined for the next request, which pins the branch. Then PUT the same `startDate`/`endDate` instants with `timeZone: Pacific/Auckland` and no pricing change. The update succeeds (the fit check ran with no zone), `start_day` moves to `'2025-01-15'` with `start_day_from = A` (and the end pair likewise), so a no-op that skipped the pair fails, and the premium rows keep their ids and amounts | repository path | one-statement + fallback |
| same file, same-day N change | Update the start from A to Auckland 09:00 on the same day (`2025-01-14T20:00Z`). `start_day_from` becomes the new instant and `start_day` stays `'2025-01-15'`, so the day is unchanged and the pair still valid | ✓ | one-statement + fallback |
| same file, first_due | After create, `first_due_day`/`_from` equal the start pair. A term inserted by raw legacy SQL (N−1 shape) with owner zone `Pacific/Auckland`, then an N edit that doesn't send `startDate`: `first_due_day` is the `D3_CASES` day for (A, Auckland) and `first_due_day_from = A`, because the start pair is invalid. Deleting a sibling term (routes.ts:503, write-plan.ts:391-406) repairs the surviving N−1 term's `first_due` pair the same way, with no request zone | ✓ | one-statement + fallback |
| same file, AC6 sweep | For each insurance body in `test-helpers/route-bodies.ts`, on the records seeded at `sweep-records.ts:98-106` (a policy with a legacy term), with the owner's zone set by the test to `Pacific/Auckland`. The sweep sends each body with its term dates replaced by an agreeing fixture: `timeZone: Pacific/Auckland` and Auckland local-noon timestamps (`A` for a start, `2026-01-14T23:00Z` for an end). Before any request it asserts, for each fixture instant, that the request day equals the D3 day, `calendarDayIn(instant, 'Pacific/Auckland') === d3Day(instant, 'Pacific/Auckland')`; a fixture that fails this is replaced, and the check below is never narrowed. It snapshots both tables before the request (S0), after it (S1), and after one backfill pass (S2). One entry per (row key, column) pair: `id` or `(term_id, vehicle_id)`, times its legacy columns, over every row in S2. Each pair is asserted on its own, in two checks, the same for every pair whoever wrote it: (i) instant NULL ⇔ day NULL, and `from` equals the instant; (ii) when instant and day are both set, `day = d3Day(instant, zone)`, `zone` the owner's `users.time_zone`. So the add-term body (`route-bodies.ts:92-98`) checks the new term's start, end and `first_due` pairs, written by N from the request, and the surviving legacy term's `first_due` pair and its start and end pairs from the pass, all against `d3Day`. That N keeps its request day when it differs from the D3 day is proved by the bare-date and preserved-premium tests above and by `plain-date-backfill.test.ts` | ✓ | ✓ |
| `db/__tests__/plain-date-trigger.test.ts` | Raw legacy `UPDATE`s as N−1 issues them: a same-day change, a NULL-ing, and A → B → A after an N Auckland write. Each leaves the pair NULL (NULL/NULL for the NULL case). After the ABA the pair is NULL/NULL, so N's `'2025-01-15'` isn't revived. A backfill then writes the `D3_CASES` day for A with `from = A`. An N write that keeps the instant doesn't fire the trigger. Covers all six columns | ✓ | ✓ |
| `db/__tests__/plain-date-backfill.test.ts` | Legacy-only `INSERT`/`UPDATE` → invalid → backfilled to the `D3_CASES` day, with `from` equal to the instant. An N day whose request zone differs from the owner zone survives a backfill | ✓ | ✓ |
| same file, cursor | Chunk size 2 across chunk boundaries. Several cars on one term, so the `(term_id, vehicle_id)` cursor carries over within one `term_id`. A row inserted behind the cursor waits for the next run | ✓ | ✓ |
| same file, guards | Step the generator and change things between the chunk read and the owner step: (1) legacy A → B → A, owner zone `UTC` throughout → the `D3_CASES` day for (A, UTC), row counted as written; (2) the same ABA plus the owner's zone set to Auckland → the day for (A, Auckland), because the zone is read under the lock; (3) an N dual write back to A → 0 rows, N's pair kept; (4) a legacy change to B → 0 rows; (5) the policy changing owner → 0 rows. Then step to just after the lock reads and change the zone through the test's own handle on the database, so the guard is all that stands between it and the `UPDATE`: 0 rows, pair still invalid | ✓ | ✓ |
| same file, SQLite writer lock | Hold the generator inside an owner step. A second `bun:sqlite` connection on the same file, with `busy_timeout` 0, gets `SQLITE_BUSY` on both a legacy `UPDATE` of the term and an `UPDATE users SET time_zone`. After `COMMIT` both succeed, and the pair the backfill wrote is cleared by the trigger for the instant change and kept for the zone change | ✓ | — |
| same file, lock order | Every owner step's statements, in order: the preferences lock, then the `users` lock, then the target-row lock in key order, then the `UPDATE`s, each for a key that lock returned. On Postgres the two account locks carry `FOR SHARE SKIP LOCKED`, the row lock `FOR NO KEY UPDATE SKIP LOCKED`, and 1b follows step 1 only when step 1 returned no row. An owner with no preferences row isn't skipped. On SQLite the reads carry no locking clause, and 1b and step 3 are never sent | ✓ | ✓ |
| same file, idempotency | A second run writes 0 rows, and the table dump is byte-identical. Two interleaved runs end in the same state | ✓ | ✓ |
| `sync/__tests__/restore-merge.test.ts` (extend) | Restored rows get pairs from `d3Day`, with the `D3_CASES` day asserted. A forged `*_day` or `*_day_from` in the archive is ignored | ✓ | ✓ |
| `db/__tests__/migration-startup.test.ts` (extend) | SQLite boot backfills a file DB that holds legacy-only rows. A failing backfill logs and boot carries on | ✓ | — |
| `db/__tests__/migration-startup.test.ts` (extend, Postgres case) | `startPostgres` with PGlite backfills before it returns | — | ✓ |
| `db/__tests__/migration-helpers.test.ts` (extend) | `openMigratedDatabase()` is still sync. The key changes with `PLAIN_DATE_BACKFILL_VERSION`. Custom folders still build | ✓ | — |
| `db/__tests__/start-pglite.test.ts` (extend) | The `migratedPglite` key changes with the version. Custom folders still build. The template has the new columns and the trigger function | — | ✓ |
| `insurance/__tests__/insurance-two-connections.test.ts` (extend; `test:postgres-locks`) | On real Postgres, with three connections, and `lock_timeout = '1s'` on the backfill's connection throughout, so a backfill wait fails the test as a lock-timeout error. (1) The review interleaving, held open: invalid A, owner UTC. N−1 opens a transaction with A → B → A and holds it. A backfill pass ends with no `wait_event_type = 'Lock'` row for it, counts the row as skipped, and leaves its pair invalid. A zone change to Auckland then commits, then N−1 commits, and the next pass writes the day for (A, Auckland) with `from = A`. (1b) The same with the order turned round: the backfill is stepped to just after step 3 and held; a zone change to Auckland and N−1's legacy `UPDATE` of the term are sent and both wait (`wait_event_type = 'Lock'`); the backfill commits the day for (A, UTC) with `from = A`, then the zone change commits, and N−1's instant change clears the pair through the trigger. (2) The zone change commits before the backfill's lock read → the day for (A, Auckland). (3) An N term update racing the backfill → only N's pair. (4) A legacy update to B racing it → the pair stays invalid. (5) A currency change and an insurance write racing a backfill → no 40P01. (6) A purge holding the owner's preferences (`FOR SHARE`) and `users` (`FOR UPDATE`) rows, run through `lockDueAccount` and held open: a backfill pass ends without a lock-timeout error and with no `wait_event_type = 'Lock'` row for it, counts the owner as skipped, and leaves its pairs invalid. Another owner's rows in the same chunk are filled. The purge then commits, and the next pass reads no row of that owner and writes nothing. (7) A restore (preferences `FOR UPDATE`) and a currency change (`FOR NO KEY UPDATE`) each held open: the owner is skipped with no wait, and after the holder commits the next pass fills the pairs. (8) A zone change held open when the pass reaches step 2: the owner is skipped, and after it commits the next pass writes the day for (A, Auckland). (9) The term-delete cycle: invalid legacy terms A and B of one policy, A first in one chunk. (a) The fallback delete of B (`routes.ts:498-503`) runs its statements, in the route's order, on one connection and is held after its `DELETE` of B; the backfill pass skips B with no wait, writes A and commits; the delete is then released, its sync's `UPDATE` of A completes, and it commits. (b) The backfill is stepped to just after step 3 (holding A and B) and held; the delete is sent and waits (`wait_event_type = 'Lock'`); the backfill commits, then the delete commits. (c) As (a) and (b) with the one-statement delete (`planDeleteTerm`). In every case neither connection gets `40P01` or a lock timeout, B is gone, and A's start, end and `first_due` pairs are valid with the `D3_CASES` days. (10) An insurance write holding one car-link row of a term open: the pass skips that row with no wait, fills the term's other car links, and the next pass, after the write commits, leaves every pair valid | — | ✓ |

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Per-column provenance `*_day_from` (nullable, same type as legacy); valid iff equal to the instant NULL-safely and the day is NULL exactly when the instant is | two-way | a later additive migration drops the six columns on each engine. Their values derive from the legacy columns, so nothing is lost, and no API or export reads them | nothing |
| Staleness triggers (SQLite AFTER UPDATE OF, Postgres BEFORE UPDATE OF) clear a pair when its instant changes without a matching `from` | two-way | a later migration drops the triggers and the function. The migration guard only protects migrations already on `main`, and those can't be edited | nothing; the read switch and the contract can keep them or drop them |
| N request day: a bare `YYYY-MM-DD` keeps the date sent (recorded by a `z.preprocess` before coercion), a timestamp takes its day in `dayZone` (the body's `timeZone`, else UTC); passed separately from the pricing zone | two-way | code only. It changes only later writes; days already stored stay as their requests set them, and nothing re-derives them | nothing |
| `first_due` pair: copy a valid start pair, else `d3Day(start_date, ownerZone)`; `changed()` compares the pair | two-way | code only | nothing |
| Backfill at every boot, selected by `valid()`, no done marker, no worker | two-way | code only; a worker can be added later | nothing |
| One short transaction per owner: preferences, then `users` (SQLite: `BEGIN IMMEDIATE`), then the target rows (Postgres), then per-row `UPDATE`s guarded on the instant as read, the zone used, the owner, and a NULL day and `from`; chunk 500; keyset cursors | two-way | code only. A zone change waits at most one owner step | nothing |
| On Postgres both owner locks are `FOR SHARE SKIP LOCKED`, with a plain read (1b) to tell a locked preferences row from a missing one; a skipped owner ends its step with no write and is retried on a later pass, so the backfill never waits on a purge, restore, currency change or zone write | two-way | code only: dropping `SKIP LOCKED` brings back the wait, and nothing stored depends on it | nothing |
| On Postgres the owner step locks its target rows `FOR NO KEY UPDATE SKIP LOCKED` in key order before any `UPDATE`, and updates only the rows it got; a skipped row is retried on a later pass. The step never waits for a lock, so it can't join a deadlock such as the one with a term delete's `first_due` sync | two-way | code only; nothing stored depends on it | nothing |
| A pass is one walk of both tables, one per boot, so a skipped owner waits for the next boot | two-way | code only; a bounded retry within the run or a worker can be added later. Nothing in N reads the day | nothing |
| The AC6 sweep checks every (row key, column) pair after one pass: instant NULL ⇔ day NULL, and `day = d3Day(instant, zone)` for every populated pair, on a request fixture asserted up front to give the D3 day; N keeping a differing request day is proved by separate tests | two-way | test only | nothing |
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
