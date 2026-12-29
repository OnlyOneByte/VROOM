# Testing Conventions

## Frameworks

| Layer | Framework | Runner | Location |
|---|---|---|---|
| Backend unit/integration | `bun:test` | `bun run test` (`bun test --timeout 30000`, then the trips, odometer and expense tests again under `TZ=Pacific/Auckland`) | `backend/src/**/__tests__/` |
| Frontend unit/component | Vitest + `@testing-library/svelte` | `npm run test` (`vitest --run`, then the date-sensitive suites again under `TZ=Pacific/Auckland`) | `frontend/src/**/__tests__/` |
| Backend coverage floor | `bun test --coverage` (lcov) | `bun run test:coverage` (the full suite with coverage, then the `postgres-suites.txt` suites with coverage on Postgres, then `src/test-helpers/coverage-floor.ts`; Backend Tests runs it and fails below 95% of lines covered, counted as covered lines over all lines once `coverage/lcov.info` and `coverage/postgres/lcov.info` are merged, a line counting as covered when either run hit it) | every backend file the tests load, except `src/test-helpers/` and the frozen dev copies that parity tests compare against in `__tests__/reference/` (`coveragePathIgnorePatterns` in `bunfig.toml`); a file no test imports is not counted |
| Frontend coverage floor | Vitest v8 coverage | `npm run test:coverage` (CI runs the same tests in two shards and checks the merged coverage in the `Frontend Tests` job; fails below `coverage.thresholds` in `vite.config.ts`, set about 1 point under the measured coverage: raise them as coverage grows) | all `frontend/src/**/*.{ts,svelte}` except `ui/` |
| Frontend e2e | Playwright | `npm run test:e2e` | `frontend/e2e/` (config `frontend/playwright.config.ts`) |
| Frontend a11y (real backend) | Playwright + `@axe-core/playwright` | `npm run test:a11y` (needs the built frontend and a demo-mode backend; see `frontend/e2e/README.md`) | `frontend/e2e-a11y/` |

Backend runs on `bun test` — never Vitest. Frontend runs on Vitest — never bun.
Property tests (`fast-check`) exist on both sides, in the same `__tests__/` dirs.
Vitest only collects `src/**/*.{test,spec}.{js,ts}`, so a frontend test outside `src/`
never runs.

## File Naming

- `<module>.test.ts` in a `__tests__/` dir next to the source
- `<module>.property.test.ts` for fast-check property tests
- `<domain>-test-generators.ts` for shared arbitraries (e.g. `analytics-test-generators.ts`)
- `<feature>.spec.ts` in `frontend/e2e/` for Playwright
- `migration-NNNN.test.ts` in `backend/src/db/__tests__/`

## Backend

### HTTP harness — the default for route tests

`createTestApp()` (`src/test-helpers/http-client.ts`) drives the REAL Hono app via
`app.request()` over an in-memory SQLite DB with a seeded user and a real `SessionStore` session —
no network, no port. It exercises the whole stack (middleware → auth → zValidator →
handler → repository → DB), which repository-level unit tests bypass. Under `TEST_DB=postgres`
the same harness runs on an in-process Postgres (PGlite) migrated from `drizzle-pg/`;
`bun run test:postgres-suites` runs the suites listed in `src/test-helpers/postgres-suites.txt`
that way. `bun run test:postgres-locks` runs the row-lock, connection-pool and race tests against a
real Postgres server named by `POSTGRES_LOCK_TEST_URL` (see `DatabaseMigrations.md`).

```typescript
import { createTestApp, json, type PaginatedEnvelope, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
beforeEach(async () => { ctx = await createTestApp(); });
afterEach(() => ctx.close());

const vehicleId = await seedVehicle(ctx, { make: 'Honda' });
await ctx.authed('POST', '/api/v1/expenses', { vehicleId, category: 'fuel', expenseAmount: 45.12, date: '2026-01-15' });

const res = await ctx.authed('GET', '/api/v1/expenses'); // ctx.anon for 401 assertions
const body = await json<PaginatedEnvelope<{ id: string; category: string }>>(res);
expect(res.status, JSON.stringify(body)).toBe(200);
```

`json<T>()` holds the only cast, so each test declares inline the shape it asserts against.
Single-resource routes return `DataEnvelope<T>` (`{ data: T }`); list routes return
`PaginatedEnvelope<T>` (adds `pagination`). Always pass the body as the assertion message.

