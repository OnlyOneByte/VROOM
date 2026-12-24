# HLD: close the remaining overlap gaps for Postgres pools above 1

Status: proposed. Ticket: vr-82as (issue #3354). Area: backend (db, settings, providers, roles,
shares, insurance, sync, transfers, trips, vehicles, expenses) and backend tests. Design ticket:
vr-kxyn.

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

- Goal: each gap is fixed with a per-row lock, an advisory lock or a conditional write that follows
  the shared order, or it is cut with a reason.
- Goal: no new status codes. A lost race gets a 400, 403, 404 or 409 that the route already
  returns, or the request waits. One new 409 message is added, in G1, because the settings route has
  no conflict message today.
- Goal: no budgeted route gains a round trip. A new lock joins an existing lock statement, pipeline
  or read, or it runs on a route that has no budget yet. Each section counts its round trips.
- Goal: every fixed gap has a test that fails on dev and passes with the fix. Where a test guards
  the fix itself and passes on dev too, the section says so.
- Non-goal: no new protocol: no version columns, retry loops, `SERIALIZABLE` or queues. G1's
  conditional write compares the column it rewrites, as the reminder claim already does
  (`jsonEquals`, `backend/src/api/reminders/claim-expectation.ts:14`).
- Non-goal: no migration, schema, API or backup-format change.

## Shared lock order after vr-82as

Today's order is preferences → vehicles by id → policy → term, plus rank 0 `account-money:<userId>`
from vr-xisg (on this branch: `backend/src/db/row-locks.ts:42-48`). vr-82as fixes the place of three
more rows and adds one advisory key:

```
role-managers (advisory, server-wide)
  → account-money:<userId> (advisory)
  → preferences
  → vehicles by id
  → share row | transfer row | policy → term
  → provider rows, photo_refs (G1, only under preferences)
```

- `role-managers` (G2) is only ever the first locking statement of the transaction it guards. No
  path that takes it takes any other entry, so its rank can't create a cycle. It is listed first
  so that a future path that needs both takes them in this order.
- **Implicit car locks count.** Inserting a row whose foreign key points at `vehicles`, such as a
  share notification (`backend/drizzle-pg/0015_share_notifications.sql:14`), takes `FOR KEY SHARE`
  on the car. Deleting a car takes `FOR UPDATE` on it and then cascades into its child rows, such as
  `vehicle_shares` (`backend/drizzle-pg/0000_baseline.sql:485`), or sets them to null, such as
  `vehicle_transfers.vehicle_id` (`backend/drizzle-pg/0033_vehicle_transfers.sql:18`). So a
  transaction that holds a share, transfer, policy or term row and then writes a child row of the
  car takes a car lock out of order. Every such path takes its car lock explicitly first.
- The **share row** (G3) ranks after vehicles. Every share transition and the financials toggle
  lock the share's car `FOR SHARE` before the share row. `FOR SHARE` conflicts with the car delete's
  `FOR UPDATE` and the hand-over's `FOR NO KEY UPDATE`, and not with other share transitions.
- The **transfer row** (G5, G7) ranks after vehicles. Transfer acceptance locks the transfer before
  the car today (`rowsReadByMove`, `backend/src/api/transfers/accept.ts:324-338`). vr-82as swaps the
  two targets, so acceptance locks the car first. Share rows, transfer rows and policy rows are never
  held together.
- **Provider rows and `photo_refs`** (G1) are only written by provider create and delete under the
  account's preferences row lock.
- `lockStatement` (`row-locks.ts:20-27`) appends each target's dependency predicate after the
  target's SQL, so a target's SQL must end in its `WHERE` clause. A target that needs its rows locked
  in a fixed order gives `orderBy` (G5), which `lockStatement` places after the predicate and before
  `FOR …`.

## G1. Storage config

**Gap.** Three paths read `user_preferences.storage_config`, change it in JS and write the whole
object back, with no transaction around the read and the write:

- `POST /api/v1/providers` for a storage provider (`backend/src/api/providers/routes.ts:238-337`).
  The provider insert commits in its own transaction (:270-313). Then `getOrCreate` runs, the
  provider's categories are added, empty defaults are filled, and `preferences.update` writes
  (:315-334). If that write fails, the provider stays without its categories, and retrying with the
  same account email gets the duplicate 409 (:290-295).
- `DELETE /api/v1/providers/:id` (:502-541). The last-copy check `assertNoPhotosOnlyHere`
  (:478-495), `cleanupStorageConfig` (:417-438) and the `photo_refs` delete all run before the
  transaction that deletes the provider row. With one photo stored on providers A and B, two unforced
  deletes both pass the check, since each sees the other's active ref
  (`countPhotosOnlyOnProvider`, `backend/src/api/photos/photo-ref-repository.ts:141-157`). Both
  refs go and the photo can no longer be shown.
- `PUT /api/v1/settings` without a currency (`backend/src/api/settings/routes.ts:364-392`). It
  merges `storageConfig` into the row read by `getOrCreate` (`mergeStorageConfig`, :127-148) and
  checks provider ownership (`validateStorageConfig`, :103-125) before the write. The currency path
  already does this under `FOR UPDATE` (`updatePreferencesWithCurrency`,
  `settings/repository.ts:251-278`) and doesn't change.

What else goes wrong: two storage providers added at once lose one provider's categories and
default. A settings save that runs while a provider is deleted can put the deleted provider's id back
as a default, so photo uploads to that category fail until the user edits storage settings.

