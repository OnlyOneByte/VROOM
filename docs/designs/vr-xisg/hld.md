# HLD: serialize backup restore against currency changes

Status: proposed. Area: backend/data (backup and restore, money). Size of the build: one slice (S1).

## Problem

Money is stored in the account currency's minor units (`minorUnitScale`: 1 for JPY, 100 for USD,
1000 for KWD). Two writers depend on the account currency for a whole transaction:

- **Currency change**, `updatePreferencesWithCurrency` (`backend/src/api/settings/repository.ts:222`).
  It reads the current currency `FOR UPDATE` (:230), rescales every owned money row with
  `rescaleOwnedMoney` (:234, `currency-rescale.ts:131`, six plain `UPDATE … WHERE owned` statements
  plus the expense, premium-share and reminder steps), then updates the preferences row (:236-240).
  The settings route calls `getOrCreate` before that transaction (settings `routes.ts:277`), which
  inserts a default (USD) preferences row when the account has none.
- **Backup restore**, `RestoreService.applyRestore` (`backend/src/api/sync/restore.ts:338`), used
  by file, upload and Google Sheets restores in `merge`, `replace` and `preview` mode. It reads the
  currency outside any transaction (:298 and :494), parses the backup with it, and then, inside the
  transaction, compares the scales again with a plain `SELECT` (:363-371, 409 "The currency changed
  while this backup was being read"). After that it wipes (replace only: `deleteUserData`, :558,
  which deletes the preferences row when the backup carries one, :553 and :589-591) and inserts.
  The backup's preferences row is inserted near the end of `insertBackupData` (:1042-1051): with
  `ON CONFLICT DO NOTHING` in merge (`insertRows`, :647-649), with a plain `INSERT` in replace.

Two kinds of request write the preferences row without being a currency change:
`getOrCreate` (`settings/repository.ts:125-144`, called by the settings routes, the Sheets restore
and others) and `withOwnPreferencesRow` (`insurance/access.ts:97`). Both only insert a row with
the default currency (`DEFAULT_CURRENCY`, USD) when none exists. No other code path writes
`currency_unit`: `preferences.update` and `mergeJsonField` are plain `UPDATE`s, and the settings
route sends a currency only through `updatePreferencesWithCurrency` (routes.ts:322-328).

### SQLite: already serialized

On SQLite there is no race. The async session runs one write transaction at a time
(`backend/src/db/async-sqlite.ts:396`, `while (open) await closed`) and opens it with
`BEGIN IMMEDIATE` (:420), which also takes the file's write lock against any other process. The
restore's checks run inside its transaction, so between them and the commit no currency change
and no default-row insert can run. On SQLite this design changes nothing: `writerLock` returns
`null` there (`backend/src/db/dialect/sql.ts:91`), and so do the new helpers.

### Postgres: seven interleavings, six of them broken

Postgres runs write transactions in READ COMMITTED, often with several backend instances. Each
statement sees what was committed when it started. A plain `SELECT` doesn't wait for a row lock.
`UPDATE` and `FOR UPDATE` skip a row that a concurrent transaction deleted and can't see a row that
was inserted after the statement started. In the table, R is the restore transaction and C is the
currency change, here USD (100) to JPY (1) unless stated.

