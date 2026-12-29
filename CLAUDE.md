# CLAUDE.md — VROOM agent entry point

VROOM is a self-hostable PWA for tracking the true cost of car ownership. Two apps in one
repo:

- `backend/` — Hono on Bun, Drizzle ORM + SQLite (WAL; the default) or Postgres (when
  `DATABASE_URL` is a `postgres://` or `postgresql://` URL), cookie sessions in its own
  session store (`src/api/auth/session-store.ts`), Biome. Dev port 3001.
- `frontend/` — SvelteKit + Svelte 5 runes, Tailwind v4, shadcn-svelte, layerchart. Dev port 5173.

Coding conventions live in `docs/conventions/*.md`. Read `Overview.md`, `SveltePatterns.md`,
`CodeQualityRules.md`, `DatabaseMigrations.md`, and `Testing.md` before writing code
(`QueryPerformance.md` too when you add or change a query);
`DesignSystem.md` + `UIQuality.md` before writing UI.

## Commands

| | Backend (`cd backend`) | Frontend (`cd frontend`) |
|---|---|---|
| Install | `bun install` | `npm ci` |
| Dev server | `bun run dev` | `npm run dev` |
| Tests | `bun run test` | `npm run test` |
| Full gate | `bun run all:fix && bun run validate` | `npm run all:fix && npm run validate` |

`validate` runs lint, format check, type-check and tests in both apps; the backend's also
builds. Run it in every subfolder you modified
and fix everything it reports, including pre-existing findings. CI runs the same checks as
separate job steps, and also builds the frontend and runs the Chromium e2e suite.

First-time backend setup: copy `.env.example` to `.env`, then `bun run db:init` (add
`--seed`, or `bun run db:seed`, for sample data). Sign-in needs a Google, GitHub or OIDC
provider configured in `.env`, and nobody can sign in as the seeded `demo@example.com` user.
`DEMO_MODE=1` adds a separate read-only demo garage that opens without signing in. See
`docs/development.md` § Signing in.
Use `db:init`, never `drizzle-kit push`: init applies the committed `drizzle/` migrations
(`drizzle-pg/` on Postgres), while push diffs the schema straight onto the DB and will offer to
drop columns.

## Architecture in one pass

