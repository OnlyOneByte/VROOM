# How a Feature Declares Its Permissions

Every action in VROOM is a permission: a string such as `vehicle.expense.write` or
`account.backup.run`. A feature declares its permissions in one `capabilities.ts` next to its
routes, and maps each of its routes to one of them. Every route is enforced from the route map
at runtime: the app-wide route guard refuses any route the map doesn't list, and each non-public
route runs `authorize()`, apart from the few listed below that check inside.

## Permission ids

An id is `<scope>.<resource>.<action>`, or `<scope>.<action>` for the scope itself
(`vehicle.read`, `account.delete`).

- **Scopes** (`PERMISSION_SCOPES` in `src/permissions/vocabulary.ts`): `server`, `account` and
  `vehicle`.
- **Actions**: `read`, `write` (create and update), `delete`, `delete_own` (entries the actor
  added), `read_own` (only the actor's own share of the data), `manage` (change who can do
  things), `run` (trigger a job) and `use` (spend a shared resource). A few verbs that read badly
  as one of these are listed in `NAMED_ACTIONS` (`vehicle.transfer`, `vehicle.archive`,
  `account.backup.restore`, `vehicle.driver.record`). Add to that list only when no core action fits.
- Segments are lower-case `snake_case`.

## Declaring them

```typescript
import { definePermissions } from '../../permissions/vocabulary';

export const TRIP_PERMISSIONS = definePermissions({
  'vehicle.trip.read': { label: 'See trips', scope: 'vehicle' },
  'vehicle.trip.write': {
    label: 'Add and edit trips',
    scope: 'vehicle',
    implies: ['vehicle.trip.read'],
  },
});
```

Each descriptor carries:

| Field | Default | Meaning |
|---|---|---|
| `label` | required | The sentence the role table and the share dialog show. Write it for a person, not a developer |
| `scope` | required | Must match the first segment of the id |
| `grantable` | `true` | `false` for permissions only the vehicle owner holds (`vehicle.delete`, `vehicle.archive`, `vehicle.transfer`). No role or override can grant them |
| `implies` | `[]` | Permissions this one includes. Every `write` implies the `read` on the same resource |
| `sensitive` | `false` | `true` for data people expect to stay private (`vehicle.financing.read`, `vehicle.insurance.read`, `vehicle.driver_stats.read`, `vehicle.location.read`) |
| `planned` | `false` | `true` for a permission declared ahead of the feature that uses it (`server.users.delete`, `server.ai.use`, `vehicle.community.manage`). It is never grantable: role templates skip it, `syncBuiltInRoles()` removes it from role rows, the roles API refuses it, and `/auth/capabilities` leaves it out |

Then spread the export into `DECLARED_PERMISSIONS` in `src/permissions/registry.ts`. The registry
validates every declaration when it loads and throws on a duplicate id, a malformed id, a scope
that doesn't match the id, or an `implies` target that isn't declared. `PermissionId` is the
union of every declared id, so a typo in the route map or a role template fails type-check.

The `server` scope declares its permissions in `src/permissions/server-capabilities.ts`. The
sign-up admin routes (`/api/v1/admin/...`) check `server.signup.manage` against the server.

## Role templates

The built-in roles (Admin, Member, Demo, Co-owner, Editor and Viewer) are permission sets in
`src/permissions/roles.ts`, built from the registry by a filter per template. A new vehicle
permission reaches a template without an edit only when it passes that template's filter:

- Co-owner is every grantable vehicle permission except those in `GRANTED_PER_PERSON_ONLY`
  (today only `vehicle.location.read`).
- Editor is every grantable vehicle permission whose action is in `EDITOR_ACTIONS` (`read`,
  `write`, `delete_own`, `record`, `read_own`), except those in `EDITOR_HIDDEN`: the
  `VIEWER_HIDDEN` list plus `vehicle.write`, `vehicle.financing.write` and
  `vehicle.insurance.write`.
- Viewer is every vehicle `read` permission except those in `VIEWER_HIDDEN`
  (`vehicle.location.read`, `vehicle.financing.read`, `vehicle.insurance.read` and
  `vehicle.driver_stats.read`), plus `vehicle.driver_stats.read_own`. The list is explicit: a new
  read marked `sensitive` still reaches Viewer unless it is added to `VIEWER_HIDDEN`.

