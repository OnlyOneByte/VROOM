# HLD: serialize backup restore against currency changes

Status: proposed. Area: backend/data (backup and restore, money). Build: one slice (S1), one PR.

## Problem

Money is stored in the minor units of the account currency (`minorUnitScale`: 1 for JPY, 100 for
USD, 1000 for KWD). Two writers depend on the account currency for a whole transaction:

- **Currency change**, `PUT /api/v1/settings` with a `currencyUnit`. The handler calls
  `getOrCreate` before its transaction (`backend/src/api/settings/routes.ts:277`). When the account
  has no preferences row, that call commits a default USD row
  (`settings/repository.ts:125-146`). The handler then calls `updatePreferencesWithCurrency`
  (`routes.ts:324`, `settings/repository.ts:222-243`). Its transaction reads the currency
  `FOR UPDATE`, rescales every owned money row with `rescaleOwnedMoney` (`currency-rescale.ts:131`)
  and updates the preferences row.
- **Backup restore**, `RestoreService.applyRestore` (`backend/src/api/sync/restore.ts:338`), used
  by file, upload and Google Sheets restores. It reads the account currency outside any transaction
  (:298, Sheets :494) and parses with it. Inside the transaction it compares scales with a plain
  `SELECT` (:363-371, the existing 409 "The currency changed while this backup was being read.
  Reload and try again."). In replace it wipes the account's rows (`wipeForReplace`, :547-555) and
  deletes the preferences row when the backup carries one (:589-591). It then inserts the backup,
  preferences near the end (:1042-1051): `ON CONFLICT DO NOTHING` in merge (`insertRows`, :647-648),
  a plain `INSERT` in replace (:651).

On Postgres (READ COMMITTED, often several backend instances) these interleave. R is the restore,
C a currency change from USD to JPY.

| # | Mode | Interleaving on dev | Result |
|---|---|---|---|
| P1 | merge | R's scale check reads USD and passes. C commits. R commits USD-scale rows. | Restored amounts 100× too big under JPY. |
| P2 | merge | C's rescale `UPDATE`s can't see R's uncommitted rows. R commits first, C after. | R's rows never rescaled. |
| P3 | replace, backup without preferences | Same as P1 and P2. | Wrong units. |
| P4 | replace, backup with preferences | R deletes the preferences row. C's `FOR UPDATE` waits on it, then finds the row deleted and falls back to USD (100). It rescales the restored rows from 100, although they are in the backup's own currency. | Wrong units whenever the backup's scale isn't 100. |
| P5 | replace, backup with preferences | C holds preferences and waits on rows R deleted. R's preferences `DELETE` waits on C. | Deadlock (40P01), one side fails. |
| P7 | merge, account with no preferences row, KWD backup | R parses with no row (default USD) and its scale check passes. A `getOrCreate` commits a USD row first; this can be the currency PUT's own call at `routes.ts:277`. R's KWD preferences insert does nothing on conflict. R commits a 12000 expense under USD. | 12000 reads as $120.00, not KWD 12.000. |
| P8 | merge, account with no preferences row but with money rows, KWD backup | The account's car holds 5000 at the default USD scale (`POST /vehicles` can commit it before the activity middleware creates the default row, `vehicles/routes.ts:458-470`, `middleware/activity.ts:15-39`). R's KWD preferences insert succeeds, so the account switches to KWD over the retained car. A JPY PUT that runs after R then rescales the car from 1000 to 1. | The car reads KWD 5.000, then ¥5, not $50 or ¥50. Dev does the first half even with no concurrent request. |

A lock on the preferences row isn't enough: replace deletes and reinserts that row (P4), and an
account may have no row (P7, P8).

**SQLite.** The async SQLite session runs one write transaction at a time
(`backend/src/db/async-sqlite.ts:396`, `while (open) await closed`). It opens each one as
`BEGIN IMMEDIATE` (`:420`), which also takes the file's write lock against other processes. A
restore and a currency change are both write transactions, so neither can start while the other
is open: P1 to P5 can't happen. A currency change committed between the restore's parse and its
`BEGIN` is caught by the existing scale check, which runs inside the transaction. P7 still exists
on SQLite, because the parse runs before `BEGIN` and a `getOrCreate` can commit in that gap. P8
exists on both engines, because it needs no second transaction during the restore.

## Goals and non-goals

- Goal: a merge or replace restore and a currency change in the same account run one after the
  other, so every amount ends in the minor units of the currency committed with it.
- Goal: no new error codes, no deadlock, no change to the shared row-lock order.
- Non-goal: Sheets automatic backup and its pause are unchanged from dev. This design doesn't
  touch them.
- Goal: a merge into an account with no preferences row never changes the scale of money the
  account already holds (P8).
- Non-goal: no change to which rows a restore that succeeds writes, to the backup format, the
  schema or the API, or to the documented limit of merging into an account that has another
  currency (BackupRestore.md, "Merging into another currency").

## Design

### The lock (AC1)

One blocking, transaction-scoped Postgres advisory lock per account:

```
select pg_advisory_xact_lock(hashtextextended('account-money:<userId>', 0))
```

It is built with the existing `writerLock(key)` dialect hook (`backend/src/db/dialect/sql.ts:196`
on Postgres, `null` on SQLite at :91). `importExpenses` already uses it for
`expense-import:<userId>` (`api/expenses/repository.ts:895`). S1 adds a two-line
`lockAccountMoney(tx, userId)` helper to `backend/src/db/row-locks.ts` beside `lockAll`. It sends
`writerLock('account-money:' + userId)` with `rawAll` and does nothing on SQLite. There is no new
dialect hook, driver, pipeline or transaction change (team ruling 7).

Who takes it:

- **The currency change**: the first statement of `updatePreferencesWithCurrency`'s transaction,
  before the `FOR UPDATE` currency read.
- **The restore**, merge and replace modes: the first statement of `applyRestore`'s transaction,
  before the existing scale check. This covers file, upload and Sheets restores, which all go
  through `applyRestore`.
- Nobody else. Preview doesn't take it: it always rolls back (`MergePreviewRollback`), so it can't
  commit money. Car writes don't take it either. They keep checking the currency with
  `ownerCurrency()` `FOR KEY SHARE` (`settings/repository.ts:79-85`).

Whichever transaction comes second waits for the first to commit or roll back. There is no try
lock, no busy error and no retry.

**It must be a statement of its own.** In READ COMMITTED each statement gets a fresh snapshot.
The statement after the lock therefore sees everything the previous holder committed. That is the
currency change's `FOR UPDATE` read, or the restore's scale check. A currency change that waited
on a replace reads the **reinserted** row with the backup's currency, not the deleted one (P4).
A restore that waited on a currency change reads the new currency, and its existing scale check
refuses with the existing 409 when the scale moved (P1, P3). This is the same rule as
`lockVehicles()` (QueryPerformance.md checklist item 11).

**Order relative to the shared car lock order.** The lock goes in front of the shared order as
rank 0:

```
account-money:<userId> (advisory, rank 0) → preferences → vehicles by id → policy → term
```

- It is only ever the first statement of a top-level transaction. A transaction never takes it
  while holding a row lock, and a savepoint never takes it.
- A transaction waiting for it holds no lock yet, so no other transaction can be waiting on the
  waiter. A cycle through the lock is impossible.
- After the lock, each path keeps its own order unchanged. The currency change goes preferences
  `FOR UPDATE` → `rescaleOwnedMoney` (vehicles first, `currency-rescale.ts:149-161`, untouched).
  The restore keeps dev's statement order. Car writes don't take the lock, so their order is
  unchanged.
- P5 can't happen: a currency change and a replace never hold row locks at the same time.

### Replace deletes and reinserts the preferences row (AC2)

The lock is keyed on the user id, not on the preferences row, so a replace that deletes and
reinserts that row keeps the lock until it commits.

- **A currency change during a replace** waits on the lock. It never reads the preferences row
  while the replace is open, so it can't wait on the deleted row or fall back to the default scale
  (P4). After the replace commits, its `FOR UPDATE` reads the reinserted row and rescales from the
  backup's currency.
- **A replace during a currency change** waits on the lock, holding nothing. After the change
  commits, the scale check reads the new currency. A different scale gets the existing 409 with
  nothing written. With the same scale (USD → EUR) the replace runs.
- **The preferences insert stays dev's plain `INSERT`.** The only row that can be in its way is a
  default row that a `getOrCreate` or `withOwnPreferencesRow` (`insurance/access.ts:97`) committed
  after the replace's `DELETE`. Currency changes are locked out, and nothing else writes the
  currency. The insert then fails with 23505, and the whole replace rolls back with the existing
  "This backup contains records that conflict with existing data, so nothing was restored." 409,
  as on dev. A rollback keeps the units right: money that other requests wrote at the default row's
  scale during the replace stays under that row. One example is a car that `POST /vehicles` created
  after the wipe. An upsert would switch the account to the backup's currency over that money. So
  there is no upsert. T5b pins this with such a car.
- On SQLite nothing can commit between the replace's `DELETE` and its `INSERT`, so that conflict
  can't happen there.

### Accounts with no preferences row (AC3)

The lock key is the user id, so it exists and works the same whether or not the account has a
preferences row. A row lock or a version column needs the row; that is why both were rejected.

The lock alone doesn't settle the account's currency for a merge into an account with no row. Its
money is at the default scale (USD, 100) only because no row says otherwise. Two things can change
that scale under a merge whose backup is in another scale:

- a default-row insert (`getOrCreate`, `withOwnPreferencesRow`) takes no lock and can win the
  preferences row ahead of the backup's (P7). The currency PUT's own `getOrCreate` is such an
  insert. The backup's rows then land under USD;
- the backup's own preferences insert wins, and the account switches to the backup's scale over
  the money it already held (P8).

So S1 adds one check, the **no-row merge check**, in two parts on one path:

- **When:** merge mode, the account had no preferences row at parse time (`parsedWithCurrency` is
  `undefined`), the backup carries a preferences row, and the backup's scale differs from the
  default scale. Every other restore skips both parts and sends nothing new.
- **Part A, retained money (P8):** right after the lock and the existing scale check, before any
  insert, one `SELECT` asks whether the account owns any vehicle, insurance policy, expense or
  reminder. These are the roots `rescaleOwnedMoney` walks (`currency-rescale.ts:131-165`); every
  money row hangs off one of them. If one exists, throw the existing "The currency changed while
  this backup was being read. Reload and try again." 409 and roll back. Nothing is written. The
  check is deliberately coarse: an owned car without a price also refuses, because a cheap exact
  test of "holds money" would have to read every money column.
- **Part B, a default row won (P7):** after the backup's `ON CONFLICT DO NOTHING` preferences
  insert, if it stored nothing (`insertRows` returned no row), read the account's preferences row.
  Its scale differs from the backup's (a default row is USD), so throw the same 409 and roll back.
- **Why that is exact:** under the lock no currency change can run before the restore commits. A
  default-row insert can only add a row where none exists. So a merge that passes both parts
  commits the backup's own row, over an account that held no money at the default scale. Every
  other case already commits money with the currency it was parsed against:
  - an account with a row keeps it, guarded by the scale check and the lock;
  - a replace wipes the account first and commits the backup's own row, or rolls back on a
    conflict (AC2);
  - a backup without preferences, or one at the default scale, is parsed at the default scale,
    the same scale a racing default row has.
- **Why the existing message:** in practice an account only lacks a row for the moment between
  its first request and the activity middleware's `getOrCreate`, which runs after every `/auth/`
  request (sign-in included) and every API write, the restore's included
  (`middleware/activity.ts:15-39`). So by the time the user retries, the
  account has its USD row, and the merge takes the documented "Merging into another currency" path
  without changing the scale of anything the account held. "Reload and try again" is the right
  advice, and no new error code is needed.
- The check runs on both engines. On SQLite a default row or a car can only be committed between
  the parse and `BEGIN`. On Postgres a default row can also be committed during the transaction.
  A car write that commits during the merge, after part A, is the car-write gap under Out of scope:
  car writes don't take the lock.

A no-row account during a restore otherwise behaves like any other account. A currency PUT's
`getOrCreate` either commits a USD row before the restore inserts its row (P7, refused by part B),
or its `INSERT … ON CONFLICT DO NOTHING` waits on the restore's uncommitted row. In the second
case, once the restore commits, the insert returns nothing and `getOrCreate` reads the restored
row. The currency change then takes the lock and rescales from the restored currency. A Sheets
restore calls `getOrCreate` before it reads the sheet (`restore.ts:465`), so it always parses
against a row and skips the check.

### Budget-neutral read in the currency PUT

The lock adds one round trip to `PUT /api/v1/settings (currency change)` on Postgres. That route is
budgeted at 16 and listed in `overBudget` with a Postgres ceiling of 16 (#3338), which may not rise
(QueryPerformance.md). S1 pays for the lock with one round trip the route doesn't need. It takes the
existing settings from the permission snapshot, `preferencesAtCheck(c) ??
repos().preferences.getOrCreate(user.id)`, the pattern `GET /settings` already uses
(`routes.ts:248`, team ruling 2). An account with a row skips the separate read. An account without
one still calls `getOrCreate` before the transaction, as on dev. The snapshot is read before the
lock, like dev's `getOrCreate` read, so it is no staler. The currency the rescale starts from is
still read inside the locked transaction.

## Behaviour self-hosters see (AC4)

- **No new error codes or messages, and no API, config, migration or backup-format change.**
- **Both engines, a merge into an account with no preferences row:** a merge whose backup carries
  preferences in a scale other than USD's (a zero- or three-decimal currency) now gets the existing
  "currency changed" 409, with nothing written by the restore, in two cases:
  - the account already owns a car, policy, expense or reminder (P8). Dev switches the account to
    the backup's currency over that money;
  - another request committed a default row after the restore read the account (P7). Dev commits
    the backup's amounts in the wrong units.

  Both are short windows: the activity middleware creates the row after the account's first
  sign-in or write.
  A retry then finds the row and merges under the documented other-currency limit. A replace, a
  backup in a two-decimal currency, or a backup without preferences is unaffected.
- **SQLite (the default):** otherwise no change in timing. The lock sends nothing, because
  `writerLock` is `null` there; only the no-row merge check's own path sends its reads.
- **Postgres, no overlap (the normal case):** no visible change. Merge and replace send one extra
  uncontended statement. The currency PUT sends the same number of statements (the read above
  pays for the lock).
- **Postgres, a currency change while a merge or replace restore runs in the same account:** the
  change waits until the restore finishes, then applies to everything, including the restored rows.
  This is the only new wait self-hosters see. Two limits that dev already has also apply to it:
  - Past the 10 s HTTP idle timeout (`SERVER_IDLE_TIMEOUT_SECONDS`, `utils/timeout.ts:5`) the
    browser's request can close while the server keeps waiting. The change then still applies when
    the restore commits, in the right units, and the page shows it on reload. Dev does the same
    when a change waits on a replace's row locks or for a free pool lane.
  - Past the 30 s statement timeout (`CONFIG.database.queryTimeout`, `config.ts:405`, set per
    connection at `db/connection.ts:103`), the lock statement fails like any statement timeout
    today. The currency change rolls back and changes no currency and no amount. In an account that
    had no preferences row, the default USD row that the PUT's `getOrCreate` committed before its
    transaction (`settings/routes.ts:277`, `settings/repository.ts:125-146`) stays. That is dev's
    behaviour for any failed currency PUT in such an account, and the row is the one the activity
    middleware would create anyway.
- **Postgres, a restore while a currency change runs:** the restore waits for it, normally well
  under a second. If the scale changed, it gets the existing 409 and the restore writes nothing.
  Dev can commit it in the old units (P1).
- **Postgres, two restores in one account on two instances:** the second waits for the first. On
  one instance `heavyJobLimiter` still answers 429 first (`middleware/rate-limit.ts:130`). A wait
  past 30 s fails like any statement timeout, and the restore transaction writes nothing. A Sheets
  restore into an account with no row has already committed a default row with its `getOrCreate`
  (`restore.ts:465`) before it waits, as on dev.
- **Default pool (`DATABASE_POOL_SIZE` 1, `docs/deployment.md:112`):** on one instance with one lane,
  requests already queue client-side for the lane while a restore transaction holds it, on dev and
  here. The lock doesn't change that. It matters across instances, or with a larger pool.
- **Rolling deploy:** old instances don't take the lock, so the races stay possible until every
  instance is upgraded. That is no worse than today.
- **Sheets:** unchanged. A failed Sheets restore pauses automatic Sheets backups exactly as on dev.

## Alternatives rejected

| Option | Why not |
|---|---|
| Preferences row `FOR UPDATE` in both paths | Replace deletes and reinserts the row (P4), an account may have no row (P7), and P5's order stays inverted. |
| Version or currency column checked at commit | Needs a migration, has the same missing-row and reinserted-row gaps, and doesn't stop C's rescale from missing R's uncommitted rows. |
| Try-lock with an immediate busy 409 | Adds a new error and retries for a case a wait handles. The TPM ruled for one blocking lock. |
| Replace upserts its preferences row | It would switch the account's currency over money written at the default row's scale during the replace. Dev's rollback is correct. |
| `FOR NO KEY UPDATE` on the `users` row | Blocks unrelated `users` writes (sign-in, profile) for the length of a restore. |
| Lock and currency read in one statement | That statement keeps its snapshot from before the wait and skips the reinserted row (P4 again). |
| `SERIALIZABLE` | The session refuses isolation options, and a multi-minute restore would need retry loops. |
| In-process mutex | Doesn't serialize across backend instances. |

## Slice plan (AC5)

One slice, **S1**, one PR. No migration.

**Code**

1. `backend/src/db/row-locks.ts`: `lockAccountMoney(tx, userId)` over the existing `writerLock`.
2. `backend/src/api/settings/repository.ts`: `lockAccountMoney` as the first statement of
   `updatePreferencesWithCurrency`. `currency-rescale.ts` is not touched.
3. `backend/src/api/settings/routes.ts`: the existing settings come from `preferencesAtCheck(c) ??
   getOrCreate`.
4. `backend/src/api/sync/restore.ts`: `lockAccountMoney` as the first statement of
   `applyRestore`'s transaction in merge and replace. The no-row merge check (AC3): part A right
   after the existing scale check, before `withoutHandedOverCars` and any insert; part B right
   after the preferences insert. The replace insert stays a plain `INSERT`.
5. Docs: BackupRestore.md, Validation Pipeline step 3 (the scale check runs under the account-money
   lock) and "Merging into another currency" (the no-row merge check). QueryPerformance.md
   checklist item 11 (the lock is rank 0, only these two paths take it, always first).

**Real-Postgres held-transaction tests.** A new file in `backend/src/api/sync/__tests__/`, named
`restore-currency-two-connections` with the usual test suffix. It is added to the
`test:postgres-locks` script in `backend/package.json` and gated on `POSTGRES_LOCK_TEST_URL`, like
`insurance-two-connections.test.ts`.

- **Two connections.** A fresh, migrated database. One pooled app context over four connections
  (`bunSqlStart(url, 4).connect()`), each wrapped in `recordingServerErrors` so a 40P01 is recorded
  even when a request turns it into a 500. It is installed with
  `installAppContext(createPostgresAppContext(…))`, as in the insurance suite (:160-195). Each test
  has exactly two transactions open at once, on two connections: the held first one and the second
  request's. A separate reserved connection outside the pool is the observer; it also writes the
  fixtures.
- **Statement log.** Each pooled connection is also wrapped in a `loggingStatements` wrapper of the
  same shape as `recordingServerErrors`. It appends one entry per `query()` call: the connection,
  the SQL text, a copy of the bound `params` array (the wrapper receives it with the text, as
  `PgConnection.query(text, params, rowMode)`, `async-postgres.ts:22-24`), a sequence number when
  the statement is handed to the connection, and another, with the row count, when it settles. The
  params are needed because `writerLock` binds the key (`sql.ts:196`): every key produces the same
  text, `select pg_advisory_xact_lock(hashtextextended($1, 0))`, and the query trace records the
  text only (`async-postgres.ts:253-254`, `query-trace.ts:96-113`). A **lock entry for the
  account** is an entry with that text whose params are exactly `['account-money:<userId>']`, with
  the test user's id. When the first request reaches its pause, exactly one pooled
  connection has an open `BEGIN` without a `COMMIT` or `ROLLBACK`; that is the **holder's
  connection**. Every statement on another pooled connection is the second request's.
- **Held, uncommitted first transaction.** The first request is paused inside its open transaction
  with `pauseFirstCallBefore`/`pauseFirstCallAfter` (insurance suite :58-103) on a call that exists
  on dev and on the fix, so the same test runs on both:
  - `restoreService.insertBackupData` (before: lock held, scale check and part A passed, nothing
    inserted; after: the backup's rows and preferences written);
  - `restoreService.deleteUserData` (after: wipe done, nothing inserted);
  - the second call to `restoreService.accountCurrency`, the in-transaction scale read at
    `restore.ts:366` (after: lock held, scale check passed, part A not run yet);
  - `currencyRescale.rescaleOwnedMoney` (before or after: lock and preferences `FOR UPDATE` held).
- **Release gates, no `pg_stat` polling and no sleeps.** Each test names its gate. The holder is
  released only once the gate opens.
  - **Lock gate** (T1 to T5b, T8): the log shows a lock entry for the account handed to a
    connection other than the holder's and not yet settled. The observer then runs
    `select pg_try_advisory_lock(hashtextextended('account-money:<userId>', 0))` and must get
    `false`, which proves the holder still holds the lock (on `true` it unlocks and the test fails).
    Then the holder is released. After both requests settle, the test asserts, from the log:
    - the lock gate opened on its own condition, not on the fallback;
    - the log has exactly two `pg_advisory_xact_lock` entries, with any params: one in the
      holder's transaction and one in the waiter's (the transaction, on the gate entry's
      connection, that contains the gate entry);
    - each of the two is a lock entry for the account (its params are exactly
      `['account-money:<userId>']`) and is the first statement after its transaction's `BEGIN`;
    - the waiter's lock entry settled after the holder's `COMMIT` or `ROLLBACK` was handed to the
      holder's connection. A working lock can't answer earlier.

    So the key is checked on both sides by its bound value, not inferred from contention. A
    missing lock never opens the gate. A wrong key fails a key assertion on whichever side has it:
    on the waiter its entry doesn't match the gate's condition, so only the fallback releases the
    holder and the first assertion fails too; on the holder, the observer's `false` shows only that
    some session holds the account key, not that it is the holder's transaction, so the holder's
    key is asserted directly. The outcome
    assertions are a further check, not the one that pins the key.
  - **Insert gate** (T6): the log shows the PUT's `insert into "user_preferences"` (the no-row
    branch of `getOrCreate`) handed to a connection other than the holder's and not yet settled,
    while the holder is open. Then the observer check, then the release. The test asserts that the
    insert settled after the holder's `COMMIT` was handed over, with no row, so `getOrCreate` took
    its re-read branch and returned the restored row, and the lock-entry assertions of the lock
    gate hold for the replace's transaction and the PUT's (whose lock comes after that insert, in
    its own transaction). A gate on entering `getOrCreate` would be too
    early: the holder could commit before its `SELECT`, which would then just read the restored row.
  - **Response gate** (T7): the `POST /expenses` response, 201, while the merge is still paused.
    The test then asserts that `rowLocks.lockAccountMoney` was called once (the holder), that the
    holder's connection has one lock entry for the account, and that the log has no
    `pg_advisory_xact_lock` entry, with any params, on any other connection, and only then releases
    the merge.
  - **Fallback:** on dev the lock gate never opens. The holder is also released when the second
    request settles, or after 5 s, recorded as a fallback release, so dev's runs fail on their
    assertions instead of hanging (dev's row-lock
    waits in T3 and T4 never settle by themselves). S1 writes the tests first and runs them with the
    helper defined but not called, to watch them fail as the last column says.
- **Asserts every amount at the final scale.** Every fixture has fixed ids, and a merged backup
  uses only ids the account doesn't have and references only its own new car. The account in T1 to
  T4 and T7 is seeded with a car (purchase price 5000), a financing row and an expense of known
  amounts. Each no-row test (T5, T5b, T6, T8) uses a fresh user whose fixtures the observer writes
  directly. That user has sent no request before the test, so the activity middleware has created
  no preferences row. Each test awaits `activityChecksSettled()`, then checks every money column of
  every owned row, and the preferences row, against the serial outcome: the first transaction, then
  the second.

| Test | Held first transaction | Second request, gate | Fix: outcome | Before the fix |
|---|---|---|---|---|
| T1 merge, then change | USD merge (backup expense 1234), held after `insertBackupData` | `PUT /settings` to JPY; lock gate | Merge 200, PUT 200. JPY; backup expense 12; seeded rows rescaled (5000 → 50). | PUT commits first; merged 1234 stays unscaled under JPY (P1/P2). |
| T2 change, then merge | Currency change to JPY held after `rescaleOwnedMoney` | USD merge (expense 1234); lock gate | PUT 200, merge existing 409. JPY; seeded rows rescaled; no backup row. | Merge commits 1234 under JPY (P2). |
| T3 replace, then change | Replace of a KWD backup with preferences (expense 12000), held after `insertBackupData` | `PUT /settings` to JPY; lock gate | Replace 200, PUT 200. JPY; expense 12; seeded rows gone. | PUT falls back to 100 on the deleted row: 120 under JPY (P4). |
| T4 change, then replace | Currency change held before `rescaleOwnedMoney` | Replace whose backup carries preferences; lock gate | PUT 200 (seeded rows rescaled), replace existing 409. No 40P01 recorded. | 40P01 recorded (P5). |
| T5 no row: merge, then change | No preferences row, no money. KWD merge (expense 12000), held before `insertBackupData` | `PUT /settings` to JPY (its `getOrCreate` commits USD, then its lock waits); lock gate | Merge existing 409 (part B), PUT 200. JPY; no money rows. | Merge commits 12000 under JPY (P7). |
| T5b no row: replace hits a default row, with a car written after the wipe | No preferences row, no money. KWD replace held after `deleteUserData`. While it is held, `POST /vehicles` with purchase price 50 settles 201 (stored 5000 at the default scale; its `getOrCreate` commits the USD row) | `PUT /settings` to JPY; lock gate | Replace existing "records that conflict" 409, rolled back as on dev; PUT 200. JPY; the car written after the wipe kept, purchase price 50 (¥50); no backup rows. An upsert would have switched the source scale to KWD and left 5. | Same outcome (pins AC2: no upsert). |
| T6 no row: replace, then change | No preferences row, no money. KWD replace (expense 12000) held after `insertBackupData` (its preferences row inserted, uncommitted) | `PUT /settings` to JPY (its `getOrCreate` insert waits on that row); insert gate | Replace 200, PUT 200. JPY; expense 12. | Same outcome (pins the no-row path). |
| T7 car writes don't take it | USD merge held after `insertBackupData` | `POST /expenses` on a seeded car; response gate | The expense 201 while the merge is held, then merge 200. The lock helper entered once. | Same (pins rank 0: only the two paths take it). |
| T8 no row, retained money: merge, then change | No preferences row; a car with purchase price 5000. KWD merge (expense 12000), held after its in-transaction scale read | `PUT /settings` to JPY (its `getOrCreate` commits USD, then its lock waits); lock gate | Merge existing 409 (part A), PUT 200. JPY; the car 50 (¥50); no backup rows. | PUT commits first (car 50), then the merge commits 12000 under JPY (P7). |

**Tests on both engines** (default suite and `TEST_DB=postgres`, listed in
`backend/src/test-helpers/postgres-suites.txt`). On SQLite the session queues every statement
from outside an open transaction behind it, reads included (`async-sqlite.ts:242-250`). So no
request can reach a gate past its first read while another transaction is held. Each SQLite test
therefore stages the waiter first, after its reads and before its transaction, then opens the
holder, then lets the waiter try to enter:

- **SQLite serializes them (L1, both orders).**
  - L1a, merge then change. (1) Send the JPY PUT with `pauseFirstCallBefore` on the settings
    repository module's `updatePreferencesWithCurrency`: its session, permission and `getOrCreate`
    reads run with nothing open, and it parks before its transaction. (2) Send the USD merge with
    `pauseFirstCallAfter(restoreService, 'insertBackupData')`; its reads and parse also run with
    nothing open, and it parks inside its transaction. (3) Spy on `appContext().asyncDb.transaction`
    (call-through) with a gate on its next call, and resume the PUT. `updatePreferencesWithCurrency`
    calls `transaction()` synchronously, so the gate opens with the call parked at
    `while (open) await closed`. Assert that `rescaleOwnedMoney` has no call and the PUT hasn't
    settled. (4) Release the merge and assert the T1 amounts.
  - L1b, change then merge. (1) Send the USD merge with
    `pauseFirstCallBefore(restoreService, 'applyRestore')`: it reads the account currency and
    parses, then parks with nothing open. (2) Send the JPY PUT with
    `pauseFirstCallAfter(currencyRescale, 'rescaleOwnedMoney')`. (3) Gate on the next
    `transaction()` call and resume the merge; `applyRestore` sends nothing before it
    (`restore.ts:363`). Assert that the merge hasn't settled. (4) Release the PUT and assert the T2
    outcome.
  - Both pass on dev on SQLite. They pin the single-writer guarantee the design relies on. On
    Postgres the same staging runs, and the waiter queues for the lock or for a pool lane.
- **L2, P7 before the transaction:** no preferences row, no money; KWD merge (expense 12000) parked
  before `applyRestore` (parsed, nothing open); `GET /settings` commits a USD row; release. Fix:
  existing 409, no expense, row USD. Before the fix: 200, and 12000 stored under USD.
- **L3, P8 without concurrency:** no preferences row; a car with purchase price 5000 written
  directly; KWD merge (expense 12000). Fix: existing 409, car 5000, no expense, and no KWD row (the
  activity middleware's USD row, once settled). Before the fix: 200, the account KWD, and the car
  reads KWD 5.000.
- **Unit tests for the no-row merge check:** neither part sends anything outside its path (an
  account with a row, a replace, a backup without preferences, a backup at the default scale);
  part A refuses for each of the four roots; a no-row merge into an empty account commits the
  backup's own row.
- **Trace test** (SQL text from `traceRequest`, statement order only): on Postgres the
  `pg_advisory_xact_lock` statement is the first statement after `BEGIN` in merge, replace and the
  currency change, and absent in preview. On SQLite it never appears. The trace has no params, so
  it doesn't check the key; the key is asserted from the statement log's params in the
  held-transaction tests, on both the holder and the waiter (lock gate and response gate above).
- The existing currency, settings, restore, `currency-rescale-parity` and `currency-write-race`
  suites pass unchanged.

**Budgets.** S1 measures `PUT /api/v1/settings (currency change)` on both engines and sets the
budget by ruling 4, saying which in the PR. Expected: Postgres stays at 16 (−1 read, +1 lock),
within the ceiling. SQLite drops by one (no lock statement there). If Postgres measures above 16,
S1 doesn't merge and reports needs-design. The restore routes are in `unbudgeted`.

## Rollout and reversal

No migration, schema, config, backup-format or API change. Until S1 merges, every part of this
design is reversed by editing this document.

After S1 ships, the two mechanisms reverse separately:

- **The lock** (D1, D2): remove the two `lockAccountMoney` calls. The no-row merge check stays in
  place. That reopens the P1 to P5 races going forward but changes no stored row.
- **The no-row merge check** (D4b): it is a shipped data-integrity guard, not part of the lock's
  reversal. Removing it alone reopens P7 and P8 on both engines, SQLite included, where there is no
  lock: L2 and L3 would again commit 12000 under USD or switch an account's currency over its
  money. Wrongly scaled amounts can't be told apart afterwards. So it is removed only together with,
  or after, an equivalent guard: for example a preferences row created with every account, which
  makes the no-row path unreachable, with L2, L3, T5 and T8 kept passing.

## Out of scope (follow-ups)

- **Restore against car writes.** A car write during a replace takes preferences `FOR KEY SHARE`,
  finds the deleted row and falls back to the default scale (`lockedMoneyScale`,
  `settings/repository.ts:79-85`). This is dev's behaviour; this design doesn't change it, and car
  writes don't take the lock. The same gap covers a car write that commits during a merge into an
  account with no preferences row, after the check's part A has read the account: the car is
  stored at the default scale while the merge commits the backup's currency.
- **Sheets pause during a concurrent replace on another instance** (the pause `UPDATE` can skip
  the deleted row). This is dev's behaviour and is left unchanged here.
- **Merging into an account with another currency**: the documented limit, unchanged.

## Decisions (AC6)

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D0 | This document | two-way | Revert or edit the doc | Nothing |
| D1 | Serialize with one blocking per-account advisory lock `account-money:<userId>`, built on the existing `writerLock` hook (the TPM's ruling) | two-way | Remove the two `lockAccountMoney` calls; the no-row merge check stays (D4b); no data or schema to migrate | Nothing |
| D2 | The lock is rank 0, before preferences → vehicles by id → policy → term, and only ever the first statement of a top-level transaction | two-way | Edit the call sites | A caller that takes it after a row lock (deadlock risk) |
| D3 | Replace keeps dev's plain preferences `INSERT`; a conflict rolls back as on dev | two-way | Change one insert | Nothing |
| D4a | The design of the no-row merge check (AC3): parts A and B, on a merge into an account with no row of a backup not at the default scale, reusing the existing 409 | two-way (unshipped) | Edit this document before S1 merges | Nothing |
| D4b | Removing the shipped no-row merge check | one-way | Needs an equivalent guard first (Rollout and reversal), with L2, L3, T5 and T8 kept passing | Removing it alone reopens P7 and P8 on both engines and can store money in the wrong units, which can't be detected afterwards |
| D5 | The currency PUT reads its existing settings from the permission snapshot, to keep the route within its budget ceiling | two-way | Restore the `getOrCreate` read (+1 round trip) | Nothing |
| D6 | Preview doesn't take the lock | two-way | Add the call | Nothing |
| D7 | SQLite relies on its single writer; the lock is a no-op there | two-way | Nothing to undo | Nothing |
| D8 | Sheets automatic backup and its pause stay as on dev | two-way | A later design | Nothing |
