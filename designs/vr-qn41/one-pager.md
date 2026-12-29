# vr-qn41 — Admin account deletion from the Manage sheet (one-pager)

Refile of vr-lyul; continues PR #3604 (head `origin/team/vr-lyul-2`, 28ec28d23dff). The route, UI and
tests went through 8 review rounds there. This ticket removes the two round-9 additions (the
actor-session row lock and the incoming-offer/transfer-accept guard) and adds no new behaviour. The
transfer-acceptance races and the Sign-out-everywhere lock order move to **vr-soip**.

## Problem

An admin can turn an account off or sign it out everywhere, but can't delete it. `server.users.delete`
is declared `planned: true` and nothing uses it. Account deletion already exists for the account's
own owner (`POST /api/v1/auth/deletion`: 7-day grace, sessions ended, purge job). An admin path must
reuse that lifecycle, never delete a car someone else relies on, and never remove the last full admin.

## Contract

| Route | Permission | Result |
|---|---|---|
| `GET /api/v1/admin/users/:id/deletion` | `server.users.delete` | Counts only: vehicles, expenses, photos, trips, insurance policies, `sharedVehicleCount`. No names, emails or car details of other accounts |
| `POST /api/v1/admin/users/:id/deletion` body `{ "confirm": "<target email>" }` (strict) | `server.users.delete` | `200 { id, requestedAt, dueAt }`; same lifecycle as self-deletion |

Refusals, all of which write nothing (no deadline, no audit row, sessions kept):

| Case | Status / code |
|---|---|
| Own account | 409 (use Settings) |
| Demo or unknown account | 404 |
| No `server.users.delete` (including `server.users.manage` only) | 403 |
| Target can manage roles, caller can't (also while the target is turned off) | 403 |
| Last full admin | 409 (existing `LastAdminError`) |
| Typed email isn't the target's (trimmed, case-insensitive) | 400 |
| Caller session signed out or expired, including while waiting for locks | 401 |
| Target owns a car with a share row in any state or a pending hand-over | 409 `has_shared_cars`, `details.count` |

Audit: one `account.deletion_scheduled` row, `actorUserId` = the admin, `targetId` = the account,
written in the same transaction as the deadline. The purge adds only its own row later.

## Design

Files (backend): `api/auth/admin-deletion.ts` (domain), `api/auth/admin-deletion-routes.ts` (Hono,
mounted at `/api/v1/admin/users` in `app.ts`), small extensions to `api/auth/deletion.ts` and
`api/auth/deletion-purge.ts`, `permissions/role-managers.ts`, `route-map.ts`, `server-capabilities.ts`
(drop `planned`), `api/roles/routes.ts`, `api/admin/users.ts`, `audit/audit-log.ts`.

1. **One lifecycle.** `scheduleDeletion(account, now, guard?)` in `deletion.ts` takes an optional
   `ScheduleGuard { lock, refuse, writesOnlyIf, refuseShared }`. Without a guard, self-deletion
   runs byte-for-byte as on dev. With one, it always takes the transactional path
   (`writeKeepingAnAdmin`): `guard.lock` → `guard.refuse` → `leavesAnAdmin` → the existing
   one-statement (Postgres) or step (SQLite) write, whose `armUpdate` predicate also ANDs
   `guard.writesOnlyIf`. `DeletionAccount.actorId` sets the audit actor.
2. **Lock order (advisory lock first, shared with restore/currency change and the purge).**
   `lockAccountMoney(target)` → role-managers advisory lock + the target's preferences row →
   the target's cars in id order (`locksOnItsOwnRows`, now exported from `deletion-purge.ts`) →
   its share rows (share) → its user row (update) → its sessions (update). This is the purge's own
   order with the role-managers lock slotted where `keepingARoleManager` takes it, so neither
   deadlocks against the other. **No lock on the caller's session row** (AC1).
3. **Checks are plain re-reads after the last lock, just before the write** (`guard.refuse`):
   the caller's session row is live and unexpired (by `clock` now); the caller's grants are
   re-resolved inside the transaction (`resolverFor(actor, [server], tx)`) for
   `server.users.delete`; `refuseOutranking` (moved to `role-managers.ts`, shared with
   `admin/users.ts`) compares role-manage grants ignoring the target's sign-in state; the typed
   email; and the linked-car count. `leavesAnAdmin` then runs as on dev.
