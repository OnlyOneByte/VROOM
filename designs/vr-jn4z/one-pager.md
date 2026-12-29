# vr-jn4z one-pager: read cuts for GET /photos/receipt-drafts (5) and GET /roles/:id/permissions (4)

Tracked in #3545. Size S. Dev reference: `ba182e2f947e0d9758929c6f8ad1a54d5bb4fdd9`.

## Problem

Both routes are in `query-budget-debt.json` above 3 Postgres round trips. The ticket asks for a cut
only where an independent pure data read comes after authorization and can be batched, with every
access, ownership and provider check left as dev has it, statement and position. A 0-cut route is
allowed if it is listed.

## Measured on dev (statement trace, same count on SQLite and Postgres)

| Route | # | Statement | Kind |
|---|---|---|---|
| GET /roles/:id/permissions | 1 | session + user | auth |
| | 2 | `loadRoleScopes` → permission resolver | access check |
| | 3 | `findRole` (roleFor: picks server-manager vs library check, 404 for a foreign role) | access/ownership check |
| | 4 | `permissionsOf(role.id)` | pure read, after auth |
| GET /photos/receipt-drafts | 1 | session + user | auth |
| | 2 | resolver for `authorize(ownAccount)` | access check |
| | 3 | `findPhotosProvider` | provider check (400 when missing/disabled) |
| | 4 | `resolveProvider` candidates (ai.vision) | provider check |
| | 5 | `expenses.findClientIds` per Google Photos page | pure read, needs ids from the external API |

## Proposal: 0 cut on both routes, no route code change

- **roles/:id/permissions stays at 4.** The only post-auth pure read is `permissionsOf`; there is no
  second independent read to batch it with. Folding it into `findRole` (join or CTE) would read
  `role_permissions` before `roleFor` decides 403/404 (private data before auth) and would change
  the check's statement. Both are forbidden by the ticket.
- **photos/receipt-drafts stays at 5.** Statements 3 and 4 are provider checks: their statement and
  position stay. Statement 5 depends on each page the external API returns and is interleaved with
  those calls; batching it would change the external call pattern (a behaviour change).
- Budgets stay 4 / 5 in `query-budgets.json`; both routes stay in `query-budget-debt.json` under
  #3545 (above 3, so they can't leave). No ceiling moves.

## What the PR adds (test-only)

- `backend/src/api/roles/__tests__/reference/dev-role-permissions.ts` and
  `backend/src/api/photos/__tests__/reference/dev-receipt-drafts-route.ts`: dev's handlers copied from
  the SHA above via `git show` (settled backend ruling 5), exporting `DEV_REFERENCE_SHA`. Imported by
  tests only; nothing in `src/` routes to them.
- `role-permissions-read-parity.test.ts` and `receipt-drafts-read-parity.test.ts`: same seed, fixed
  ids, frozen clock, run on SQLite and Postgres (both added to `postgres-suites.txt`). Each case
  compares status, body, the ordered SQL statement list, and the round-trip count of the live route
  with the dev reference:
  - roles: server role manager success, empty role, library owner own + built-in role, caller
    without server role manager (403, and asserts `role_permissions` is never read), another user's
    vehicle role (404), library denied (403), missing id (404).
  - receipt-drafts: two-page success compared by photo id, one-page = 5 round trips, assistant
    denied (403, no `user_providers` read), no Google Photos (400), disabled connection (400).
  - Permissions are compared as a sorted list, since dev's `permissionsOf` has no ORDER BY; the
    statement-list equality proves the live route still issues dev's exact statement, so the order
    it returns is dev's.

Because the route files are identical to dev, these tests guard the authorization position for
future cuts: a later change that reads permissions before `roleFor`, or reorders the provider
checks, fails them (mutation-checked in round 1, then reverted).

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| 0 cut on both routes; route code unchanged | two-way | a later ticket can still cut; nothing shipped changes | nothing |
| Dev reference modules under `__tests__/reference/` in roles and photos | two-way | delete two test-only files | nothing; no runtime import |
| Parity tests assert the full SQL statement list, not only the count | two-way | loosen the assertion | makes a future reorder of auth reads fail loudly (intended) |
| Compare permissions as a sorted list | two-way | change the comparator | nothing; the statement equality pins dev's query |
| Budgets and debt unchanged (4 / 5 under #3545) | two-way | edit two JSON entries | nothing |

No one-way decisions: no schema, API, backup, UI, write-route or `db/` change.

## Open questions for the TPM

1. Is a test-only dev reference under `backend/src/api/roles/__tests__/reference/` acceptable in the
   roles/permissions area, or should the roles parity test pin dev's statement list as a literal
   fixture instead of executing a copied handler?
2. Is a 0-cut outcome on both routes, with the parity tests as the only change, acceptable for this
   ticket, or should it close as "no change" instead?