| | |
|---|---|
| Reachable at pool 1 | **Yes.** The reads and the writes are separate statements, and the create's provider insert and config write are separate transactions. SQLite is affected too. |
| Guard, create | One transaction does everything. For a storage provider its first statements establish and lock the preferences row: `insert into user_preferences … on conflict (user_id) do nothing` (the values `getOrCreate` uses), then `select … from user_preferences where user_id = $1 for no key update`. The second statement starts after the insert, so it returns the row even when another request created it a moment before. The existing duplicate check, the provider insert and the `storage_config` write computed from the locked row follow, and the transaction commits once. A failed config write rolls back the provider insert, so a retry with the same email is not a duplicate. Other domains keep today's transaction. |
| Guard, delete | One transaction, with the same two first statements for a storage provider. Then, all after the lock: `copyingFromProvider` and the last-copy count (`assertNoPhotosOnlyHere`, skipped with `force` as today), the `photo_refs` delete, the provider delete, the storage-config cleanup computed from the locked row, and the existing `backupConfig` and `providerDefaults` merge patches. The second of two deletes waits for the first, and its count, a new statement, sees the first one's refs gone. The `photo_refs` delete is no longer best-effort: a failure there fails the request with a 500 and deletes nothing, where today it logs a warning and goes on (:524-531). |
| Guard, settings save | The happy path keeps today's statements minus one. (1) `getOrCreate`, as today, establishes the row. (2) In JS, `mergeStorageConfig` and the part of `validateStorageConfig` that needs no query (each default names a provider with that category enabled) run on the merged config and throw their existing 400s. (3) `writeUnderLocks` sends one pipeline: lock the preferences row `for no key update`, then `update user_preferences set storage_config = $merged, … where user_id = $1 and jsonEquals(storage_config, $seen) and (select count(*) from user_providers where user_id = $1 and id in ($named)) = $n returning *`. The lock makes the `UPDATE` take its snapshot after any provider create or delete that held the row, so the ownership count is fresh. The `jsonEquals` comparison refuses a config that changed after step 1. The separate ownership `SELECT` (`assertProvidersOwned`) leaves the happy path. On SQLite `writeUnderLocks` sends only the `UPDATE`, which the single writer runs atomically. |
| Settings save, no row updated | Only on this path: read the row again and run the full existing `validateStorageConfig` on `mergeStorageConfig(fresh, incoming)`. A provider that is gone or not owned throws the existing 400 "Provider '…' not found or does not belong to this user", and the other two 400s keep their wording. If the fresh merge validates, the config changed under the save and it returns 409 "Your storage settings changed while saving. Reload and try again." (new message, existing status). Nothing is written. |
| Lock order | preferences (rank 1) → provider rows and `photo_refs`. `for no key update` doesn't block the car writes' `FOR KEY SHARE` currency check (`ownerCurrency`), and the currency change's `FOR UPDATE` still excludes it. No car is touched. |
| HTTP result | Create: 201, a second create waits. A failed config write: 500 and no provider row. Delete: 204, a second delete waits; of two unforced deletes of the only two copies, one gets the existing 409 "1 photo is stored only in this storage…". Settings save: 200; the existing 400 naming the provider; or the new 409. |
| Test | Regular suite, both engines, `backend/src/api/providers/__tests__/storage-config-overlap.test.ts`. (a) "two storage providers added at once both keep their categories and defaults", on an account **with no preferences row** and again on a seeded one: pause the first create inside its config write (a pauser on the preferences write), send the second, resume. Both providers are in `providerCategories` and every photo default is set. On dev the second is lost. (b) "a failed config write leaves no provider behind": make the config write throw once; expect 500 and no `user_providers` row; the retry with the same account email gets 201, not the duplicate 409. On dev the row is left and the retry gets 409. (c) "of two unforced deletes of a photo's only two copies, one is refused": one photo with active refs on A and B; pause the delete of A after its `photo_refs` delete, send the delete of B, resume. One 204, one 409 with `photosOnlyHere: 1`, and the photo keeps an active ref. On dev both get 204. (d) "a settings save that names a provider deleted meanwhile gets its 400": pause the save after `getOrCreate`, delete the provider, resume; expect the 400 naming it and no dangling id. (e) "a settings save that raced a provider create gets 409 and keeps the new provider". Real Postgres, `providers-two-connections.test.ts` (G8 harness): the second create and the second delete wait on the `user_preferences` row lock (`waitingOn`) at pool 4, with no `40P01`. |
| Budget | `POST` and `DELETE /providers` have no budget (`query-budget-debt.json` `unbudgeted`). The settings save with `storageConfig` and no currency gets its own key, `PUT /api/v1/settings (storage settings)`. It sends what the measured `PUT /api/v1/settings` (budget 3) sends, with the pipeline in place of the `UPDATE`: session, `getOrCreate`, one pipeline (`QueryPerformance.md` item 11, writeUnderLocks). So it is expected at 3, one fewer than today's branch, which adds the ownership `SELECT`. The build measures it, and if it comes out above 3 the build reports back rather than adding a debt entry. Error paths aren't budgeted. |
| Size | M (three routes and five regular cases) |
| Verdict | Fix. |

## G2. Roles: the last role manager

**Gap.** `keepingARoleManager` (`backend/src/permissions/grants.ts:1077-1090`) counts role managers,
runs the change and counts again. It refuses with a 409 when the change took the count to 0. Two such
transactions can overlap, and each counts 2 before and 1 after in its own snapshot, so both commit
and the server has no role manager. This is a write skew. Callers: server-scope role, assignment and
override writes through `writeAt` (`backend/src/api/roles/routes.ts:66-72`), account disable
(`backend/src/api/admin/users.ts:183-219`), and signup (`backend/src/api/signup/routes.ts:202`).
Two races reach it:

