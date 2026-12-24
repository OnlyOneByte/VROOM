# HLD: serialize backup restore against currency changes

Status: proposed. Area: backend/data (backup and restore, money). Size of the build: one slice (S1).

## Problem

Money is stored in the account currency's minor units (`minorUnitScale`: 1 for JPY, 100 for USD,
1000 for KWD). Two writers depend on the account currency for a whole transaction:

- **Currency change**, `updatePreferencesWithCurrency` (`backend/src/api/settings/repository.ts:222`).
  It reads the current currency `FOR UPDATE` (:230), rescales every owned money row with
  `rescaleOwnedMoney` (:234, `currency-rescale.ts:131`, about ten `UPDATE … WHERE owned`
  statements), then updates the preferences row (:236-240).
- **Backup restore**, `RestoreService.applyRestore` (`backend/src/api/sync/restore.ts:338`), used
  by file, upload and Google Sheets restores in `merge`, `replace` and `preview` mode. It reads the
  currency outside any transaction (:298 and :494), parses the backup with it, and then, inside the
  transaction, compares the scales again with a plain `SELECT` (:363-371, 409 "The currency changed
  while this backup was being read"). After that it wipes (replace only: `deleteUserData`, :558,
  which deletes the preferences row when the backup carries one, :553 and :589-591) and inserts.

### SQLite: already serialized

On SQLite there is no race. The async session runs one write transaction at a time
(`backend/src/db/async-sqlite.ts:396`, `while (open) await closed`) and opens it with
`BEGIN IMMEDIATE` (:420), which also takes the file's write lock against any other process. The
restore's scale check runs inside its transaction, so between the check and the commit no currency
change can run. A change committed before the restore's transaction makes the check fail with 409,
and a change after it rescales the restored rows. On SQLite this design changes nothing:
`writerLock` returns `null` there (`backend/src/db/dialect/sql.ts:91`), and so does the new helper.

### Postgres: six interleavings, five of them broken

Postgres runs write transactions in READ COMMITTED, often with several backend instances. Each
statement sees what was committed when it started. A plain `SELECT` doesn't wait for a row lock.
`UPDATE` and `FOR UPDATE` skip a row that a concurrent transaction deleted and can't see a row that
was inserted after the statement started. In the table, R is the restore transaction and C is the
currency change, here USD (100) to JPY (1).

| # | Mode | Interleaving on dev | Result |
|---|---|---|---|
| P1 | merge | R's check reads USD and passes. C runs and commits. R inserts USD-scale rows and commits. | Restored amounts are 100× too big under JPY. |
| P2 | merge | R passes its check and inserts. C's rescale `UPDATE`s can't see R's uncommitted rows. R commits, then C commits. If R commits between two of C's statements, some tables are rescaled and others aren't. | Wrong units, or mixed units. |
| P3 | replace, no preferences in the backup | Same as P1 and P2: the wipe and the insert run under a currency the check no longer guards. | Wrong units. |
| P4 | replace, preferences in the backup | R deletes the preferences row. C's `FOR UPDATE` waits on that row, and after R commits it finds the row deleted and returns nothing. C falls back to `DEFAULT_CURRENCY` (USD, 100) and rescales the restored rows from 100, although they're in the backup's own currency. Its final `UPDATE` (a new statement) finds the reinserted row and commits. | Wrong units whenever the backup's scale isn't 100 (JPY, KWD …). |
| P5 | replace, preferences in the backup | C holds preferences `FOR UPDATE` and waits on expense rows that R has deleted. R's preferences `DELETE` waits on C. | Deadlock (40P01). One request fails with 500. |
| P6 | replace, preferences in the backup | C commits before R's wipe. R deletes C's rescaled rows and reinserts the backup's rows with the backup's own preferences. | Correct (units match the restored currency). |

A row lock on preferences is not enough. P4 shows a lock on a row that replace deletes and
reinserts protects nothing, and an account without a preferences row has nothing to lock.

## Goals and non-goals

- Goal: on both engines, a restore (any mode, any source) and a currency change in the same
  account never overlap. Money is always stored in the units of the currency that is committed
  alongside it.