The bunfig preload (`src/test-helpers/preload.ts`) sets `NODE_ENV=test` and
`DATABASE_URL=:memory:` (a placeholder Postgres URL under `TEST_DB=postgres`) before any test file loads, so a test never opens the `.env` database
and static imports of DB-bound modules are safe. `CONFIG` and the DB singleton still snapshot
`process.env` once per process, so env-gated branches can't be flipped per-file in a full-suite
run — pick a path that doesn't need the gate.

For a second signed-in user, use `createInvitee(ctx, idPrefix)` (`test-helpers/invitee.ts`): it
returns the user's id, email, cookie, a JSON `request` function, and `acceptShare(vehicleId,
level)`. `requestAs(ctx, userId)` (`http-client.ts`) gives the same request function for an
existing user.

Never `mock.module` a VROOM module — inject the collaborator. See `TestingExternalAPIs.md`.

### Property tests (fast-check)

Use them for invariants over generated input: repository query contracts (filtering,
sorting), validation boundaries, calculations and unit conversions.

```typescript
describe('Property N: descriptive name', () => {
  test('invariant description', () => {
    fc.assert(
      fc.property(validExpenseArb, (input) => {
        expect(computeTotal(input)).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 100 }
    );
  });
});
```

For complex data shapes, put the arbitraries in a shared generator file:

```typescript
// __tests__/<domain>-test-generators.ts
export const validExpenseArb = fc.record({
  vehicleId: fc.constantFrom('vehicle-A', 'vehicle-B'),
  category: fc.constantFrom('fuel', 'maintenance', 'financial', 'regulatory', 'enhancement', 'misc'),
  expenseAmount: fc.double({ min: 0.01, max: 100000, noNaN: true }),
  date: fc.date({ min: new Date('2020-01-01'), max: new Date('2030-12-31') }),
});
```

### Migration tests

Full pattern in `DatabaseMigrations.md`. Key points:

- In-memory SQLite (`new Database(':memory:')`), then `db.run('PRAGMA foreign_keys = ON')`
- Use `migration-helpers.ts`: `loadMigrations`, `applyMigration`, `applyMigrationsUpTo`,
  `getTables`, `getColumnNames`, `getIndexNames`, `countRows`, `seedCoreData`
- Assert that seed data survives the migration

### Limit store against a real Redis (opt-in)

The limit-store contract runs in every suite against the memory store and an in-process fake
Redis. To also run it against a real server, point `LIMIT_STORE_CONTRACT_REDIS_URL` at a
throwaway Redis or Valkey and run the contract file; without the variable that part is skipped.
Required CI does not run it. The run writes only keys under a random `vroom-contract-…:` prefix,
which expire within a minute. The in-process stores run the contract on a controlled clock
(`setSystemTime`), so a stalled host can't change their verdict; only the live run waits in
real time, with 3 s windows, because the server keeps its own clock.

```bash
docker run -d --rm --name limit-store-redis -p 127.0.0.1:16379:6379 redis:7-alpine
LIMIT_STORE_CONTRACT_REDIS_URL=redis://127.0.0.1:16379 bun test ./src/middleware/__tests__/limit-store-contracts.test.ts
docker stop limit-store-redis
```

## Frontend

- `src/test-setup.ts` runs for every Vitest file under the `happy-dom` environment and
  already mocks `localStorage`, `fetch`, `matchMedia`, the service worker, and
  `$app/env`. Don't re-mock those per file.
- Mock API calls — never hit the real backend.
- Playwright needs no backend and no database: its `webServer` starts `npm run dev` on 5173
  itself (reusing one already there), a `globalSetup` pre-compiles the routes the specs visit,
  and every `/api/v1/...` call is answered in-browser by `mockApi` (`e2e/support/mock-api.ts`).
  Narrow with `npm run test:e2e:chromium` / `test:e2e:mobile`. `frontend/e2e/README.md` carries
  the selector and auth-mocking conventions, the a11y ratchet, and why the dev server rather
  than the production build.

## Rules

- A test that fails with no code cause is a flake. Fix it or quarantine it the same day, as
  `Flaky-Tests.md` describes. Never add retries or a longer timeout to hide it.

- Mocks must match current types. If `Expense` changes, update them — no stale field names.
- Type what you assert against: import the real type or declare the shape inline (`json<T>()` is
  the only cast in the backend harness). `no-explicit-any` is deliberately off for test files
  (`frontend/eslint.config.js`) and only a warning in `backend/biome.json`, so this is a convention,
  not a lint error — reach for `as any` only to feed a deliberately-invalid input (`'banana' as any`)
  or to reach a global test shim, never to dodge typing a response body.
- `{ numRuns: 100 }` is the baseline. Raise it for critical invariants.
- Test the public contract, not private methods or internal state.
- Test names state the invariant or behavior, not "it works".