So none of the built-in vehicle roles holds `vehicle.location.read`. It is grantable like any
other vehicle permission, so a per-person allow override grants it, and so does an owner's custom
vehicle role that lists it: the roles API applies the usual grant and assignment checks and no
`GRANTED_PER_PERSON_ONLY` rule.

Check that the result is what you want; the role tests pin the rules, including
Viewer ⊆ Editor ⊆ Co-owner.

A template can only list grantable permissions in its scope's reach: server roles hold server
and account permissions, vehicle roles hold vehicle permissions. Demo is the one server role that
may also hold vehicle reads, plus `account.session.manage` so a demo visitor can sign out. The
vehicle owner is not a template: the owner holds every vehicle permission.

## Roles, assignments and overrides

Roles are rows. `syncBuiltInRoles()` writes the templates into `roles` and `role_permissions` on
every start, with stable ids (`builtin_<key>`), so a template change needs no migration. Custom
roles are server roles (managed with `server.roles.manage`) or vehicle roles in an owner's own
library, assignable only on that owner's cars. Built-in roles can be copied (`copyFrom`) but not
edited or deleted; the built-in keys are reserved, and a role's scope never changes.

- `role_assignments` gives a person a role: at server scope (`scope_id` null), or on one vehicle.
  Everyone holds Member, and the demo user Demo, except an account waiting for approval, which
  holds no server role until an admin approves it. Only the demo bootstrap assigns Demo: the roles
  API refuses to assign it or copy it, and nobody holds the vehicle reads it carries at server
  scope, so the API can't remove it either. Accepting a share clears anything left over for
  that person on that car and assigns Editor or Viewer from its level; changing the level swaps
  it; revoking or leaving deletes that person's vehicle assignments and overrides. Each of these
  re-reads the share in its transaction and answers 409 if it changed underneath. `vehicle_shares` stays the membership and invite record.
- `permission_overrides` allows or denies one permission for one person, at server or vehicle scope.
  A deny on `delete_own` does not stop someone who also holds `delete`; deny `delete` for that.
  A deny on `X.write` doesn't block `X.delete_own` either; deny `X.delete` to stop deletes.
- A co-owner can't remove the Co-owner role the owner gave them, but can leave the car by declining
  the share.
- A full restore re-creates the account's vehicles, so it reads their per-person role assignments
  and overrides first and re-applies each one to the restored car (`restore-grants.ts`). The ones it
  can't re-apply are listed in the result's `grants.dropped`, for example when the car wasn't
  restored or the person's share is gone. Merge mode leaves them alone.

`can()` in `src/permissions/resolve.ts` decides, in this order:

1. Unknown permission, or one that doesn't fit the resource → forbidden. Disabled user → disabled.
2. The scope chain: server and the actor's own account resolve at server scope; a vehicle only at
   that vehicle. Another person's account → not found.
3. The vehicle owner holds every vehicle permission, overrides ignored. Without an accepted share
   → not found. A non-grantable permission → forbidden. An archived (sold) car is read-only for
   everyone: only `read` and `read_own` permissions remain, plus `vehicle.archive`,
   `vehicle.delete` and `vehicle.share.manage` for its owner.
4. CASL, with later rules winning: one `can` per role permission, then one per allow override,
   then one `cannot` per deny override on the denied permission and every permission that implies
   it. Roles and overrides are closed under `implies`, so a deny on `read` also blocks `write`,
   and a deny on `delete` also blocks `delete_own`. A non-grantable permission in a role row or
   an override grants nothing, not even what it implies.
5. A `delete` check also passes on `delete_own` when the entry's `createdBy` is the actor.
6. A grantable vehicle permission checked on the actor's own account means "on my own vehicles":
   allowed unless the actor is disabled (never `vehicle.delete`, `vehicle.archive` or
   `vehicle.transfer`, and only reads for a demo actor). Routes with
   no vehicle (an unfiltered list, orphan photos, the notifications inbox, fleet analytics) resolve
   this way, so any route mapped to the account scope must scope its query to the caller's own
   vehicles.

