# VROOM E2E Tests

Playwright specs for the critical user journeys, mobile layout, and accessibility.
Config: `frontend/playwright.config.ts` (`testDir: ./e2e`).

## Running

```bash
npm run test:e2e              # all five browser projects, dev server
npm run test:e2e:chromium     # one engine, the fast inner loop
npm run test:e2e:mobile       # Mobile Chrome + Mobile Safari
npm run test:e2e:ui           # interactive
npx playwright test --list    # enumerate without running
npx playwright test e2e/auth.spec.ts
npx playwright show-report

E2E_TARGET=preview npx playwright test   # against the production bundle
```

Prerequisites:

- `npx playwright install` once, for the browser binaries.
- Nothing else. Playwright starts the server itself (`webServer`). On the dev target, a dev
  server already on 5173 is reused locally.
- **No backend and no database.** Every `/api/v1/...` request the app makes is answered
  in the browser by `page.route` (see `support/mock-api.ts`). An endpoint the mock does not
  know gets a 404 whose body names the path, so a new app request shows up as a readable
  failure instead of an `undefined` field.

A failing test uses its full 90s timeout, so a red run takes much longer than a green one.

## What runs in CI

The jobs are in `.github/workflows/ci-cd.yml`:

- **`frontend-e2e`** (`Frontend E2E (1/2)` and `(2/2)`) runs the suite on the dev target in two
  shards, with no build step: `npm run test:e2e:chromium -- --shard=N/2 --grep-invert @quarantine`.
  It is skipped on a backend-only change.
- **`frontend-checks`** builds the app, then runs the preview-only tests on the preview target.
  That covers the service worker, the manifest, the precache, reloading the app offline, and the
  security headers:

  ```bash
  E2E_TARGET=preview npx playwright test --project=chromium --grep "$PREVIEW_ONLY_E2E" --grep-invert @quarantine
  ```

  `PREVIEW_ONLY_E2E` is set once at the top of the workflow:
  `PWA surface|Opening the app offline|With the service worker and no network at all|Security headers`.

- **`frontend-e2e-quarantine`** (`Quarantined E2E (dev)` and `(preview)`) runs only the tests
  tagged `@quarantine`, each on the target the required jobs would run it on: the dev leg runs the
  tagged tests outside `PREVIEW_ONLY_E2E`, and the preview leg runs the tagged tests inside it
  (`--grep "^(?=[\s\S]*@quarantine)(?=[\s\S]*(?:$PREVIEW_ONLY_E2E))"`, so a multiline title
  still matches). It starts only when a test file in `e2e/` mentions the tag
  (`grep -rqsl --include='*.ts' '@quarantine' frontend/e2e`), so this README does not start it. It
  is not required; see `docs/conventions/Flaky-Tests.md`.
- **`frontend-test`** (`Frontend Tests`, the required check) runs no E2E tests. It passes when
  `frontend-checks`, the unit-test shards, `frontend-e2e` and `accessibility` passed (E2E may be
  skipped on a backend-only change), and it merges the unit-test coverage shards.

Each E2E job lists the tests that passed only on retry, and uploads `playwright-report/` as an
artifact (`playwright-report-1`, `-2`, `-preview`, `-quarantine-dev` or `-quarantine-preview`) with the axe violation JSON
attached. Only Chromium runs in CI. The five-project matrix at `workers: 1` costs roughly five
times as much, for regressions that are rarely engine-specific, so the other engines and the
mobile viewports are a local, pre-release check.