- **Mutual role removal.** Admin A removes B's admin role while B removes A's.
- **Mutual disable.** A disables B while B disables A. Each disable first rechecks its actor's
  authority inside the transaction (`refuseOutranking` → `actorCanManageRoles`, `users.ts:156-172`).

| | |
|---|---|
| Reachable at pool 1 | **No.** Both sides are whole transactions. Reachable across instances. |
| Guard | `lockRoleManagers(tx)` in `row-locks.ts`, built on `writerLock('role-managers')` like `lockAccountMoney`. It is the first statement of `keepingARoleManager`'s transaction, before the first count and before the change's own checks. Everything after it is a new statement, so it sees what the previous holder committed. In the roles routes, `keepingARoleManager` runs as a savepoint inside `inTransaction`, after reads that take no row lock, so the waiter holds nothing another transaction waits on. On SQLite `writerLock` is `null` and the single writer already serializes. A row lock on `server_settings` was rejected: that row may be missing, since it is created lazily with an insert that does nothing on conflict (`backend/src/api/signup/store.ts:46`), and with no row the guard would be off. |
| Lock order | `role-managers` first, before any row lock. |
| HTTP result | Mutual role removal: the second waits, counts 1 before and 0 after, and gets the existing 409 "At least one person must keep the permission to manage roles". Mutual disable: the second waits, then `actorCanManageRoles` finds its actor disabled and returns the existing 403 "You don't have permission to do that" before it changes anything or counts again. That is the contract pool 1 already shows (`backend/src/api/admin/__tests__/admin-users.test.ts:313-321`, `[200, 403]`). |
| Test | `backend/src/api/roles/__tests__/role-managers-two-connections.test.ts`, two server admins. (a) "two role-manager removals at once leave one manager": pause A's removal after its change, before its commit (a pauser on its audit write), send B's removal, assert that B waits on an advisory lock (`pg_locks.locktype = 'advisory'`), resume. Statuses `[200, 409]`, one manager left. (b) "two admins turning each other off at once leave one of them on": the same pausing on the disable's audit write. Statuses `[200, 403]` with the 403 message above, and exactly one of the two accounts still enabled. On dev, at pool 4, both cases get `[200, 200]` and no manager is left. |
| Budget | The role and admin routes have no budget (`unbudgeted`). Signup isn't budgeted either. |
| Size | S (the lock is XS; most of the work is the two cases) |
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
`before`. An accept and a revoke of the same invite both read `pending`. The accept updates to
`accepted` and grants the share role. The revoke's `UPDATE` waits on that row, then overwrites it
with `revoked`, and its `afterwards` sees `pending`, so it doesn't call `endVehicleMembership`. The
revoked person keeps the role and access to the car. A decline during an accept races the same way.

