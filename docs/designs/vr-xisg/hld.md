# HLD: serialize backup restore against currency changes

Status: proposed. Area: backend/data (backup and restore, money). Size of the build: one slice (S1).

## Problem

Money is stored in the account currency's minor units (`minorUnitScale`: 1 for JPY, 100 for USD,
1000 for KWD). Two writers depend on the account currency for a whole transaction:

- **Currency change**, `PUT /api/v1/settings` with a `currencyUnit`. The handler first calls
  `getOrCreate` (settings `routes.ts:277`), which reads the preferences row and, when the account
  has none, inserts a default (USD) row (`settings/repository.ts:125-146`). It then calls
  `updatePreferencesWithCurrency` (`settings/repository.ts:222`, called at `routes.ts:322-328`),
  whose transaction reads the current currency `FOR UPDATE`, rescales every owned money row with
  `rescaleOwnedMoney` (`currency-rescale.ts:131`: six plain `UPDATE … WHERE owned` statements in a
  fixed order, vehicles first, at :149-161, then the expense, premium-share and reminder steps) and
  updates the preferences row.
- **Backup restore**, `RestoreService.applyRestore` (`backend/src/api/sync/restore.ts:338`), used
  by file, upload and Google Sheets restores in `merge`, `replace` and `preview` mode. It reads the
  currency outside any transaction (:298 for files, :494 for Sheets) and parses the backup with it.
  Inside the transaction it compares the scales again with a plain `SELECT` (:363-371, 409 "The
  currency changed while this backup was being read"), reads the live provider settings (:376),
  wipes (replace only: `deleteUserData`, :558, which deletes the preferences row when the backup
  carries one, :553 and :589-591) and inserts. The backup's preferences row is inserted near the
  end of `insertBackupData` (:1042-1051): with `ON CONFLICT DO NOTHING` in merge (`insertRows`,
  :647-649), with a plain `INSERT` in replace.

Two kinds of request write the preferences row without being a currency change: `getOrCreate`
(called by the settings routes, the Sheets restore at :465 and others) and `withOwnPreferencesRow`
(`insurance/access.ts:97`). Both only insert a default row (USD) when none exists. No other code
path writes `currency_unit`: `preferences.update` and `mergeJsonField` are plain `UPDATE`s, and the
settings route sends a currency only through `updatePreferencesWithCurrency`.

A failed Sheets restore pauses automatic Sheets backups for its provider: the catch at
restore.ts:474-480 writes `sheetsAutoPausedAt` with `mergeLiveBackupProviders`
(`settings/repository.ts:198-217`, an ordinary `UPDATE`), ignoring a `null` result.

### SQLite: the transaction is serialized, the parse is not

The async SQLite session runs one write transaction at a time (`backend/src/db/async-sqlite.ts:396`,
`while (open) await closed`) and opens it with `BEGIN IMMEDIATE` (:420), which also takes the
file's write lock against any other process. So nothing interleaves *inside* a restore
transaction: P1 to P5 below can't happen on SQLite.

The restore reads the account currency and parses the backup **before** `BEGIN IMMEDIATE`
(restore.ts:298), and other requests run in between. P7 below therefore exists on SQLite too: a KWD
ZIP merge into an account with no preferences row reads no row at :298; a settings request's
`getOrCreate` commits a USD row (routes.ts:277) before the restore's `BEGIN IMMEDIATE`; the
in-transaction check at :363-371 compares the USD row (100) with the parse fallback (USD, 100) and
passes; the KWD preferences insert does nothing on conflict; the 12000 expense commits as $120.00
instead of KWD 12.000. The effective-currency check below (AC3) therefore runs **on both engines**,
and on SQLite it is a behaviour change in exactly that race (AC4). Everything else in this design
is a no-op on SQLite: `writerLock` returns `null` there (`backend/src/db/dialect/sql.ts:91`), and so
do the new lock helpers.

### Postgres: the interleavings

Postgres runs write transactions in READ COMMITTED, often with several backend instances. Each
statement sees what was committed when it started. A plain `SELECT` doesn't wait for a row lock.
`UPDATE` and `FOR UPDATE` skip a row that a concurrent transaction deleted and can't see a row that
was inserted after the statement started. An `INSERT` whose key matches an uncommitted row waits for
that transaction. In the table, R is the restore transaction and C is the currency change, here USD
(100) to JPY (1) unless stated.

| # | Mode | Interleaving on dev | Result |
|---|---|---|---|
| P1 | merge | R's check reads USD and passes. C runs and commits. R inserts USD-scale rows and commits. | Restored amounts are 100× too big under JPY. |
| P2 | merge | R passes its check and inserts. C's rescale `UPDATE`s can't see R's uncommitted rows. R commits, then C commits. If R commits between two of C's statements, some tables are rescaled and others aren't. | Wrong units, or mixed units. |
| P3 | replace, no preferences in the backup | Same as P1 and P2: the wipe and the insert run under a currency the check no longer guards. | Wrong units. |
| P4 | replace, preferences in the backup | R deletes the preferences row. C's `FOR UPDATE` waits on that row, and after R commits it finds the row deleted and returns nothing. C falls back to USD (100) and rescales the restored rows from 100, although they're in the backup's own currency. Its final `UPDATE` (a new statement) finds the reinserted row and commits. | Wrong units whenever the backup's scale isn't 100. |
| P5 | replace, preferences in the backup | C holds preferences `FOR UPDATE` and waits on financing or expense rows that R has deleted. R's preferences `DELETE` waits on C. | Deadlock (40P01). One request fails with 500. |
| P6 | replace, preferences in the backup | C commits before R's wipe. R deletes C's rescaled rows and reinserts the backup's rows with the backup's own preferences. | Correct. |
| P7 | merge, account with no preferences row, KWD backup (**both engines**) | R's check compares the default with the default and passes. A `getOrCreate` commits a USD row, before R's transaction (SQLite and Postgres) or during it (Postgres). R inserts a 12000 expense and its KWD preferences insert does nothing on conflict. R commits under USD. | 12000 is read as $120.00; a later change to JPY makes it ¥120 instead of ¥12. |
| P8 | any, account with no preferences row | R inserts the account's first preferences row and hasn't committed. A currency PUT's `getOrCreate` sees no committed row; its `INSERT … ON CONFLICT DO NOTHING` waits on R's uncommitted row, for as long as R runs. Past the 10 s idle timeout the client gives up; when R commits, the abandoned PUT goes on and rescales. | A change the user saw fail commits later: a KWD restore's 12.345 becomes 12 JPY, the fraction lost. |
| P9 | replace, account with no preferences row | After R's (empty) preferences `DELETE`, a `getOrCreate` commits a default row. R's plain `INSERT` of the backup's row hits it. | 23505, turned into "This backup contains records that conflict with existing data": the whole replace is refused. |
| P10 | Sheets restore fails while a replace runs on another instance | The pause `UPDATE` waits on the preferences tuple that the replace deleted. After the replace commits, the `UPDATE` skips the deleted tuple and can't see the reinserted one; `null` is ignored. The replace kept the live provider settings it read before the pause (restore.ts:376, :1249-1254). | The pause is lost: the next automatic Sheets backup overwrites the sheet the user was trying to restore from. |

A row lock on preferences is not enough: P4 and P10 show that a lock on a row that replace deletes
and reinserts protects nothing. P7 shows that checking the account's currency at the start of the
restore isn't enough either: the currency committed with the money is decided by the preferences
insert near the end of the restore, and a default-row insert that takes no lock can win it.

## Goals and non-goals

- Goal: on both engines, a restore (merge or replace, any source) and a currency change in the
  same account never overlap, and a restore only commits money when the currency committed with it
  has the scale the money is in.
- Goal: a replace restore that commits always installs the backup's preferences row.
- Goal: no deadlock between the two, and no change to any row-lock order: the rescale statements
  keep dev's order.
- Goal: a refused currency change answers inside the HTTP idle timeout and never commits later.
- Goal: a failed Sheets restore's pause survives a concurrent replace.
- Non-goal: changing which rows a restore writes in merge, the backup format, the schema, or the
  documented limit of merging a backup into an account with a different currency (BackupRestore.md,
  "Merging into another currency").

## Design

### The lock (AC1)

There is one per-account lock, `account-money:<userId>`, a transaction-scoped Postgres advisory
lock on `hashtextextended('account-money:<userId>', 0)`. That is the key scheme of the existing
`writerLock(key)` dialect hook (`backend/src/db/dialect/sql.ts:196`), already used for
`expense-import:<userId>` (`backend/src/api/expenses/repository.ts:895`). Being transaction-scoped,
it is released on commit or rollback and can't leak across the pool. Being server-wide, it
serializes requests on different backend instances, which an in-process mutex couldn't. It locks no
table row, so it exists whether or not the account has a preferences row, and a replace that
deletes and reinserts that row can't release it.

S1 adds two helpers to `backend/src/db/row-locks.ts`, next to `lockAll`: `lockAccountMoney(tx,
userId)` (waits) and `tryLockAccountMoney(tx, userId): Promise<boolean>`, plus a
`tryWriterLock(key)` hook beside `writerLock` in `dialect/sql.ts` (Postgres:
`pg_try_advisory_xact_lock`; SQLite: `null`). Both helpers return at once on SQLite (`true` for the
try) and throw, as `lockAll` does, outside a transaction. All Postgres-only SQL stays in the dialect
layer (DatabaseMigrations.md, "SQLite-only and Postgres-only SQL"). This is the only `db/` change;
it adds no pipeline, driver or transaction-code change (team ruling 7), and this HLD is the design
that ruling asks for.

Who takes it, and how:

- **Currency change: try, never wait, and nothing that can wait before the try.** Only a currency
  PUT runs inside an HTTP request that the server closes after `SERVER_IDLE_TIMEOUT_SECONDS` (10 s,
  `backend/src/utils/timeout.ts:5`, `server-options.ts:8`) while the handler goes on. So a currency
  PUT must answer a restore at once, and must not send any statement that can wait on a restore's
  locks before it learns that a restore is running. The PUT changes in three ways when the body has
  a `currencyUnit` (every other PUT is unchanged):
  1. It no longer calls `getOrCreate` before its transaction. The existing settings it merges with
     come from the permission snapshot, `preferencesAtCheck(c)` (`middleware/auth.ts:44`), which the
     session read already loaded (`api/auth/lucia.ts:223-240`) — team ruling 2. That read is a plain
     `SELECT`, so it never waits on a lock.
  2. When the snapshot says the account has no row (`null`), the PUT creates it in a short
     transaction that tries the lock first: `BEGIN`, try lock (`false` → 409 below), the existing
     `getOrCreate` on the transaction, `COMMIT`. The default row is committed before the currency
     transaction, as on dev, so car writes that check the currency still see and lock it. Its
     `INSERT` can't wait on a restore's uncommitted row (P8), because no restore is inside its
     transaction while this one holds the lock. When there is no snapshot (`undefined`), the PUT
     reads with `getByUserId` (a plain `SELECT`) and takes the same path if that finds nothing.
  3. `updatePreferencesWithCurrency` sends `select pg_try_advisory_xact_lock(…)` as the first
     statement of its transaction, before the `FOR UPDATE` read.

  When a try returns `false`, a restore (or a pause write, or another currency change) holds the
  lock: the change throws `ConflictError` (409) with `ACCOUNT_MONEY_BUSY`, "A backup restore or
  currency change is still running on this account. Try again when it finishes.", and rolls back
  having written nothing. Before its try, a currency PUT sends only the session read; S1 pins that
  with a trace test on accounts with and without a row.
- **Restore: wait.** `applyRestore` sends `select pg_advisory_xact_lock(…)` (the existing
  `writerLock`) as the first statement of its transaction in `merge` and `replace` mode, before the
  existing scale check. A restore runs as a job or under `withoutIdleTimeout` (`answerRestore`,
  sync `routes.ts:300-309`), so it can wait. The wait is bounded by the connection's
  `statement_timeout` (`CONFIG.database.queryTimeout`, 30 s, `connection.ts:103`); a timeout on the
  lock statement (57014) is mapped to the same `ConflictError` with `ACCOUNT_MONEY_BUSY`, before
  anything is written.
- **Sheets pause write: wait** (see AC4, "Google Sheets restores").
- **Preview** doesn't take the lock. It always rolls back (`MergePreviewRollback`), so it can't
  commit money in any units, and it never deletes the preferences row.

The lock must be a statement of its own, before the read. In READ COMMITTED the statement after the
lock gets a fresh snapshot, so the currency read and the rescale statements see whatever the other
transaction committed. This holds for the try too: a single statement that tried the lock and read
the row would keep a snapshot from before a restore that committed while it ran, and its `FOR
UPDATE` would skip the deleted row (P4). This is the same rule as `lockVehicles()`
(QueryPerformance.md checklist item 11).

**Order relative to the shared car lock order.** The shared order is preferences → vehicles by id →
policy → term (preferences `FOR UPDATE`/`FOR KEY SHARE`, then `lockVehicles`/`ownsCars` sorted by
id, then policy, then term). The account-money lock goes **in front of it, as rank 0**:

```
account-money:<userId> (advisory, rank 0) → preferences → vehicles by id → policy → term
```

The rules that keep this deadlock-free:

- It is only ever the first statement of a top-level transaction. No transaction takes it while it
  holds a row lock, and no nested transaction (savepoint) takes it.
- Only the currency change (try), merge/replace restore (wait) and the Sheets pause write (wait)
  take it. Car writes keep checking the currency with `ownerCurrency()` `FOR KEY SHARE` in their own
  statement, and never touch the advisory lock.
- A try never waits, so it adds no wait edge. A waiter holds nothing, so its only new edge goes
  from a transaction that holds no lock to the holder; a cycle through it would need the holder to
  wait on the empty waiter, which is impossible. Existing row-lock edges are unchanged: S1 doesn't
  touch `rescaleOwnedMoney`, so its statements keep dev's order (vehicles before
  `vehicle_financing` and the insurance tables), which is the order `DELETE /vehicles` cascades in.
