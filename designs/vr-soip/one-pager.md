# vr-soip: account deletion lock order, and no hand-over onto a leaving account

Size S, area backend/auth. These are follow-ups to vr-lyul. Both problems fail safe today: one Postgres
request aborts with 40P01, or the purge stays blocked. The ticket asks for no new behaviour beyond its
four criteria.

## Problem

1. **Deadlock (Postgres).** Admin A schedules admin B for deletion. The schedule locks `users(B)` FOR
   UPDATE, then A's `sessions` row. At the same time admin B runs "Sign out everywhere" on A
   (`POST /admin/users/:id/sessions/end`). That deletes A's sessions (a row lock on them), then the
   audit insert takes an FK KEY SHARE on `users(B)`, its actor. The two requests wait on each other and
   Postgres aborts one with 40P01.
2. **Hand-over onto a leaver.** A transfer accepted after the recipient's deletion was scheduled
   (self-service or admin) leaves the leaver owning a car that is shared or has history. The purge
   then refuses for good. And a car accepted after grace start whose share rows are already gone
   could be deleted with the account, which nobody agreed to.

## Approach

### AC1: one lock order for the admin schedule and Sign out everywhere

The shared order is: per-user advisory lock (`lockAccountMoney(target)`) → `users` rows in id order →
`sessions`.

- New `auth/account-lock-order.ts`:
  - `userRowsInIdOrder([[id, strength], …])` sorts in JS, so both callers always build the same order
    for the same pair.
  - `lockForSignOutEverywhere(tx, actorId, targetId)` takes the advisory lock on the target, then
    KEY SHARE on `users` {actor, target} in id order. The route's session delete follows, so it is the
    sessions step. The audit FK KEY SHARE on the actor is then already held.
- `admin-deletion.ts` `locksAfterItsCars` keeps the existing steps (advisory → role managers and
  preferences → cars in id order → share rows). It then takes `users` {caller KEY SHARE, target
  UPDATE} in id order, then the target's sessions (UPDATE), then the caller's session (KEY SHARE). All
  of this goes in the same single `lockAll` statement as today, so the lock path makes no extra round
  trip.
- `admin/users.ts` sessions/end calls `lockForSignOutEverywhere` first in its transaction.
- Why this can't cycle: the two requests take different advisory keys (A vs B). Neither one takes the
  other's advisory key. Both reach `users` {A,B} in the same order before any session row. Whichever
  gets the conflicting `users` row first finishes, and the other waits while holding nothing the
  winner needs later.
- The self-service "sign out everywhere" in `session-routes.ts` only touches the caller's own rows
  (sessions, then KEY SHARE on its own `users` row for the account event). The schedule takes KEY
  SHARE on the caller's `users` row, which doesn't conflict with that. The two share one contended
  resource, the caller's session row, so they can't cycle. That route is left unchanged.

### AC2: refuse an acceptance onto an account with `deletion_due_at` set

- New `auth/pending-deletion.ts`: `AccountPendingDeletionError` (409, code `account_pending_deletion`)
  and a `pendingDeletionOf(userId)` SQL predicate.
- `transfers/accept.ts`:
  - The plan read gains a `pendingDeletion` flag. A pending account is refused early with the new 409,
    with no locks taken.
  - `moveLocks` adds `users(to)` FOR SHARE, last. That row lock is the transfer's existing lock
    statement, so the check is made under it. FOR SHARE conflicts with the self-service schedule
    (NO KEY UPDATE on its own row) and with the admin schedule (UPDATE). Whichever runs second waits
    for the first to commit.
  - The `acceptOffer` UPDATE gains `and not pendingDeletionOf(to_user_id)`. It is evaluated after the
    lock, so a schedule that committed while the accept waited is seen.
  - When the move affects 0 rows, the 409 `account_pending_deletion` or the existing 409 "offer
    changed" is chosen from a pending-deletion flag that the move statement itself returns. On
    Postgres that flag shares the write's snapshot, taken while `users(to)` is held, so the answer
    describes the state that refused the move even if a sign-in clears the deletion before the
    response. SQLite rereads inside the same write transaction.
- Neither schedule path changes. Schedule-first is caught by the predicate, and accept-first commits
  the move before the schedule reads.

### AC3: the purge never deletes a car accepted after grace start

- `deletion-purge.ts` `hasLinkedCar` gains a second clause, `acceptedNearOrAfterGraceStart`. It covers
  an owned car with an accepted transfer to the leaver whose `decided_at` can't be shown to be before
  grace start:
  - `decided_at >= deletion_requested_at - ACCEPT_CLOCK_MARGIN`, with a fixed margin of 24 hours;
  - or `decided_at` is NULL, as on a legacy-shaped row;
  - or `deletion_requested_at` is NULL, so the two can't be compared.

  `accept.ts` stamps `decided_at` at plan time, before its locks and the move commit, on both the old
  path and this one, so `decided_at` can trail the real move by up to one request's duration. The
  margin exceeds any request's duration, so an unknown order refuses. Only a car accepted more than
  24 hours before grace start is read as accepted before it, and it is still purged with the account
  as before. The cost: an account that received a car in the 24 hours before its deletion was
  scheduled stays blocked until the car is handed back. The purge refuses rather than deletes, so no
  data is lost. How `accept.ts` stamps `decided_at` doesn't change (AC4).