| # | Mode | Interleaving on dev | Result |
|---|---|---|---|
| P1 | merge | R's check reads USD and passes. C runs and commits. R inserts USD-scale rows and commits. | Restored amounts are 100× too big under JPY. |
| P2 | merge | R passes its check and inserts. C's rescale `UPDATE`s can't see R's uncommitted rows. R commits, then C commits. If R commits between two of C's statements, some tables are rescaled and others aren't. | Wrong units, or mixed units. |
| P3 | replace, no preferences in the backup | Same as P1 and P2: the wipe and the insert run under a currency the check no longer guards. | Wrong units. |
| P4 | replace, preferences in the backup | R deletes the preferences row. C's `FOR UPDATE` waits on that row, and after R commits it finds the row deleted and returns nothing. C falls back to `DEFAULT_CURRENCY` (USD, 100) and rescales the restored rows from 100, although they're in the backup's own currency. Its final `UPDATE` (a new statement) finds the reinserted row and commits. | Wrong units whenever the backup's scale isn't 100 (JPY, KWD …). |
| P5 | replace, preferences in the backup | C holds preferences `FOR UPDATE` and waits on financing or expense rows that R has deleted. R's preferences `DELETE` waits on C. | Deadlock (40P01). One request fails with 500. |
| P6 | replace, preferences in the backup | C commits before R's wipe. R deletes C's rescaled rows and reinserts the backup's rows with the backup's own preferences. | Correct (units match the restored currency). |
| P7 | merge, account with no preferences row, KWD backup | R's check compares the default with the default and passes. A settings request's `getOrCreate` commits a USD row. R inserts a 12000 expense (12.000 KWD) and its KWD preferences insert does nothing on conflict. R commits under USD. A waiting or later C rescales from USD. | 12000 is read as $120.00; to JPY it becomes ¥120 instead of ¥12. |

A row lock on preferences is not enough. P4 shows a lock on a row that replace deletes and
reinserts protects nothing. P7 shows that a check of the account's currency at the start of the
restore isn't enough either: the currency that ends up stored with the money is decided by the
preferences insert near the end of the restore, and a default-row insert that doesn't take any
lock can win it.

## Goals and non-goals

- Goal: on both engines, a restore (merge or replace, any source) and a currency change in the
  same account never overlap, and a restore only commits money when the currency committed with it
  has the scale the money is in.
- Goal: no deadlock between the two, and no new deadlock with car writes.
- Goal: every refusal reaches the client as a 409 inside the HTTP idle timeout, with nothing
  written by the refused transaction.