- P5 disappears, because a currency change and a replace never overlap: whichever starts second
  either refuses (change) or waits before touching any row (restore). The restore's own row-lock
  order against car writes is not changed here; see Follow-ups.

**Version check: kept, and made exact.** The restore records the currency it parsed with and
compares scales right after the lock (restore.ts:363-371, unchanged). Under the lock no currency
change can start until the restore commits. The effective-currency check (AC3) closes the remaining
gap, a default-row insert, which takes no lock. Together they are exact.

### Replace restore deletes and reinserts the preferences row (AC2)

The lock key depends on the account id, never on the preferences row, so deleting and reinserting
that row inside the restore can't release or lose it.

- A currency change that arrives during a replace fails its try and answers 409 at once. It never
  reads the preferences row, so it can neither wait on the deleted tuple nor fall back to the
  default scale (P4), and its no-row path never inserts behind the replace's row (P8).
- After the replace commits, the next currency change reads the **reinserted** row and its
  currency, the backup's own, and rescales from that scale.
- A replace that arrives during a currency change waits for it to commit. Its scale check then
  reads the new currency. If the scale changed, it answers the existing 409 having written nothing
  (P6 already handled this). With the same scale (USD → EUR) it goes ahead.
- **The backup's preferences row is always installed.** In replace, S1 inserts it with `ON CONFLICT
  (user_id) DO UPDATE SET` every column to `excluded` (Drizzle `onConflictDoUpdate`, which both
  engines support) `RETURNING` the row. The only row that can be in the way is a default row that
  `getOrCreate` or `withOwnPreferencesRow` inserted after the replace's `DELETE` (P9): the replace
  already deleted whatever the account had, and currency changes are locked out. Overwriting that
  default is what replace means; the result is exactly the row a replace with no race stores,
  whatever the racing row's currency or settings. Without a conflict the statement stores the same
  row as dev's plain `INSERT`. On SQLite nothing can insert between the delete and the insert, so
  it never conflicts. A `DO NOTHING` here was rejected: a same-scale default row would win and the
  replace would commit with default settings instead of the backup's.
- If the racing default row belongs to a car-write transaction that hasn't committed, the upsert
  waits for it, exactly as dev's plain `INSERT` does.
- `updatePreferencesWithCurrency`'s "row vanished" `DatabaseError` stays as a guard. It can no
  longer be reached through a restore.

### Accounts with no preferences row (AC3)

The lock needs no row, so it works the same for an account that has never stored preferences.
That is also why a row lock, or a version column on the preferences row, was rejected. But a lock
alone doesn't decide the account's currency in this case, because `getOrCreate` and
`withOwnPreferencesRow` insert a default row without taking it (P7), before the restore's
transaction or, on Postgres, during it. So the restore establishes the **effective currency**, the
one committed with its money, before it commits. This runs on both engines.

1. **Intended currency**, fixed from what the restore read at parse time:

   | Case | Intended currency |
   |---|---|
   | replace, backup carries preferences | the backup's `currencyUnit` |
   | the parse saw a preferences row | that row's currency (`parsedWithCurrency`) |
   | merge, the parse saw no row, backup carries preferences | the backup's `currencyUnit` |
   | otherwise | `DEFAULT_CURRENCY` |

   This is what dev commits when nothing runs concurrently, so the check below never refuses a
   restore that dev handles correctly.

2. **Effective currency**, from the preferences step of `insertBackupData`, which keeps its place
   in the statement order:

   - replace with preferences: the upsert's returned row, always the backup's currency;
   - merge, the backup's row was stored (`DO NOTHING … RETURNING` returned it): the backup's
     currency;
   - it wasn't stored, or the backup has none, and the parse saw a row: that row, which no request
     can have changed since the restore took the lock (a change before it is caught by the scale
     check right after the lock);
   - it wasn't stored and the parse saw no row: a default-row insert won, before the transaction
     (both engines) or during it (Postgres). The restore reads the row (one `SELECT`, only on this
     path) and takes its currency.
   - the backup has no preferences and there is no row: the default. A later default-row insert
     stores the same scale.

3. **Check**, right after the preferences step and before commit: if
   `minorUnitScale(effective) !== minorUnitScale(intended)`, the restore throws the existing 409
   "The currency changed while this backup was being read. Reload and try again." and rolls back:
   no money row is committed. After this point nothing can change the account's currency before
   commit: currency changes fail their try, and a default-row insert can only add a row where none
   exists, which the last bullet covers.

With the upsert, the check can only refuse a merge whose parse saw no row (P7). P7 under this
design: the merge's KWD preferences insert does nothing, the restore reads the default USD row,
compares 100 with 1000 and refuses. Nothing is committed. Retrying the merge parses against the USD
row, so it is a merge into an account with another currency, the documented limit this HLD leaves
as it is (Follow-ups). Retrying as a replace restores the backup with its KWD preferences.

A merge whose racing default row has the same scale goes ahead and keeps that row, as `DO NOTHING`
does for any existing row. That outcome is the same as the serial order "the read request, then the
merge", which dev also produces when the read comes first; units are correct.

A Sheets restore calls `getOrCreate` before it reads the sheet (restore.ts:465), so it always parses
against a row and its intended currency is that row's, or the sheet's in replace.

### Behaviour self-hosters see (AC4)

- **SQLite (the default), no overlap:** no change. No new statement, the same round-trip counts
  (the currency PUT drops its separate preferences read, see Budgets).
- **SQLite, a merge racing a default-row insert on an account with no preferences row** (P7, a
  settings or other read request between the restore's parse and its transaction): the merge is
  refused with the **existing** 409 and writes nothing. Today it silently commits the backup's
  amounts in the wrong units. This is the only SQLite behaviour change.
- **Postgres, no overlap (the normal case):** no visible change. A currency PUT sends the try
  instead of its separate preferences read, so the same number of statements. Merge and replace
  restores send one extra statement, the uncontended lock.
- **Postgres, a currency change while a merge or replace restore runs:** the save is refused at
  once with **409 `ACCOUNT_MONEY_BUSY`** and nothing changes, on accounts with and without a
  preferences row. The client gets the answer immediately, never near the 10 s idle timeout, and a
  refused save never commits later. Today it can corrupt amounts silently (P1 to P4, P7), commit
  after the client gave up (P8) or fail with a deadlock 500 (P5). Two currency changes at the same
  moment (two tabs) now get the same 409 for the second, where dev made it wait a fraction of a
  second. A PUT that carries the current `currencyUnit` unchanged takes the same path, as on dev,
  so it gets the same 409 during a restore; the app only sends `currencyUnit` when the user picks a
  currency.
- **Postgres, a currency change while a preview runs:** no change.
- **Postgres, a restore while a currency change runs:** the restore waits, normally under a second.
  If the scale changed, it is refused with the existing 409 and writes nothing (today it can commit
  old-unit rows, P1). A merge preview turns that 409 into the plain preview, as it already does for
  any failure (restore.ts:401-404).
- **Postgres, a merge racing a default-row insert on an account with no preferences row** (P7):
  the merge is refused with the existing 409, nothing written.
- **Postgres, a replace racing a default-row insert** (P9): the replace now succeeds and stores the
  backup's preferences. Today it is refused with "records that conflict".
- **Two restores in one account:** on one instance the second still gets **429** "Wait for your
  other import or restore to finish" from `heavyJobLimiter` (`middleware/rate-limit.ts:116-134`),
  unchanged. On two instances both are admitted and the second now waits on the lock. If the first
  finishes within 30 s, the second runs; if the first was a replace that installed a currency with
  another scale, the second is refused by the existing scale check with its existing 409, because
  it parsed with the old currency (on dev it could commit in the old units). If the first runs past
  30 s, the second gets **409 `ACCOUNT_MONEY_BUSY`**.
- **Google Sheets restores.** `restoreFromSheets` pauses automatic Sheets backups for its provider
  on any failure (restore.ts:474-480), and `withPausedSheetsOff` keeps them off
  (`backup-orchestrator.ts:124-131`) until the user resumes them (`POST
  /api/v1/sync/sheets/:providerId/resume`) or a manual backup clears it (backup-orchestrator.ts:363).
  **D9: retryable currency conflicts keep this pause.** After a refused Sheets restore the sheet
  still holds data the account doesn't; an automatic backup would overwrite it before the user
  retries. **D12: the pause survives a concurrent replace.** The catch writes it twice:
  1. at once, as today, with `mergeLiveBackupProviders`, so a pause is in place immediately whenever
     no replace is deleting the row. An error from this write (for example a 57014 while it waits on
     a replace's deleted tuple) is logged and doesn't replace the restore's own error;
  2. then again in its own transaction: `lockAccountMoney` first, then the same
     `mergeLiveBackupProviders`. Holding the lock, no replace is inside its transaction. A replace
     that committed before the lock was granted has already reinserted the row, and the write's
     `UPDATE` is a later statement, so it sees and updates the reinserted row. A replace that starts
     later waits for this write, and its in-transaction read of the live provider settings
     (restore.ts:376, after its own lock) sees the pause and keeps it (:1249-1254). A lock timeout
     (57014) retries the transaction, up to `SHEETS_PAUSE_LOCK_ATTEMPTS` (10, about five minutes
     at the 30 s statement timeout). A `null` result means the account has no row, so there is
     nothing to pause; it is logged. If every attempt times out, the failure is logged at error
     level with the provider id and the restore's error is returned; see Risks.

  The response a user sees is unchanged (the restore's own error), but a failed Sheets restore on
  Postgres can now take longer to answer while a restore runs on another instance, because the
  pause waits for it. On SQLite the second write repeats the first one, which already persisted
  (the single writer can't interleave it with a replace).
- **Rolling deploy:** while old and new instances run side by side, the old ones don't take the
  lock or run the effective-currency check, so the races stay possible until every instance is
  upgraded. That is no worse than today. There is no migration, no config and no backup-format
  change.

### Alternatives rejected

| Option | Why not |
|---|---|
| Preferences row `FOR UPDATE` in both paths | Replace deletes and reinserts the row (P4, P10), and an account may have no row (P7). It also leaves P5's inverted order. |
| Version or currency column checked at commit | Needs a migration (one-way), and has the same missing-row and reinserted-row gaps. A check at the end alone doesn't stop C's rescale from missing R's uncommitted rows. |
| `FOR NO KEY UPDATE` on the `users` row | Works, but it blocks unrelated `users` writes (sign-in, profile) for the length of a restore. |
| Currency change waits on the lock | Behind a restore longer than 10 s the connection closes while the save is still queued, and it commits afterwards. A bounded wait needs a `SET LOCAL lock_timeout` statement (+1 round trip over the ceiling). |
| Keep `getOrCreate` before the currency transaction | On an account with no row it waits on a restore's uncommitted first row before the try is ever sent (P8). |
| Insert the default row inside the currency transaction | It stays invisible to car writes until commit, so a car write's `ownerCurrency()` finds no row to lock and falls back to USD for the whole change, a wider window than dev's. |
| Default-row inserts take the lock | `getOrCreate` runs outside a transaction on many read routes; taking a transaction and the lock there costs round trips on hot reads, and reads would wait on restores. |
| Replace inserts its preferences `ON CONFLICT DO NOTHING` | A same-scale default row wins and the replace commits without the backup's settings. |
| Insert the backup's preferences first in the restore | A no-row account's `getOrCreate` would wait on the uncommitted row for the whole restore, on every route that calls it. |
| Fold the six rescale `UPDATE`s into one data-modifying CTE | PostgreSQL doesn't order sibling data-modifying CTEs, so it can lock a financing row before its vehicle, the reverse of `DELETE /vehicles`' cascade: a new deadlock. It is also Postgres-only SQL. |
| Pause write without the lock, retried on `null` | The replace reads the live provider settings before it deletes the row; a pause committed between that read and the delete is overwritten by the reinsert without any `null` to retry on. |
| `SERIALIZABLE` for both | The session refuses isolation options (`UnsupportedTransactionOptionError`), and it would need retry loops around a multi-minute restore. |
| In-process mutex | Doesn't serialize across backend instances. |
| Advisory lock (wait or try) in the same statement as the currency read | That statement keeps its pre-lock snapshot, so it can skip a reinserted row. This is P4 again. |

## Slice plan (AC5)

One slice, **S1**, one PR. No migration. Its only `db/` change is the two helpers and the
`tryWriterLock` hook.

**Code**

1. `backend/src/db/dialect/sql.ts` and `dialect/index.ts`: `tryWriterLock(key)`.
2. `backend/src/db/row-locks.ts`: `lockAccountMoney`, `tryLockAccountMoney`, and
   `ACCOUNT_MONEY_BUSY` as a named constant.
3. `backend/src/api/settings/repository.ts`: `tryLockAccountMoney` first in
   `updatePreferencesWithCurrency`; `false` throws the 409. A small
   `createPreferencesUnlessMoneyBusy(db, userId)` for the no-row path (transaction, try,
   `getOrCreate`).
4. `backend/src/api/settings/routes.ts`: for a body with `currencyUnit`, the existing settings come
   from `preferencesAtCheck(c)` (or `getByUserId`), and the no-row path goes through
   `createPreferencesUnlessMoneyBusy`; no `getOrCreate` before the transaction. Other PUTs unchanged.
   `currency-rescale.ts` is not touched.
5. `backend/src/api/sync/restore.ts`: `lockAccountMoney` first in `applyRestore`'s transaction for
   merge and replace; the intended currency computed before the transaction; the replace
   preferences insert as an upsert `RETURNING`; the merge insert's returned rows used; the
   effective-currency read (race path only) and check right after the preferences step; the
   two-step Sheets pause.
6. Docs: BackupRestore.md (Validation Pipeline step 3: "under the account-money lock, and the
   effective currency is checked before commit"; replace always installs the backup's preferences;
   a failed Sheets restore's pause waits for a running restore) and QueryPerformance.md checklist
   item 11 (the lock is rank 0, only these paths take it, always first; the currency change only
   tries it and sends nothing that can wait before the try).

**Real-Postgres held-transaction tests.** A new file,
`backend/src/api/sync/__tests__/restore-currency-two-connections.test.ts`, added to the
`test:postgres-locks` script in `backend/package.json` and gated on `POSTGRES_LOCK_TEST_URL` like
`insurance-two-connections.test.ts`. Each test runs unchanged against dev and the fix, and states
which assertion fails on dev.

Harness, copied from the insurance suite (`insurance-two-connections.test.ts:138-260`):

- A fresh database, migrated. **One pooled app context** for every request:
  `openAsyncPostgres` over four connections from `bunSqlStart(url, 4).connect()`, each wrapped in
  `recordingServerErrors` (so a 40P01 is recorded even when a request turns it into a 500), and
  installed once with `installAppContext(createPostgresAppContext(pooled.db))`. `appContext` is a
  module-global (`app-context.ts:70-89`), so there is no per-request context. No test holds more
  than two transactions open at once (T10's two pause writes run one after the other), so a free
  lane always exists and no request queues client-side in `claimLane`
  (`async-postgres.ts:130-144`).
- `CONFIG.database.queryTimeout` is lowered to 3 s before `connect()`, so each pooled connection
  gets `statement_timeout = 3000` (`connection.ts:103`) and T9 and T10b finish in seconds. Holds are
  idle in transaction, which `statement_timeout` doesn't count.
- **A separate lock observer**: a reserved connection outside the pool (`watcher`). It polls
  `pg_stat_activity` (`wait_event_type`, `wait_event`, `query`) for the second request's waiting
  statement, and `pg_locks` (`locktype = 'advisory'`, `granted`) for the holder.
- **Hold points** on methods that exist on dev and on the fix, with `pauseFirstCallBefore` /
  `pauseFirstCallAfter` from the insurance suite: `restoreService.applyRestore` (before: parsed, no
  transaction yet), `restoreService.deleteUserData` (after: wipe done, nothing inserted),
  `restoreService.insertBackupData` (before: lock taken, scale checked, wipe done; after: rows and
  preferences written, uncommitted) and `currencyRescale.rescaleOwnedMoney` (before: preferences
  locked `FOR UPDATE`, nothing rescaled; after: every money row rescaled, preferences not updated).
- **Release gate**: the held transaction is released only when one of two things is observed,
  never after a fixed sleep: the second request **settled** while the first was still held, or the
  observer sees the second request's statement **waiting** with the expected `wait_event` and
  query text. The test records which came first and what the statement was, and asserts the fix's
  outcome. If neither is seen within 10 s, the test fails and prints the `pg_stat_activity` rows,
  so a fixture that waits on something else shows up as a harness failure, never as a pass.
  Elapsed time is never the assertion.
- **Fixtures.** Every backup is built with fixed ids. A backup that a test restores *while another
  restore is held* carries no `userPreferences` or `syncState` rows (their key is the user id, which
  restore stamps, restore.ts:1042-1053, so they would collide with the held restore's uncommitted
  rows) and only ids the account doesn't have.
- Restores are sent through `app` (`POST /api/v1/sync/restore/from-backup`) except where a test
  says "direct": it calls `restoreService` itself, as another backend instance would, because the
  in-process `heavyJobLimiter` would answer 429 first. Sheets restores stub
  `createSheetsServiceForProvider`.

| Test | Held transaction and point | Then | Fix: gate and asserts | Fails on dev because |
|---|---|---|---|---|
| T1 merge, then change | USD merge with a 1234 expense, held before `insertBackupData` | `PUT /settings` to JPY | The PUT settles while the merge is held: 409 `ACCOUNT_MONEY_BUSY`. Release; the merge returns 200. Currency USD, expense 1234. | The PUT returns 200; the merge then commits 1234 under JPY (P1). |
| T2 change, then merge | Currency change held after `rescaleOwnedMoney` | USD merge with a 1234 expense | Observer sees the merge waiting, `wait_event = 'advisory'`, on `pg_advisory_xact_lock`. Release; the change 200, the merge 409 existing message. No backup row stored; existing rows rescaled; JPY. | The merge settles 200 while the change is held, and its 1234 stays unscaled under JPY (P2). |
| T3 replace with KWD preferences, then change | Replace of a KWD backup with a 12000 expense, held after `insertBackupData` | `PUT /settings` to JPY | The PUT settles at once with 409 `ACCOUNT_MONEY_BUSY`. Release; replace 200. Currency KWD, expense 12000. | Observer sees the PUT waiting (`wait_event_type = 'Lock'`) on the preferences `for update`; after release it rescales from 100 and stores 120 under JPY (P4). |
| T4 change, then replace (deadlock) | Account seeded with a car, a financing row and an expense on it. Currency change held before `rescaleOwnedMoney` | Replace whose backup carries preferences | Observer sees the replace waiting on `pg_advisory_xact_lock` (`advisory`). Release; change 200 (JPY, the seeded rows rescaled), replace 409 existing message. No 40P01 recorded. | Observer sees the replace waiting on `delete from "user_preferences"` after it deleted the seeded expense and financing rows; after release the change's financing `UPDATE` waits on them, and 40P01 is recorded (P5). |
| T5 no row, KWD merge | Account with no preferences row. Merge of a KWD backup (preferences KWD, expense 12000), held before `insertBackupData` | `GET /settings` (its `getOrCreate` commits a USD row), then `PUT /settings` to JPY | The GET settles 200; the PUT 409 `ACCOUNT_MONEY_BUSY`. Release; the merge 409 existing message. No expense row; the row is USD. | The PUT returns 200 (JPY); the merge returns 200 and stores 12000 under JPY (P7). |
| T5b no row, KWD replace, racing default | Same account and backup, replace, held after `deleteUserData` | `GET /settings` commits a USD row | The GET settles 200. Release; replace 200: currency KWD, expense 12000, every other preference column the backup's. | The replace fails with the "records that conflict" 409 (P9). |
| T5c no row, same-scale replace | USD backup with `themePreference = 'dark'`, replace, held after `deleteUserData` | `GET /settings` commits the default USD row (default theme) | Release; replace 200; the row is the backup's, theme `dark`. | 23505 → 409, the backup isn't restored (P9). |
| T6 refusal over HTTP, account with a row | Replace of a USD backup into a USD account, held after `insertBackupData` | `fetch` PUT to JPY against `Bun.serve({ ...serverOptions, port: 0 })`, so the production `idleTimeout` (10 s) applies | The response arrives over the socket while the restore is held: 409, `ACCOUNT_MONEY_BUSY`. Release; currency USD afterwards. | The PUT blocks on the deleted preferences row; no response while held; after release it commits JPY. |
| T6b refusal over HTTP, account with no row | Account with no preferences row. Replace of a KWD backup (expense 12345), held after `insertBackupData` (the account's first preferences row inserted, uncommitted) | The same real-HTTP PUT to JPY | The 409 `ACCOUNT_MONEY_BUSY` arrives while the restore is held. Release; currency KWD, expense 12345, and it stays so: the refused save never commits. | Observer sees the PUT's `insert into "user_preferences"` waiting (`Lock`, `transactionid`); no response while held; after release it rescales to JPY and stores 12 (P8). |
| T7 car writes don't wait on it | USD merge held before `insertBackupData` | `POST /expenses` on an existing car | The expense settles 201 while the merge is held; the observer never sees it wait on `advisory`. Both finish. | Passes on dev too: guards the lock order. |
| T8 two restores, two instances | Replace of a KWD backup held after `insertBackupData` (USD account) | Direct `restoreFromBackup` merge of a USD backup without account-keyed rows and with fresh ids (1234 expense), parsed while the account is USD | Observer sees the merge waiting on `advisory`. Release; replace 200; merge 409 existing message. Account KWD, only the replace's rows. | The merge settles 200 while the replace is held; the account ends KWD with the 1234 in USD scale. |
| T9 restore lock wait times out | The observer takes `pg_advisory_lock` on the account's key (another instance's long restore) | Merge restore, then `PUT /settings` to JPY | The PUT 409 `ACCOUNT_MONEY_BUSY` at once. The merge waits on `advisory` and after the 3 s `statement_timeout` returns 409 `ACCOUNT_MONEY_BUSY`. Nothing written, currency USD. | No lock exists, so both succeed: the test pins the new contract. |
| T10a Sheets pause survives a replace | Account with an enabled Sheets provider. Direct replace of a backup with preferences, held after `insertBackupData` | Direct `restoreFromSheets` whose stubbed sheet read throws | Observer sees the first pause write waiting on the preferences `update` (`Lock`), then (fix) the second waiting on `advisory`; release on the first observation. Replace 200; the Sheets restore rejects with the stub's error; the row's provider has `sheetsAutoPausedAt` set and `withPausedSheetsOff` turns it off. | After release the only pause `UPDATE` finds the deleted tuple and updates nothing; the pause is gone (P10). |
| T10b Sheets pause on the busy path | Same, the replace held after `insertBackupData` | Direct `restoreFromSheets` with a valid stubbed sheet | Observer sees the Sheets restore's `pg_advisory_xact_lock` waiting; after its 3 s timeout, the pause write waiting; release. Sheets restore 409 `ACCOUNT_MONEY_BUSY`; `sheetsAutoPausedAt` set on the reinserted row. | No lock; passes or fails depending on timing: pins the new path. |

**Tests on both engines** (default suites and `TEST_DB=postgres`, listed in
`backend/src/test-helpers/postgres-suites.txt`):

- T11, P7 before the transaction: an account with no preferences row; a KWD merge (expense 12000)
  held before `applyRestore` (parsed, no transaction); `GET /settings` commits a USD row; release.
  Fix: 409 existing message, no expense, row USD. Fails on dev: 200 and 12000 stored under USD.
  On SQLite this pins that the single writer starts too late to prevent it.
- T12, Sheets pause kept (D9): a Sheets restore refused by the scale check leaves
  `sheetsAutoPausedAt` set for its provider.
- Effective-currency unit tests: each row of the intended-currency table; the merge conflict path
  (a default row inserted before the preferences step) refuses on a scale mismatch and keeps the
  existing row on a match; the replace upsert stores the backup's full row over a default row.
- Trace test: on Postgres, a currency PUT sends only the session read before its first try lock,
  for an account with a row and one without; the try is the first statement after `BEGIN` in each
  of its transactions; the lock is the first statement after `BEGIN` in merge and replace and
  absent in preview; on SQLite neither appears. It uses the SQL text from `traceRequest`.
- A currency PUT that also changes `unitPreferences` merges with the stored row, as on dev (the
  existing settings come from the snapshot now).
- The existing currency, settings, restore, `currency-rescale-parity` and `currency-write-race`
  suites still pass unchanged.

**Budgets.** `PUT /api/v1/settings (currency change)` is budgeted at 16 on both engines and listed in
`overBudget` with a Postgres ceiling of 16 (#3338), which may not rise (QueryPerformance.md, "only
shrinks"). Measured on this base (SQLite, the sweep in `query-budgets.test.ts`): 16 round trips —
the session read, the `getOrCreate` read, `BEGIN`, the currency read, the six plain rescale
`UPDATE`s, expenses, premium shares, the reminder read and `UPDATE`, the preferences `UPDATE` and
`COMMIT`. S1 drops the `getOrCreate` read (the snapshot replaces it) and adds the try: Postgres stays
at 16, the budget and the ceiling unchanged, the budget at the measured count (margin 0). SQLite
sends no try, so it drops to 15 under its budget of 16 (measured plus the margin of 1); the PR
gives both counts. The rescale is untouched, so no lock order moves and no Postgres-only SQL lands
outside the dialect layer. If S1 measures Postgres above 16, it doesn't merge; it reports
needs-design. #3338 still owns bringing the route to 3. The no-row path (one more short
transaction, once per account) isn't on the budgeted path. The restore routes are in
`unbudgeted`, so no budget changes there.

## Rollout and reversal

No migration, schema, backup-format, config or API-shape change. The new contract is the
`ACCOUNT_MONEY_BUSY` 409 on the currency change and on a restore's timed-out wait.

Reverting this document, or S1 before it merges, is free. **Reversing S1's guards after it ships is
not** (D1, D10, D12): removing the lock, the effective-currency check or the locked pause write
reopens P1 to P5, P7 or P10, and so does running even one older instance. Reinstalling them
afterwards can't repair rows already committed in the wrong units, recover amounts lost to rounding
in a later rescale, or restore a sheet that an automatic backup overwrote. So each is reversed only
by replacing its protection, never by removing it: the replacement ships first, with every instance
running both for one release, and the old one is dropped only in the release after that. An
operator who rolls back to a pre-S1 build is back to dev's behaviour, which is no worse than today.

## Risks

- A Sheets pause whose ten lock attempts all time out (a restore on another instance holding the
  account lock for more than about five minutes) is logged at error level and not retried further;
  the first, immediate write may have been lost to that restore. That needs a restore far longer
  than any seen, on a multi-instance deployment.
- Between a replace's commit and the locked pause write's commit (a few milliseconds) an automatic
  Sheets backup that reads the preferences row sees no pause. Dev has the same window and a lost
  pause on top.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D0 | This document and the S1 plan, before S1 merges | two-way | Revert the doc or the unmerged PR | Nothing |
| D1 | Once S1 ships: serialize with the per-account advisory lock `account-money:<userId>`, not a row lock or version column | **one-way** (removing it can lose data: committed wrong-unit rows can't be repaired) | Only by shipping an equivalent serializer first, both held for one release, then dropping this one (Rollout) | Removing the lock without a replacement. Needs TPM approval. |
| D2 | The lock is rank 0, before preferences → vehicles by id → policy → term, taken only as the first statement of a top-level transaction | two-way | Low while four call sites take it; each new caller must keep the rule | A caller that takes it after a row lock |
| D3 | The currency change tries the lock and refuses at once with 409, and sends nothing that can wait (only the session read) before the try | two-way | Switch to a bounded wait under the idle timeout (+1 round trip), keeping "a refused save never commits" | Nothing |
| D4 | Merge and replace take the lock; preview doesn't | two-way | Add the call to preview | Nothing |
| D5 | The restore waits under the existing statement timeout and maps a timeout on the lock to 409, with no new `lock_timeout` setting | two-way | Add a `SET LOCAL lock_timeout` statement | Nothing |
| D6 | On SQLite the lock helpers are no-ops; only the effective-currency check (D10) runs there | two-way | Nothing to undo | Nothing |
| D7 | Pay for the try by taking the currency PUT's existing settings from the permission snapshot instead of a second read; leave the rescale statements and their order alone; budget and ceiling stay at 16 | two-way | Restore the read; the ceiling can't rise again, so that needs another saving | Nothing |
| D8 | No migration and no backup-format change (the version-column option was rejected) | two-way (the one-way door, a migration on `main`, is avoided) | n/a | Nothing |
| D9 | Retryable currency conflicts in a Sheets restore keep pausing automatic Sheets backups, as every failed Sheets restore does | two-way (it keeps existing behaviour) | Exempt them in `restoreFromSheets` | Nothing |
| D10 | Once S1 ships: the restore checks the effective currency after its preferences step on both engines and refuses on a scale mismatch, keeping dev's statement order | **one-way** (removing it, even with the lock kept, lets a default row win and commits 12000 KWD as $120.00, P7) | Only by shipping an equivalent guard first, both for one release, then dropping this one | Removing the check without a replacement. Needs TPM approval. |
| D11 | Replace installs the backup's preferences with an upsert (`ON CONFLICT (user_id) DO UPDATE`) | two-way | Back to the plain `INSERT` (P9 refuses the replace again, no data lost); never to `DO NOTHING`, which loses the backup's settings | `DO NOTHING` in replace |
| D12 | Once S1 ships: a failed Sheets restore writes its pause again under the account lock, retried on lock timeout | **one-way** (removing it brings back P10: an automatic backup can overwrite the sheet) | Only by shipping an equivalent guarantee first | Removing it without a replacement. Needs TPM approval. |
| D13 | A currency PUT on an account with no row creates the default row in its own short transaction behind the try, committed before the currency transaction | two-way | Move the creation elsewhere, keeping it behind a try and committed before the change | Nothing |

D1, D10 and D12 are one-way only for the implementation once it has shipped: they go to the TPM
with this HLD. The other one-way option considered, a schema version column, was rejected. The HLD
itself is two-way (D0).

## Follow-ups (not in S1)

- Merging a backup into an account whose currency has another scale mixes scales (the documented
  limit). After P7's refusal, a retried merge into a brand-new account hits it. Decide whether such
  a merge should refuse, or adopt the backup's currency when the account's row is an untouched
  default.
- Expense CSV import (`expense-import:<userId>`) and vehicle-transfer acceptance also store money
  under the account currency. Check them against restore and currency change, and decide whether
  they take `account-money` too.
- Settings PUTs write the other preference fields computed from settings read before their
  transaction (settings `routes.ts:277-321`), so they can overwrite fields that a restore just put
  back. This is a lost update, but not a money-unit bug.
- Replace restore's own row-lock order (expenses before preferences, vehicles last) against
  concurrent car writes in the same account.
- A car write on an account with no preferences row reads the fallback currency without a lock
  (`ownerCurrency()`), so it can race the first currency change as on dev.