- Goal: no deadlock between the two, and no new deadlock with car writes.
- Non-goal: changing which rows a restore writes, the backup format, the schema, or the documented
  limit of merging a backup into an account with a different currency (BackupRestore.md, "Merging
  into another currency").

## Design

### The lock (AC1)

There is one per-account lock, `account-money:<userId>`. On Postgres it is
`pg_advisory_xact_lock(hashtextextended('account-money:<userId>', 0))` through the existing
`writerLock(key)` dialect hook (`backend/src/db/dialect/sql.ts:196`). That hook is already used the
same way for `expense-import:<userId>` (`backend/src/api/expenses/repository.ts:895`). It is
transaction-scoped, so it is released on commit or rollback and can't leak across the pool. It is
server-wide, so it serializes requests on different backend instances, which an in-process mutex
couldn't. It locks no table row, so it exists whether or not the account has a preferences row.

S1 adds one helper next to the other lock helpers, `lockAccountMoney(tx, userId)` in
`backend/src/db/row-locks.ts`. The helper:

1. returns at once when `writerLock` is `null` (SQLite);
2. throws, as `lockAll` does, when called outside a transaction;
3. runs the lock as **its own statement** and maps a timeout on it (57014
   `statement_timeout`, or 55P03 `lock_not_available`) to `ConflictError` (409). Nothing has been
   written yet when it times out.

It is a thin use of an existing primitive: no change to the pipeline, the driver or the
transaction code (team ruling 7).

**Who takes it, and where:**

- `updatePreferencesWithCurrency` takes it as the first statement of its transaction, before the
  `FOR UPDATE` read of the current currency.
- `applyRestore` takes it as the first statement of its transaction, in every mode (merge,
  replace, preview) and for every source (file, upload, Sheets), before the existing scale check.

It must be a statement of its own, before the read. In READ COMMITTED the statement after the lock
gets a fresh snapshot, so the currency read and the rescale statements see whatever the other
transaction committed. A lock in the same statement as the read would keep the snapshot from before
the wait. This is the same rule as `lockVehicles()` (QueryPerformance.md §11).

**Version check, kept and made exact.** The restore keeps its "record the currency it parsed with,
then compare scales" check (restore.ts:363-371) and runs it right after the lock. Under the lock
that check can no longer go stale: the comparison and every insert happen before any currency change
can start. On its own the check is not enough (P1 to P4). Together with the lock it is exact.

**Order relative to the shared car lock order.** The shared order is preferences → vehicles by id →
policy → term (preferences `FOR UPDATE`/`FOR KEY SHARE`, then `lockVehicles`/`ownsCars` sorted by
id, then policy, then term). The account-money lock goes **in front of it, as rank 0**:

```
account-money:<userId> (advisory, rank 0) → preferences → vehicles by id → policy → term
```

The rules that keep this deadlock-free:

- It is only ever the first lock of a top-level transaction. No transaction takes it while it holds
  a row lock, and no nested transaction (savepoint) takes it.
- Only the two money-rescoping paths take it: currency change and restore. Car writes (expenses,
  financing, insurance, odometer and others) keep checking the currency with `ownerCurrency()`
  `FOR KEY SHARE` in their own statement, and they never wait on the advisory lock.
- So the advisory lock adds wait edges only from a transaction that holds nothing (the one that
  waits for it) to its holder. A cycle through it would need its holder to wait for that empty
  waiter, which is impossible. The existing row-lock edges are unchanged.
- P5 (the replace and currency-change deadlock) disappears, because the two never overlap. This
  design doesn't change the restore's own row-lock order against car writes (it deletes expenses
  before preferences and vehicles last). That is out of scope here, and see Follow-ups.

### Replace restore deletes and reinserts the preferences row (AC2)

The lock key depends on the account id, never on the preferences row, so deleting and reinserting
that row inside the restore can't release or lose it.

- A currency change that arrives during a replace restore waits on the advisory lock and doesn't
  touch the preferences row. It never observes the gap between the delete and the reinsert. It
  doesn't queue on the deleted tuple either, which is what broke P4.
- When the restore commits, the change gets the lock. Its `FOR UPDATE` read is a new statement, so
  it sees the **reinserted** row and its currency, which is the backup's own currency and not
  necessarily the one the user saw before. It rescales the restored rows from that scale to the
  requested one. The units stay consistent with the committed currency.
- A replace restore that arrives during a currency change waits for it to commit. Its scale check
  then reads the new currency. If the scale changed, it answers the existing 409 and has written
  nothing, which is the case P6 already handled correctly. With the same scale (USD → EUR) it goes
  ahead, because the units are the same.
- `updatePreferencesWithCurrency`'s "row vanished" `DatabaseError` stays as a guard. It can no
  longer be reached through a restore, because the restore reinserts the row before it releases the
  lock.

### Accounts with no preferences row (AC3)

- The lock needs no row, so it works the same for an account that has never stored preferences.
  That is why a row lock (on preferences, or a version column on it) was rejected.
- The restore's check reads `undefined` on both sides and compares `DEFAULT_CURRENCY` with
  `DEFAULT_CURRENCY` (restore.ts:366-367). Under the lock that's exact. A merge that adds the
  backup's preferences row (`onConflictDoNothing`, restore.ts:647-648) commits the row and the
  amounts in its units together, before any currency change can read them.
- The settings route creates the row with `getOrCreate` before the currency change (settings
  `routes.ts:277`). That happens outside the change's transaction, so a restore may commit between
  the two. The change then takes the lock and reads whatever row is committed: the created
  default, or the restored one.
- A replace restore whose backup has no preferences keeps the account's row (`keepPreferences`,
  restore.ts:553), or keeps having none. Both cases are covered by the bullets above.