Redactions ask for permissions, not "is owner": loan and insurance details
show to whoever holds both `vehicle.financing.read` and `vehicle.insurance.read` (the owner, a
co-owner, or a person with allow overrides), and loan-linked or premium expenses can be changed by
whoever holds both `.write` permissions.

The Demo role's vehicle reads count only for the built-in Demo row (built-in flag plus key), and
only on the demo garage: vehicles whose owner holds that row. An actor holding the Demo role never
resolves as an owner, not even of its own garage, so it gets reads only. The route guard in
`src/permissions/route-guard.ts` lets the demo user call a route only when the Demo template holds
every permission the route maps to, and no public route except a read. `GET /auth/capabilities` returns the
caller's packed server and account rules, and the frontend `can()` in
`src/lib/utils/permissions.ts` reads them.

Writes go through the escalation guards in `src/permissions/grants.ts`: you grant only permissions
you hold, assign only roles whose permissions you hold, the registry refuses unknown,
non-grantable and out-of-scope permissions (a custom server role can't hold vehicle permissions),
and the last holder of `server.roles.manage` keeps it. The API is `/roles`,
`/roles/:id/permissions`, `/role-assignments`, `/overrides` and `/vehicles/:id/people`.

A new resolution rule gets a row in `src/permissions/__tests__/resolution.cases.json`; the backend
and frontend suites both run it.

## Mapping the routes

Every route mounted in `src/app.ts` has one entry in `ROUTE_PERMISSIONS`
(`src/permissions/route-map.ts`), keyed by method and full path:

```typescript
'PUT /api/v1/trips/:id': 'vehicle.trip.write',
'GET /api/v1/auth/callback/:authProvider': { public: 'Sign-in callback from the provider' },
```

- Pick the permission the handler needs today. A handler that edits an expense maps to
  `vehicle.expense.write`.
- A delete route maps to `<resource>.delete`; when its resource resolver supplies the entry's
  author, `delete_own` covers the actor's own entries. Expenses, odometer readings, reminders,
  trips and photos record `created_by` (null when the owner added it) for this, and a restore
  keeps it only while that person is a member of every car the entry covers.
- `{ byScope: { server, vehicle } }` picks the permission by the request's scope (role
  assignments and overrides), and `{ byEntity: { <entityType>: [...] } }` requires every listed
  permission for that entity type (photos of policies and claims also need insurance access).

To enforce a route, add `authorize(resourceOf)` after its validators and rate limiters, and
before idempotency and body limits, so a refused caller costs no stored response or body read. `resourceOf` loads the
resource from the database (`fromExpense` reads the expense's vehicle and author), never from what
the caller claims; identity always comes from the session. A route with no map entry is refused at runtime by the route guard.
Not visible → 404; visible but not allowed → 403. A few routes check inside instead: the session
routes that read the cookie themselves (`GET /auth/me`, `/auth/capabilities`, logout and refresh),
the two OAuth returns (they check their stored state, the session and, again, the permission the
flow started with), `GET /overrides`, where anyone reads their own overrides, and the `/roles`
routes, which pick `server.roles.manage` or the owner's library by the role's scope;
`src/permissions/__tests__/route-guard.test.ts` lists them and fails when any other mapped route
lacks `authorize()`. A route that checks inside loads what it checks first with
`await loadResolver(c, resources)`, and so does any code that checks a vehicle other than the one
`authorize()` loaded. `requestResolver(c).can()` on an unloaded scope throws and the request
fails with a 500; it never allows.
- Use `{ public: '<reason>' }` only for routes a signed-out visitor must reach: health, the
  sign-in flow. The reason says why.

`src/permissions/__tests__/route-map.test.ts` walks `app.routes` and fails on a route with no
entry, naming the route and the file to edit, and on an entry that matches no route. Run it with
`bun test src/permissions` after adding or renaming a route.

## Serving them

`GET /api/v1/auth/capabilities` returns every descriptor that isn't `planned` (`id`, `label`,
`scope`, `grantable`, `implies`, `sensitive`), the role templates, and the caller's packed server
and account `rules`, so the frontend can render what each role can do from the same source.