4. **Shared-car check = purge predicate.** `linkedCarOf` in `deletion-purge.ts` is the one
   predicate (a share in any state, or a pending transfer, on a car the account owns). The purge's
   `hasLinkedCar`, the preview count (`linkedCarCountOf`), the refusal and the write's guard
   (`noLinkedCarOf`) all use it, so the admin path can never schedule what the purge would refuse.
   If the write's predicate turns it down after the re-read (a race), `refuseShared` returns
   `has_shared_cars` with a fresh count (minimum 1).
5. **Role grants serialize with deletion.** `POST /api/v1/role-assignments` for a server-scope role
   now takes `holdRoleManagers` (the existing advisory lock), so a grant landing mid-deletion
   is seen by the re-read. Budget moves 9 → 10 on Postgres (debt entry updated).
6. **Permission goes live.** `server.users.delete` loses `planned`; route map and registry/resolution
   tests updated; Permissions.md drops it from the planned list. Once it isn't planned, the built-in
   Admin role template (all server-scope permissions) and `FULL_ADMIN_PERMISSIONS` pick it up, and
   `syncBuiltInRoles()` writes it to the Admin role rows.
7. **Frontend.** Manage sheet gets a destructive "Delete account" action opening
   `AdminDeleteAccountDialog`: loads the counts-only preview (four states), requires typing the
   account's email, button accessible name includes the label, 375 px without overflow;
   `has_shared_cars` shows the count and blocks. `admin-api.ts` adds the two calls.

## Not in scope (vr-soip)

- Locking the caller's session row, and the ordering against "Sign out everywhere" on the caller.
- Any guard on incoming hand-over offers or change to `transfers/accept.ts` (stays equal to dev).
  The deleted `admin-deletion-target.ts` carried that guard.

## Tests

- `admin-account-deletion-http.test.ts` (SQLite + Postgres via `postgres-suites.txt`): success, idempotent
  repeat, single audit row, every refusal above, purge-parity cases for each share state and a pending
  hand-over, a session expiring while waiting (3a/3b), preview counts.
- `admin-account-deletion-two-connections.test.ts` (real Postgres, `test:postgres-locks`): role grant
  serialization, uncommitted denial, last-two-admins, merge restore without deadlock, car shared after
  preview, **3c: caller session expires while the request waits on a car lock → 401**, gated by
  `pg_blocking_pids` polling with no sleeps. 3c hung in round 9 because the caller-session
  `FOR SHARE` lock blocked the test's `update sessions`; removing that lock (AC1) removes the hang.
- `query-budgets.test.ts`: new route budgets; Postgres POST measured at 12 → `overBudget` entry
  (`#0` placeholder for the TPM's follow-up issue).
- Frontend: `admin-delete-account.test.ts`, `admin-users-page.test.ts`, e2e `admin-users.spec.ts`.

## Decisions

| Decision | Door | Reverse cost | Closes |
|---|---|---|---|
| Expose `POST/GET /api/v1/admin/users/:id/deletion` and make `server.users.delete` grantable | one-way | Once released, clients and custom roles depend on the route and the permission; removing them is a breaking API change | Keeping `server.users.delete` reserved for a different meaning |
| Admin deletion reuses the 7-day self-deletion lifecycle (sign-in cancels) instead of an immediate purge | two-way | Unmerged; later an immediate mode could be added behind the same permission | nothing |
| Refuse with `409 has_shared_cars` instead of the admin handing over or deleting shared cars | two-way | Loosening a refusal later is additive | nothing |
| Shared-car predicate is the purge's own (`linkedCarOf`) | two-way | Internal refactor | nothing |
| Re-read checks under locks, no lock on the caller's session row | two-way | Doing what the ticket specifies; vr-soip may add a lock | nothing |
| Server-scope role assignment takes the role-managers advisory lock | two-way | One line; +1 Postgres query on that route | nothing |
| Audit actor = admin, target = account, one row per schedule | one-way | Audit rows are kept; changing the shape later leaves mixed history | nothing |
