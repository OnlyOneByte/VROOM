# HLD: close the remaining overlap gaps for Postgres pools above 1

Status: proposed. Ticket: vr-82as (issue #3354). Area: backend (db, settings, providers, roles,
shares, insurance, sync, trips, vehicles, expenses) and backend tests. Design ticket: vr-kxyn.

## Problem

vr-am1m (#3504) added the transaction guards and kept `DATABASE_POOL_SIZE` at 1 by default. Sizes
above 1 are documented as experimental until #3354 lands (`docs/deployment.md:112`,
`docs/architecture.md:183-185`). The vr-wf3 and vr-am1m reviews waived eight gaps. This HLD gives
each one a guard, a test and a size, or cuts it with a reason.

Each gap says whether it is **reachable at pool 1**, which means one backend instance with
`DATABASE_POOL_SIZE=1`, the default deployment. At pool 1 a transaction or `pipeline` holds the only
connection, so two transactions never overlap, and statements outside a transaction wait for it
(`docs/architecture.md:187-194`). Two kinds of gap are still reachable at pool 1:

- **Read, then write in another statement**, with no transaction around both. Another request's
  statements can run in between, on SQLite as well.
- **Overlapping transactions across instances.** Several instances at pool 1 already overlap like
  one instance with a bigger pool. "No" below means "not on one instance". Every "no" gap is reachable
  today on a multi-instance Postgres deployment, and that is the reason to fix it whatever the default.

## Goals and non-goals

- Goal: each gap is fixed with a per-row lock or an advisory lock that follows the shared order,
  or it is cut with a reason.
- Goal: no new error codes or messages. A lost race gets a 409 that already exists, or the request
  waits.
- Goal: no change to a query budget. A new lock joins an existing lock statement or pipeline, or
  it runs on a route that has no budget yet.
- Goal: every fixed gap has a test that fails on dev and passes with the fix.
- Non-goal: no new protocol: no version columns, retry loops, `SERIALIZABLE` or queues.
- Non-goal: no migration, schema, API or backup-format change.

## Shared lock order after vr-82as

Today's order is preferences → vehicles by id → policy → term, plus rank 0 `account-money:<userId>`
from vr-xisg (on this branch: `backend/src/db/row-locks.ts:42-48`). vr-82as adds two entries:

```
role-managers (advisory, server-wide)
  → account-money:<userId> (advisory)
  → preferences
  → vehicles by id
  → share row | policy → term
```

- `role-managers` (G2) is only ever the first locking statement of the transaction it guards. No
  path that takes it takes any other entry, so its rank can't create a cycle. It is listed first
  so that a future path that needs both takes them in this order.
- The **share row** (G3) ranks after vehicles because the hand-over already locks the car and then
  `vehicle_shares` (`backend/src/api/transfers/accept.ts:324-349`). A share transition never takes a
  conflicting car lock after its share lock. Share rows and policy rows are never held together.
- The **provider row** (G1) ranks after preferences.

## G1. Storage config

**Gap.** Three paths read `user_preferences.storage_config`, change it in JS and write the whole
object back, with no transaction around the read and the write:

- `POST /api/v1/providers` for a storage provider (`backend/src/api/providers/routes.ts:315-334`):
  `getOrCreate`, add the provider's categories and fill empty defaults, then `preferences.update`.
- `DELETE /api/v1/providers/:id` (`routes.ts:502-541`, `cleanupStorageConfig` at :419-438): the
  same read and write, done before the transaction that deletes the provider row.
- `PUT /api/v1/settings` without a currency (`backend/src/api/settings/routes.ts:364-392`,
  `mergeStorageConfig` at :299). It merges into a row read before the write and checks provider
  ownership (`validateStorageConfig`, :103-125) before writing.

What goes wrong: if two storage providers are added at once, the first write loses the second
provider's categories and default. If a provider is deleted while a settings save runs, the save can
put the deleted provider's id back as a default, because its ownership check ran before the
delete committed. Photo uploads to that category then fail until the user edits storage settings.