- The clause is in the same query, under the same purge transaction and locks, and gives the same
  `shared` blocker. The "Account deletion stays blocked" log line is unchanged.
- An acceptance still in flight at grace expiry:
  - If it commits first, the purge sees the accepted row and refuses.
  - If the purge runs first, it commits the deletion, and the accept's plan read or its locked UPDATE
    then finds no recipient, or a recipient with a pending deletion, and is refused.
  - Covered both ways by a two-connection test.

### AC4: no other change

The copy logic, the other purge blockers, the audit actions and the audit details are untouched. The
http test that pins the lock order is updated to the new order.

## Budgets

`POST /api/v1/admin/users/:id/sessions/end` on Postgres goes from 9 to 11: +2 statements, the advisory
lock and the users-row lock. This is the measured count, with no margin. It is already in
`query-budget-debt.json` under #3545, and only the count changed. The SQLite count stays at 9, because
`lockAccountMoney` and `lockAll` do nothing on SQLite. The accept route's count doesn't change: the new
lock joins the existing `moveLocks` statement.

## Tests

- `auth/__tests__/account-deletion-transfer-accept.test.ts` runs on SQLite and on Postgres, and is
  listed in `postgres-suites.txt`. It covers:
  - the 409 with nothing moved;
  - a self-service schedule and an admin schedule that land between the plan and the move;
  - the old "offer changed" refusal, kept;
  - the purge with a car accepted after grace start, in the same second, on legacy-shaped rows with
    `decided_at` 1 minute and 23 hours before grace start or NULL, and on an account with a NULL
    grace start (all refuse as `shared`), and 25 hours before grace start (that car is still purged);
  - the lock-order SQL for both routes.
- `auth/__tests__/account-deletion-transfer-two-connections.test.ts` runs on real Postgres, in
  `test:postgres-locks` and `postgres-suites.txt`. It uses `pg_blocking_pids` and no sleeps, and covers:
  - sign-out against the admin schedule, both orders, with no 40P01;
  - accept against the self-service schedule and against the admin schedule, both orders;
  - accept in flight against the purge, both orders. Purge-first runs the real purge with its
    transaction held open at a gate after it has taken its locks and done its work; the production
    accept move then runs on another connection, waits on the purge's pid, and once the purge
    commits it is refused with nothing moved.
- The two-connection gates identify connections by pid, never by query text (the server truncates
  `pg_stat_activity.query`). The suite opens its own app pool and reads `select pg_backend_pid()` on
  every app connection first, and each holder connection does the same. A waiter counts as blocked
  when `pg_blocking_pids(waiterPid)` contains the holder's pid, polled with no sleeps.
- `auth/__tests__/admin-account-deletion-http.test.ts`: the lock-order assertion is updated.

## Open questions for the TPM

1. **"Normal refusal audit row" (AC3).** Today the purge writes no audit row when it refuses. It
   returns the `shared` outcome and logs "Account deletion stays blocked". AC4 forbids changing the
   audit rows, so the proposal is to read "normal refusal" as that existing `shared` outcome and log
   line. The tests assert that the audit rows are unchanged and that no `account.deleted` row exists.
   If you want a new refusal audit row, that contradicts AC4 and needs a ruling.
2. **Budget debt issue.** The sessions/end overBudget entry keeps #3545, its existing issue, with the
   new count. Backend ruling 4 asks for a new follow-up issue when a PR puts a route over budget. The
   route was already over budget, so the proposal keeps #3545. Say if you want `#0` and a new issue
   instead.

## Out of scope (follow-up)

There is a window where an accept planned before the deadline committed could still deadlock with
the purge, so Postgres aborts one of them (it doesn't lose data). The accept then takes its locks
while the purge holds the leaver's share rows, and the purge's FK cascade reaches the transfer and
preferences rows. This needs a request whose 7-day grace ends between the accept's plan and its
lock. It will be filed as a follow-up and not engineered here.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Shared order: advisory → users in JS id order → sessions, in one helper used by both routes | two-way | Unmerged; after merge, edit two call sites and one test | nothing |
| Accept locks `users(to)` FOR SHARE last in the existing `moveLocks` statement, and re-checks pending in the UPDATE | two-way | Remove one lock target and one predicate | nothing |
| New API error code `account_pending_deletion` (409) on accept | one-way (released API contract once shipped) | Clients may key on the code; renaming it later breaks them | nothing beyond the code name, which the ticket specifies |
| Purge treats a car as `shared` when its accepted transfer to the leaver has `decided_at >= deletion_requested_at - 24h` (`ACCEPT_CLOCK_MARGIN`, since `decided_at` is the plan time), or a NULL `decided_at` or grace start (unknown refuses) | two-way | Change one constant or drop one OR clause | nothing; fails safe, no data loss: a car received in the 24h before scheduling keeps the account blocked until it is handed back |
| sessions/end Postgres budget 9 → 11, measured count, debt entry kept on #3545 | two-way | Edit two JSON values | nothing |
| "Normal refusal audit row" = existing `shared` outcome and log line, with no new audit row | two-way pending a TPM ruling | Adding an audit row later is additive | nothing |
| Refusal code comes from the move statement's own snapshot, not a reread after commit | two-way | Swap the flag for a reread | nothing |
