# HLD: close the remaining overlap gaps for Postgres pools above 1

Status: proposed. Ticket: vr-82as (issue #3354). Area: backend (insurance, sync, transfers,
expenses, settings) and backend tests. Design ticket: vr-kxyn. Audited against `dev` at 20919aa
(#3511).

## Problem

vr-am1m (#3504) added the transaction guards and kept `DATABASE_POOL_SIZE` at 1 by default
(`backend/src/whole-number-setting.ts:15`). Sizes above 1 are documented as experimental until
vr-82as lands (`docs/deployment.md:112`, `docs/architecture.md:183-184`,
`backend/.env.example:12`). The vr-wf3 and vr-am1m reviews waived eight gaps. Since then, dev has
closed several of them, with `*race-server.test.ts` suites on a real pooled server. This HLD
checks each gap against dev, and for each one still open gives the smallest guard, its error, its
test and its size, or cuts it with a reason.

Each gap says whether it is **reachable at pool 1**: one backend instance with
`DATABASE_POOL_SIZE=1`, the default deployment. At pool 1 a transaction or `pipeline` holds the
only connection, so two transactions never overlap, and statements outside a transaction wait for
it (`docs/architecture.md:186-198`). Two kinds of gap are still reachable at pool 1:

- **Read, then write in another statement**, with no transaction around both. Another request's
  statements can run in between, on SQLite as well.
- **Overlapping transactions across instances.** Several instances at pool 1 already overlap like
  one instance with a bigger pool. "No" below means "not on one instance". Every "no" gap is
  reachable today on a multi-instance Postgres deployment, so it is worth fixing whatever the
  default.

## Goals and non-goals

- Goal: each open gap is fixed with a per-row lock or a conditional write that follows the shared
  order, or it is cut with a reason.
- Goal: no new status codes and no new messages. A lost race gets a 404 or 409 the route already
  returns, or the request waits.
- Goal: no budgeted route gains a round trip. A new lock joins an existing lock statement or
  pipeline, or runs on a path with no budget. Each section counts.
- Goal: every fixed gap has a race test that fails on dev and passes with the fix. A test that
  guards a guard already on dev, and so passes on dev, says so.
- Non-goal: no new protocol: no version columns, retry loops, `SERIALIZABLE` or queues.
- Non-goal: no migration, schema, API or backup-format change.

## Where dev stands

| Gap | On dev | What is left |
|---|---|---|
| G1 storage config | Closed. Create, delete and the settings save each run under the preferences row lock. | One race test (XS). |
| G2 last role manager | Closed. `keepingARoleManager` takes the `role-managers` key first. Duplicate role names are closed too. | One race test (XS). |
| G3 shares | Closed. Transitions and the financials toggle lock the car, then the share row, and recheck. | One race test (XS). |
| G4 insurance fast deletes | **Open.** The policy and term deletes lock no car. | Guard and tests (S). |
| G5 replace restore | (a) closed: the restore locks preferences, then the cars by id, before the wipe. (b) and (c) **open**. | Two guards and tests (S). |
| G6 coordinate-only trip edits | Closed for the race: the edit's `WHERE` compares `updated_at`. | One table row in an existing test (XS). |
| G7 receipt during a car delete | The car-delete side is closed (car lock, owner-checked delete). **Open**: the move locks only the new car. | Guard and tests (S). |
| G8 race harness | Mostly built (`postgres-server-app.ts`). | Shared deadlock check and a script guard (S). |

## Shared lock order

As documented in `docs/conventions/QueryPerformance.md:25` and built on dev:

```
role-managers (advisory, server-wide; only ever alone)
  → account-currency:<userId> (advisory, lockAccountMoney)
  → preferences
  → vehicles by id
  → share row | policy → term
  → provider rows, photo_refs (only under preferences)
```

vr-82as adds one rule: **the transfer row ranks after vehicles**, like the share row. Transfer
acceptance locks the transfer before the car today (`rowsReadByMove`,
`backend/src/api/transfers/accept.ts:324-338`); G5 swaps the two targets. Share, transfer and
policy rows are never held together.

**Implicit car locks count.** Deleting a car takes `FOR UPDATE` on it and then cascades into, or
nulls, its child rows, such as `vehicle_transfers.vehicle_id` (`ON DELETE set null`,
`backend/drizzle-pg/0033_vehicle_transfers.sql:18`). A transaction that holds a child row and then
waits on the car takes the car out of order.

## G1. Storage config

**Gap.** Provider create, provider delete and the settings save each read
`user_preferences.storage_config`, changed it in JS and wrote it back with no lock around the read
and the write. Two creates lost one provider's categories, two deletes of a photo's only two copies
both passed the last-copy check, and a save could put a deleted provider back as a default.

| | |
|---|---|
| Reachable at pool 1 | **Yes** before the fix: reads and writes were separate statements. |
| State on dev | **Closed.** Create: `insertProvider` is one transaction: the `provider:<user>:<domain>:<type>` key, the duplicate check, the insert and `addStorageDefaults` under `heldPreferences`, which ensures the row, locks it `FOR NO KEY UPDATE` and reads it again (`backend/src/api/providers/create-provider.ts:10-38`, `storage-config.ts:17-50`). A failed config write rolls the provider back. Delete: one transaction: preferences `FOR NO KEY UPDATE`, the provider row `FOR UPDATE`, the last-copy check, the config cleanup, the `photo_refs` delete, the provider delete and the backup cleanup (`providers/routes.ts:418-431`). Settings save: `saveStorageConfig` merges and validates under the same lock (`storage-config.ts:52-63`, called at `settings/routes.ts:379-383`). |
| Guard | None to add. |
| Lock order | preferences → provider rows and `photo_refs`. |
| HTTP result | Second create or delete waits. Of two unforced deletes of the only two copies of a photo, one gets the existing 409 "1 photo is stored only in this storage…" with `photosOnlyHere: 1`. A save naming a provider deleted meanwhile gets the existing 400 "Provider '…' not found or does not belong to this user". |
| Test | On dev: `provider-create-race-server.test.ts` (four cases, including "two storage providers added at once both get photo settings" and "a storage settings save while a provider is added keeps the settings of the new provider"), `backup-merge-race-server.test.ts`, and T10/T10b in `restore-currency-two-connections.test.ts`. Add to `provider-create-race-server.test.ts`: "two deletes of a photo's only two copies: one is refused and the photo keeps a copy". One photo with active refs on A and B; `whileHolding` the preferences row `FOR UPDATE`; send both deletes; release. Statuses `[204, 409]`, one active ref left. It guards the guard on dev and passes there. |
| Size | XS (one case) |
| Verdict | Done on dev; add the case. |

Cut: **a `providerDefaults` save that races a provider delete.** The save checks ownership
(`assertDefaultsOwned`, `settings/routes.ts:300-302`) and merges later, and the delete's
`cleanupProviderDefaults` runs after its transaction (`providers/routes.ts:432`), so a deleted id
can be left as a default. It is inert: `resolveProvider` falls back to the first usable provider
when the default isn't one of them (`own.find(…) ?? own[0]`, `providers/resolve.ts:139`).

## G2. Roles: the last role manager

**Gap.** `keepingARoleManager` counts role managers before and after a change and refuses if the
count went to 0. Two overlapping removals each saw 2 before and 1 after in their own snapshot, so
both committed and nobody could manage roles. Mutual disables raced the same way.

| | |
|---|---|
| Reachable at pool 1 | **No.** Both sides are whole transactions. Reachable across instances. |
| State on dev | **Closed.** `lockKey(tx, 'role-managers')` is the first statement of the transaction (`backend/src/permissions/role-managers.ts:46-58`), used by role writes (`roles/routes.ts:75`), account disable (`admin/users.ts:192`) and signup (`signup/routes.ts:211`). On SQLite the key is a no-op and the single writer serializes. |
| Guard | None to add. |
| Lock order | `role-managers` first, and no other lock is taken before it. |
| HTTP result | Mutual removal: the second waits and gets the existing 409 "At least one person must keep the permission to manage roles". Mutual disable: the second waits, `refuseOutranking` finds its actor off, and it gets the existing 403, the contract pool 1 already shows (`admin/__tests__/admin-users.test.ts:312-321`, `[200, 403]`). |
| Test | On dev: `role-manager-race-server.test.ts`, "two removals of each other at once leave someone who can manage roles". Add: "two admins turning each other off at once leave one of them on", with `meetingPoint(2)` inside both disables, expecting `[200, 403]` and one account enabled. Guards the guard; passes on dev. |
| Size | XS |
| Verdict | Done on dev; add the case. |

Also closed on dev: **duplicate role names**, by the `role-names:<scope>:<owner>` key
(`roles/routes.ts:199-207`, tested by "two roles with one name made at once" in
`role-edit-race-server.test.ts`).

Cut: **a vehicle-scope role given to a member while their share is revoked.** The leftover
assignment is inert: vehicle grants apply only to current members
(`member ? grantsOn(vehicleId) : …`, `permissions/grants.ts:667`).

## G3. Shares

**Gap.** Share transitions read the share with a plain `SELECT` and then updated it, so a revoke
during an accept could overwrite `accepted` with `revoked` without ending the membership. The
financials toggle checked a share read outside its transaction. An accept could also deadlock with
a car delete.

| | |
|---|---|
| Reachable at pool 1 | Transitions: **no** (one transaction each). Financials toggle: **yes** before the fix (read outside the transaction). |
| State on dev | **Closed.** `transitionShare` first runs `lockShareAsSeen`: the car `FOR KEY SHARE`, then the share `FOR NO KEY UPDATE`, in one statement. Then it re-reads, compares with what it saw, and updates with `status` and `level` in the `WHERE` (`shares/routes.ts:106-143`, `shares/financials-change.ts:82-98`). The toggle calls `lockedShare` (car, member and actor, then the share) and runs its checks on the locked row (`financials-change.ts:22-47`, `shares/routes.ts:564`). |
| Guard | None to add. |
| Lock order | vehicles → share row. The car delete's `FOR UPDATE` conflicts with the transition's `FOR KEY SHARE`, so it waits on, or is waited on by, the transition before either holds anything else. |
| HTTP result | The second transition waits and gets the existing 409 "This share changed in the meantime. Reload and try again", or applies on the fresh row. The toggle: the existing 409 "This share is no longer active", 400, or 403. |
| Test | On dev: `share-transition-race-server.test.ts` (including "an accept and a revoke at once: one wins, and access matches the final status") and `share-financials-race-server.test.ts` (including "showing money while the car is deleted: both finish"). Add to the transition suite: "an accept while the car is deleted: both finish", `whileHolding` the car `FOR UPDATE`, then send the accept and the car delete; the delete gets 200, the accept the 409 or a 404, and `pg_stat_database.deadlocks` for the race database is unchanged. Guards the guard; passes on dev. |
| Size | XS |
| Verdict | Done on dev; add the case. |

Cut: **the open-invite cap can go over by one** (`refuseOverOpenInvites`, `shares/routes.ts:91`,
:334). The cap limits abuse, the per-user rate limiter applies first, and the worst case is one
extra pending invite.

## G4. Insurance fast deletes

**Gap.** The policy delete and the term delete lock preferences (`key share`), the policy and its
terms, but **no car**:

- `deletePolicyFast` → `deleteWithChildren` → `policyWriteLocks(userId, id)` with no cars
  (`backend/src/api/insurance/repository.ts:442-452`, `fast-routes.ts:163-170`);
- `deleteTermFast` → `planDeleteTerm`, which returns `activeCars: []` (`write-plan.ts:401`).

The slow paths are the same (`lockPolicyForWrite(user.id, id)`, `insurance/routes.ts:328` and
:490). The delete statement removes the terms' premium expenses, then through the cascade the
terms' `insurance_term_vehicles`, coverages and claims (`policyDeleteStatement`,
`write-statement.ts:502-512`). A hand-over locks the car first and then deletes that car's
`insurance_term_vehicles`, coverages, claim links and premium expenses
(`transfers/accept-records.ts:240-251`). The delete holds expense rows and waits on
`insurance_term_vehicles`; the hand-over holds those and waits on the expense rows. That is a
`40P01`, and one side fails with a 500. Both roll back, so nothing is lost.

Dev already tests that a policy delete which waits on a term being added for a **new** car removes
that term too, with `[201, 200]` ("a policy delete that waits on an added term also removes the
premium of that term", `term-race-server.test.ts`). The guard must keep that 200, so it can't
refuse when the covered cars grow.

| | |
|---|---|
| Reachable at pool 1 | **No.** It needs a hand-over running at the same moment. Reachable across instances. |
| Guard | (1) Both fast deletes pass the cars of the permission snapshot (`policyAtCheck`, `insurance/access.ts:100-102`; every car of every term for the policy delete, that term's cars for the term delete) to `policyWriteLocks`, which puts them as `share` locks between preferences and the policy (`write-statement.ts:490-500`). They don't go in `activeCars`, so a term on an archived car can still be deleted. (2) The fast delete statement only deletes when the covered cars are within the locked set: the policy delete's `own` CTE adds `policyCarsWithin(snapshot)` (`details-guard.ts:129-132`), and the term delete adds the same check for that term. On a miss it deletes nothing and returns `null`, and the route falls to the slow path, as it already does when the fast path returns nothing. (3) The slow path reads the covered cars again, then calls `lockPolicyForWrite` with them in a new transaction, so cars still come before the policy. After the lock its existing re-read (`findById`, `routes.ts:329`; `deleteTerm` for a term) compares the covered cars with the locked set. They can differ only if a second term write added a car in between, and then it throws the existing `CARS_CHANGED` 409. |
| Lock order | preferences → vehicles by id (sorted) → policy → term. |
| HTTP result | 200, after waiting for a hand-over in progress. A car added meanwhile: still 200, through the slow path. The existing 409 "The cars on this policy changed while this was being saved. Reload and try again" only when cars are added twice during one delete. A policy or term deleted meanwhile: the existing 404. |
| Test | Add to `term-race-server.test.ts`. (a) "a policy delete waits for a hand-over's car lock" and "a term delete waits for a hand-over's car lock": `whileHolding` a covered car `FOR NO KEY UPDATE`, as the hand-over does; the delete is blocked (`untilBlocked(1)`); release; 200. On dev nothing waits and `untilBlocked` throws "the race never formed". (b) "a policy delete that meets a term added for a new car waits for that car's hand-over": pause the delete after its permission read (a pauser before `insurancePolicies.deleteWithChildren`), add a term for car B and see 201, then `whileHolding` B `FOR NO KEY UPDATE` with the resumed delete as the run. The fast statement misses, the slow path locks B and is blocked; release; 200, and B's links are gone. On dev the delete never waits on B and `untilBlocked` throws. The existing "a policy delete that waits on an added term…" must stay `[201, 200]`. |
| Budget | `DELETE /insurance/:id` and `/terms/:termId` keep their counts: the cars join the existing lock statement, and the footprint check is a predicate in the existing delete statement. The slow path runs only on a miss. |
| Size | S |
| Verdict | Fix. |

Cut: **the fast claim delete** (`deleteClaimInOneStatement`, `fast-writes.ts:85-100`). It deletes
the claim and its photos. The hand-over only sets `insurance_claims.vehicle_id` to null and never
waits on anything the claim delete holds, so there is no cycle. Either order ends correctly.

## G5. Split legs and acceptance during a replace restore

**Gap (a), deadlock with a split edit.** Closed on dev. `lockAndCheckCurrency` takes the account
money key, then `lockAccountRowsForRestore`: the preferences row `FOR UPDATE`, then the account's
cars `FOR UPDATE` in id order, in its own statement (`backend/src/api/sync/restore-currency-guard.ts:61-73`,
`backend/src/db/row-locks.ts:138-155`). A split edit locks preferences `FOR KEY SHARE`
(`writeAtScale`, `settings/repository.ts:112-121`), then its cars. Both follow the shared order.
Tested by "a split edit during the restore waits for it and both finish" in
`restore-split-race-server.test.ts`.

**Gap (b), wrong scale, replace first.** Still open. For a USD account, a replace restores a JPY
backup that carries preferences. The wipe deletes the preferences row whenever the backup has one
(`deleteUserData`, `restore.ts:584-586`), and the import inserts a new row (`restore.ts:1037-1047`).
A split edit that read the old scale waits in `lockedMoneyScale` on the old tuple. After the commit
that tuple is gone, so `ownerCurrency` returns the USD fallback (`row-locks.ts:122-124`) and the
check passes. The edit's next statement sees the restored cars and writes 1,200 minor units for a
request of 12, shown as ¥1,200. A second path: in an account with no preferences row, `moneyScale`
reads no row (`settings/repository.ts:99-102`), so `lockedMoneyScale` locks nothing, and a replace
can commit between it and the edit's write.

**Gap (c), transfer acceptance.** Still open. Acceptance locks the offering owner's and the
recipient's preferences `FOR KEY SHARE`, then the transfer row, then the car (`moveLocks`,
`accept.ts:340-349`). When the owner has a preferences row, the restore's `FOR UPDATE` on it makes
acceptance wait before it holds anything, so there is no cycle. When the owner has **no** row,
acceptance takes the transfer and then waits on the car the replace holds. The replace's car delete
sets the pending transfer's `vehicle_id` to null, so it waits on the transfer. That is a `40P01`.
G7's car delete meets the same cycle.

| | |
|---|---|
| Reachable at pool 1 | **No.** All sides are transactions. Reachable across instances. |
| Guard | (1) `lockAccountRowsForRestore` returns whether it locked a preferences row. When it did, `deleteUserData` keeps that row, and the import writes the backup's preferences onto it with a plain `update … where user_id = $1`, setting every column the backup row carries. The replace has held that row `FOR UPDATE` since before the wipe, so nothing else changed it, and a waiter reads the new version, never a missing row. When it locked none, nothing changes: the wipe has no row to delete and the import keeps today's plain insert, so a default row committed after the wipe still conflicts and rolls the replace back with the "records that conflict" 409 (T5b; `docs/conventions/BackupRestore.md:190-192`). Never an upsert: on that path it would overwrite the late default row with the backup's currency and leave the car written at the old scale outside the wipe, for a later currency change to rescale wrongly. (2) `moneyScale` reads through `getOrCreate`, so `writeAtScale`'s `FOR KEY SHARE` always has a committed row to hold, and a replace waits for the edit instead of running between its check and its write. When the row exists this is the same single `SELECT`. (3) Acceptance swaps two targets in `rowsReadByMove`: `vehicleRow(car)` before the `vehicle_transfers` row. |
| Lock order | account-currency → preferences → vehicles by id → rows the wipe deletes. Acceptance: preferences (`key share`) → car → transfer → the rest of `moveLocks`. |
| HTTP result | No new error. (b) A split edit that waited on a replace into another scale gets the existing 409 "The currency changed while this was being saved. Reload and try again". With the same scale, it gets the existing 409 from `carChangedHands` if its cars were replaced, or saves. (c) An acceptance that waited on a replace or a car delete gets the existing 409 "This offer changed in the meantime. Reload and try again." The replace returns its normal result, except that in an account with no row, a default row created after its lock (by guard 2's `getOrCreate`, as by T5b's car create) rolls it back with the existing "records that conflict" 409. |
| Test | Add to `restore-split-race-server.test.ts`. (b) "a split edit that waits on a replace into another currency is refused": a USD account, a JPY backup of the same cars and split group; `whileHolding` the preferences row, send the replace, then the split edit for 12; release. The edit gets the currency 409, and every leg has the backup's amount. On dev the edit gets 200 and a leg holds 1,200. (b') "a split edit in an account with no settings row holds the replace off": no preferences row, a JPY backup of the same cars and group; pause the edit after its scale check and before it locks its cars (a pauser before `expenses.updateSplitExpense`), send the replace, `untilBlocked(1)`, resume. Both finish and every leg has the backup's amount. On dev the replace doesn't wait (nothing holds a row yet), `untilBlocked` throws, and once resumed the edit writes 1,200 into the restored group. (c) "an acceptance and a replace by an owner with no settings row both settle": a pending offer of car A, no preferences row; `whileHolding` car A `FOR UPDATE`, send the replace and the acceptance; release. The replace succeeds, the acceptance gets the 409, and `pg_stat_database.deadlocks` is unchanged. On dev the pair deadlocks. (b'') T5b, "a replace that meets a default row rolls back, and a car written after the wipe keeps its amount" in `restore-currency-two-connections.test.ts`, is an acceptance test of guard 1 and must stay green unchanged: the replace gets the 409, the late car keeps 5,000 minor units, and the queued yen change rescales it to 50. It passes on dev and fails if the no-row path upserts. (b''') "a replace that locked a settings row writes the backup's currency onto it": a USD account with a row and a KWD backup; afterwards the account has one preferences row and its currency is KWD. The existing T1 to T10 in that suite must stay green, T5, T5b and T6 (no settings row) in particular. |
| Budget | Restore routes are jobs with no budget. `writeAtScale` callers keep their count when the row exists. Acceptance's lock statement is reordered, not extended. |
| Size | S |
| Verdict | Fix (b) and (c). |

## G6. Coordinate-only trip edits

**Gap.** The trip edit's checks (`asSeen`, `sameTrip`, `backend/src/api/trips/service.ts:284-304`)
compare odometers, date and driver, and an edit that changes only coordinates takes no car lock
(:344). So a coordinate edit read before a newer edit could overwrite it.

| | |
|---|---|
| Reachable at pool 1 | **Yes**: the edit reads the trip in one statement and writes in another. |
| State on dev | **Closed for the race.** Both write paths add `unchangedSince(existing)`, which compares `updated_at` among other columns (`service.ts:326`, :553, :634-646). Any edit that commits between the read and the write bumps `updated_at`, so the later write changes nothing and returns `STALE_TRIP`. |
| Guard | None to add. |
| HTTP result | The existing 409 "This trip changed while saving. Reload and try again." (`service.ts:507-509`). |
| Test | On dev: "two ${field} edits made from the same reading: one saves, the other is refused" in `trip-edit-race-server.test.ts`, for `note`, `purpose`, `startLocation` and `tripDate`. Add one row for a coordinate field (`startLatitude`) to that `stale` list. Guards the guard; passes on dev. |
| Size | XS |
| Verdict | Done on dev; add the row. |

Cut: **`loc_precision` per point.** It is one column for both points
(`backend/src/api/location/point.ts:64-80`), so after two sequential edits it can describe only the
last point written. That is a model limit, not a race. Rounding happens at write time with the
author's own precision, and only the author can set coordinates (`authoredCoordinates`, :82-88), so
no point is stored more exact than its author allows. A column per point needs a migration, not
worth it here.

## G7. A receipt on an expense that moves to another car during a car delete

**Gap.** The car delete is closed on dev: `deleteInOneStatement` is a `writeUnderLocks` pipeline
that locks the car `FOR UPDATE` by id, then deletes it with `user_id = $owner` in the statement and
gates `gone_photos` on `gone_vehicle` (`backend/src/api/vehicles/repository.ts:62-84`). When no car
is deleted it throws the existing 404 before the route deletes any stored file
(`vehicles/routes.ts:672-674`). So a delete that waited through a hand-over deletes nothing.

Still open: **the move locks only the new car.** Moving an expense to another car checks only the
destination (`stillOwnedBy` → `ownsCar(data.vehicleId)`, `expenses/repository.ts:515-517`), on the
fast path (`updateIfUnchanged`, :679-699) and the fallback (`update`, :701-745, whose odometer check
locks only the destination, `odometer-order.ts:116-123`). If the move has updated the expense but
not committed when the delete locks the old car, the lock succeeds at once, and the delete
statement's `doomed` CTE comes from a snapshot where the expense is still on the old car. The
cascade waits on the expense row, then sees it on the new car and spares it, but the photo rows in
`doomed` are deleted and their files removed. The moved expense loses its receipt row and file,
which can't be recovered.

| | |
|---|---|
| Reachable at pool 1 | **No.** Each side is one statement, pipeline or transaction. Reachable across instances. |
| Guard, fast move | When `vehicleId` changes, `ownsCars([seen.vehicleId, data.vehicleId], owner)` replaces `ownsCar(new)`, and `expenses.vehicle_id = seen.vehicleId` joins the same `WHERE`. `ownsCars` sorts the ids. The car locks are taken while the expense row is filtered, before the `UPDATE` locks it. `seen` gains `vehicleId` from the expense the route already read. |
| Guard, fallback move | When `vehicleId` changes, the transaction's first locking statement is `lockVehicles(tx, [current.vehicleId, data.vehicleId])`, both cars sorted. `storedVersion` reads `vehicleId` for this. The odometer check then runs as the existing `assertOdometerInOrderLocked` (`odometer-order.ts:125`), and the `UPDATE` adds `expenses.vehicle_id = current.vehicleId`. A move that finds the expense on another car by then changes nothing and gets `refusedEdit`'s existing answer. |
| Lock order | vehicles by id. With G5 guard 3, a car delete and an acceptance of that car both take the car first. |
| HTTP result | The delete: 200 after waiting for a move in progress, with the moved receipt kept. A move that arrives after the delete's lock: the existing 404 or the `carChangedHands` 409. A move whose expense changed car meanwhile: the existing 409 (`ExpenseChangedError`). |
| Test | Add to `source-delete-race-server.test.ts`. (a) "a receipt survives when its expense moves during a car delete": a fallback move (with `mileage`) of expense e from A to B, paused after `expenses.update` returns (a pauser after), so its `UPDATE` is done and its `writeAtScale` transaction is still open; send `DELETE /vehicles/A`, `untilBlocked(1)`, resume. The photo and its `photo_refs` still belong to e on B, and no stored object was deleted. On dev the delete's car lock doesn't wait, its snapshot still has e on A, and the receipt row and file are gone. (b) "moving an expense waits on a lock of its old car", fast path and fallback (with `mileage`): `whileHolding` car A `FOR UPDATE`; `PUT /expenses/:id` with `vehicleId: B` is blocked; release; 200. On dev it doesn't wait. (c) "two opposite mileage-bearing moves both finish": e1 from A to B and e2 from B to A at once; both 200, deadlock count unchanged. Guards the new lock set; passes on dev, where neither move locks its source. (d) "a car delete that waits through a hand-over deletes nothing": `whileHolding` `update vehicles set user_id = $recipient where id = $A`; send the delete; release; 404, the car, its expenses and photos remain. Guards the guard on dev; passes there. (e) "a car delete and an acceptance of that car both settle": `whileHolding` the transfer row, send both, release; deadlock count unchanged. Fails on dev until G5 guard 3. |
| Budget | `PUT /expenses/:id` adds predicates to its existing statement on the fast path. The fallback has no budget, and its lock replaces the odometer check's own lock. `DELETE /vehicles/:id` is unchanged. |
| Size | S |
| Verdict | Fix: it loses user data silently. |

## G8. Harness and isolation for race tests

**Gap.** Each race suite copied its own setup and pausers, cleanup ran only on success, and nothing
kept `test:postgres-locks` complete.

| | |
|---|---|
| Reachable at pool 1 | **No.** Test infrastructure, not a runtime path. |
| State on dev | Mostly built. `backend/src/test-helpers/postgres-server-app.ts` gives each suite its own database (`vroom_race_<uuid>`), a pool of 4 and a side connection, and `raceOn`, `whileHolding`, `untilBlocked` (bounded polling, never a fixed wait for the lock) and `meetingPoint`. `whileHolding` commits its holder on every path. The script picks up every `*race-server.test.ts` by name (`backend/package.json:38`). The older `*-two-connections` suites release their pausers in `finally`. |
| Guard | (1) Move `deadlocks()` (`pg_stat_database.deadlocks` for the race database), now private to `restore-share-race-server.test.ts`, into `ServerApp`, so the G3, G4, G5 and G7 cases share one check. (2) A new regular-suite test file in `backend/src/__tests__/`, named `race-suites-guard` with the usual test suffix: every test file that imports `postgres-server-app` or reads `POSTGRES_LOCK_TEST_URL` is matched by `test:postgres-locks`, by name or by the `race-server` suffix filter, and every file the script names exists. Today a race file with another name is skipped in CI without notice, because only that CI step sets the URL. |
| Lock order | n/a. |
| HTTP result | n/a. |
| Test | The new `race-suites-guard` file: "every race file runs in test:postgres-locks". To see it fail, rename a race file to drop the `race-server` suffix: the guard names it. |
| Size | S |
| Verdict | Fix (1) and (2). |

Cut: **one `bun test` process per race file.** Each suite already has its own database, and the
older suites restore their spies in `finally`. The 20-run loop in the checklist shows whether
anything still leaks between files; one process per file is the fix if it does.

## Summary

| Gap | Pool 1 | Status | Lock | Result | Size |
|---|---|---|---|---|---|
| G1 storage config | yes | closed on dev; add a case | preferences `FOR NO KEY UPDATE` | waits; existing 400 or 409 | XS |
| G1 `providerDefaults` vs delete | yes | cut (inert) | n/a | n/a | n/a |
| G2 last role manager | no | closed on dev; add a case | `role-managers` key | existing 409 or 403 | XS |
| G2 duplicate role names | no | closed on dev | `role-names` key | existing 409 | n/a |
| G2 vehicle grant to departing member | no | cut (inert) | n/a | n/a | n/a |
| G3 shares | no; toggle yes | closed on dev; add a case | car, then share | existing 409, 400 or 403 | XS |
| G3 open-invite cap overshoot | yes | cut | n/a | n/a | n/a |
| G4 policy and term deletes | no | **fix** | covered cars `share`; footprint check, slow path on miss | waits; 200 | S |
| G4 claim fast delete | no | cut (no cycle) | n/a | n/a | n/a |
| G5a split edit vs replace | no | closed on dev | preferences, cars by id | waits | n/a |
| G5b wrong scale after replace | no | **fix** | a locked preferences row is kept and updated, no row keeps the plain insert; row ensured before `writeAtScale` | existing 409 | (in G5) |
| G5c acceptance vs replace | no | **fix** | car before transfer | existing 409 | S |
| G6 coordinate-only trip edits | yes | closed on dev; add a row | `updated_at` in `WHERE` | existing 409 | XS |
| G6 `loc_precision` per point | yes | cut (migration) | n/a | n/a | n/a |
| G7 car delete side | no | closed on dev; add a case | car `FOR UPDATE`, owner-checked | existing 404 | (in G7) |
| G7 move locks old car | no | **fix** | both cars sorted, first | waits; existing 404 or 409 | S |
| G8 race harness | no | **fix** (small) | n/a | n/a | S |

vr-82as total: about M, in one PR. G8 first, so the new cases use the shared deadlock check, then
G5 (G7's acceptance case needs its guard 3), G4 and G7, then the XS cases.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Per-row locks, advisory keys and conditional writes with existing statuses and messages. No version columns, retries or new codes. | two-way | Unmerged design; a later PR can add a protocol. | Nothing. |
| D2 | Treat G1, G2, G3, G5(a), G6 and the car-delete side of G7 as closed by dev, and add only the missing race cases for them. | two-way | Reopen a gap as its own ticket if a case fails. | Nothing. |
| D3 | G4 keeps dev's `[201, 200]` contract for a delete that meets an added term: a footprint miss falls to the slow path, which locks the fresh cars in a new transaction, instead of refusing with 409. | two-way | Swap the fallback for a refusal in one route. | Nothing. |
| D4 | The transfer row joins the shared order after vehicles; acceptance swaps two lock targets. | two-way | Edit one helper and the convention doc. | A future transfer path must not write a car's child rows before locking the car. |
| D5a | Replace keeps a preferences row it locked and updates it with the backup's preferences; with no locked row it keeps the plain insert and its conflict 409 (T5b). `moneyScale` reads through `getOrCreate`. | two-way while unmerged | Edit this design. | Nothing. |
| D5b | After ship, removing the kept preferences row or the ensured row before `writeAtScale`. | **one-way** | Money written at the wrong scale can't be told apart afterwards (vr-xisg D4b). Reversible only together with an equivalent guard. | Removing them alone. |
| D6a | A move to another car locks its old and new car, sorted, before anything else. | two-way while unmerged | Edit this design. | Nothing. |
| D6b | After ship, removing the old-car lock on moves, or the car delete's lock and owner-checked delete that dev already has. | **one-way** | A receipt row and its stored file lost in the race, or another account's car deleted, can't be recovered by a code rollback. Setting the per-process pool back to 1 doesn't help multi-instance deployments. | Removing them alone. |
| D7 | Cut the `providerDefaults` race, inert vehicle grants, the invite-cap overshoot, the claim fast delete, `loc_precision` per point and one process per race file, each with its reason above. | two-way | Each can be a later ticket. A per-point precision column would itself be one-way (a migration). | Nothing now. |
| D8 | A content-based guard keeps `test:postgres-locks` complete; the deadlock check moves into the shared harness. | two-way | Test code only. | Nothing. |
| D9 | `DATABASE_POOL_SIZE` moves from 1 to 4 only after the checklist below, in its own PR after vr-82as. | **one-way** | Self-hosters who relied on the default get 4× the connections per instance. Small managed Postgres plans (about 20 to 25 `max_connections`) can run out with several instances, and going back needs a release and an `.env` change on their side. | Changing the default quietly. It needs a release note and TPM approval. |
| D10 | vr-82as ships as one PR (G8, then G4, G5, G7 and the XS cases); the default flip is a separate ticket. | two-way | Re-slice before the build starts. | Nothing. |

## Before the default moves to 4

- [ ] T5b in `restore-currency-two-connections.test.ts` is green and unchanged.
- [ ] vr-82as is merged: G4, G5(b), G5(c), G7's move guard and G8 are fixed, and the XS cases for
      G1, G2, G3, G6 and G7 are in. The cut gaps are listed as known limits in
      `docs/architecture.md`, next to the pool paragraph.
- [ ] `docs/conventions/QueryPerformance.md` item 11 states the full order above: `role-managers`,
      the share and transfer rows after vehicles, provider rows under preferences, and the implicit
      car lock of a car delete's cascade.
- [ ] Every fixed gap has a race case in `test:postgres-locks` at pool 4. Each one failed on dev
      (shown in its PR) and passes with the fix, except the cases marked as guarding a guard.
      The new `race-suites-guard` test is green.
- [ ] `test:postgres-locks` passes 20 times in a row against a real Postgres, with no flake and no
      unexpected deadlock. The loop and its output go in the flip PR. Dev CI shows no failure of that
      step in the two weeks before the flip. If anything leaks between files, the cut "one process
      per race file" is built first.
- [ ] The Chromium e2e suite passes once against Postgres with `DATABASE_POOL_SIZE=4`, recorded in
      the flip PR.
- [ ] Every Postgres query budget is unchanged (`query-budgets.test.ts` green on Postgres).
- [ ] Docs updated in the flip PR: the `docs/deployment.md` env table (:112), the connections note
      (:637-642) and the release note (:831-835), with default 4 and "instances × 4 under
      `max_connections`" (for example at most 24 instances on a stock `max_connections = 100`);
      `docs/architecture.md:183-184` (drop "experimental"); and `backend/.env.example:12`.
- [ ] `DEFAULT_DATABASE_POOL_SIZE` (`whole-number-setting.ts:15`) and its test
      (`async-postgres-pool.test.ts:259`) change in the same PR.
- [ ] The release note tells self-hosters on small Postgres plans to set `DATABASE_POOL_SIZE`
      explicitly before upgrading.
- [ ] D9 is approved by the TPM.

## Out of scope

- Sheets automatic backup and the photo-staging step after a restore (`restore-photos.ts`).
- Single-statement car writes during a replace beyond the split edit. They take `ownsCar` on cars
  the replace deletes and re-creates, so they get `carChangedHands` today. G5 guard 1 means a
  waiter on the preferences row reads the restored currency, but this HLD doesn't test each write.
- Raising the 64 maximum, or per-route connection limits.