### Behaviour self-hosters see (AC4)

- **SQLite (the default):** no change. No new statement, no new error, and the same round-trip
  counts.
- **Postgres, no overlap (the normal case):** no visible change. Each currency change and each
  restore sends one extra statement, the uncontended lock, which returns at once.
- **Postgres, a currency change while a restore runs:** the save waits until the restore commits,
  then applies on top of the restored data, rescaled correctly. Today it can silently corrupt
  amounts (P2, P4) or fail with a deadlock 500 (P5). If the restore takes longer than the database
  statement timeout (`CONFIG.database.queryTimeout`, 30 s, `connection.ts:103`, `config.ts:405`),
  the save is refused with **409 "A backup restore or currency change is still running on this
  account. Try again when it finishes."** and nothing changes.
- **Postgres, a restore while a currency change runs:** the restore waits, which is normally short.
  If the scale changed, it is refused with the **existing** 409 "The currency changed while this
  backup was being read. Reload and try again." and writes nothing. Today it can commit old-unit
  rows instead (P1). A merge preview turns that 409 into the plain preview, as it already does for
  any failure (restore.ts:401-404).
- **Two restores in one account** (Postgres) now run one after the other instead of interleaving.
  No new error unless one waits past the statement timeout (same 409).
- **Rolling deploy:** while old and new instances run side by side, the old ones don't take the
  lock, so the race stays possible until every instance is upgraded. That's no worse than today.
  There is no migration, no config and no backup-format change.

### Alternatives rejected

| Option | Why not |
|---|---|
| Preferences row `FOR UPDATE` in both paths | Replace deletes and reinserts the row (P4), and an account may have no row. It also leaves P5's inverted order. |
| Version or currency column checked at commit | Needs a migration (one-way), and has the same missing-row and reinserted-row gaps. A check at the end alone doesn't stop C's rescale from missing R's uncommitted rows. |
| `FOR NO KEY UPDATE` on the `users` row | Works, but it blocks unrelated `users` writes (sign-in, profile) for the length of a restore, and it ties correctness to restore never touching that row. The advisory lock has the same effect without touching real rows. |
| `SERIALIZABLE` for both | The session refuses isolation options (`UnsupportedTransactionOptionError`), and it would need retry loops around a multi-minute restore. |
| In-process mutex | Doesn't serialize across backend instances. |
| Advisory lock in the same statement as the currency read (to save a round trip) | That statement keeps its pre-wait snapshot, so it can't see a reinserted row. This is P4 again. |

## Slice plan (AC5)

One slice, **S1**, one PR. It needs no migration and no `db/` primitive beyond the helper.

**Code**

1. `backend/src/db/row-locks.ts`: `lockAccountMoney(tx, userId)` as described above, with its
   409 message as a named constant.
2. `backend/src/api/settings/repository.ts`: call it first in `updatePreferencesWithCurrency`.
3. `backend/src/api/sync/restore.ts`: call it first in `applyRestore`'s transaction, before the
   scale check.
4. Docs: BackupRestore.md (Validation Pipeline step 3, "under the account-money lock") and
   QueryPerformance.md §11 (the lock is rank 0, only these two paths take it, always first).

**Real-Postgres held-transaction tests.** These go in a new file,
`backend/src/api/sync/__tests__/restore-currency-two-connections.test.ts`, which is added to the
`test:postgres-locks` script in `backend/package.json`. It is gated on `POSTGRES_LOCK_TEST_URL`
like `insurance-two-connections.test.ts`. It uses a fresh database, two or three reserved backend
connections each with its own app context, `pause…`/gate spies to hold one transaction at a known
point, `HOLD_MS` and a wait limit. Each case states which assertion fails on dev.