| | |
|---|---|
| Reachable at pool 1 | **Yes.** The read and the write are separate statements. SQLite is affected too. |
| Guard | One repository helper, `PreferencesRepository.updateStorageConfigLocked(userId, change)`. It runs a transaction: `select … from user_preferences where user_id = $1 for update`, then `change(locked)` computes the new `storageConfig` from the locked row, then one `UPDATE … RETURNING`. Provider create calls it. Provider delete takes the preferences lock first, then deletes the provider row and writes `storageConfig`, `backupConfig` and `providerDefaults` in that one transaction. The three cleanups move into the transaction, and `cleanupBackupConfig` and `cleanupProviderDefaults` keep their JSON merge patches. The settings save goes through the helper when the body has `storageConfig`, and runs `validateStorageConfig` inside, after the lock. On SQLite the helper's transaction is enough (one writer) and `FOR UPDATE` is omitted (`rowLock`). |
| Lock order | preferences (rank 1) → provider row. No car is touched. |
| HTTP result | No new error. A second create or delete waits for the first. A settings save that names a provider deleted meanwhile gets the existing 400 "Provider '…' not found or does not belong to this user". The other two routes keep their 201 and 204. |
| Test | Regular suite, both engines: `backend/src/api/providers/__tests__/storage-config-overlap.test.ts`. (a) "two storage providers added at once both keep their categories and defaults": pause the first create between its read and its write, start the second, resume, and assert that both providers are in `providerCategories` and both photo defaults are set. On dev the second provider is lost. (b) "a settings save that names a provider deleted meanwhile is refused": expect the 400 and no dangling id. Real Postgres: one case in `providers-two-connections.test.ts` (G8 harness) shows the second create waiting on the `user_preferences` row lock (`pg_stat_activity.wait_event_type = 'Lock'`) while the first holds it. |
| Budget | `POST`, `PUT` and `DELETE /providers` have no budget (`query-budget-debt.json` `unbudgeted`). The budgeted `PUT /api/v1/settings` body has no `storageConfig` and doesn't change. The storage-settings body is measured. The provider-ownership read goes into the locked `UPDATE`'s `WHERE` so the path stays at 3 or fewer. |
| Size | S |
| Verdict | Fix. |

## G2. Roles: the last role manager

**Gap.** `keepingARoleManager` (`backend/src/permissions/grants.ts:1077-1090`) counts role managers,
runs the change and counts again. It refuses with a 409 when the change took the count to 0. Two such
transactions can overlap: admin A removes B's admin role while B removes A's, or two
`POST /admin/users/:id/disable` run at once (`backend/src/api/admin/users.ts:191`). Each one counts
2 before and 1 after in its own snapshot, so both commit and the server has no role manager. This
is a write skew. Callers: server-scope role, assignment and override writes through `writeAt`
(`backend/src/api/roles/routes.ts:66-72`), account disable, and signup
(`backend/src/api/signup/routes.ts:202`).

| | |
|---|---|
| Reachable at pool 1 | **No.** Both sides are whole transactions. Reachable across instances. |
| Guard | `lockRoleManagers(tx)` in `row-locks.ts`, built on `writerLock('role-managers')` like `lockAccountMoney`. It is the first statement of `keepingARoleManager`'s transaction, before the first count. The count after it is a new statement, so it sees what the previous holder committed. In the roles routes, `keepingARoleManager` runs as a savepoint inside `inTransaction`, after reads that take no row lock, so the waiter holds nothing another transaction waits on. On SQLite `writerLock` is `null` and the single writer already serializes. A row lock on `server_settings` was rejected: that row may be missing, since it is created lazily with an insert that does nothing on conflict (`backend/src/api/signup/store.ts:46`), and with no row the guard would be off. |
| Lock order | `role-managers` first, before any row lock. |
| HTTP result | The second change waits, then counts 1 before and 0 after, and gets the existing 409 "At least one person must keep the permission to manage roles". |
| Test | `backend/src/api/roles/__tests__/role-managers-two-connections.test.ts`, "two role-manager removals at once leave one manager". Two server admins. Pause A's removal after its guard has passed, before its commit (a pauser on its audit write), and send B's removal. Assert that B waits on an advisory lock (`pg_locks.locktype = 'advisory'`), then resume. A gets 200 and B gets 409, and exactly one manager is left. On dev both get 200 and none is left. |
| Budget | The role and admin routes have no budget (`unbudgeted`). |
| Size | S (the lock is XS; most of the work is the test) |
| Verdict | Fix: losing the last admin locks everyone out of server settings. |

