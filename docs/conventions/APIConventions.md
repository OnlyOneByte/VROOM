# Backend API Conventions

## Domain Structure

```
api/<domain>/
├── routes.ts        # Hono routes, Zod schemas, request handling
├── capabilities.ts  # the domain's permissions (Permissions.md)
├── repository.ts    # Drizzle queries, extends BaseRepository
├── validation.ts    # (optional) schemas too complex for routes.ts
├── hooks.ts         # (optional) cross-domain side effects
└── __tests__/
```

Domains with real logic add named services (`trigger-service.ts`, `photo-service.ts`) or a
second repository (`split-repository.ts`); `providers/` additionally nests `domains/<kind>/` registries. Most
domains export `routes` from `routes.ts` and are mounted in `app.ts` at `/api/v1/<domain>`.
The exceptions: `admin/` has no `routes.ts` (one file per area: `users.ts`, `health.ts` and
`server-settings.ts`), `audit/` uses `audit-routes.ts`, and both, with `signup/`, mount under
`/api/v1/admin`; `drivers/routes.ts` is nested under `/api/v1/vehicles/:vehicleId/drivers` and
`.../car-share`, and `vehicles/photo-routes.ts` under `/api/v1/vehicles/:vehicleId/photos`, both
by `vehicles/routes.ts`; `/api/v1/receipts` comes from `providers/vlm-routes.ts`;
`trips/draft-routes.ts` mounts at `/api/v1/trips/active`, before `trips/routes.ts`;
`photos/receipt-drafts-route.ts` mounts at `/api/v1/photos`, before `photos/routes.ts`; and
`roles/routes.ts` also mounts `/api/v1/role-assignments` and `/api/v1/overrides`.

## Route File Pattern (`routes.ts`)

```typescript
import { createInsertSchema } from 'drizzle-zod';
import { Hono } from 'hono';
import { z } from 'zod';
import { CONFIG } from '../../config';
import { tableName } from '../../db/schema';
import { type ApiResponse, NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount, type ResourceOf, vehicleEntry } from '../../permissions/authorize';
import { commonSchemas, zValidator } from '../../utils/validation';
import { repos } from '../../app-context';

const routes = new Hono();

const baseSchema = createInsertSchema(tableName, {
  fieldName: z.string().min(1).max(CONFIG.validation.domain.fieldMaxLength),
});
const createSchema = baseSchema.omit({
  id: true,
  userId: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
});
const updateSchema = createSchema.omit({ vehicleId: true }).partial();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const fromEntity: ResourceOf = async (c) => {
  const row = await repos().entity.findById(c.req.param('id') ?? '');
  if (!row) throw new NotFoundError('Entity');
  return vehicleEntry(row.vehicleId, row.userId, row.createdBy);
};

// GET list, POST create, GET :id, PUT :id, DELETE :id
routes.get('/', authorize(ownAccount), async (c) => { /* ... */ });
routes.get('/:id', zValidator('param', commonSchemas.idParam), authorize(fromEntity), async (c) => { /* ... */ });
routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateSchema),
  authorize(fromEntity),
  async (c) => { /* ... */ }
);

export { routes };
```

