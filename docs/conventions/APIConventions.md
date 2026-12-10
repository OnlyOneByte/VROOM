# Backend API Conventions

## Domain Structure

```
api/<domain>/
├── routes.ts        # Hono routes, Zod schemas, request handling
├── repository.ts    # Drizzle queries, extends BaseRepository
├── validation.ts    # (optional) schemas too complex for routes.ts
├── hooks.ts         # (optional) cross-domain side effects
└── __tests__/
```

Domains with real logic add named services (`split-service.ts`, `trigger-service.ts`,
`photo-service.ts`); `providers/` additionally nests `domains/<kind>/` registries. Most
domains export `routes` from `routes.ts` and are mounted in `app.ts` at `/api/v1/<domain>`.
The exceptions: `admin/` has no `routes.ts` (one file per area, such as `users.ts` and
`health.ts`), `audit/` uses `audit-routes.ts`, and both, with `signup/`, mount under
`/api/v1/admin`; `drivers/routes.ts` is nested under `/api/v1/vehicles/:vehicleId/drivers` and
`.../car-share`;
`/api/v1/receipts` comes from `providers/vlm-routes.ts`; and `roles/routes.ts` also mounts
`/api/v1/role-assignments` and `/api/v1/overrides`.

## Route File Pattern (`routes.ts`)

```typescript
import { zValidator } from '@hono/zod-validator';
import { createInsertSchema } from 'drizzle-zod';
import { Hono } from 'hono';
import { z } from 'zod';
import { CONFIG } from '../../config';
import { tableName } from '../../db/schema';
import { type ApiResponse, NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { commonSchemas } from '../../utils/validation';
import { repos } from '../../app-context';

const routes = new Hono();

const baseSchema = createInsertSchema(tableName, {
  fieldName: z.string().min(1).max(CONFIG.validation.domain.fieldMaxLength),
});
const createSchema = baseSchema.omit({ id: true, userId: true, createdAt: true, updatedAt: true });
const updateSchema = createSchema.partial();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

// GET list, POST create, GET :id, PUT :id, DELETE :id
routes.post('/', zValidator('json', createSchema), async (c) => { /* ... */ });
routes.get('/:id', zValidator('param', commonSchemas.idParam), async (c) => { /* ... */ });

export { routes };
```

## Repository File Pattern (`repository.ts`)

```typescript
import { and, desc, eq } from 'drizzle-orm';
import type { AsyncAppDatabase } from '../../db/async-sqlite';
import { type Entity, entityTable, type NewEntity } from '../../db/schema';
import { BaseRepository } from '../../utils/repository';

export class EntityRepository extends BaseRepository<Entity, NewEntity> {
  constructor(db: AsyncAppDatabase) {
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

`BaseRepository` supplies `findById`/`create`/`update`/`delete` (the last two throw
`NotFoundError` on a missing row). Take `AsyncAppDatabase`, never a driver type — the alias
is the seam that lets the same repository run on SQLite and on Postgres
(`createPostgresAppContext` hands it the Postgres session).

Extending it is the default, not a requirement: 8 repositories do. Its signature is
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
  `ExpenseChangedError` (409), `PayloadTooLargeError` (413), `OpenInvitesFullError` (429),
  `UnprocessableEntityError` (422),
  `DatabaseError` (500) and `ScopeNotLoadedError` (500). `app.onError(errorHandler)`
  formats them all — don't try/catch in a route just to reshape an error.
- Provider/sync failures throw `SyncError` with a `SyncErrorCode`; the global handler maps the
  code to its status (400/401/403/409/429/503). No local catch needed.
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
  `photoUpload`, `providerTest`) and are applied by the domain that owns the route, usually in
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

### Stale-write check (expenses)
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

### Ownership & Authorization
- Every route checks access *before* the repository call. Don't delegate it downstream.
  - A vehicle id goes through `requireVehicleAccess(vehicleId, userId, 'read' | 'write' | 'owner')`
    in `utils/vehicle-access.ts`: read allows the owner and accepted viewers and editors, write the
    owner and editors, owner only the owner. It returns the vehicle's owner id, so shared reads and
    writes scope to the owner's rows. A list of vehicles goes through `requireVehiclesAccess`, which
    returns the set of their owner ids.
  - A record id goes through its `validate*Ownership` helper in `utils/validation.ts`, which loads
    the record and then checks it: financing through its vehicle, insurance, reminders and trips by
    the record's own `userId`.
  - List queries over the user's own vehicles use `ownedVehiclesScope(userId)`.
- A repository method taking `userId` must scope its query by it. Never `_`-prefix the param to
  silence `noUnusedVariables` after dropping a check.
- Don't compare a vehicle's `userId` by hand: use the helpers above. A denied check is a 404, never
  a 403.

### Batching & Migrations
- Build any `inArray`/`IN (...)` clause over an unbounded id list with `chunk()`
  (`utils/chunk.ts`, batch 500) — SQLite's variable limit is 999.
- Prefer one batched query to a per-item loop in cascade operations.
- `storageProviderRegistry.createProviderInstance` decrypts credentials on every call, so resolve a
  provider once and reuse it.

### Photo Entity Types
The photo-bearing entities are `vehicle`, `expense`, `insurance_policy`, `insurance_claim`,
`odometer_entry`. Three maps must list all five and stay in sync: `validateEntityOwnership`
(`photos/helpers.ts`, the upload allowlist), `validateReferentialIntegrity` (`sync/backup.ts` —
a missing type makes restore reject an otherwise-valid backup outright), and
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