Cut in this area:

- **Duplicate role names** (`refuseTakenName` then insert, `roles/routes.ts:179-189`). The worst
  case is two roles with the same name, which the user can rename. A unique index would need a
  case-insensitive expression index and a migration, too much for a cosmetic issue.
- **A vehicle-scope role given to a member while their share is revoked.** The leftover
  assignment is inert: the resolver only applies vehicle grants to current members
  (`grants: member ? grantsOn(vehicleId) : …`, `grants.ts:678`), and accepting a new invite
  clears it (`endVehicleMembership`).

## G3. Shares

**Gap (a), transitions.** `transitionShare` (`backend/src/api/shares/routes.ts:98-128`) reads the
share with a plain `SELECT`, runs its checks, updates by id, then runs `afterwards` on the stale
`before`. An accept and a revoke of the same invite overlap like this. Both read `pending`. The
accept updates to `accepted` and grants the share role. The revoke's `UPDATE` waits on that row,
then overwrites it with `revoked`. Its `afterwards` sees `before.status = 'pending'`, so it doesn't
call `endVehicleMembership`. The share now says revoked, but the role assignment the accept granted
stays, and the revoked person keeps access to the car. A decline during an accept races the same way.

**Gap (b), financials toggle.** `PUT /shares/:id/financials` (:575-618) reads the share outside its
transaction and picks the invitation branch or the member branch from that stale status. If the
invite is accepted in between, the toggle writes `financials_shown_by` on a share that is now
accepted. That column only counts for invitations, so the new member doesn't see financials although
the owner turned them on. If the share is revoked in between, the toggle writes overrides for a
non-member. Those are inert.

| | |
|---|---|
| Reachable at pool 1 | (a) **No**: the read and the write are in one transaction. Reachable across instances. (b) **Yes**: the status is read outside the transaction. SQLite is affected too. |
| Guard | (a) The `before` read in `transitionShare` gets `rowLock('update')`, a one-line change. In READ COMMITTED a `SELECT … FOR UPDATE` that waited returns the row's latest version, so the revoke sees `accepted` and ends the membership. An accept that waited sees `revoked` and fails its `from` check. (b) The financials transaction re-reads the share `FOR UPDATE` as its first statement and picks the branch from that row. When the row is no longer active it throws the route's existing 409. |
| Lock order | Share row only. It ranks after vehicles, so no car lock is taken after it (G3 note in the order section). |
| HTTP result | (a) The second transition waits. A revoke after an accept gets 200 and removes access. An accept after a revoke gets the existing 409 "This share changed in the meantime. Reload and try again". (b) 200 through the right branch, or the existing 409 "This share is no longer active". |
| Test | (a) `backend/src/api/shares/__tests__/shares-two-connections.test.ts`, "a revoke during an accept removes the access the accept granted". Pause the accept after its `UPDATE`, before the role grant. Send the revoke and see it wait on the share row lock, then resume. Assert that the invitee has no `role_assignments` row on the car and no access to it. On dev one row is left. (b) Regular suite, both engines, in `backend/src/api/shares/__tests__/share-financials.test.ts`: "a financials toggle while the invite is accepted lands on the member". Pause the toggle after its read outside the transaction, accept the invite, resume, and assert that the member sees financials. |
| Budget | `PUT`, `DELETE`, accept, decline, resend and financials have no budget. `POST /shares` (budget 3) doesn't use `transitionShare` for a new invite. Renewing an expired invite does, and `FOR UPDATE` is added to an existing statement, so no round trip is added. |
| Size | S |
| Verdict | Fix (a): it is an access-control leak. Fix (b): XS, and it is reachable at pool 1. |