**Gap (a'), accept against car deletion.** The accept holds its share row and then inserts a share
notification (`routes.ts:736-744`, `notifications.ts:122-132`), whose foreign key takes
`FOR KEY SHARE` on the car. The car delete holds the car (`FOR UPDATE`, by its `DELETE` today and by
G7's lock after vr-82as) and cascades into `vehicle_shares`, where it waits on the accept's share
row. That is a `40P01` today, and locking the share row earlier (gap a) would widen it.

**Gap (b), financials toggle.** `PUT /shares/:id/financials` (:575-618) reads the share outside its
transaction, runs the level, self and status checks on that read (:584-593), and picks the
invitation or member branch from it. Three orderings go wrong:

- The invite is accepted in between: the toggle writes `financials_shown_by` on a share that is
  now accepted. That column only counts for invitations, so the member doesn't see financials.
- A viewer is promoted to co-owner in between: the toggle passed the level check on the old row,
  the share is still active, and `setMemberFinancials` (:559-573) writes overrides and returns 200,
  where the route refuses co-owner toggles with a 400.
- The share is revoked in between: overrides are written for a non-member. Those are inert.

| | |
|---|---|
| Reachable at pool 1 | (a), (a') **No**: each side is one transaction. Reachable across instances. (b) **Yes**: the share is read outside the transaction. SQLite is affected too. |
| Guard | One helper, `lockedShare(tx, id)`, replaces the `before` read: `select … from vehicle_shares where id = $1 and exists (select 1 from vehicles where id = vehicle_shares.vehicle_id for share) for update of vehicle_shares`. It is the transaction's first locking statement. The car subquery runs while the share row is filtered, before the share row lock, so the car is locked first (the `ownsCar` pattern, `QueryPerformance.md` item 11). In READ COMMITTED a waited-on row lock returns the share's latest version and re-checks the filter, so a deleted car or a deleted share returns no row. (a) `transitionShare` uses it, a one-statement change. A revoke after an accept sees `accepted` and ends the membership; an accept after a revoke fails its `from` check. (a') An accept that meets a car delete waits on the car holding nothing, then finds no share. A car delete that meets an accept waits on the car until the accept commits. (b) The financials transaction calls `lockedShare` first and runs every mutable check on the locked row: not active → 409, `co_owner` → 400, the actor is the member → 403, then picks the branch. The outer read stays only for the 404 and `holdsOn` (the share's car can't change). |
| Lock order | vehicles (`FOR SHARE`) → share row, the shared order. No other car is locked after it, and the implicit `FOR KEY SHARE` of the notification insert is on a car the transaction already holds. |
| HTTP result | (a) The second transition waits. A revoke after an accept: 200, access removed. An accept after a revoke: the existing 409 "This share changed in the meantime. Reload and try again". (a') The car delete: 200. An accept that waited on it: the same existing 409. (b) 200 through the right branch; the existing 409 "This share is no longer active"; the existing 400 "Co-owners always see loan and insurance details"; or the existing 403 "You can't change your own access". |
| Test | (a), (a') `backend/src/api/shares/__tests__/shares-two-connections.test.ts` (G8 harness). "a revoke during an accept removes the access the accept granted": pause the accept after its share `UPDATE`, before the role grant; send the revoke, see it wait on the share row; resume. The invitee has no `role_assignments` row and no access. On dev one row is left. "an accept and a car delete at once both settle": pause the accept at the same point, send `DELETE /vehicles/:id`, resume. The delete gets 200, the accept 200 or 409, nothing else holds the car, and no `40P01` is recorded. On dev the accept's notification insert and the delete's cascade deadlock. (b) Regular suite, both engines, `backend/src/api/shares/__tests__/share-financials.test.ts`, pausing the toggle after its outer read: "a financials toggle while the invite is accepted lands on the member" (the member sees financials), and "a financials toggle while the viewer is made co-owner is refused" (400, and no `permission_overrides` row for that member). On dev the second returns 200 and writes overrides. |
| Budget | `PUT`, `DELETE`, accept, decline, resend and financials have no budget. `POST /shares` (budget 3) doesn't use `transitionShare` for a new invite. Renewing an expired invite does, and `lockedShare` replaces its existing read, so no round trip is added. |
| Size | S |
| Verdict | Fix (a): it is an access-control leak. Fix (a'): same helper. Fix (b): reachable at pool 1. |

Cut: **the open-invite cap can go over by one** (`refuseOverOpenInvites` then insert, :83-89 and
:319). The cap limits abuse, the per-user rate limiter applies first, and the worst case is one
extra pending invite.

## G4. Insurance fast deletes

**Gap.** The policy and term deletes lock preferences (`key share`), the policy and the terms,
but **no car**:

- `deletePolicyFast` → `deleteWithChildren` → `policyWriteLocks(userId, id)`
  (`backend/src/api/insurance/repository.ts:441-451`);
- `deleteTermFast` → `planDeleteTerm`, which returns `activeCars: []`
  (`backend/src/api/insurance/write-plan.ts:401`).

Their slow paths lock the same rows (`insurance/routes.ts:328`, :490). One statement removes the
terms' premium expenses and then, through the cascade, `insurance_term_vehicles`, coverages and
claims (`policyDeleteStatement`, `write-statement.ts:502-511`). A hand-over locks the car first and
then deletes the car's `insurance_term_vehicles`, coverages, claim links and premium expenses, in
that order (`backend/src/api/transfers/accept-records.ts:240-250`). The delete holds the expense
rows and waits on `insurance_term_vehicles`; the hand-over holds those and waits on the expense
rows. That is a `40P01`, and one side fails with a 500. Nothing is lost, because both sides roll back.

Locking the cars from the permission snapshot (`loadPolicy`, `insurance/access.ts:25-50`) is not
enough on its own. A term edit can add car B after the snapshot. The policy delete is policy-wide and
would delete B's links without holding B. The term delete's fingerprint miss falls to the slow path
with the same cached policy (`fast-routes.ts:135-145`, `routes.ts:485-499`).

| | |
|---|---|
| Reachable at pool 1 | **No** for the deadlock: it needs a hand-over running at the same moment. The new 409 below is reachable at pool 1, when a term edit commits between the permission read and the delete. |
| Guard | (1) Both deletes, fast and slow, pass the snapshot's cars to `policyWriteLocks`, which puts them as `share` locks between preferences and the policy (`write-statement.ts:490-500`): every car any term covers for the policy delete, that term's cars for the term delete. They don't go in `activeCars`, so a term on an archived car can still be deleted. The car target is the car row without an owner filter, so the lock always waits for a hand-over in progress. (2) The delete checks its footprint after the locks. The policy lock serializes every term write, so the covered cars can't change after it. Fast path: the pipelined delete statement's `own` CTE also requires `policyCarsWithin(snapshot)` (`details-guard.ts:129-132`), or for the term delete the same check on that term (no car on the term outside the snapshot). When it fails the statement deletes nothing, and the route runs the existing refusal flags (`refusePolicySave`-style, `details-guard.ts:187-195`) instead of falling to the slow path. Slow path: inside its transaction, after `lockPolicyForWrite` with the snapshot's cars, the existing re-read (`findById`, `routes.ts:329`; `deleteTerm`) compares the covered cars with the locked set and throws before deleting. |
| Lock order | preferences → vehicles by id (sorted) → policy → term, the shared order. |
| HTTP result | 200 after waiting for a hand-over in progress. When cars were added after the permission read: the existing 409 "The cars on this policy changed while this was being saved. Reload and try again" (`CARS_CHANGED`), with nothing deleted. A policy or term deleted meanwhile: the existing 404. |
| Test | Add to `backend/src/api/insurance/__tests__/insurance-two-connections.test.ts`, for both `PATHS`. (a) "a policy delete waits for a hand-over's car lock" and "a term delete waits for a hand-over's car lock": the observer holds covered car X `FOR NO KEY UPDATE`, as the hand-over does; the delete waits on its lock statement; release; 200 and no `40P01`. On dev the delete doesn't wait. (b) "a car added to the policy after the permission read stops the delete": pause the delete after the permission read (a pauser on `loadedPolicyAtCheck`, after), add car B to a term and commit, resume. Expect 409 `CARS_CHANGED`, B's `insurance_term_vehicles` row still there, and the policy and terms still there. On dev the delete returns 200 and removes B's links without having locked B. (c) The same as (b) for a term delete whose fingerprint miss takes the slow path. |
| Budget | `DELETE /insurance/:id` and `/terms/:termId` stay at 3: the cars join the existing lock statement, and the footprint check is a predicate in the existing delete statement. The refusal flags run only on the 409 path. |
| Size | S |
| Verdict | Fix the policy and term deletes. |

Cut: **the fast claim delete** (`deleteClaimInOneStatement`, `fast-writes.ts:85-100`). It touches
the claim and its photos. The hand-over only nulls `insurance_claims.vehicle_id` and never waits on
anything the claim delete holds, so there is no cycle. Whichever commits second finds the claim
gone or nulled, and both outcomes are correct.

## G5. Split legs during a replace restore

**Gap (a), deadlock.** A replace restore wipes the account in `deleteUserData`
(`backend/src/api/sync/restore.ts:556-594`). It row-locks every expense, split legs included, then
odometer, financing, policies and reminders, then preferences, and deletes the cars last. That is the
reverse of the shared order. A split-group edit locks preferences `FOR KEY SHARE` (`writeAtScale`,
`settings/repository.ts:99-112`), then its cars `FOR SHARE` (`ownsCars` in `updateSplitExpense`,
`backend/src/api/expenses/repository.ts:1265-1300`), then the legs. Edit first: the edit holds the
cars and waits on the legs the wipe deleted, and the wipe waits on the cars. A `40P01`.

**Gap (b), wrong scale, replace first.** For a USD account, a replace restores a JPY backup with the
same cars and split group. A split edit reads the old scale (`moneyScale`, `expenses/routes.ts:572`)
before the replace commits. Its `writeAtScale` check waits on the old preferences tuple, which the
wipe deletes (`restore.ts:586-588`). After the commit the check finds no row and falls back to USD
(`ownerCurrency`, `row-locks.ts:102-104`), so it passes. Its next statement sees the restored group
and cars and writes 1,200 minor units for a request of 12, shown as ¥1,200. The vr-xisg HLD waived
this fallback (`docs/designs/vr-xisg/hld.md:459-464`).

**Gap (c), transfer acceptance.** Acceptance locks the transfer row and then the car
(`accept.ts:324-347`). A replace that holds car A and deletes it sets the pending transfer's
`vehicle_id` to null (`0033_vehicle_transfers.sql:18`), which waits on the acceptance's transfer
lock while the acceptance waits on A. That is a cycle whenever the replace locks A first, which this
gap's own guard does, and today whenever the wipe's final car delete holds A.

| | |
|---|---|
| Reachable at pool 1 | **No.** All sides are transactions. Reachable across instances. |
| Guard | (1) In replace mode, right after `lockAndCheckCurrency`: ensure the preferences row (`insert … on conflict (user_id) do nothing`), then one `lockAll` with two targets: the preferences row `FOR UPDATE`, then the account's cars `FOR UPDATE` with `orderBy: vehicles.id`. That target's SQL is `select 1 from vehicles where user_id = $1`, so `lockStatement` puts the dependency predicate in its `WHERE` and `order by id` after it, before `for update`. This comes before `holdHandOvers` and the wipe. Merge and preview don't take it: they only insert. A car created after it is not locked and is removed by the wipe's final delete, which is replace's documented result. (2) The wipe stops deleting the preferences row. When the backup carries preferences, the import writes them onto the kept row with one `UPDATE`. A waiter on that row then reads its new version, never a missing row. (3) Every `writeAtScale` caller reads the scale through `getOrCreate`, so the check's `FOR KEY SHARE` always has a committed row to wait on. When the row exists this is the same single `SELECT`. (4) Transfer acceptance swaps two lock targets in `rowsReadByMove`: the car row before the transfer row. |
| Lock order | account-money → preferences → vehicles by id → rows the wipe deletes. This moves the replace onto the shared order and supersedes vr-xisg's "the restore keeps dev's statement order" for replace only. Acceptance: preferences (`key share`) → car → transfer → the rest of `moveLocks`. |
| HTTP result | No new error. (a) A split edit that started first finishes and the replace waits. (b) A split edit that waited on the replace gets the existing 409 "The currency changed while this was being saved. Reload and try again" when the restored currency has another scale, or, with the same scale, the existing 409 `carChangedHands` once its cars are gone. (c) An acceptance that waited on the replace gets the existing 409 "This offer changed in the meantime. Reload and try again." The replace returns its normal result in every case. |
| Test | `backend/src/api/sync/__tests__/restore-replace-two-connections.test.ts` (G8 harness). (a) "a split edit holding its cars and a replace restore both finish": pause the split edit after its first car lock (a pauser on `expenseSplitService.updateSiblings`, before), start the replace, resume once the replace waits; both 2xx, no `40P01`. On dev one side deadlocks. (b) "a split edit that waits on a replace into another currency is refused": a USD account, a JPY backup of the same cars and split group; pause the replace after its lock statement, send the split edit for 12, see it wait on the preferences row, resume. The edit gets the currency 409, and every leg has the backup's amount. On dev the edit gets 200 and a leg holds 1,200. (c) "a transfer acceptance and a replace without preferences both settle": a backup with no preferences, a pending offer of car A; pause the replace after its lock statement, send the acceptance, see it wait on car A, resume. The replace succeeds, the acceptance gets the 409, no `40P01`. On dev, with the transfer locked first, the pair deadlocks once the replace holds A. Unit, regular suite: `backend/src/db/__tests__/row-locks.test.ts`, "an ordered target keeps its dependency predicate in WHERE", on the compiled Postgres text of a two-target `lockStatement`. |
| Budget | Restore routes are jobs with no budget; replace gains two statements. Acceptance's lock statement is reordered, not extended. `writeAtScale` callers keep their count when the row exists. |
| Size | M |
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
files after the statement (`vehicles/routes.ts:672-674`). Moving an expense to another car locks
only the **new** car (`stillOwnedBy`, `expenses/repository.ts:652-654`). If the move has updated the
expense but not committed when the delete statement starts, `doomed` comes from a snapshot where the
expense is still on the old car. The cascade waits, sees the expense on the new car and spares it,
but the photo rows in `doomed` are deleted and their files removed. The moved expense loses its
receipt row and file, which can't be recovered. A lock in the same statement doesn't help
(`QueryPerformance.md` item 11).

Two more problems sit on the same path:

- **The delete isn't conditioned on the owner.** It deletes by car id alone, and `gone_photos` is
  gated on the car existing in the statement's snapshot (`repository.ts:69-71`), not on the delete
  having happened. A delete authorized for the old owner that waits through a hand-over can then
  delete the recipient's car and records. A lock filtered by owner would not stop it:
  `writeUnderLocks` sends its write even when the lock matched no row (`row-locks.ts:60-70`,
  `async-postgres.ts:415-423`).
- **A mileage-bearing move takes the slow path.** Its odometer check rules out the fast path
  (`expenses/routes.ts:135-161`, `oneStatementEdit` :1169-1185). The fallback `update` locks the
  destination `FOR NO KEY UPDATE` for the odometer check (`assertOdometerInOrder`,
  `repository.ts:214-220`) before its `UPDATE` (:836-875). Once the move also locks its old car,
  two opposite moves would each hold their destination and wait for their source.

| | |
|---|---|
| Reachable at pool 1 | **No.** Each side is one autocommit statement, pipeline or transaction on the one connection. Reachable across instances. |
| Guard, car delete | `writeUnderLocks` with one target, the car row `FOR UPDATE` by id (no owner filter, so it always waits). The pipeline is BEGIN, lock, delete, COMMIT, so the delete statement's snapshot is taken after the wait. The statement itself enforces ownership: `gone_vehicle` is `delete from vehicles where id = $1 and user_id = $owner` with the owner the permission check resolved, and both `gone_photos` and the `refs` CTE that drives file deletion require `exists (select 1 from gone_vehicle)`. When no car is deleted the statement deletes nothing else, `info.deleted` is 0, the repository throws its existing 404 before the route deletes any stored file, and the cleanup after it doesn't run. |
| Guard, fast move | When `vehicleId` changes, `ownsCars([seen.vehicleId, data.vehicleId], owner)` replaces `ownsCar(new)`, plus `expenses.vehicle_id = seen.vehicleId` in the same `WHERE`. `ownsCars` sorts the ids. The car locks are taken while the expense row is filtered, before the `UPDATE` locks it. |
| Guard, fallback move | When `vehicleId` changes, the transaction's first locking statement is `lockVehicles(tx, [current.vehicleId, data.vehicleId])`, both cars sorted, `FOR NO KEY UPDATE`. `storedVersion` reads `vehicleId` for this. The odometer check then runs as `assertOdometerInOrderLocked`, with no second lock, and the `UPDATE` adds `expenses.vehicle_id = current.vehicleId`. A move that finds the expense on another car by then changes nothing and gets `refusedEdit`'s existing answer. The build lists every other write that changes `expenses.vehicle_id` or an odometer entry's `vehicle_id` and gives it the same treatment. |
| Lock order | vehicles by id. Transfer acceptance locks its car before the transfer row (G5, guard 4), so a car delete and an acceptance of that car take the car first on both sides. |
| HTTP result | The delete: 200 after waiting for a move in progress, with the moved expense's receipt kept. A delete that waited while the car changed hands: the existing 404, nothing deleted, no file removed. A move that arrives after the delete's lock: the existing 404. A move whose expense changed car meanwhile: the existing 409 (`ExpenseChangedError` or `carChangedHands`). An acceptance that waited on a car delete: the existing 409 "This offer changed in the meantime. Reload and try again." |
| Test | `backend/src/api/vehicles/__tests__/car-delete-two-connections.test.ts` (G8 harness). (a) "a receipt survives when its expense moves during a car delete": the observer holds car A `FOR SHARE` in an open transaction, as a move in progress does; `DELETE /vehicles/A` waits on its lock statement; in the observer's transaction run the move's own `UPDATE` (captured from a warm-up request) to car B and commit. The photo and `photo_refs` rows still belong to the expense on B, and the fake storage provider recorded no object delete. On dev the delete removes the receipt. (b) "a car delete that waited through a hand-over deletes nothing": the observer holds car A `FOR NO KEY UPDATE`, the delete waits, the observer sets `vehicles.user_id` to the recipient and commits. Expect 404; the car, its expenses, photos and `photo_refs` remain; no object delete. On dev the recipient's car is deleted. (c) "moving an expense locks its old car", fast and fallback (with `mileage`): the observer holds A `FOR UPDATE`; `PUT /expenses/:id` with `vehicleId: B` waits, and on the fallback a `FOR UPDATE NOWAIT` probe on B from a third connection succeeds, so the move holds nothing while it waits. On dev both finish at once. (d) "two opposite mileage-bearing moves both finish": e1 from A to B and e2 from B to A; pause e1 after its lock statement, send e2, see it wait, resume; both 200, no `40P01`. This one guards the new lock set and passes on dev, where neither move locks its source. (e) "a car delete and a transfer acceptance of that car both settle": no `40P01`. |
| Budget | `DELETE /api/v1/vehicles/:id` stays at 3: `writeUnderLocks` pipelines the lock with the delete. `PUT /expenses/:id` adds predicates to its existing statement on the fast path; the fallback has no budget and its lock replaces the odometer check's own lock. |
| Size | M |
| Verdict | Fix: it loses user data silently, and the owner check stops a delete from crossing to another account. |

## G8. Harness and isolation for race tests

**Gap.** Six real-Postgres suites (`backend/package.json:38`, `test:postgres-locks`) each copy the
setup: `CREATE DATABASE`, migrate, a pooled context of four connections, `installAppContext` over
the global context, `pauseFirstCallBefore` and `pauseFirstCallAfter`, and `recordingServerErrors`
(`insurance-two-connections.test.ts:58-125, :155-195`; `restore-currency-two-connections.test.ts:111,
:195-215`). Problems:

- **Cleanup only runs on success.** A pauser releases its blocked request and removes its spy only
  when the test calls `restore()` (`insurance-two-connections.test.ts:58-105`). If an assertion
  throws first, the request stays blocked inside its transaction, holding a pooled connection and
  its row locks, and the spy stays on a shared singleton. The next case in the same file inherits
  both. Running each file in its own process doesn't help within a file.
- **No check keeps the script complete.** A new race file left out of `test:postgres-locks` is
  skipped in CI without notice, because only that CI step sets `POSTGRES_LOCK_TEST_URL`
  (`.github/workflows/ci-cd.yml:164-165`). The script already holds a file that doesn't match
  `*-two-connections.test.ts` (`postgres-pool-server.test.ts`), so a name glob is not the test.
- The regular Postgres suite runs on PGlite, one connection, so it can't show any of G1 to G7 on
  Postgres.

| | |
|---|---|
| Reachable at pool 1 | **No.** This is test infrastructure, not a runtime path. Without it the G1 to G7 tests would be copies of copies, and flakier. |
| Guard | (1) `backend/src/test-helpers/two-connections.ts`: `raceDatabase({ pool: 4 })` creates a uniquely named database (pid plus random suffix), migrates it and opens the pooled context. Each connection records server errors and logs statements (text, bound params, sequence numbers, the vr-xisg shape). It installs the context and returns `send`, an `observer` connection outside the pool, `serverErrors`, `statements`, `waitingOn(connection, locktype)` (bounded polling of `pg_stat_activity` and `pg_locks`, never a sleep), the two pausers, and `close`. Every pauser and every request sent through `send` is registered with the harness. (2) An `afterEach` that the harness registers itself. It cleans up first, in a `finally`, whatever the test did: open every gate, restore every spy, wait (bounded) for every registered request to settle, then from the observer roll back any pooled backend still `idle in transaction` or waiting (`pg_terminate_backend`), letting the pool open a fresh connection. Only then does it fail the test if any of that had to act, or if `serverErrors` holds a `40P01` the test didn't declare. (3) `test:postgres-locks` runs each race file in its own `bun test` process, so state can't leak between files either. (4) `backend/src/__tests__/race-suites-guard.test.ts` (regular suite) finds the race files by content, not name: every test file that reads `POSTGRES_LOCK_TEST_URL` or imports the harness must be in `test:postgres-locks`, and every file in the script must exist. The existing six suites move onto the harness in the same PR. |
| Lock order | n/a: no runtime lock. |
| HTTP result | n/a: no request path changes. |
| Test | `backend/src/test-helpers/__tests__/race-harness-two-connections.test.ts`, gated like the others and listed in `test:postgres-locks` (the guard above fails otherwise). (a) "a case that throws while paused fails, and the next case can use the pool": it spawns `bun test` on a fixture, `src/test-helpers/__tests__/fixtures/leaky-race.fixture.ts` (not a `*.test.ts` name, so no normal run picks it up), with the same environment. The fixture's first case pauses a request inside its transaction and then throws. Its second case sends a request that writes the row the first one locked and expects 200 within the bound, and checks that no spy is left. The parent asserts the exit code is non-zero, the output names the first case and the leak, and the second case passed. (b) "waitingOn sees a connection blocked on a row lock". `race-suites-guard.test.ts` runs in the regular suite: "every race file is in test:postgres-locks". |
| Size | M |
| Verdict | Fix, first: G1 to G7 build their tests on it. |

## Summary

| Gap | Pool 1 | Fix or cut | Lock | Result | Size |
|---|---|---|---|---|---|
| G1 storage config | yes | fix | preferences `FOR NO KEY UPDATE`; conditional save | waits; existing 400 or 409; one new 409 message | M |
| G2 last role manager | no | fix | advisory `role-managers` | existing 409 (roles), existing 403 (disable) | S |
| G2 duplicate role names | no | cut | n/a | n/a | n/a |
| G2 vehicle grant to departing member | no | cut (inert) | n/a | n/a | n/a |
| G3a share transitions, accept vs car delete | no | fix | car `FOR SHARE`, then share `FOR UPDATE` | waits; existing 409 | S |
| G3b financials toggle | yes | fix | same, checks on the locked row | existing 409, 400 or 403 | (in G3) |
| G3 open-invite cap overshoot | yes | cut | n/a | n/a | n/a |
| G4 policy and term deletes | no (409: yes) | fix | covered cars `share`; footprint check | waits; existing 409 | S |
| G4 claim fast delete | no | cut (no cycle) | n/a | n/a | n/a |
| G5 replace restore vs split edits and acceptance | no | fix | preferences, cars by id `FOR UPDATE`; row kept; car before transfer | waits; existing 409 | M |
| G6 coordinate-only trip edits | yes | cut | n/a | n/a | (XS) |
| G7 receipt during car delete | no | fix | car `FOR UPDATE`, owner-checked delete; moves lock both cars first | waits; existing 404 or 409 | M |
| G8 race harness | no | fix | n/a | n/a | M |

vr-82as total: about XL, in one PR. G8 is built first, then G1 to G7.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Per-row locks, advisory locks and conditional writes with existing statuses. No version columns, retries or new status codes; one new 409 message (G1). | two-way | Unmerged design; a later PR can add a protocol. | Nothing. |
| D2 | The last-role-manager guard is a server-wide advisory lock, `writerLock('role-managers')`, not a lock on the `server_settings` row. | two-way | Swap the helper body, one function. | Nothing. Server-scope role writes are rare, so a global lock costs nothing in practice. |
| D3 | Provider create and delete run their whole change, including the provider row, the last-copy check and the config, in one transaction under the preferences row lock. The settings save stays outside a transaction and sends one pipelined conditional `UPDATE` that compares `storage_config` and checks ownership. | two-way | Edit three routes. | Nothing. Making the `photo_refs` delete part of the transaction drops today's best-effort warning path. |
| D4 | The share row and the transfer row join the shared order after vehicles. Share transitions lock the car `FOR SHARE` in their existing read; acceptance swaps two lock targets. | two-way | Edit two helpers and the convention doc. | A future share or transfer path must not write a car's child rows before locking the car. |
| D5a | Replace restore locks preferences and the account's cars in id order before wiping, keeps the preferences row and updates it from the backup, and `writeAtScale` callers read the scale through `getOrCreate`. Supersedes vr-xisg's statement order for replace. | two-way while unmerged | Edit this design. | Nothing. |
| D5b | After ship, removing guard 2 or 3 of G5 (the kept preferences row, the ensured row before `writeAtScale`). | **one-way** | Money written at the wrong scale can't be told apart afterwards, the vr-xisg D4b argument. Reversible only together with an equivalent guard. | Removing them alone. |
| D6 | Policy and term deletes lock the snapshot's cars and refuse with `CARS_CHANGED` when the covered set grew, rather than re-reading and locking again. | two-way | Replace the refusal with a re-plan later. | Nothing. |
| D7a | This design's G7 choices: the car delete takes the car `FOR UPDATE` in its pipeline and checks the owner in its own statement; a move locks its old and new car before anything else. | two-way while unmerged | Edit this design. | Nothing. |
| D7b | After ship, removing the G7 guards (the pipelined car lock, the owner-checked delete and photo gate, or the old-car lock on moves). | **one-way** | A receipt row and its stored file lost in the race, or another account's car deleted, can't be recovered by a code rollback. Setting the per-process pool default back to 1 doesn't help either: multi-instance deployments stay exposed. Reversible only together with equivalent protection. | Removing them alone. |
| D8 | Cut G6, duplicate role names, inert vehicle grants, the invite-cap overshoot and the claim fast delete, each with its reason above. | two-way | Each can be a later ticket. G6's exact fix would be one-way, a migration. | Nothing now. |
| D9 | Race tests share one harness with unconditional cleanup, run one process per file, and a content-based guard keeps the script complete. | two-way | Test code only. | Nothing. |
| D10 | `DATABASE_POOL_SIZE` moves from 1 to 4 only after the checklist below, in its own PR after vr-82as. | **one-way** | Self-hosters who relied on the default get 4× the connections per instance. Small managed Postgres plans (about 20 to 25 `max_connections`) can run out with several instances, and going back needs a release and an `.env` change on their side. | Being able to change the default quietly. It needs a release note and TPM approval. |
| D11 | vr-82as ships as one PR (harness plus G1 to G7), and the default flip is a separate ticket. | two-way | Re-slice before the build starts. | Nothing. |

## Before the default moves to 4

- [ ] vr-82as is merged with every "fix" gap in the summary table closed. The cut gaps are listed
      as known limits in `docs/architecture.md`, next to the pool paragraph.
- [ ] `docs/conventions/QueryPerformance.md` item 11 documents the order above: `role-managers`,
      the share and transfer rows after vehicles, provider rows under preferences, the implicit
      `FOR KEY SHARE` of a foreign key insert, and `orderBy` for an ordered lock target.
- [ ] Every fixed gap has a two-connection test in `test:postgres-locks` at pool 4. Each one failed on
      dev (shown in its PR) and passes with the fix, except the cases marked as guarding the fix
      itself. `race-suites-guard.test.ts` and `race-harness-two-connections.test.ts` are green.
- [ ] `test:postgres-locks` passes 20 times in a row against a real Postgres, with no flake and no
      unexpected `40P01`. The loop and its output go in the flip PR. Dev CI shows no failure of that
      step in the two weeks before the flip.
- [ ] The Chromium e2e suite passes once against Postgres with `DATABASE_POOL_SIZE=4`, recorded in
      the flip PR. No other suite runs the app on a real server with more than one connection.
- [ ] Every Postgres query budget is unchanged (`query-budgets.test.ts` green on Postgres), and
      `PUT /api/v1/settings (storage settings)` is budgeted at 3 or fewer. The pool changes which
      connection runs a statement, not how many statements there are.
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
- Single-statement car writes during a replace (the rest of vr-xisg's "Restore against car writes").
  G5's kept preferences row means they now see the restored currency instead of the default, but
  this HLD doesn't test that path on its own.
- Raising the 64 maximum, or per-route connection limits.
