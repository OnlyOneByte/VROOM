# Development Guide

## Prerequisites

- [Bun](https://bun.sh/) — backend runtime. Use the version in `.github/.bun-version`, the one
  every CI job and `backend/Dockerfile` use. Bun 1.3.5 can crash the built-in receipt text reader
- Node.js — frontend. Use the version in `.nvmrc` (`nvm use` reads it); `npm ci` fails with
  `EBADENGINE` on any Node outside `^22.23.3 || ^24.15.0 || >=26.0.0`, the `engines` range in
  `frontend/package.json`

## Setup

```bash
nvm use

# Backend
cd backend
bun install
cp .env.example .env   # configure OAuth credentials
openssl rand -hex 32    # paste the output as PROVIDER_ENCRYPTION_KEY in .env
bun run db:init         # apply migrations; add --seed for sample data
bun run dev             # http://localhost:3001

# Frontend (separate terminal)
cd frontend
npm ci
npm run dev             # http://localhost:5173, proxies /api to :3001
```

Use `db:init`, never `drizzle-kit push`. Init applies the committed migrations in
`backend/drizzle/` (`backend/drizzle-pg/` when `DATABASE_URL` points at Postgres), matching
what the server does on startup; push diffs the
schema onto the database directly and will offer to drop columns.

Install the frontend with `npm ci`, not `npm install`. Re-resolving the lockfile changes
which `@rolldown/binding-*` platform package gets installed, and the WASM fallback parser
fails on TypeScript optional parameters in `.svelte` files.

### Signing in

With `DEMO_MODE=true` the landing page offers a read-only demo garage that needs no sign-in.
To use your own data, set up at least one sign-in provider in `backend/.env` before you open
the app:

- **GitHub:** create an OAuth app at https://github.com/settings/developers with the callback
  URL `http://localhost:3001/api/v1/auth/callback`, then fill in `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET`. GitHub accepts any redirect under that URL, so it covers both sign-in
  (`.../callback/github`) and linking a second account in Settings → Account (`.../callback/link/github`).
- **Google:** create an OAuth client in the Google Cloud Console with the redirect URI
  `http://localhost:3001/api/v1/auth/callback/google`, then fill in `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET`. To use Google Drive storage too, add
  `http://localhost:3001/api/v1/auth/callback/provider/google` as a second redirect URI, and
  add `http://localhost:3001/api/v1/auth/callback/link/google` to link a second Google account
  in Settings → Account.

A provider shows on the sign-in page once both its client ID and secret are set, so blank the
Google placeholder values if you use GitHub only. The first sign-in creates your account.
Production needs at least one provider too, and any one of Google, GitHub or OpenID Connect
will do; see [Required in production](deployment.md#required-in-production).

`--seed` (or `bun run db:seed`) adds a sample user, `demo@example.com`, with vehicles and
expenses. Its Google ID is made up, so nobody can sign in as it. To look at its data, run
`bun run db:studio` in `backend/` (Drizzle Studio on the SQLite database in `DATABASE_URL`; it doesn't open
Postgres), or open
`backend/data/vroom.db` in any SQLite client.

`bun run db:checkpoint:truncate` in `backend/` runs one SQLite WAL checkpoint by hand, and
`db:checkpoint:restart` runs the lighter `RESTART` mode. You rarely need either: the server
checkpoints on its own unless `WAL_CHECKPOINTS=off` (see
[Environment variables](deployment.md#environment-variables)). They run from a checkout only;
the Docker image doesn't include them, and on Postgres they do nothing. The old names,
`db:checkpoint` (`TRUNCATE`) and `db:checkpoint:force` (`RESTART`), still work but are
deprecated.

## Validation

Run in each subfolder you modified, and fix everything it reports:

```bash
cd backend  && bun run all:fix && bun run validate
cd frontend && npm run all:fix && npm run validate
```

`all:fix` auto-fixes lint and formatting. `validate` runs the checks: the backend also builds,
while the frontend runs lint, format check, type check, and tests. The frontend's
`npm run validate:local` runs the build instead of the format check. CI runs the same checks as
separate steps and skips only the frontend format check. The backend's `bun run check` covers
formatting too.

On a Linux arm64 host where Biome's default binary won't start, the backend's `all:fix`,
`check` and `validate` fail too. Use `bun run check:musl:fix` and `bun run validate:local`
instead, which run the musl build of Biome at
`node_modules/@biomejs/cli-linux-arm64-musl/biome` (`validate:local` through `check:musl`), so
they work only on Linux arm64.

The frontend type check runs through `frontend/scripts/type-check.mjs`, a guarded wrapper around
svelte-check. Exit code 2 means the guard failed, so the result cannot be trusted. It does not
mean a type error. The wrapper cannot prove the following:

- It reads svelte-check's output as text. A release that keeps the completion summary but stops
  reporting errors through it would pass. The script's pattern fixtures only prove that the
  regexes match the current format.
- It detects the compiler by patching `child_process.spawn`. If svelte-check starts the compiler
  another way, the guard reports that nothing was checked, and the script needs updating.
- The minimum file count (50, or `VROOM_TYPE_CHECK_MIN_FILES`) applies only to machine output,
  which CI and non-TTY runs use. An interactive run skips it.
- It checks only the app program. The e2e harness is checked separately with
  `npx tsc -p tsconfig.e2e.json --noEmit`.
- Compiler output is captured up to 1 MiB. A failing compiler whose diagnostics fall past that
  limit is reported as a failure, not as a clean pass.

After the build, `npm run bundle-budget` prints each route's first-load JavaScript: the gzip size of
the shared entry, the root layout and the route's own chunks, with everything they import
statically (read from Vite's manifest), which is what a cold visit loads before the page hydrates.
Dynamic `import()`s are not counted, except the chunk a route's `firstView` entry names: code a
route always loads on first view, such as the default chart on `/analytics`. A `views` entry
measures another first view of a route (`/analytics (line view)`) and can have its own budget. The
script fails when a route or view is over its budget in `frontend/bundle-budgets.json` (routes not
listed there get `default`). Counting the whole first load means moving code between the shared
bundle and a route can't hide growth; a separate `shared` budget caps what every page pays. CI runs
it in Frontend Tests. Each JS budget, `shared` included, is its size when last set plus about 2 KB,
rounded up; `fonts` and `default` are caps, not sizes. When a change has to go over, raise that
route's budget in the same PR and say in the PR description why the extra weight is worth it; when
a route shrinks for good, lower its budget to its new size plus about 2 KB in the same PR, so the
room it freed stays guarded. On a PR or merge-queue run CI passes the base branch's budgets in
(`BUNDLE_BUDGET_BASE`), and the script fails when a budget the change sets or moves (a route's or
`shared`) leaves under 2 KB of room. Budgets that stay put are not checked for room.

Two PRs that each pass can still go over together, since each was measured without the other.
Only a check on the merged result closes that: `ci-cd.yml` runs every job on `merge_group`, so
with the merge queue on (or "Require branches to be up to date before merging") on `dev`, the
budget is checked against what actually lands.

E2E tests are separate, and need neither a backend nor a database. Playwright starts the
frontend dev server itself and mocks every `/api/v1` call in the browser. One-time setup is
`npx playwright install` for the browser binaries. See `frontend/e2e/README.md`.

```bash
cd frontend && npm run test:e2e
```

The Web Vitals CI job measures LCP, TBT and CLS on six key routes (Dashboard, a vehicle page,
Analytics, All Expenses, Add Expense, Add Odometer Reading) at 375×812 with 4× CPU throttling,
taking the median of 7 cold loads of the production build against a seeded backend. To run it
locally, use three terminals and a scratch database:

```bash
# 1. Seed (prints the session and vehicle id), then start the backend
cd backend
export DATABASE_URL=./data/web-vitals.db CORS_ORIGINS=http://127.0.0.1:4173 DISABLE_RATE_LIMIT=true
bun run db:seed && bun ../frontend/scripts/web-vitals-seed.mjs
bun src/index.ts

# 2. Build and serve the frontend
cd frontend && npm run build && PORT=4173 PUBLIC_API_URL=http://127.0.0.1:3001 node build

# 3. Measure
cd frontend && VITALS_SESSION=<session> VITALS_VEHICLE_ID=<vehicleId> npm run web-vitals
```

Seed a fresh database each time: on a database that was seeded before, `db:seed` and the
web-vitals seed both stop with a uniqueness error. `VITALS_RUNS` sets
the number of loads per route and `VITALS_CHROMIUM` a different Chromium binary. A load whose API
requests fail is an error, not a measurement. The job fails when a route is over its budget in
`frontend/web-vitals-budgets.json` (LCP ≤ 1.5 s, TBT ≤ 500 ms, CLS ≤ 0.01 for every route), or
when the last loading placeholder on the first screen leaves later than the LCP budget or is still
there when the load ends ("SKELETONS"; placeholders below the fold don't count). When a
change has to go over, raise that route's budget in the same PR and say in the PR description why.
The CI runner is faster than a mid-range phone, so local runs on a slower machine read higher.

## Conventions

`docs/conventions/` holds the project's coding rules — one file per area: tech stack, code
quality, Svelte 5 runes patterns, API and repository patterns, migrations, testing (including
external APIs, and [what to do about a flaky test](conventions/Flaky-Tests.md)), the design system, UI quality, PWA behavior, backup/restore,
[how a feature declares its permissions](conventions/Permissions.md),
[the query performance checklist](conventions/QueryPerformance.md),
[adding a storage provider](conventions/AddingAStorageProvider.md),
[adding an AI provider](conventions/AddingAnAIProvider.md),
[adding a geocoding provider](conventions/AddingAGeocodingProvider.md),
[adding a sign-in provider](conventions/AddingASignInProvider.md),
[adding an import format](conventions/AddingAnImportFormat.md), and
[adding a database](conventions/AddingADatabase.md). Read the ones
relevant to what you're touching before writing code; they are the authority on style, and they
are more specific than this guide.