Cut: **the open-invite cap can go over by one** (`refuseOverOpenInvites` then insert, :83-89 and
:319). The cap limits abuse, the per-user rate limiter applies first, and the worst case is one
extra pending invite.

## G4. Insurance fast deletes

**Gap.** The fast policy and term deletes lock preferences (`key share`), the policy and the terms,
but **no car**:

- `deletePolicyFast` → `deleteWithChildren` → `policyWriteLocks(userId, id)`
  (`backend/src/api/insurance/repository.ts:441-451`);
- `deleteTermFast` → `planDeleteTerm`, which returns `activeCars: []`
  (`backend/src/api/insurance/write-plan.ts:401`).

Their slow paths are the same (`insurance/routes.ts:328`, :490). In one statement the delete removes
the terms' premium expenses, and then, through the cascade, `insurance_term_vehicles`, coverages and
claims (`policyDeleteStatement`, `write-statement.ts:502-511`). A hand-over locks the car first and
then deletes the car's `insurance_term_vehicles`, coverages, claim links and premium expenses, in
that order (`backend/src/api/transfers/accept-records.ts:240-250`). So the delete holds the expense
rows and waits on `insurance_term_vehicles`, while the hand-over holds `insurance_term_vehicles` and
waits on the expense rows. That is a 40P01, and one side fails with a 500. Nothing is lost, because
both sides roll back.

| | |
|---|---|
| Reachable at pool 1 | **No.** Each side is one pipeline or one transaction. Reachable across instances. |
| Guard | Both deletes, on the fast and the slow path, pass the covered cars to `policyWriteLocks`, which puts them as `share` locks between preferences and the policy, as the other policy writes already do (`write-statement.ts:490-500`). The car ids come from the permission snapshot (`policyAtCheck`, `carsOnTerm`, `insurance/routes.ts:86-88`), so no read is added. The policy delete uses every car any term covers; the term delete uses that term's cars. They don't go in `activeCars`, so a term on an archived car can still be deleted. The lock is `ownedCar`, the car row filtered by owner, so a car that already changed hands is just not locked, and the hand-over has already removed its rows. |
| Lock order | preferences → vehicles by id (sorted) → policy → term, the shared order. |
| HTTP result | No change. The delete waits for a hand-over in progress, then deletes what is left. |
| Test | Add to `backend/src/api/insurance/__tests__/insurance-two-connections.test.ts`, for both `PATHS`: "a policy delete waits for a hand-over's car lock" and "a term delete waits for a hand-over's car lock". The observer holds car X `FOR NO KEY UPDATE`, as the hand-over does. Send the delete and assert that the statement it waits on is the lock statement (statement log) on `vehicles`. On dev the delete finishes without waiting. Release, and expect 200 and no recorded `40P01`. |
| Budget | `DELETE /insurance/:id` and `/terms/:termId` stay at 3: the cars join the existing lock statement. |
| Residual | A car added to the policy between the permission snapshot and the lock is not locked. A deadlock then needs that same car to be handed over in the same moment, and both sides would roll back. Accepted. |
| Size | S |
| Verdict | Fix the policy and term deletes. |

Cut: **the fast claim delete** (`deleteClaimInOneStatement`, `fast-writes.ts:87-102`). It touches
the claim and its photos. The hand-over only nulls `insurance_claims.vehicle_id` and never waits on
anything the claim delete holds, so there is no cycle. Whichever commits second finds the claim
gone or nulled, and both outcomes are correct.

## G5. Split legs during a replace restore