| Test | Held transaction and point | Then | Asserts | Fails on dev because |
|---|---|---|---|---|
| T1 merge, then change | Merge restore paused just after its scale check | Currency change USD→JPY on connection 2 | The change waited at least HOLD_MS. After both commit, the restored amounts are rescaled (1234 → 12) and the currency is JPY. | P1/P2: the amounts stay 1234 under JPY. |
| T2 change, then merge | Currency change paused inside `rescaleOwnedMoney` | Merge restore with a USD-parsed backup | The restore waited, then threw 409 (the existing message), and no backup row was stored. | The restore commits 100×-scale rows. |
| T3 replace with KWD preferences, then change | Replace restore paused after the wipe and insert, before commit | Currency change to JPY | The change waited. Amounts went from KWD scale (1000) to JPY scale (1), not from the USD default (100). | P4: rescaled from 100. |
| T4 change, then replace (deadlock) | Currency change paused inside the rescale, after locking preferences | Replace restore whose backup carries preferences | No 40P01. The restore waits, then gets 409. The data stays rescaled to JPY. | P5: 40P01 deadlock. |
| T5 no preferences row | Preferences row deleted. Merge restore paused after its check. | `getOrCreate` and a currency change on connection 2 | The change waited, and the restored amounts are in the committed currency's units. | P1 with the default currency. |
| T6 lock wait times out | Restore paused, holding the lock | Currency change on a connection with a short `statement_timeout` | 409 `ConflictError` with the new message. Currency and amounts are unchanged. | It's a 500 on dev, or it corrupts. |
| T7 no new deadlock with car writes | Merge restore paused, holding the lock | `POST /expenses` (preferences `KEY SHARE` + `ownsCar`) on connection 3 | The expense write isn't blocked by the advisory lock, and both finish. | Guards the lock order. |

**Tests on both engines** (default suites and `TEST_DB=postgres`, listed in
`backend/src/test-helpers/postgres-suites.txt`):

- Trace test: the account-money lock is the first statement after `BEGIN` in both transactions
  on Postgres, and absent on SQLite. It uses the SQL text from `traceRequest`.
- Unit test: `applyRestore` refuses with the existing 409 when the scale changed between parse
  and transaction. Nothing tests that message today.
- The existing currency and restore suites still pass unchanged.

**Budgets.** The Postgres currency change adds one statement, and SQLite adds none because
`writerLock` is `null`. `PUT /api/v1/settings (currency change)` is budgeted at 16/16 and listed in
`overBudget` with a ceiling of 16 (#3338). S1 measures the route. If the new count goes past the
ceiling, S1 raises the budget and the ceiling by exactly 1 and says so in the PR, with this HLD as
the reason. That is a deliberate exception to "the debt list only shrinks", for correctness, and
needs reviewer sign-off. #3338 still owns bringing the route down. The restore routes are in
`unbudgeted`, so no budget changes there.

## Rollout and reversal

No migration, schema, backup-format, config or API-shape change. The only new contract is the 409
message on a timed-out wait. To revert, remove the two calls and the helper.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Serialize with a per-account transaction-scoped advisory lock (`account-money:<userId>` through `writerLock`), not a row lock or version column | two-way | Remove the two calls and the helper. No data or schema involved. | Nothing |
| D2 | The lock is rank 0, before preferences → vehicles by id → policy → term, taken only as the first statement of a top-level transaction | two-way | Low while only two callers take it. It rises with each new caller, which must keep the rule. | A caller that takes it after a row lock |
| D3 | Keep the restore's existing scale check (now under the lock) and refuse with the existing 409, instead of rescaling the backup into the new currency | two-way | Swap the refusal for a rescale later | Nothing |
| D4 | Lock in every restore mode and source, including preview | two-way | Skip it for preview | Nothing |
| D5 | Wait under the existing statement timeout and map a timeout on the lock to 409, with no new `lock_timeout` setting | two-way | Add a `SET LOCAL lock_timeout` statement (+1 round trip) | Nothing |
| D6 | No change on SQLite (its single writer already serializes) | two-way | Nothing to undo | Nothing |
| D7 | Accept +1 Postgres round trip on the currency change, raising the #3338 ceiling by 1 if needed | two-way | Lower it again when #3338 lands | Nothing. It needs reviewer sign-off as a debt-list exception. |
| D8 | No migration and no backup-format change (the version-column option was rejected) | two-way (the one-way door, a migration on `main`, is avoided) | n/a | Nothing |

No decision here is one-way. The only one-way option considered, a schema version column
(a migration can't be edited once on `main`), was rejected.

## Follow-ups (not in S1)

- Expense CSV import (`expense-import:<userId>`) and vehicle-transfer acceptance also store money
  under the account currency. Check them against restore and currency change, and decide whether
  they take `account-money` too.
- The currency change writes the other preference fields computed from settings read before its
  transaction (settings `routes.ts:277-321`), so it can overwrite fields that a restore just put
  back. This is a lost update, but not a money-unit bug.
- Replace restore's own row-lock order (expenses before preferences, vehicles last) against
  concurrent car writes in the same account.
