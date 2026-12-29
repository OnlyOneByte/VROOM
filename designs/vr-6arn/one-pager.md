# vr-6arn: GET /api/v1/roles in one permissions read (one-pager)

Size S, area backend. Closes no issue on its own: it lowers the #3545 debt entry for this route.

## Problem

`GET /api/v1/roles` (backend/src/api/roles/routes.ts:248-258) loops over `listRoles` and calls
`roleView` per row, and `roleView` calls `repo.permissionsOf(db, id)`. That is one statement per
listed role: 8 round trips on Postgres with the built-in roles plus 1 custom role, growing with
every role the caller can see. It is in `query-budget-debt.json` under #3545.

## Change

1. **Repository** (`backend/src/api/roles/repository.ts`): add
   `permissionsOfRoles(db, roleIds): Promise<Map<string, string[]>>`.
   - Seed the map with every requested id mapped to `[]`, so a role with 0 permissions gets `[]`
     (as `permissionsOf` returns for it).
   - Empty `roleIds`: return the seeded (empty) map without touching the DB.
   - Otherwise one statement:
     `SELECT role_id, permission FROM role_permissions WHERE role_id IN (<ids from one JSON array parameter>) ORDER BY role_id, permission`,
     and push each permission onto its role's list. The ids travel as one JSON text parameter,
     unpacked by the existing `leftJoinJsonArrayElements` dialect helper (`json_each` on SQLite,
     `jsonb_array_elements_text` on Postgres), so the statement binds 1 parameter however many
     roles are visible: no bind limit (Postgres 65,535, bun SQLite 250,000) and no truncation.
     SQLite still searches the `(role_id, permission)` primary key.
   - `permissionsOf` itself is not changed.
2. **Route** (`backend/src/api/roles/routes.ts`), GET `/` handler only: `listRoles` (unchanged,
   same `visibleRoles(c, scope)` argument), `holdersOf` (unchanged), then `permissionsOfRoles` with
   the listed ids. Each item is built from the row exactly as `roleView` does
   (`id, scope, key, name, color, builtIn, ownerUserId, permissions`) plus `holders`, in the same
   key order, keeping `listRoles`' row order. `roleView`, every other handler, the middleware chain
   (`requireAuth`, `changeTracker`, `loadRoleScopes`) and the guard stay byte-identical.
3. **Budgets**: measured 5 on SQLite and Postgres (session, permission resolver, `listRoles`,
   `holdersOf`, `permissionsOfRoles`), down from 8. 5 > 3, so the route stays in the debt file
   (`overBudget`) at 5 with `#3545`; `query-budgets.json` goes 8 -> 5 on both engines. No ceiling
   rises. Getting to 3 would mean merging the session/resolver reads or `holdersOf` into another
   statement, which touches shared middleware or `db/`, out of scope (follow-up).

## Ordering (the one judgement call)

`permissionsOf` has no ORDER BY, so dev's order of permissions within one role is undefined: on
SQLite it follows the `(role_id, permission)` primary-key index in practice; on Postgres it is heap
order, usually insertion order. AC1 asks for "the same order permissionsOf returns them", which is
not a defined order. Per settled backend ruling 1 (undefined order isn't a contract), the new read
breaks the tie deterministically by `permission` within each role. Consequences:

- SQLite: identical to what dev returns in practice (PK order).
- Postgres: permissions within a role come back sorted instead of in heap order. Same set, same
  role, same list order of roles.
- The frontend treats `permissions` as a set (checkbox state); nothing depends on its order.

Alternative rejected: also adding `ORDER BY permission` to `permissionsOf`, which would make the
two reads agree by construction but changes `roleView` and every other route that returns a role,
against AC2.

Alternative rejected: no ORDER BY in the new query. Postgres may then return rows of a role in any
order, and the test could not assert a stable result.

## Proof

`backend/src/api/roles/__tests__/roles-list-parity.test.ts`, run on SQLite and Postgres (added to
`postgres-suites.txt`), with fixed ids, frozen clock, pinned TZ:

- Reference module `__tests__/reference/dev-roles-list.ts`: dev's GET `/` handler and `roleView`
  copied from the merge-base via `git show` (SHA in `DEV_REFERENCE_SHA`), mounted behind the same
  middleware (ruling 5).
- (a) server scope: built-in roles + 2 custom roles, one with 0 permissions; (b) vehicle scope for
  a library owner. Each asserts the same status, envelope, the same set of role ids, and each item
  byte-identical by role id, with dev's permissions normalised by sort (the only waived bytes,
  ruling 1); and that the new permissions are sorted.
- Refusal case: a caller without the server role-manager permission gets the same status as dev.
- Round trips: one `role_permissions` statement for the list, total below dev's count.
- `permissionsOfRoles` unit tests: matches `permissionsOf` per role (as sets) from one statement;
  empty list makes no statement; a 0-permission role maps to `[]`.

## Out of scope

No schema, migration, API shape, status or permission change. No change to `holdersOf`,
`visibleRoles`, `listRoles` or middleware. No `db/` primitive (ruling 7).

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Add `permissionsOfRoles` beside `permissionsOf`, used only by GET `/` | two-way | delete one function, restore the loop | nothing |
| Order permissions within a role by `permission` (Postgres order changes from heap order to sorted; SQLite unchanged in practice) | two-way | drop the ORDER BY term; no stored data or contract depends on it | nothing: the order was never defined |
| Route stays in overBudget at 5 under #3545 rather than chasing 3 here | two-way | a later ticket lowers it | nothing |
| Parity via a test-only reference copy of dev's handler | two-way | delete the reference file | nothing |