The `Accessibility (axe)` job runs the core-pages axe suite against the real backend, then the
real-backend smoke suite against the same servers, non-blocking, with its report uploaded as `smoke`; see
[The core-pages axe suite](#the-core-pages-axe-suite-e2e-a11y) and
[The real-backend smoke suite](#the-real-backend-smoke-suite-e2e-a11ysmokespects).

The harness is also its own type-check program. SvelteKit generates the app's `include`
list, which covers `src/` only, so `frontend/tsconfig.e2e.json` extends the app's
`tsconfig.json` and covers `e2e/` and `playwright.config.ts`. CI runs
`npx tsc -p tsconfig.e2e.json --noEmit`. Run it before pushing.

## The two server targets

|                           | default (`vite dev`, 5173)             | `E2E_TARGET=preview` (`vite preview`, 4173) |
| ------------------------- | -------------------------------------- | ------------------------------------------- |
| Build step                | none                                   | full `vite build` (~17s)                    |
| Serves source             | always current                         | the bundle that ships                       |
| Service worker + manifest | **no** (`withPwa` has no `devOptions`) | yes                                         |
| `reuseExistingServer`     | yes (locally)                          | never                                       |

The dev server is the default: no build step, it recompiles from source so a reused server
can never serve a stale bundle, and it needs neither the backend nor a database. Its one gap
is the PWA surface. `vite dev` serves no service worker and no web app manifest, so the tests
that need them skip with that reason on the dev target and run on the preview target: six in
`pwa.spec.ts` (the manifest and its install screenshots, service worker registration,
precaching, and the two new-version prompts), the three in `offline.spec.ts`'s _Opening the
app offline_, and the two in `offline-changes.spec.ts`'s _With the service worker and no network
at all_. A new preview-only `describe` must be added to `PREVIEW_ONLY_E2E` in the workflow too, or CI never runs it. Run the preview target when you change `vite.config.ts`, the service
worker, or the manifest.

Turning on `devOptions` would make those pass against a dev service worker, which is a
different artifact from the one that ships. That would be green without testing what matters,
which is why the preview target exists.

## Cold start and `globalSetup`

`vite dev` compiles a route's module graph the first time it is requested, and the first route
also pays dependency optimization. Charged to a test, that one-time cost reads as a content
failure ("expected the heading, saw the loading shell").

So `globalSetup` (`support/warm-dev-server.ts`) walks every route the specs visit in one browser
before any test runs, using the same `mockApi` fixtures. It prints a summary line such as
`[e2e] warmed N/N routes in Ts`.

Warming cannot fail the suite. A route that fails to warm is listed as `un-warmed` with the
reason it failed, and still runs its own tests, which then fail with a real assertion. The
`chromium.launch()` is inside that guard too, so a missing browser binary prints
`warming skipped: …` instead of aborting the run.

## Harness settings

Everything below differs from Playwright's defaults. If you change one, update this table with
the reason.

| Setting          | Value                             | Why                                                                                                                                                                                                                                                                                                                              |
| ---------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retries`        | 0 locally, 2 on CI                | A local retry hides a flake from the only person able to reproduce it. CI retries because a red shared pipeline blocks everyone.                                                                                                                                                                                                 |
| `workers`        | default locally, 1 on CI          | Local flakes come from `svelte-kit sync` force-reloading pages, not from worker count, so a cap would not help locally. CI pins 1 for a stable shared runner.                                                                                                                                                                    |
| `reporter`       | `list` + `html` (`open: 'never'`) | `open`'s default (`on-failure`) starts a report server and never returns, which hangs CI and any non-interactive caller.                                                                                                                                                                                                         |
| `timeout`        | 90s (default 30s)                 | On the dev target, a test that triggers a route re-compile needs room for several slow assertions, not just one.                                                                                                                                                                                                                 |
| `expect.timeout` | 20s (default 5s)                  | A route re-transforms whenever anything it imports changes on disk, and `svelte-kit sync` rewriting `.svelte-kit/generated/` is enough to trigger it. At 5s those re-compiles surface as "expected heading, saw the loading shell". Kept under the test timeout so a genuine hang fails on the assertion that is actually stuck. |
| `webServer.url`  | not `port`                        | `url` waits for the app to answer a request. `port` only waits for something to hold the socket, and a dev server binds the port well before it can serve its first SSR render.                                                                                                                                                  |

## Known flake (dev target)

Anything that runs `svelte-kit sync` rewrites `.svelte-kit/generated/`, and `vite dev` answers
by force-reloading **every page it is currently serving**. Mid-test that surfaces as:

```
Error: page.evaluate: Execution context was destroyed, most likely because of a navigation
Error: page.goto: NS_ERROR_ABORT
```

No timeout absorbs it, because the navigation is aborted, not slow. A concurrent
`npm run check`, `npm run validate`, `vitest`, or a second editor on the same checkout is enough
to trigger it.

So **do not run the typecheck or unit suites alongside `npm run test:e2e`.** If you must, use
`E2E_TARGET=preview`: a built bundle has no HMR and is immune. Capping `workers` does not help.

## Specs

| File                             | Covers                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.spec.ts`                   | landing sign-in affordance, provider list, provider-fetch failure, OAuth handoff, route protection, signed-in bounce, profile, sign-out                                                                                                                                                                                |
| `vehicle-management.spec.ts`     | empty fleet, fleet cards, picking one opens it, financed badge, create form, validation, POST; archiving a sold car (dialog, PUT, banner, read-only actions, Garage's Archived list, unarchive); a same-car `?tab=` link and a link to another car without a reload; the nav's Add expense prefilled with the open car |
| `expense-entry.spec.ts`          | form fields, category set, validation, fuel-only fields, odometer monotonicity, create POST, offline queue + drain, list, search, category filter, delete, per-layout fields, mobile layout                                                                                                                            |
| `analytics.spec.ts`              | summary load, quick stats, fuel tab, tab switching, zero-data state, error + retry, the Cars filter's Include archived cars switch                                                                                                                                                                                     |
| `admin-users.spec.ts`            | Admin opens the first tab the account may use; Users filters and sign-out everywhere; Audit log filter; Health's server, jobs and providers; Server settings switches and the private-network list; the old /settings/server address                                                                                   |
| `pwa.spec.ts`                    | install meta tags, offline badge, responsive overflow, mobile nav, the assistant-provider confirmation toast staying in view, the route, theme and every-accent axe ratchets, and six preview-only tests (manifest, install screenshots, service worker, precache, new-version prompts)                                |
| `expenses-a11y.spec.ts`          | the expense list's axe-clean states: split group collapsed and expanded, row actions revealed by tap, insurance-blocked delete, keyboard reach into a split row's actions                                                                                                                                              |
| `offline-changes.spec.ts`        | editing and deleting a synced expense offline: Unsynced rows, Undo, Retry, drop, conflicts with a newer server copy, a reload in between, an expense not on this device, and (with the service worker, preview-only) no network at all                                                                                 |
| `offline.spec.ts`                | an expense saved offline shows on the list and the form reopens with the cached vehicles; an entry the server rejected can be edited and synced; preview-only: a visited page reloads offline, an unvisited one shows the offline page, and the dashboard and Add expense open offline unvisited                       |
| `backup-now-choose.spec.ts`      | Back up now: provider switches start from the saved settings, photo-only storage left out, only the chosen ids sent; keeping the saved choice sends no list                                                                                                                                                            |
| `chart-a11y-inventory.spec.ts`   | every chart on the dashboard, each analytics tab and Explore chart shape, and each vehicle tab has a text alternative, arrow-key access to its points and a table; each view attaches its chart inventory as JSON                                                                                                      |
| `business-mileage-rate.spec.ts`  | Trips links to the business mileage rate, setting it shows the business mileage value, and the demo garage does not save it                                                                                                                                                                                            |
| `dashboard.spec.ts`              | the 375px layout (hero in the first 300px, no layout shift, no sideways scroll), the Needs attention card, the 12-month chart's highest month                                                                                                                                                                          |
| `first-storage-receipt.spec.ts`  | a new account's photo dialog asks for storage, the first storage it adds becomes the photo source, and a receipt then uploads with the expense                                                                                                                                                                         |
| `instant-row.spec.ts`            | a new expense shows on the list while the list fetch is held, and the time after Save is logged                                                                                                                                                                                                                        |
| `member-permissions.spec.ts`     | a car owner's per-person settings on the People tab: deny one permission, a role change refused while another saves, a role made from the sheet, the sharee losing trip logging, and forced colors                                                                                                                     |
| `long-nickname.spec.ts`          | a long one-word vehicle nickname never makes a page scroll sideways, at 320, 375, 640 and 1280                                                                                                                                                                                                                         |
| `navigation-menus.spec.ts`       | the More menu and the sync status panel open and close on a wide screen; the phone bottom bar's More sheet and Escape                                                                                                                                                                                                  |
| `optimistic-create.spec.ts`      | a new expense is on the list, marked Unsynced, before a slow save returns; a refused save keeps its row and reason across a reload                                                                                                                                                                                     |
| `optimistic-edit.spec.ts`        | an edit shows before the PUT answers; a failed or timed-out PUT restores the saved amount with Retry and Edit; a refusal for lack of access offers neither                                                                                                                                                             |
| `people-tab.spec.ts`             | the owner sees invitations with their expiry and what each role can do; a member sees who has access and can leave the car                                                                                                                                                                                             |
| `restore-dialog.spec.ts`         | the restore dialog closes on an outside press before a restore starts, and stays open until a running restore finishes                                                                                                                                                                                                 |
| `security-headers.spec.ts`       | the Content-Security-Policy and the other security headers, and no CSP violation signed out or signed in (preview-only)                                                                                                                                                                                                |
| `server-roles.spec.ts`           | an admin duplicates a built-in server role and turns one permission on                                                                                                                                                                                                                                                 |
| `share-financials.spec.ts`       | the owner shows loan and insurance details to one person and invites; a co-owner invited by keyboard, and access from a role shown as such                                                                                                                                                                             |
| `skip-link.spec.ts`              | the first Tab shows "Skip to content", and Enter moves the next Tab past the nav                                                                                                                                                                                                                                       |
| `sync-conflict-phone.spec.ts`    | at 375×667 after a failed save, the conflict choices are at least 40px tall and on screen, and so is the title                                                                                                                                                                                                         |
| `vehicle-actions-menu.spec.ts`   | the vehicle page's actions menu: opening, closing, Escape returning focus, and Share opening the share dialog                                                                                                                                                                                                          |
| `vehicle-instant-row.spec.ts`    | a new expense shows in the vehicle's Recent card and Expenses tab while their fetches are held, and replaces "no expenses yet"                                                                                                                                                                                         |
| `vehicle-finance.spec.ts`        | the car page's Finance tab: the loan balance, payments made and the principal and interest split, the next payment and its terms, payment history and Show all, the payment planner saving a new amount, Record payment opening a filled-in expense, and saving it POSTing an expense linked to the loan               |
| `expense-split-delete.spec.ts`   | deleting a split expense: one DELETE to `/expenses/split/:groupId` removes every share and the month total drops by the whole split; Undo brings both back and sends no DELETE                                                                                                                                         |
| `analytics-tabs.spec.ts`         | Cross-vehicle, Per vehicle and Year in review: each tab's figures from its own endpoint, the Cars filter, picking another car or year re-requesting, and a failed load with Retry                                                                                                                                      |
| `vehicle-photo-carousel.spec.ts` | the vehicle page's photo carousel: a placeholder while its code loads, and a message when the chunk fails to load                                                                                                                                                                                                      |
| `back-drafts.spec.ts`            | a half-filled new expense survives leaving and Back, Cancel discards the draft, and an opened chart group stays open on a phone                                                                                                                                                                                        |
| `back-forward.spec.ts`           | Back and Forward keep the tab, filters, page, picked car and Dashboard period on Analytics, Expenses, the car page and the Dashboard                                                                                                                                                                                   |
| `date-picker.spec.ts`            | jumping to a past month and typing a date, the range picker keeping its size across months, both axe clean                                                                                                                                                                                                             |
| `remind-next-time.spec.ts`       | a logged oil change offers a filled-in reminder, no offer when one exists, the car page's New reminder, and the toast's 40px actions                                                                                                                                                                                   |
| `scroll-restore.spec.ts`         | Back to a list that loaded late or after Load more returns to the same rows and place; a fresh visit opens at the top                                                                                                                                                                                                  |
| `settings-hub.spec.ts`           | the Settings hub's section pages, search landing on a setting, and Back restoring the search                                                                                                                                                                                                                           |
| `tap-targets.spec.ts`            | no control under 40×40px on the main routes and an empty car's Trips tab                                                                                                                                                                                                                                               |

### Known gaps

None at the moment. Add a flow here when it has no spec.

## Accessibility ratchet

Every scan in the suite goes through `support/axe.ts`, which pins the tag set to
`wcag2a`/`wcag2aa`/`wcag21a`/`wcag21aa` and attaches the full violation JSON to the HTML report
whether the test passes or fails. A spec that scanned a narrower tag set would report an empty
violation list for a page that fails WCAG. The helper also freezes CSS transitions and animations
before the scan, so axe samples the settled colour rather than a mid-`transition-colors` frame.

Three layers, each covering what the others cannot reach:

- **`pwa.spec.ts`, `A11Y_ROUTES`.** `/`, `/auth`, `/privacypolicy`, `/termsofservice`, `/dashboard`, `/expenses`, `/expenses/new`,
  `/vehicles`, `/vehicles/new`, a vehicle's detail page, `/analytics`, `/insurance`, `/insurance/new`,
  `/reminders`, `/reminders/new`, `/trips`, `/settings`, `/settings?q=backup`, `/admin/users`, `/admin/roles`,
  `/admin/settings`, `/admin/audit`, `/admin/health`, `/settings/storage`, `/settings/ai`, `/settings/account`,
  `/settings/display`, `/settings/data`, `/settings/connections`, `/settings/community`, `/setup`,
  `/settings/providers/new` and the not-found page, as they first render. Each entry carries its debt list, whether it is a signed-out surface, and a
  locator that proves its own content rendered.
- **`pwa.spec.ts`, the theme sweep.** `/dashboard` in dark mode under each non-default registry
  theme. A theme swaps the custom properties the whole app paints from, so a low-contrast palette
  fails on every route at once, which no default-palette scan can see. Chromium only: axe derives
  it from computed colour, which does not differ by engine. The theme ids come from
  `THEME_REGISTRY`, so a new theme is scanned as soon as it is added.
- **`expenses-a11y.spec.ts`.** The expense table's post-interaction states: a row's actions exist
  only after a tap, and a split group renders only when a fixture carries a `groupId`.

It is a **ratchet**. Each route lists the rule ids it currently violates, and the test fails only
on an id that is not on that list, so existing debt blocks nobody while a new class of violation
does. Every recorded debt list is currently **empty**, a zero-violation gate. Shrink a list when
you fix something: an id left behind after a fix makes the ratchet looser than the app.

Two assertions guard the ratchet against silent passes. A route whose readiness locator is generic
enough to match the app shell, or the sign-in page the auth gate redirects to, would scan the wrong
page and pass. So every route states the content that proves it rendered, and the test re-checks
`page.url()` **after** the scan. Route protection runs in an effect once `/auth/me` resolves, so
right after `goto` the URL is still the requested one whether or not the app is about to redirect.

## The core-pages axe suite (`e2e-a11y/`)

`frontend/e2e-a11y/core-pages.spec.ts` is a second axe suite with its own config
(`e2e-a11y/playwright.config.ts`). Unlike the specs above, it runs against the **real backend**:
it opens the demo garage ("See a demo garage") and scans the dashboard, the garage, a vehicle
(every tab), add and edit for an expense and a fill-up, reminders, analytics (every tab),
insurance and settings. Each page is scanned at 375 and 1280 wide, in light and dark, with
`wcag2a`/`wcag2aa`/`wcag21a`/`wcag21aa`/`wcag22aa`. It fails on any serious or critical
violation, with no debt list, and attaches every scan's full violation list to the report.

```bash
npm run test:a11y   # playwright test -c e2e-a11y/playwright.config.ts
```

It needs a built frontend served on `http://127.0.0.1:4173` and a backend on
`http://127.0.0.1:3001` started with `DEMO_MODE=true` (CI also sets `DISABLE_RATE_LIMIT=true`).
`A11Y_BASE_URL` and `A11Y_API_URL` point it elsewhere, and `A11Y_CHROMIUM` sets the browser
binary. The `Accessibility (axe)` CI job starts both servers the same way, runs
`npm run test:a11y` and uploads the report as `accessibility`. `Frontend Tests` waits on it
and fails when it fails, so a serious or critical violation blocks the merge.

## The real-backend smoke suite (`e2e-a11y/smoke*.spec.ts`)

Everything under `e2e/` answers the API from `support/mock-api.ts`. So a backend change the mock
does not copy, such as a renamed field or a different envelope, stays green there, and no write
there ever reaches a server. The smoke suite runs the critical flows against the real backend the
axe suite uses. It has its own config, `e2e-a11y/smoke.config.ts`, which takes the axe config's
browser, base URL and workers and runs only the `smoke*.spec.ts` files. The axe config ignores
them.

```bash
E2E_DISPOSABLE_DB=1 DATABASE_URL=/tmp/vroom-smoke/a11y.db \
  npx playwright test -c e2e-a11y/smoke.config.ts
```

It needs the axe suite's two servers (see above), with the backend started on the same
`DATABASE_URL`.

**A throwaway database only.** `smoke-writes.spec.ts` signs each test in as its own new account,
so the tests can write and can't see each other's data. The `account` fixture
(`writable-account.ts`) inserts a user with the built-in Member role and a session straight into
the backend's SQLite file, the way `scripts/web-vitals-seed.mjs` does for the Web Vitals job. It
refuses to start unless `E2E_DISPOSABLE_DB=1` is set and `DATABASE_URL` names a SQLite file that
already exists inside the OS temp directory or `RUNNER_TEMP`. With the default config, including
the backend's own `./data/vroom.db`, each write test fails at once with a message that says how to
run it, before it opens any file. The fixture deletes the account in a `finally`, so its session,
role, cars and expenses go with it even when the test or the fixture's own setup fails.
`smoke-guard.spec.ts` pins both rules and needs neither server.

Each write test reads its result back from the server through a separate request context
(`account.server`), not from the page:

- an expense entered in the form is saved with its car, category and amount, and an edit to its
  amount and description is saved too;
- an edit made offline (API requests aborted, `offline` dispatched) shows as Unsynced while the
  server still has the old amount and `updatedAt`, and reaches the server once back online;
- a backup downloaded from `/sync/backups/download`, restored from Settings › Storage with
  Replace everything, brings back the expense deleted since and drops the one added since;
- the insurance form creates a policy the server keeps, on the chosen car, with its first term's
  policy number and total cost.

`smoke.spec.ts` covers the read-only demo garage:

- signed out, a protected page sends you to `/auth`;
- See a demo garage opens the dashboard with the demo banner;
- the garage lists every car `GET /vehicles` returns, and picking one opens it;
- an expense from `GET /expenses` turns up in the list's search, and its edit form shows the
  backend's `expenseAmount`;
- the mock's fixtures and envelopes (`AUTH_ME`, `VEHICLE_CAMRY`, `BACKEND_EXPENSES`, `SETTINGS`,
  `POLICY_EXPIRED`, `dataEnvelope`, `pageEnvelope`, `errorEnvelope`) have the real responses'
  shape. Every key the mock sends exists in the backend's response, with the same JSON type
  unless one side is null. And both the mock and the backend carry every key the app's type
  requires (`AuthMeResponse`, `Vehicle`, `BackendExpenseResponse`, `UserSettingsResponse`,
  `ApiErrorEnvelope` and so on), listed in `contracts.ts`. `requiredKeys<T>()` fails the
  type-check when a list leaves out a required key of `T`, so the lists can't fall behind the
  types, and `contractOf<T>()` also fails it when a required object or list key of `T` has no
  nested contract, or when that contract's `nullable` doesn't match whether `T` allows null
  (`contracts.type-guard.ts` holds the cases). A null where a required nested object or list
  belongs (`/auth/me`'s `user`, a policy's `terms`, the settings' `checkinSettings`, a list's
  `data`, a page's `pagination`) counts as a break, on either side, in every row of a list; a
  required key sent as `undefined` counts as missing, since JSON drops it. The settings'
  `storageConfig`, `backupConfig` and `providerDefaults`, and an expense's `tags` (a split row
  stores them as null), may be null, as the server can send them. A refused demo write must also
  answer `DEMO_READ_ONLY` and leave the expense unchanged;
- Leave the demo signs out.

`smoke-writes.spec.ts` also compares, as its throwaway account, the mock's `SYNC_STATUS` with the
real `GET /sync/status` and `createdVehicleReply` with the real `POST /vehicles` reply for a
catalogue-backed car (`catalogModelId: 'honda-civic'`): every key
the mock sends exists with the same JSON type, and every key the backend sends, null ones included,
is in the mock's answer as serialized to JSON too.

`smoke-contracts.spec.ts` checks the parity helper itself (an `/auth/me` without its metadata,
an error without its `code`, null for a required nested object or list) and the mock's write
replies, and needs neither server.

**Runtime target.** The whole smoke suite finishes inside 3 minutes at its 2 workers, and each test
inside 60 seconds. Both are enforced in `smoke.config.ts`: `globalTimeout` is 180 000 ms, so a run
that grows past the budget fails instead of slowly eating the job's 26-minute timeout, and
`timeout` is 60 000 ms per test. The HTML report goes to `playwright-report/smoke/` and lists each test's
duration.

**In CI.** The `Accessibility (axe)` job runs it in its `Run the real-backend smoke suite` step,
after the axe scans and the `accessibility` upload, reusing the job's boot steps: the backend
starts on `DATABASE_URL=$RUNNER_TEMP/a11y.db`, and the step sets `E2E_DISPOSABLE_DB=1` and the same
`DATABASE_URL` before it runs `npx playwright test -c e2e-a11y/smoke.config.ts`. The step is
non-blocking (`continue-on-error`) until the suite has been green on `dev`, so a smoke failure
doesn't fail the job. It starts Playwright only when the run and its upload fit before the job's
26-minute timeout, and otherwise warns and fails, still non-blocking. The report uploads as its own
`smoke` artifact: `playwright-report/smoke/`, `test-results/smoke/` and the backend log. A
separate step first checks that the upload still fits before the timeout, and skips it with a
warning when it doesn't.

**Flakes.** The suite runs with `retries: 0`, like the axe scans, and the rules in
`docs/conventions/Flaky-Tests.md` apply unchanged: fix it the same day or quarantine it. The
config's `grepInvert: /@quarantine/` takes a test tagged `@quarantine`, with its `flaky` issue
number in the body, out of the required job. No quarantine job runs `e2e-a11y/` yet, so a
quarantined smoke test runs nowhere until it is fixed, as the table there says for Vitest.

## Conventions

- `mockApi(page, …)` first, then any spec-specific `page.route()` override. Playwright runs matching
  handlers in reverse registration order, so the later one wins. An override that only wants to
  observe should record and then call `route.fallback()`.
- Mock bodies go through `fulfillData` / `fulfillPage`, which wrap the backend's `{ success, data }`
  envelope. `apiClient` unwraps `data`, so a bare payload silently makes every field `undefined`.
- Mock paths match EXACTLY, segment for segment. A `startsWith('/vehicles/')` prefix also swallows
  `/vehicles/:id/stats`, `/financing`, `/photos` and `/policies`, and answers each with the vehicle
  body. The caller then reads an unrelated shape, instead of getting the 404 that names the path.
- Fixtures are BACKEND-shaped (`expenseAmount`, not `amount`) because `fromBackendExpense` renames
  fields on the way in. Unit values must be real `UnitPreferences` members (`gallons_us`, not
  `gallons`), or the label helpers throw.
- Every payload in `support/mock-api.ts` carries `satisfies` with the type the app reads it as:
  the named fixtures (`satisfies Vehicle`, `satisfies ExpenseSummary` and so on), the inline
  answers (`[] satisfies Trip[]`, `satisfies TriggerResult`), and the write replies. A write reply
  never spreads the request: `createdExpenseReply`, `createdVehicleReply` and
  `signupSettingsReply` copy each response field from the request one by one, through readers
  that check its JSON type (and its allowed values, for a union), over a complete fixture
  (`CREATED_EXPENSE`, `CREATED_VEHICLE`). So a request-only field such as `timeZone` never
  comes back. The envelopes satisfy `ApiDataEnvelope`, `ApiPageEnvelope`, `ApiMessageEnvelope`
  and `ApiErrorEnvelope`, and `fulfillError` takes the backend's error `code`
  (`BACKEND_ERROR_CODES`) as well as the message, because `apiClient` classifies failures by it.
  `/auth/me`, `/expenses/count`, `/settings` and `/sync/status` use the types the app reads them
  as (`AuthMeResponse`, `ExpenseCountResponse`, `UserSettingsResponse`, `AccountSyncStatus`):
  `SETTINGS` and `SYNC_STATUS` fill in every field the server always sends, with an unset date as
  `null`. Where the app
  types an answer only on its service method, `Answer<typeof authApi.getProviders>` takes it from
  there. `mockApi`'s `vehicles` and
  `expenses` options take `Vehicle[]` and `BackendExpenseResponse[]`. So a fixture that drifts from
  the app's shape fails `npx tsc -p tsconfig.e2e.json` (the "Type check the E2E harness" step of
  Frontend checks), not a test 90 seconds later. Fill in every field the type requires with what
  the backend really sends. `createdVehicleReply` also keeps the fields the server adds to its
  reply (`vehicleKind`, `catalogModelId`, `unitPreferences`, `ownerCurrency`, `carShareEnabled`, and the
  archive fields as null), and sends null for an unset plate, nickname, VIN, mileage, purchase
  price or purchase date, as the server does, defaulting them
  the way the server does when the request leaves them out.
  `vehicleType` is the fuel (`gas`, `electric`, `hybrid`); the body style is `vehicleKind`.
  `support/mock-api.type-guard.ts` holds `@ts-expect-error` cases that fail the type-check if the
  options are loosened again. A new route in `mockApi` gets a `satisfies` too.
- Semantic selectors (`getByRole`, `getByLabel`, `getByText`), not CSS. The bits-ui `Select.Trigger`
  exposes role **combobox** (the `aria-haspopup` button), and a combobox takes its name from a
  `<label for>` or `aria-label`, never from its content, so query it as `getByRole('combobox', { name })`.
  The delete confirmation is role **alertdialog**, not `dialog`. Icon-only row actions are named by their `title` ("Delete expense"), not by visible text.
- `ExpensesTable` renders ONE layout at runtime (`{:else if isMobile.current}`), so the other is
  absent from the DOM, not hidden. The two carry different fields: the compact row is the
  description (or the category name), the short category name, date, vehicle and amount, and drops
  the place and the full category name. A test that asserts a field only
  one layout renders must pin the viewport, or it passes on the desktop projects and fails on the
  mobile ones. Prefer `.filter({ visible: true })` over `.first()` regardless, because the same
  figure can also appear in the page's summary card.
- Offline behaviour is driven by dispatching the window `offline` / `online` events. That is the
  real code path (`#lib/stores/offline.svelte.ts` listens to them) and behaves the same on all five
  engines, unlike `context.setOffline`. Dispatch inside `expect(...).toPass()`, because the
  listener is registered during hydration, which can finish after `goto` resolves.
- Reconnecting arms TWO drain paths: the `Sync N` button and `syncManager`'s 2-second auto-sync. A
  test must not count POSTs exactly. Assert that the row reached the server, that every attempt
  carries one `clientId`, and that the outbox ends empty.
- Assert with `await expect(...)`, never `page.waitForTimeout()`.

Projects: chromium, firefox, webkit, Mobile Chrome (Pixel 5), Mobile Safari (iPhone 12).