**Gap.** A replace restore wipes the account in `deleteUserData`
(`backend/src/api/sync/restore.ts:556-594`). It row-locks every expense, split legs included, then
odometer, financing, policies and reminders, then preferences, and deletes the cars last. That is the
reverse of the shared order. A split-group edit (`updateSplitExpense`,
`backend/src/api/expenses/repository.ts:1265-1300`) locks its cars `FOR SHARE` in its first
statement (`ownsCars`), then updates the legs. When both run on the same account, the edit holds the
cars and waits on the legs the wipe deleted, and the wipe waits on the cars for its vehicle delete.
That is a 40P01: either the restore fails with a 500 (nothing restored) or the edit does. The
same holds for any car write that locks the car and then updates a row the wipe deletes.

| | |
|---|---|
| Reachable at pool 1 | **No.** Both sides are transactions. Reachable across instances. |
| Guard | In replace mode, right after `lockAndCheckCurrency`, one `lockAll` statement locks the preferences row `FOR UPDATE` (only when the backup carries one, because the wipe will delete it) and then the account's cars `FOR UPDATE`, in id order. This is the statement `select 1 from vehicles where user_id = $1 order by id for update`, with the existing `rowLock`. It comes before `holdHandOvers` and the wipe. Merge and preview don't take it: they only insert. A car created after this statement is not locked and is removed by the wipe's final delete, which is replace's documented result. |
| Lock order | account-money → preferences → vehicles by id → rows the wipe deletes. This moves the replace onto the shared order. It supersedes vr-xisg's "the restore keeps dev's statement order" for replace only. |
| HTTP result | No new error. A split edit that started first finishes and the replace waits for it. A split edit that arrives during the replace waits, then finds its cars deleted and reinserted, and gets the existing 409 `carChangedHands` "This car changed owners or was removed while saving. Reload and try again". |
| Test | `backend/src/api/sync/__tests__/restore-replace-two-connections.test.ts` (G8 harness), "a split edit holding its cars and a replace restore both finish". Pause the split edit after its first statement (a pauser on `expenseSplitService.updateSiblings`, before). Start the replace. On the fix the replace waits on the car lock, so resume once the observer sees it waiting. On dev, resume once the replace waits on the vehicle delete. Assert both responses are 2xx and no `40P01` was recorded. On dev one of them gets the deadlock. |
| Budget | Restore routes are jobs with no budget. One statement is added to replace. |
| Size | S |
| Verdict | Fix. |

## G6. Coordinate-only trip edits

**Gap.** The trip edit checks what it saw with `asSeen` and `sameTrip`
(`backend/src/api/trips/service.ts:284-304`): odometers, date and driver, not the four coordinates
or `loc_precision`. An edit that changes only coordinates takes the fast path with no lock (:343:
`span || withDriver ? vehicleLocks(…) : []`). So a coordinate edit made from a stale form overwrites
a newer coordinate edit. `loc_precision` is one column shared by both points
(`backend/src/api/location/point.ts:64-80`), so it can end up describing only the last point written.

| | |
|---|---|
| Reachable at pool 1 | **Yes.** The edit reads `existing` in one statement and writes in another. SQLite is affected too. |
| Guard | None while cut. If built: when the edit carries coordinates, add them and `loc_precision` to `asSeen` and `sameTrip`. The route's existing retry (`MAX_EDIT_ATTEMPTS`, `trips/routes.ts:219-252`) re-reads and applies the edit again. |
| HTTP result | Unchanged while cut. If built: 200 after a retry, or the existing 409 "This trip changed while saving. Reload and try again." after three. |
| Test | None while cut. If built, regular suite: "a coordinate edit from a stale form doesn't overwrite a newer one". |
| Size | XS if built |
| Verdict | **Cut.** Only the trip's author can set coordinates (`authoredCoordinates`, `point.ts:82-88`), so the race needs one person editing one trip's location on two devices at once. The guard doesn't change the result either: the retry applies the stale edit again, so the last write still wins. That is how every other unchecked trip field (purpose, notes) already behaves. Rounding happens at write time with the author's own precision, so no point is ever stored more exact than its author allows. Getting `loc_precision` exact for each point needs a column per point, a migration that isn't worth it here. |