- Non-goal: changing which rows a restore writes, the backup format, the schema, or the documented
  limit of merging a backup into an account with a different currency (BackupRestore.md, "Merging
  into another currency").

## Design

### The lock (AC1)

There is one per-account lock, `account-money:<userId>`, a transaction-scoped Postgres advisory
lock on `hashtextextended('account-money:<userId>', 0)`. That is the key scheme of the existing
`writerLock(key)` dialect hook (`backend/src/db/dialect/sql.ts:196`), already used for
`expense-import:<userId>` (`backend/src/api/expenses/repository.ts:895`). Being transaction-scoped,
it is released on commit or rollback and can't leak across the pool. Being server-wide, it
serializes requests on different backend instances, which an in-process mutex couldn't. It locks no
table row, so it exists whether or not the account has a preferences row.

The two paths take it differently, because only one of them runs inside an HTTP request that the
server closes after `SERVER_IDLE_TIMEOUT_SECONDS` (10 s, `backend/src/utils/timeout.ts:5`,
`server-options.ts:8`):

- **Currency change: try, never wait.** `updatePreferencesWithCurrency` sends
  `select pg_try_advisory_xact_lock(hashtextextended('account-money:<userId>', 0))` as the first
  statement of its transaction, before the `FOR UPDATE` read. When it returns `false`, a restore
  holds the lock: the change throws `ConflictError` (409) with `ACCOUNT_MONEY_BUSY`, "A backup
  restore or currency change is still running on this account. Try again when it finishes.", and
  rolls back having written nothing. The settings handler awaits the transaction without lifting
  the idle timeout (routes.ts:322-327), so a wait there could outlast the connection and commit
  after the client gave up. The try lock answers at once instead.
- **Restore: wait.** `applyRestore` sends `select pg_advisory_xact_lock(…)` (the existing
  `writerLock`) as the first statement of its transaction in `merge` and `replace` mode, before the
  existing scale check. A restore runs as a job or under `withoutIdleTimeout` (`answerRestore`,
  sync `routes.ts:300-309`), so it can wait. The wait is bounded by the connection's `statement_timeout`
  (`CONFIG.database.queryTimeout`, 30 s, `connection.ts:103`); a timeout on the lock statement
  (57014) is mapped to the same `ConflictError` with `ACCOUNT_MONEY_BUSY`, before anything is
  written. A currency change holds the lock for well under a second, so the restore normally waits
  only that long; it waits up to 30 s only behind another restore on another instance.
- **Preview** doesn't take the lock. It always rolls back (`MergePreviewRollback`), so it can't
  commit money in any units, and it never deletes the preferences row, so it can't deadlock with a
  currency change. Taking the lock would only make a currency change fail while someone previews.

S1 adds both helpers to `backend/src/db/row-locks.ts`, next to `lockAll`: `lockAccountMoney(tx,
userId)` (waits) and `tryLockAccountMoney(tx, userId): Promise<boolean>`, plus a
`tryWriterLock(key)` hook beside `writerLock` in `dialect/sql.ts` (Postgres:
`pg_try_advisory_xact_lock`; SQLite: `null`). Both helpers return at once on SQLite (`true` for the
try) and throw, as `lockAll` does, outside a transaction. This is the only `db/` change; it adds no
pipeline, driver or transaction-code change (team ruling 7), and this HLD is the design that ruling
asks for.

The lock must be a statement of its own, before the read. In READ COMMITTED the statement after the
lock gets a fresh snapshot, so the currency read and the rescale statements see whatever the other
transaction committed. A lock in the same statement as the read would keep the snapshot from before
the wait. This is the same rule as `lockVehicles()` (QueryPerformance.md checklist item 11).

**Order relative to the shared car lock order.** The shared order is preferences → vehicles by id →
policy → term (preferences `FOR UPDATE`/`FOR KEY SHARE`, then `lockVehicles`/`ownsCars` sorted by
id, then policy, then term). The account-money lock goes **in front of it, as rank 0**:

```
account-money:<userId> (advisory, rank 0) → preferences → vehicles by id → policy → term
```

The rules that keep this deadlock-free:

- It is only ever the first statement of a top-level transaction. No transaction takes it while it
  holds a row lock, and no nested transaction (savepoint) takes it.
- Only the currency change and merge/replace restore take it. Car writes (expenses, financing,
  insurance, odometer and others) keep checking the currency with `ownerCurrency()`
  `FOR KEY SHARE` in their own statement, and never touch the advisory lock.
- The currency change never waits on it (try lock), so it adds no wait edge at all. The restore
  waits on it holding nothing, so its only new edge goes from a transaction that holds no lock to
  the holder. A cycle through that edge would need the holder to wait on the empty waiter, which is
  impossible. The existing row-lock edges are unchanged.
- P5 disappears, because a currency change and a replace never overlap: whichever starts second
  either refuses (change) or waits before touching any row (restore). The restore's own row-lock
  order against car writes (it deletes expenses before preferences and vehicles last) is not
  changed here; see Follow-ups.

**Version check: kept, and made exact.** The restore records the currency it parsed with and
compares scales right after the lock (restore.ts:363-371, unchanged). Under the lock no currency
change can start until the restore commits. The effective-currency check (AC3, below) closes the
remaining gap, a default-row insert, which takes no lock. Together they are exact.

### Replace restore deletes and reinserts the preferences row (AC2)

The lock key depends on the account id, never on the preferences row, so deleting and reinserting
that row inside the restore can't release or lose it.

- A currency change that arrives during a replace restore fails its try lock and answers 409 at
  once. It never reads the preferences row, so it can neither wait on the deleted tuple nor fall
  back to the default scale, which is what broke P4.
- After the restore commits, the next currency change reads the **reinserted** row and its
  currency, the backup's own, and rescales from that scale.
- A replace restore that arrives during a currency change waits for it to commit. Its scale check
  then reads the new currency. If the scale changed, it answers the existing 409 having written
  nothing, which is the case P6 already handled correctly. With the same scale (USD → EUR) it goes
  ahead.
- If the account had no row and a default-row insert lands between the restore's (empty) delete
  and its insert, the backup's preferences insert would fail with a unique violation (23505), which
  dev turns into the misleading "This backup contains records that conflict with existing data"
  409. S1 inserts the backup's preferences row in replace with `ON CONFLICT (user_id) DO NOTHING
  RETURNING`, like merge, and treats an empty result as the effective-currency conflict below. The
  stored row is the same in every other case.
- `updatePreferencesWithCurrency`'s "row vanished" `DatabaseError` stays as a guard. It can no
  longer be reached through a restore: the change only reads after taking the lock, and the restore
  holds it from before its delete until after its reinsert commits.

### Accounts with no preferences row (AC3)

The lock needs no row, so it works the same for an account that has never stored preferences.
That is also why a row lock, or a version column on the preferences row, was rejected. But a lock
alone doesn't decide the account's currency in this case, because `getOrCreate` and
`withOwnPreferencesRow` insert a default row without taking it (P7). So the restore establishes the
**effective currency**, the one committed with its money, before it commits.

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

   - the backup's preferences row was stored: the backup's currency;
   - it wasn't stored, or the backup has none, and the parse saw a row: that row, which no request
     can have changed since the restore took the lock (a change before it is caught by the scale
     check right after the lock);
   - it wasn't stored and the parse saw no row: a default-row insert won the race. The restore
     reads the row (one `SELECT`, only on this path) and takes its currency.
   - the backup has no preferences and there is no row: the default. A later default-row insert
     stores the same scale.

3. **Check**, right after the preferences step and before commit: if
   `minorUnitScale(effective) !== minorUnitScale(intended)`, the restore throws the existing 409
   "The currency changed while this backup was being read. Reload and try again." and rolls back:
   no money row is committed. In every other case nothing after this point can change the account's
   currency before commit: currency changes fail their try lock, and a default-row insert can only
   add a row where none exists, which the last bullet already covers.

P7 under this design: the merge's KWD preferences insert does nothing, the restore reads the
default USD row, compares 100 with 1000 and refuses. Neither the 12000 expense nor anything else is
committed. The concurrent currency change already failed its try lock with 409. Retrying the merge
then parses against the USD row, so it is a merge into an account with another currency, the
documented limit this HLD leaves as it is (non-goal, see Follow-ups). Retrying as a replace restores
the backup with its KWD preferences. For a replace into an account with no row (AC2, last bullet),
the retry succeeds: the delete now removes the default row and the insert stores the backup's.

A Sheets restore calls `getOrCreate` before it reads the sheet (restore.ts:465), so it always parses
against a row and its intended currency is that row's, or the sheet's in replace.

### Behaviour self-hosters see (AC4)

- **SQLite (the default):** no change. No new statement, no new error, the same round-trip counts.
- **Postgres, no overlap (the normal case):** no visible change. A currency change sends one extra
  statement, the try lock, and saves five elsewhere (see Budgets). Merge and replace restores send
  one extra statement, the uncontended lock.
- **Postgres, a currency change while a merge or replace restore runs:** the save is refused at
  once with **409 `ACCOUNT_MONEY_BUSY`** and nothing changes. The client gets the answer
  immediately, never near the 10 s idle timeout, and a refused save never commits later. Today it
  can corrupt amounts silently (P1 to P4, P7) or fail with a deadlock 500 (P5). Two currency changes
  at the same moment (two tabs) now get the same 409 for the second one, where dev made it wait a
  fraction of a second.
- **Postgres, a currency change while a preview runs:** no change; previews take no lock.
- **Postgres, a restore while a currency change runs:** the restore waits, normally under a second.
  If the scale changed, it is refused with the **existing** 409 and writes nothing; today it can
  commit old-unit rows instead (P1). A merge preview turns that 409 into the plain preview, as it
  already does for any failure (restore.ts:401-404).
- **Postgres, a restore racing a default-row insert on an account with no preferences row** (P7):
  the restore is refused with the existing 409, nothing written. The request that inserted the row
  keeps it, as on dev.
- **Two restores in one account:** on one instance the second still gets **429** "Wait for your
  other import or restore to finish" from `heavyJobLimiter` (`middleware/rate-limit.ts:116-134`),
  unchanged. On two instances both are admitted and the second now waits on the lock. If the first
  finishes within 30 s, the second runs; if the first was a replace that installed a currency with
  another scale, the second is refused by the existing scale check with its existing 409, because
  it parsed with the old currency (on dev it could commit in the old units). That refusal is
  correct and can come well before any timeout; the user retries after the first restore finished,
  and the retry parses with the new currency. If the first runs past 30 s, the second gets **409
  `ACCOUNT_MONEY_BUSY`**.
- **Google Sheets restores pause automatic Sheets backups on every one of these 409s.**
  `restoreFromSheets` records `sheetsAutoPausedAt` for the provider on any failure
  (restore.ts:474-480), and `withPausedSheetsOff` then turns its automatic Sheets backups off
  (`backup-orchestrator.ts:124-131`) until the user resumes them (`POST
  /api/v1/sync/sheets/:providerId/resume`, the provider card's pause notice) or a manual backup
  clears it (backup-orchestrator.ts:363). **Decision D9: retryable currency conflicts keep this
  pause.** After a refused Sheets restore the sheet still holds data the account doesn't; an
  automatic backup would overwrite it with the account's current data before the user retries.
  Keeping the pause is the existing data-safety behaviour, so S1 changes nothing there; it pins it
  with a test (T10) so a later "don't pause on retryable errors" change has to be deliberate.
- **Rolling deploy:** while old and new instances run side by side, the old ones don't take the
  lock or run the effective-currency check, so the races stay possible until every instance is
  upgraded. That is no worse than today. There is no migration, no config and no backup-format
  change.

### Alternatives rejected

| Option | Why not |
|---|---|
| Preferences row `FOR UPDATE` in both paths | Replace deletes and reinserts the row (P4), and an account may have no row (P7). It also leaves P5's inverted order. |
| Version or currency column checked at commit | Needs a migration (one-way), and has the same missing-row and reinserted-row gaps. A check at the end alone doesn't stop C's rescale from missing R's uncommitted rows. |
| `FOR NO KEY UPDATE` on the `users` row | Works, but it blocks unrelated `users` writes (sign-in, profile) for the length of a restore, and ties correctness to restore never touching that row. |
| Currency change waits on the lock (`pg_advisory_xact_lock`) | Behind a restore longer than 10 s the client's connection closes while the save is still queued, and it commits afterwards (settings `routes.ts:322-327` awaits without lifting the idle timeout). A bounded wait needs a `SET LOCAL lock_timeout` statement (+1 round trip over the ceiling) and still has to stay under 10 s. |
| Default-row inserts take the lock | `getOrCreate` runs outside a transaction on many read routes; taking a transaction and the lock there costs round trips on hot reads, and it would make reads wait on restores. |
| Insert the backup's preferences first in the restore | A no-row account's `getOrCreate` would then wait on the uncommitted row for the whole restore, which can be minutes, on every route that calls it. |
| `SERIALIZABLE` for both | The session refuses isolation options (`UnsupportedTransactionOptionError`), and it would need retry loops around a multi-minute restore. |
| In-process mutex | Doesn't serialize across backend instances. |
| Advisory lock in the same statement as the currency read | That statement keeps its pre-wait snapshot, so it can't see a reinserted row. This is P4 again. |

## Slice plan (AC5)

One slice, **S1**, one PR. It needs no migration. Its only `db/` change is the two helpers and the
`tryWriterLock` hook.

**Code**

1. `backend/src/db/dialect/sql.ts` and `dialect/index.ts`: `tryWriterLock(key)`.
2. `backend/src/db/row-locks.ts`: `lockAccountMoney`, `tryLockAccountMoney`, and
   `ACCOUNT_MONEY_BUSY` as a named constant.
3. `backend/src/api/settings/repository.ts`: `tryLockAccountMoney` first in
   `updatePreferencesWithCurrency`; `false` throws the 409.
4. `backend/src/api/settings/currency-rescale.ts`: on Postgres, the six plain rescale `UPDATE`s run
   as one statement of data-modifying CTEs (`with v as (update vehicles … returning 1), f as
   (update vehicle_financing …) … select 1`), with the same `rescaledMoney` integer expressions and
   the same `WHERE owned` filters. The six tables are disjoint, so no row is updated twice, and
   their subqueries read only ids that the statement doesn't change. SQLite has no data-modifying
   CTEs and keeps the loop.
5. `backend/src/api/sync/restore.ts`: `lockAccountMoney` first in `applyRestore`'s transaction for
   merge and replace; the intended currency computed before the transaction; the replace
   preferences insert with `ON CONFLICT DO NOTHING RETURNING`; the effective-currency read (race
   path only) and check right after the preferences step.
6. Docs: BackupRestore.md (Validation Pipeline step 3: "under the account-money lock, and the
   effective currency is checked before commit") and QueryPerformance.md checklist item 11 (the
   lock is rank 0, only these paths take it, always first; the currency change only tries it).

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
  module-global (`app-context.ts:70-89`), so there is no per-request context; separate contexts
  are not used. No test holds more than two transactions open at once, so a free lane always
  exists and no request queues client-side in `claimLane` (`async-postgres.ts:130-144`). A test
  that expects a server-side wait proves the request reached the server by observing it there.
- `CONFIG.database.queryTimeout` is lowered to 3 s before `connect()`, so each pooled connection
  gets `statement_timeout = 3000` (`connection.ts:103`) and T9 finishes in seconds. Holds are idle
  in transaction, which `statement_timeout` doesn't count, and every observed wait is released
  within the polling interval.
- **A separate lock observer**: a reserved connection outside the pool (`watcher`). It polls
  `pg_stat_activity` (`wait_event_type`, `wait_event`, `query`) for the second request's waiting
  statement, and `pg_locks` (`locktype = 'advisory'`, `granted`) for the holder.
- **Hold points** on methods that exist on dev and on the fix, with `pauseFirstCallBefore` /
  `pauseFirstCallAfter` from the insurance suite: `restoreService.insertBackupData` (before: lock
  taken, scale checked, wipe done, nothing inserted; after: rows and preferences written,
  uncommitted) and `currencyRescale.rescaleOwnedMoney` (before: preferences locked `FOR UPDATE`,
  nothing rescaled; after: every money row rescaled, preferences not yet updated).
- **Release gate**: the held transaction is released only when one of two things is observed,
  never after a fixed sleep: the second request **settled** while the first was still held, or the
  observer sees the second request's statement **waiting** with the expected `wait_event` and
  query text. The test records which came first and what the statement was, and asserts the fix's
  outcome. Elapsed time is never the assertion.
- Restores are sent through `app` (`POST /api/v1/sync/restore/from-backup`) except in T8, which
  calls `restoreService.restoreFromBackup` directly for the second restore, as another backend
  instance would, because the in-process `heavyJobLimiter` would answer 429 first.

| Test | Held transaction and point | Then | Fix: gate and asserts | Fails on dev because |
|---|---|---|---|---|
| T1 merge, then change | USD merge with a 1234 expense, held before `insertBackupData` | `PUT /settings` to JPY | The PUT settles while the merge is held: 409 `ACCOUNT_MONEY_BUSY`. Release; the merge returns 200. Currency USD, expense 1234. | The PUT returns 200; the merge then commits 1234 under JPY (P1). |
| T2 change, then merge | Currency change held after `rescaleOwnedMoney` | USD merge with a 1234 expense | Observer sees the merge waiting, `wait_event = 'advisory'`, on `pg_advisory_xact_lock`. Release; the change returns 200, the merge 409 with the existing message. No backup row stored; existing rows rescaled; JPY. | The merge doesn't wait: it settles 200 while the change is held, and its 1234 stays unscaled under JPY (P2). |
| T3 replace with KWD preferences, then change | Replace of a KWD backup with a 12000 expense, held after `insertBackupData` | `PUT /settings` to JPY | The PUT settles at once with 409 `ACCOUNT_MONEY_BUSY`. Release; replace 200. Currency KWD, expense 12000. | Observer sees the PUT waiting (`wait_event_type = 'Lock'`) on the preferences `for update`; after release it rescales from 100 and stores 120 under JPY (P4). |
| T4 change, then replace (deadlock) | Currency change held before `rescaleOwnedMoney` (preferences locked, no money row touched) | Replace whose backup carries preferences | Observer sees the replace waiting on `pg_advisory_xact_lock` (`wait_event = 'advisory'`). Release; change 200 (JPY, rows rescaled), replace 409 existing message. No 40P01 in the recorded server errors. | Observer sees the replace waiting on `delete from "user_preferences"`; after release the change's rescale waits on the rows the replace deleted, and 40P01 is recorded (P5). |
| T5 no preferences row, KWD merge | Empty account with no preferences row. Merge of a KWD backup (preferences KWD, expense 12000), held before `insertBackupData` | `PUT /settings` to JPY (its `getOrCreate` commits a USD row) | The PUT settles with 409 `ACCOUNT_MONEY_BUSY`. Release; the merge returns 409 with the existing message. No expense row; the account's row is USD. | The PUT returns 200 (JPY); the merge returns 200 and stores 12000 under JPY, ¥12,000 for 12.000 KWD (P7). |
| T5b no preferences row, KWD replace | Same account and backup, replace, held before `insertBackupData` | `PUT /settings` to JPY | PUT 409 `ACCOUNT_MONEY_BUSY`. Release; replace 409 existing message, nothing stored. A retried replace returns 200: KWD, 12000. | The PUT returns 200 and the replace fails with the "records that conflict" 409 (23505). |
| T6 refusal over real HTTP | Replace of a USD backup into a USD account, held after `insertBackupData` | `fetch` PUT to JPY against `Bun.serve({ ...serverOptions, port: 0 })`, so the production `idleTimeout` (10 s) applies | The response arrives over the socket while the restore is held: 409, `ACCOUNT_MONEY_BUSY` in the body, well inside the idle timeout. Release; currency USD afterwards, so the refused save never commits. | The PUT blocks on the deleted preferences row and no response arrives while the restore is held; after release it commits JPY. |
| T7 car writes don't wait on it | USD merge held before `insertBackupData` | `POST /expenses` on an existing car (preferences `KEY SHARE`, `ownsCar`) | The expense settles 201 while the merge is held; the observer never sees it wait on `advisory`. Both finish. | Passes on dev too: guards the lock order. |
| T8 two restores, two instances | Replace of a KWD backup held after `insertBackupData` (USD account) | Direct `restoreFromBackup` merge of a USD backup with fresh ids, parsed while the account is USD | Observer sees the merge waiting on `advisory`. Release; replace 200; merge 409 existing message. Account KWD, only the replace's rows. | The merge doesn't wait and commits USD-scale rows; the account ends KWD with them. |
| T9 restore lock wait times out | The observer takes `pg_advisory_lock` on the account's key (another instance's long restore) | Merge restore, then `PUT /settings` to JPY | The PUT settles at once with 409 `ACCOUNT_MONEY_BUSY`. The merge waits on `advisory` and after the 3 s `statement_timeout` returns 409 `ACCOUNT_MONEY_BUSY`. Nothing written, currency USD. | No lock exists, so both succeed: the test pins the new contract. |

**Tests on both engines** (default suites and `TEST_DB=postgres`, listed in
`backend/src/test-helpers/postgres-suites.txt`):

- T10, Sheets pause kept (D9): a Sheets restore refused by the scale check, with the Sheets service
  stubbed, leaves `sheetsAutoPausedAt` set for its provider.
- Effective-currency unit tests: each row of the intended-currency table, plus the conflict path
  (a default row inserted before the preferences step) refuses on scale mismatch and proceeds on a
  match.
- Trace test: on Postgres the try lock is the first statement after `BEGIN` in the currency change,
  and the lock is the first statement after `BEGIN` in merge and replace but absent in preview; on
  SQLite neither appears. It uses the SQL text from `traceRequest`.
- Parity (team ruling 5): the base `rescaleOwnedMoney` copied into `__tests__/reference/` (SHA in
  a header comment), run with the new one on the same seed on SQLite and Postgres, fixed ids, every
  money column compared, extending `currency-rescale-parity.test.ts`.
- The existing currency, restore and `currency-write-race` suites still pass unchanged.

**Budgets.** `PUT /api/v1/settings (currency change)` is budgeted at 16 on Postgres and listed in
`overBudget` with a ceiling of 16 (#3338), which may not rise (QueryPerformance.md, "only
shrinks"). S1 fits inside it: the try lock adds one Postgres statement and folding the six plain
rescale `UPDATE`s saves five, a net of −4. S1 measures the route before and after, sets the
Postgres budget to the new count plus 1 and lowers the `overBudget` ceiling to match, and gives
both counts in the PR. It must not merge with the Postgres count above the current ceiling. SQLite
is unchanged (no lock, the loop stays). #3338 still owns bringing the route to 3. The restore routes
are in `unbudgeted`, so no budget changes there.

## Rollout and reversal

No migration, schema, backup-format, config or API-shape change. The new contract is the
`ACCOUNT_MONEY_BUSY` 409 on the currency change and on a restore's timed-out wait.

Reverting this document, or S1 before it merges, is free. **Reversing S1 after it ships is not**
(D1): removing the lock calls reopens P1 to P5 and P7, and so does running even one older instance.
Reinstalling the lock afterwards can't repair rows already committed in the wrong units, or recover
amounts lost to rounding in a rescale (a JPY backup's ¥1,200 committed under USD as 1200 cents, then
rescaled). So S1 is reversed only by replacing the protection, never by removing it: the
replacement serializer ships first, with every instance taking both the old lock and the new one for
one release, and the advisory lock is dropped only in the release after that. An operator who
rolls back to a pre-S1 build is back to dev's behaviour, which is no worse than today.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D0 | This document and the S1 plan, before S1 merges | two-way | Revert the doc or the unmerged PR | Nothing |
| D1 | Once S1 ships: serialize with the per-account advisory lock `account-money:<userId>`, not a row lock or version column | **one-way** (its removal can lose data: committed wrong-unit rows can't be repaired) | Only by shipping an equivalent serializer first, both held for one release, then dropping this one (Rollout) | Removing the lock without a replacement. Needs TPM approval. |
| D2 | The lock is rank 0, before preferences → vehicles by id → policy → term, taken only as the first statement of a top-level transaction | two-way | Low while three callers take it; each new caller must keep the rule | A caller that takes it after a row lock |
| D3 | The currency change tries the lock and refuses at once with 409, rather than waiting | two-way | Switch to a bounded wait under the idle timeout (+1 round trip) | Nothing |
| D4 | Merge and replace take the lock; preview doesn't | two-way | Add the call to preview | Nothing |
| D5 | The restore waits under the existing statement timeout and maps a timeout on the lock to 409, with no new `lock_timeout` setting | two-way | Add a `SET LOCAL lock_timeout` statement | Nothing |
| D6 | No change on SQLite (its single writer already serializes) | two-way | Nothing to undo | Nothing |
| D7 | Fit the currency change inside its ceiling by folding the six plain rescale `UPDATE`s into one Postgres statement; lower budget and ceiling | two-way | Unfold; the ceiling can't rise again, so a later unfold needs another saving | Nothing |
| D8 | No migration and no backup-format change (the version-column option was rejected) | two-way (the one-way door, a migration on `main`, is avoided) | n/a | Nothing |
| D9 | Retryable currency conflicts in a Sheets restore keep pausing automatic Sheets backups, as every failed Sheets restore does | two-way (it keeps existing behaviour) | Exempt them in `restoreFromSheets` | Nothing |
| D10 | The restore checks the effective currency after its preferences step and refuses on a scale mismatch, keeping dev's statement order; the replace preferences insert uses `ON CONFLICT DO NOTHING` | two-way | Remove the check | Nothing |

D1 is the one one-way door, and only for the implementation once it has shipped: it goes to the
TPM with this HLD. The other one-way option considered, a schema version column, was rejected.

## Follow-ups (not in S1)

- Merging a backup into an account whose currency has another scale mixes scales (the documented
  limit). After P7's refusal, a retried merge into a brand-new account hits it. Decide whether such
  a merge should refuse, or adopt the backup's currency when the account's row is an untouched
  default.
- Expense CSV import (`expense-import:<userId>`) and vehicle-transfer acceptance also store money
  under the account currency. Check them against restore and currency change, and decide whether
  they take `account-money` too.
- The currency change writes the other preference fields computed from settings read before its
  transaction (settings `routes.ts:277-321`), so it can overwrite fields that a restore just put
  back. This is a lost update, but not a money-unit bug.
- Replace restore's own row-lock order (expenses before preferences, vehicles last) against
  concurrent car writes in the same account.