The server sets `userId` and `createdBy`, so neither schema accepts them, and the update schema
leaves out `vehicleId` too, since `authorize()` checked the stored row's car. Each route also
needs its entry in `ROUTE_PERMISSIONS`, and `authorize()` goes after the validators; see [Permissions.md](Permissions.md#mapping-the-routes).

## Repository File Pattern (`repository.ts`)

```typescript
import { and, desc, eq } from 'drizzle-orm';
import type { AppDb } from '../../db/handle';
import { type Entity, entityTable, type NewEntity } from '../../db/schema';
import { BaseRepository } from '../../utils/repository';

export class EntityRepository extends BaseRepository<Entity, NewEntity> {
  constructor(db: AppDb) {
    super(db, entityTable);
  }

  // Domain queries use Drizzle directly — no query-builder abstraction
  async findByUserId(userId: string): Promise<Entity[]> { /* ... */ }
}
```

Don't export an instance. Register the repository in `contextOn` (`backend/src/app-context.ts`),
which both `createAppContext` and `createPostgresAppContext` use, and call it as
`repos().entity.findByUserId(...)`; tests build `createAppContext(sqlite)` on their own
connection. Code outside a repository that needs the database itself uses
`appContext().asyncDb`, inside a function, never at module scope. Only the context factory and the
DB tooling call `getDb()`, which opens the database on first call; `db-access-ratchet.test.ts`
fails on any other call and on any module-level repository instance: a top-level `const`/`let`
holding one, `export default new …Repository(...)`, or one inside a top-level object literal
(`export const repos = { … }`). Inside a repository, open a transaction with
`this.db.transaction(async (tx) => …)` so it runs on the injected session.

`RowRepository` (`utils/repository.ts`) supplies `findById`/`create`/`update` (`update` throws
`NotFoundError` on a missing row) and the protected `findIdsByColumn`. `BaseRepository` extends it
and adds `delete`, which also throws `NotFoundError` on a missing row. Take `AppDb` (or `AppTx` /
`AppHandle` for code that runs inside a transaction) from `db/handle.ts`, never a driver type — the alias is the seam that lets
the same repository run on SQLite and on Postgres (`createPostgresAppContext` hands it the
Postgres session). `db-handle-imports.test.ts` fails on code outside the database adapters that
names a SQLite handle type such as `AsyncAppDatabase` or imports `db/async-sqlite`.

Extending `BaseRepository` is the default, not a requirement: 7 repositories do (vehicles, trips,
push, shares, reminders, odometer, financing). `ExpenseRepository` extends `RowRepository`
instead and has no generic `delete`. Their signature is
`table: Table & { id: Column }`, so a table without a single `id` column cannot extend it.
`user_preferences` (keyed on `user_id`) is the structural case. `analytics` runs read-only
aggregations and has no row CRUD to inherit. Extend it when the generic CRUD is genuinely what you
need; don't reshape a repository to qualify.

## Rules

### Validation
- Mirror a table with `createInsertSchema()`; domains with heavy cross-field rules hand-write
  `z.object` schemas in `validation.ts` (reminders, insurance, trips). Both are current.
- Field constraints come from `CONFIG.validation.*`, not inline literals.
- Validate with `zValidator('json' | 'param' | 'query', schema)`; never parse the body by hand.
  `commonSchemas` (`utils/validation.ts`) has `idParam`, `vehicleIdParam`, `pagination` and
  `clampedPaginationFields`.
- `.refine()` does NOT survive `.partial()`/`.omit()` — re-add every cross-field refinement to
  the update schema, or a PUT persists what the POST rejects.
- Nullable columns use `.nullish()`, not `.optional()`: an update that re-validates a merged DB
  row sees `null` for unset columns, which `.optional()` rejects.

### Error Handling
- Throw typed errors from `errors.ts`: `ValidationError` (400), `NoProviderError` (400),
  `AuthenticationError` (401), `ForbiddenError` (403), `DemoReadOnlyError` (403),
  `AccountPendingError` (403), `NotFoundError` (404), `ConflictError` (409),
  `ExpenseChangedError`, `OdometerChangedError`, `ReminderChangedError` and
  `VehicleChangedError` (409), `QueuedForOtherAccountError` (412), `PayloadTooLargeError` (413),
  `UnprocessableEntityError` (422), `OpenInvitesFullError` (429), `ServerAiLimitError` (429),
  `DatabaseError` (500), `ScopeNotLoadedError` (500) and `DatabaseBusyError` (503).
  `app.onError(errorHandler)` formats them all — don't try/catch in a route just to reshape an error.
- Provider/sync failures throw `SyncError` with a `SyncErrorCode`; the global handler maps the
  code to its status (401/403/409/429/503, and 500 for a code it doesn't map). No local catch
  needed.
- Repositories throw `DatabaseError` with the original error as `details`.

### Response Format
- Success: `{ success: true, data, message? }`, typed as `ApiResponse<T>` from `errors.ts`.
  `201` on create, `200` otherwise.
- Paginated lists: `clampPagination()` the query params, respond via `buildPaginatedResponse()`
  (`utils/pagination.ts`) → `{ success: true, data, pagination: { totalCount, limit, offset,
  hasMore } }`.
- Errors: `{ success: false, error: { code, message, details? } }`, emitted by the global
  handler — don't hand-build it.

### Middleware
- `requireAuth` validates the session and sets `c.get('user')`. First line of every domain router.
- `changeTracker` marks data changed after a 2xx write so auto-sync/backup picks it up. A domain
  that writes backed-up data and omits it is silently missing from the next backup.
- `bodyLimit`, the global `rateLimiter`, `optionalAuth`, `activityTracker`, CORS, CSRF and
  secure-headers are applied once in `app.ts` — don't re-apply per domain.
- Scoped limiters come from `CONFIG.rateLimit` (`auth`, `calendar`, `sync`, `backup`, `restore`,
  `trigger`, `receiptScan`, `receiptDrafts`, `assistant`, `expenseImport`, `importPreview`,
  `photoUpload`, `providerTest`, `placeLookup`) and are applied by the domain that owns the route, usually in
  its `routes.ts` (the photo and receipt ones live in `photos/helpers.ts`,
  `photos/receipt-drafts-route.ts` and `providers/vlm-routes.ts`). A config entry nothing applies
  is a bug.
- `idempotency({ required })` replays a cached 2xx JSON body per `Idempotency-Key`
  (`sync/routes.ts`); a non-JSON 2xx is intentionally left uncached.
- Both keep their state in a `LimitStore` (`middleware/limit-store.ts`): process memory by
  default, Redis when `RATE_LIMIT_STORE_URL` is set (`middleware/redis-limit-store.ts`), behind
  a fallback to memory when it stops answering. A new store implements the three methods and
  passes `describeLimitStoreContract` (`test-helpers/provider-contracts/limit-store.ts`), run
  from `middleware/__tests__/limit-store-contracts.test.ts`.

### Stale-write check
- `PUT /api/v1/expenses/:id` and `PUT /api/v1/expenses/split/:id` take an optional
  `expectedUpdatedAt`: the ISO `updatedAt` the client last saw (for a split, the latest
  `updatedAt` among its legs).
- `DELETE /api/v1/expenses/:id` takes the same value as a query parameter,
  `?expectedUpdatedAt=<ISO>`. The check and the delete are one statement, so a change that lands
  after the route read the row still refuses the delete, and the expense's photos stay with it. An
  expense that is already gone answers **404** (`NotFoundError`), so a client retrying a delete
  can treat that as done.
- If it is set and the stored value differs, the server writes nothing and answers **409** with
  code `EXPENSE_CHANGED` and `details.updatedAt` (the current value). If it is not set, the update
  behaves as before, so imports and older clients are unaffected.
- Every write to an expense row moves `updated_at` forward, including writes that are not edits:
  clearing a financing or other source link, deactivating a loan, the driver payer backfill, a
  split group's total recompute and the amount rescale on a currency change. Without that, an edit
  read before such a write would overwrite it unchecked. (A driver is archived, not deleted, so the
  `paid_by_driver_id` foreign key only clears when its vehicle, and so the expense, goes too.)
- `updated_at` is stored in whole seconds, so each write sets it to at least one second past the
  latest value among the rows it touches (`nextUpdatedAt` and `nextUpdatedAtFor` in
  `api/expenses/updated-at.ts`). Two writes inside one second therefore never share a value.
  `expense-writes-stamp.test.ts` fails on a production `.update(expenses).set({ … })` that does
  not set `updatedAt`. It reads that literal form only; a write through a table variable, such as
  the currency rescale, has its own test in `stale-write.test.ts`.
- Odometer entries and reminders take the same `expectedUpdatedAt` on `PUT /:id` (in the body)
  and `DELETE /:id` (as a query parameter), and vehicles on `PUT /api/v1/vehicles/:id`. A
  mismatch answers **409** with `ODOMETER_CHANGED`, `REMINDER_CHANGED` or `VEHICLE_CHANGED` and
  the current `details.updatedAt`.

### Ownership & Authorization
- Every route checks access *before* the handler's repository calls. Don't delegate it
  downstream. The route's permission resolver (`ResourceOf`) may load the record by id before
  the permission decision, as `fromExpense` does with `repos().expenses.findById`
  (`api/expenses/routes.ts:348-356`), because it needs the record's vehicle to decide.
  `authorize()` awaits the resolver, then checks the permission, and calls the handler only
  after it passes (`permissions/authorize.ts:89-100`). Authorization must complete before the
  handler's protected reads or writes.
  - **Permission checks** decide what a route may do. `authorize(resourceOf)`
    (`permissions/authorize.ts`) runs the route's `ResourceOf`, which loads the record and returns
    its vehicle, entry or account, and checks the permission `ROUTE_PERMISSIONS` gives the route
    ([Permissions.md](Permissions.md#mapping-the-routes)). In a handler,
    `requireCan(c, permission, resource)` checks one more permission the same way. Read, write and owner-only are
    permissions, not an argument to an access helper.
  - **Read-access and scoping helpers** in `utils/vehicle-access.ts` don't check the route's
    permission. They need `vehicle.read` on the car, throw a 404 without it, and tell the handler
    whose rows to scope to. `vehicleAccess(c, vehicleId)` loads the request's resolver
    (`loadResolver`) and returns a `VehicleAccess` (`{ role, ownerId, financials }`);
    `vehiclesAccess(c, vehicleIds)` returns the set of their owner ids. Code without the request
    context, such as the assistant tools and the photo entity check, uses
    `requireVehicleAccess(vehicleId, userId, db?)`, whose optional `AppHandle` defaults to
    `appContext().asyncDb`.
  - **Owner-only helpers:** `requireVehicleOwner(vehicleId, userId, db?)` and
    `requireVehiclesOwner(vehicleIds, userId, db?)` pass only when the caller owns every car and
    isn't disabled. Otherwise they throw a 404, and an archived car is a 400
    (`ARCHIVED_CAR_MESSAGE`). Inside a transaction, pass it as `db`, as `insurance/repository.ts`
    does.
  - `validateInsuranceOwnership(policyId, userId)` (`utils/validation.ts`) loads a policy and
    throws a 404 unless the caller owns it. Only owner-only insurance handlers, the ones on
    `fromPolicyOwner` such as `PUT /:id`, call it. It isn't how policies are shared: routes on
    `fromPolicyReaders` let members read, and scope what they return by permission (the claims
    list keeps a member's claims only on cars where they hold `vehicle.insurance.read`).
  - List queries over the cars a person can read use `readableVehiclesFor(c)` or
    `readableVehiclesAtCheck(c)` with `readableVehiclesScope` / `readableExpensesScope`. Queries
    over the user's own vehicles only use `ownedVehiclesScope(userId)`.
- A repository method taking `userId` must scope its query by it. Never `_`-prefix the param to
  silence `noUnusedVariables` after dropping a check.
- Don't compare a vehicle's `userId` by hand: use the helpers above. `enforce` in
  `permissions/authorize.ts` maps a denied decision: `not_found` (the caller has no access to the
  car at all, or the resource is another account) is a 404, so a non-member can't learn it
  exists, and any other denial on a resolved resource is a 403. So a Viewer denied `vehicle.read`
  no longer sees the car in the shared list, but `GET` on it answers 403.

### Batching & Migrations
- Build any `inArray`/`IN (...)` clause over an unbounded id list with `chunk()`
  (`utils/chunk.ts`, batch 500) — SQLite's variable limit is 999.
- Prefer one batched query to a per-item loop in cascade operations.
- `storageProviderRegistry.createProviderInstance` decrypts credentials on every call, so resolve a
  provider once and reuse it.

### Photo Entity Types
The photo-bearing entities are `vehicle`, `expense`, `insurance_policy`, `insurance_claim`,
`odometer_entry`. Three maps must list all five and stay in sync: `validateEntityOwnership`
(`photos/helpers.ts`, the upload allowlist), `validateReferentialIntegrity`
(`sync/backup-format.ts` — a missing type makes restore reject an otherwise-valid backup outright), and
`ENTITY_TO_CATEGORY` (`providers/domains/storage/storage-provider.ts`).

### Cross-Domain Side Effects
A mutation affecting another domain goes in `hooks.ts` (`financing/`, `insurance/`) and is called
from the route handler, never a repository. Repositories stay data access only; business logic
lives in routes, hooks, or a named service.

### Frontend Seam
- The frontend reaches the API only through a domain service in `frontend/src/lib/services/`,
  which calls `apiClient` (it unwraps `data` and throws `ApiError` from the error envelope).
  Services are grouped by frontend domain, so they don't map 1:1 to route groups (financing
  lives in `vehicle-api.ts`; photo endpoints sit on each entity's service).
- Expense wire rows differ from the frontend `Expense` type: every read maps through
  `fromBackendExpense`, every write through `toBackendExpense`
  (`services/api-transformer.ts`). Returning a raw row typed as `Expense` is a type lie.