## G7. A receipt on an expense that moves to another car during a car delete

**Gap.** On Postgres, `DELETE /vehicles/:id` is one statement, `deleteInOneStatement`
(`backend/src/api/vehicles/repository.ts:61-107`). Its `doomed` CTE lists the photos of every
expense on the car, then it deletes the car and those photo rows, and the route deletes the stored
files after the statement (`vehicles/routes.ts:672-674`). Moving an expense to another car
(`updateIfUnchanged`, `expenses/repository.ts:814-835`) locks only the **new** car (`stillOwnedBy`,
:652-654). Suppose the move has updated the expense but not committed when the delete statement
starts. Then `doomed` comes from a snapshot where the expense is still on the old car. The cascade
waits, sees the expense on the new car and spares it, but the photo rows in `doomed` are deleted and
their files removed. The moved expense loses its receipt row and file, which can't be recovered.
This is the case QueryPerformance.md item 11 describes: a lock in the same statement doesn't help.

| | |
|---|---|
| Reachable at pool 1 | **No.** Each side is one autocommit statement or pipeline on the one connection. Reachable across instances. |
| Guard | Both parts are needed. (1) The car delete sends its statement through `writeUnderLocks` with one target, the car row `FOR UPDATE` filtered by owner. The pipeline is BEGIN, lock, the existing delete, COMMIT, so the delete gets a snapshot taken after the wait. (2) A move locks both cars: `ownsCars([seen.vehicleId, data.vehicleId], owner)` in place of `ownsCar(new)` when `vehicleId` changes. `ownsCars` sorts the ids. The build lists every other write that changes `expenses.vehicle_id` (or an odometer entry's `vehicle_id`, if one can) and applies the same change. |
| Lock order | vehicles by id. The delete locks one car, and the move locks two sorted `FOR SHARE`. |
| HTTP result | The delete still returns 200 and waits for a move in progress. Its photo list then leaves out the moved expense. A move that arrives after the delete's lock waits, then finds the expense deleted with the car, and gets the existing 404. No new error. |
| Test | `backend/src/api/vehicles/__tests__/car-delete-two-connections.test.ts` (G8 harness). (a) "a receipt survives when its expense moves during a car delete": the observer holds car A `FOR SHARE` in an open transaction, as a move in progress does. Send `DELETE /vehicles/A` and assert from the statement log that it waits on the lock statement. Then, in the observer's transaction, run the move's own `UPDATE` (captured from a warm-up request) to car B and commit. Assert that the photo and `photo_refs` rows still belong to the expense on car B, and that the fake storage provider recorded no object delete. On dev the delete statement has already read `doomed` and removes the receipt. (b) "moving an expense locks its old car": the observer holds car A `FOR UPDATE`, sends `PUT /expenses/:id` with `vehicleId: B`, and asserts that it waits. On dev it finishes at once. |
| Budget | `DELETE /api/v1/vehicles/:id` stays at 3: `writeUnderLocks` pipelines the lock with the delete. `PUT /expenses/:id` adds one lock clause to its existing statement. |
| Size | S |
| Verdict | Fix: it loses user data silently. |

## G8. Harness and isolation for race tests

**Gap.** Six real-Postgres suites (`package.json:38`, `test:postgres-locks`) each copy the setup:
`CREATE DATABASE`, migrate, a pooled context of four connections, `installAppContext` over the
global context, `pauseFirstCallBefore` and `pauseFirstCallAfter`, and `recordingServerErrors`
(`insurance-two-connections.test.ts:58-125, :155-195`; `restore-currency-two-connections.test.ts:111,
:195-215`). Problems:

- A test that fails before `restore()` leaves a spy on a shared singleton. A second `bun test`
  invocation already isolates the restore suite.
- No check makes sure a new `*-two-connections.test.ts` is in `test:postgres-locks`. A file left
  out is skipped in CI without notice, because only that CI step sets `POSTGRES_LOCK_TEST_URL`
  (`.github/workflows/ci-cd.yml:164-165`).
- The regular Postgres suite runs on PGlite, one connection, so it can't show any of G1 to G7 on
  Postgres.

| | |
|---|---|
| Reachable at pool 1 | **No.** This is test infrastructure, not a runtime path. Without it the G1 to G7 tests would be copies of copies, and flakier. |
| Guard | (1) `backend/src/test-helpers/two-connections.ts`, one `raceDatabase({ pool: 4 })` that creates a uniquely named database (pid plus random suffix), migrates it, and opens the pooled context. Each connection is wrapped to record server errors and log statements (text, bound params, sequence numbers, the vr-xisg shape). It installs the context and returns `send`, an `observer` reserved outside the pool, `serverErrors`, `statements`, `waitingOn(connection, locktype)` (bounded polling of `pg_stat_activity` and `pg_locks`, never a sleep) and `close`. It also has the two pausers, moved from the insurance suite unchanged. (2) An `afterEach` that fails the test when a pauser is still installed, when any pooled connection is `idle in transaction`, or when `serverErrors` holds a `40P01` the test didn't expect. (3) `test:postgres-locks` runs each race file in its own `bun test` process, a loop over the file list, so state can't leak from one file to the next. (4) `backend/src/__tests__/race-suites-guard.test.ts` fails when a `*-two-connections.test.ts` file is missing from the script or doesn't import the harness. The existing six suites move onto the harness in the same PR. |
| Lock order | n/a: no runtime lock. |
| HTTP result | n/a: no request path changes. |
| Test | The guard test above, plus `backend/src/test-helpers/__tests__/two-connections.test.ts` (gated like the others): "a test that leaves a transaction open fails" and "waitingOn sees a connection blocked on a row lock". |
| Size | M |
| Verdict | Fix, first: G1 to G7 build their tests on it. |

## Summary

| Gap | Pool 1 | Fix or cut | Lock | Result | Size |
|---|---|---|---|---|---|
| G1 storage config | yes | fix | preferences `FOR UPDATE` | waits; existing 400 | S |
| G2 last role manager | no | fix | advisory `role-managers` | existing 409 | S |
| G2 duplicate role names | no | cut | n/a | n/a | n/a |
| G2 vehicle grant to departing member | no | cut (inert) | n/a | n/a | n/a |
| G3a share transitions | no | fix | share row `FOR UPDATE` | waits; existing 409 | S |
| G3b financials toggle | yes | fix | share row `FOR UPDATE` | existing 409 | XS |
| G3 open-invite cap overshoot | yes | cut | n/a | n/a | n/a |
| G4 policy and term fast deletes | no | fix | covered cars `share` | waits | S |
| G4 claim fast delete | no | cut (no cycle) | n/a | n/a | n/a |
| G5 split legs during replace | no | fix | preferences, cars `FOR UPDATE` | waits; existing 409 | S |
| G6 coordinate-only trip edits | yes | cut | n/a | n/a | (XS) |
| G7 receipt during car delete | no | fix | car `FOR UPDATE`; move locks both cars | waits; existing 404 | S |
| G8 race harness | no | fix | n/a | n/a | M |

vr-82as total: about L, in one PR. G8 is built first, then G1 to G7.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Per-row locks and existing 409s only. No version columns, retries or new error codes. | two-way | Unmerged design; a later PR can add a protocol. | Nothing. |
| D2 | The last-role-manager guard is a server-wide advisory lock, `writerLock('role-managers')`, not a lock on the `server_settings` row. | two-way | Swap the helper body, one function. | Nothing. Server-scope role writes are rare, so a global lock costs nothing in practice. |
| D3 | Storage config is written under preferences `FOR UPDATE` in a transaction, not as a JSON merge patch. A merge patch can't express "fill a default only when it is empty" or "pick the next usable provider". | two-way | Replace one helper. | Nothing. |
| D4 | The share row is added to the shared order after vehicles. Share transitions lock it with `FOR UPDATE` on their existing read. | two-way | One line, and the convention doc. | A future share path must not lock a car after its share row. |
| D5 | Replace restore locks preferences (when it will delete the row) and the account's cars before wiping. This supersedes vr-xisg's statement order for replace. | two-way | Drop one statement. | Nothing. |
| D6 | Fast policy and term deletes lock the covered cars from the permission snapshot, and the residual (a car added after the snapshot) is accepted. | two-way | Add an in-transaction re-read later. | Nothing. |
| D7 | Car delete takes the car `FOR UPDATE` in its own pipelined statement, and an expense move locks its old car as well as its new one. | two-way | Revert two call sites. | Nothing. |
| D8 | Cut G6, duplicate role names, inert vehicle grants, the invite-cap overshoot and the claim fast delete, each with its reason above. | two-way | Each can be a later ticket. G6's exact fix would be one-way, a migration. | Nothing now. |
| D9 | Race tests share one harness, run one process per file, and a guard keeps the script list complete. | two-way | Test code only. | Nothing. |
| D10 | `DATABASE_POOL_SIZE` moves from 1 to 4 only after the checklist below, in its own PR after vr-82as. | **one-way** | Self-hosters who relied on the default get 4× the connections per instance. Small managed Postgres plans (about 20 to 25 `max_connections`) can run out with several instances, and going back needs a release and an `.env` change on their side. | Being able to change the default quietly. It needs a release note and TPM approval. |
| D11 | vr-82as ships as one PR (harness plus G1 to G7), and the default flip is a separate ticket. | two-way | Re-slice before the build starts. | Nothing. |

## Before the default moves to 4

- [ ] vr-82as is merged with every "fix" gap in the summary table closed. The cut gaps are listed
      as known limits in `docs/architecture.md`, next to the pool paragraph.
- [ ] `docs/conventions/QueryPerformance.md` item 11 documents the order above, including
      `role-managers`, the share row and the provider row.
- [ ] Every fixed gap has a two-connection test in `test:postgres-locks` at pool 4. Each one failed on
      dev (shown in its PR) and passes with the fix. `race-suites-guard.test.ts` is green.
- [ ] `test:postgres-locks` passes 20 times in a row against a real Postgres, with no flake and no
      unexpected `40P01`. The loop and its output go in the flip PR. Dev CI shows no failure of that
      step in the two weeks before the flip.
- [ ] The Chromium e2e suite passes once against Postgres with `DATABASE_POOL_SIZE=4`, recorded in
      the flip PR. No other suite runs the app on a real server with more than one connection.
- [ ] Every Postgres query budget is unchanged (`query-budgets.test.ts` green on Postgres). The pool
      changes which connection runs a statement, not how many statements there are.
- [ ] Docs updated in the flip PR: the `docs/deployment.md` env table and Postgres connections note
      (default 4, "instances × 4 under `max_connections`", for example at most 24 instances on a
      stock `max_connections = 100`), `docs/architecture.md` (drop "experimental"), and
      `backend/.env.example`.
- [ ] `DEFAULT_DATABASE_POOL_SIZE` and its test (`async-postgres-pool.test.ts:209-211`) are changed
      in the same PR.
- [ ] The release note tells self-hosters on small Postgres plans to set `DATABASE_POOL_SIZE`
      explicitly before upgrading.
- [ ] D10 is approved by the TPM.

## Out of scope

- Sheets automatic backup and the photo-staging step after a restore (`restore-photos.ts`). Staging
  already rechecks each photo before upload (`stillWithoutAFile`).
- Raising the 64 maximum, or per-route connection limits.