Backend request path: `middleware → routes → repository → Drizzle → SQLite or Postgres`. One
folder per domain under `src/api/<domain>/` (`routes.ts`, plus a `*repository.ts` for whatever
data access it has), usually mounted at `/api/v1/<domain>` in `src/app.ts` (exceptions in
[`APIConventions.md`](docs/conventions/APIConventions.md#domain-structure)). Every repository takes the
async Drizzle session in its constructor and is never exported as an instance: register it in
`contextOn` (`src/app-context.ts`, shared by `createAppContext` and `createPostgresAppContext`)
and call it through `repos()` — no DI;
`db-access-ratchet.test.ts` fails on a module-level instance. Many also extend `BaseRepository`
for the common CRUD.

Frontend data path: `route/page → component → store → service → apiClient`. `api-client.ts`
is the only place app code calls the global `fetch`; `api-transformer.ts` owns the expense
shape conversion (`expenseAmount` → `amount`, and `volume` → `volume` or `charge` by fuel
type), so every expense read goes through `fromBackendExpense`.

Expense-linked records (financing payments, insurance premiums, reminder materializations) use
a polymorphic `source_type` + `source_id` pair on `expenses` rather than per-feature columns.

See `docs/architecture.md` for the design decisions behind these.

## Quality bar

A green build is the floor, not "done".

1. **Data safety is sacred.** No silent loss. Every schema table is either round-tripped by
   backup/restore or on the documented exclusion list (`EXCLUDED_BY_DESIGN`) in the backend's
   `src/api/sync/__tests__/backup-table-coverage.test.ts`, and those guards fail if a new table
   is silently omitted. The list, by reason:
   - account identity and sign-in history: `users`, `sessions`, `account_events`;
   - secrets that only work on this server: the encrypted provider credentials
     (`user_providers`), the hashed calendar feed links (`calendar_feeds`) and the per-device
     push subscriptions (`push_subscriptions`);
   - community stats publication state, which belongs to the server rather than to one account
     and would import a foreign population if restored on another server: the released figures,
     their release time and the release member tags (`community_stats`, `community_refreshes`,
     `community_release_members`), which the daily job replaces at each release and withdraws
     groups from in between, and the server's own noise key (`community_noise_keys`), which it
     keeps from run to run;
   - the community collector key and its cached stats file (`community_collector`), which
     identify this server to the collector and would let a restored copy on another server
     speak for it;
   - roles, role assignments and overrides (`roles`, `role_permissions`, `role_assignments`,
     `permission_overrides`), since a restore must never grant access: restored shares
     re-create theirs;
   - records of what passed between accounts on this server: sharing notifications
     (`share_notifications`), the notices that a leaving account's photos need storage
     (`deletion_storage_notices`), and vehicle transfers and their photo hand-overs
     (`vehicle_transfers`, `photo_hand_overs`);
   - state that belongs to the server, not to one account: the audit log (`audit_events`),
     server settings (`server_settings`), sign-up invites (`server_invites`), the per-account
     server AI request counts (`server_ai_usage`), and the record that the minor-unit money
     migration ran (`money_unit_migrations`);
   - short-lived working state: the driver fill-in batches (`driver_backfills`), which only
     serve undo while entries keep their drivers, and trips still in progress (`trip_drafts`).

   Destructive actions disclose their full cascade; offline writes never drop.
2. **Correct for everyone.** Unit- and currency-correct for metric and non-USD users;
   timezone-correct dates; a user can never read or write another user's data.
3. **Four states + a11y + mobile-first.** Every surface handles loading, empty, error, and
   data; passes axe; no mobile horizontal overflow.
4. **Compose, don't reinvent.** One way to do a thing. Use the kit (`/dev/gallery` in dev,
   `DesignSystem.md`) and the shared helpers.
5. **Leave a guard.** When you fix a bug class, commit a test that fails without the fix.
6. **No comments in code.** Names, types, and structure carry the intent. Do not add comments,
   JSDoc, file headers, section labels, or commented-out code: they go stale and mislead the next
   reader, human or agent. When a comment feels necessary, rename or extract a well-named
   function or constant instead. The only exceptions are tool directives (`biome-ignore`,
   `eslint-disable`, `ts-expect-error`, `svelte-ignore`), a one-line reason inside an
   intentionally empty block, and a one-line note for an external constraint the code cannot
   express (a vendor quirk, a SQLite limit, a security invariant). Never write ticket IDs,
   changelog prose, or "fixed in…" notes; history belongs in git.
   `backend/src/__tests__/no-code-comments.test.ts` scans both apps and fails CI on any comment not
   listed in its allowlist; adding an entry needs the same justification as an exception.

## Hard rules

- Never commit or push to `dev` or `main`, and never force-push a shared branch. Branch from
  `dev` and open a PR against `dev` that links its issue (`Fixes #N`). `main` is release-only:
  it moves by a release PR from `dev` or a hotfix (see `CONTRIBUTING.md`). An agent may merge
  its own PR once every required check passes and a reviewer other than the author has
  approved the latest commit with no unresolved blocking findings; a UI change carries
  before/after screenshots or a GIF in the PR. That applies only to PRs into `dev`: an agent
  never merges, arms auto-merge on, or approve-merges a PR whose base is `main`. The owner
  merges every release PR and every hotfix into `main`.
- Never edit, renumber or delete a migration that is on `main`: production has applied it.
  CI's migration guard fails on any change.
- Never read or commit credential files. `.env` stays local.
- Prefer editing an existing file over adding one; delete dead code rather than parking it.
