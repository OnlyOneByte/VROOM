# Conventions Overview

The rules shared across the codebase. The other files in this folder go deeper on one area
each. For setup and the validation commands, see [`docs/development.md`](../development.md);
for how the system fits together, see [`docs/architecture.md`](../architecture.md).

## Tech Stack

- Monorepo: `frontend/` and `backend/` directories
- Frontend: SvelteKit + Svelte 5 (runes mode), Tailwind CSS v4, shadcn-svelte components on bits-ui, layerchart for charts, Vitest + Playwright for tests, ESLint + Prettier
- Backend: Hono on Bun, Drizzle ORM with SQLite (default) or Postgres, its own cookie session store (`backend/src/api/auth/session-store.ts`) for auth, Biome for linting/formatting

## Validation

Run `all:fix` and then `validate` in each subfolder you modified, and fix everything they
report, including pre-existing findings. What each step covers is in
[Development Guide § Validation](../development.md#validation).

## Svelte 5 Runes Mode

### State & Reactivity

- `$state(value)` for reactive state.
- `$derived(expression)` or `$derived.by(() => ...)` for computed values. Prefer `$derived` over `$state` + manual sync via `$effect` — if you call an "apply"/"update" function inside an `$effect`, it should be `$derived`.
- `$effect(() => { ... })` for side effects. Never create empty or no-op effects that track nothing.
- `let { prop = default } = $props()` for component props.
- Never use `$effect` to fire async data loads on reactive state that `onMount` already loads — it double-fetches. Use an explicit change handler instead.

### Handling `state_referenced_locally` Warnings

Svelte warns when a `$props()` or `$derived` value is captured once into `$state()` or a `const` instead of being used reactively. Apply this decision tree:

- If the prop can change during the component's lifetime (e.g., `data` from SvelteKit page load, a bindable parent prop), it's a real bug — use `$derived` instead of `const`.
- If the prop is stable for the component's lifetime (e.g., `expenseId` or `vehicleId` from a URL param, a one-time config prop), the warning is a false positive — `$state(!!prop)` for initial values is fine.
- If the value is reset by an `$effect` (e.g., dialog state reset when `open` changes), initialize with a plain default and let the effect handle it.
- Never "fix" the warning by wrapping in `$derived` when you actually need mutable `$state` — that changes semantics.

### Forbidden Patterns

- Never use `$:` reactive statements. Use `$derived()` or `$effect()`.
- Never use `ComponentType`. Use `Component` instead.
- Never use `class:`, `on:`, or other directives directly on Svelte components. They only work on HTML elements.
- Never use `|modifier` syntax on event attributes (e.g., `onmousedown|preventDefault`). Call the modifier inside the handler instead.
- Never use `$app/stores`. Use `$app/state` instead (rune-compatible, no `$derived($page)` wrapper needed).

```svelte
// ❌ WRONG
$: doubled = count * 2;
<Icon class:mr-3={expanded} />

// ✅ CORRECT
let doubled = $derived(count * 2);
<Icon class="base {expanded ? 'mr-3' : ''}" />
```

### Navigation

Route strings live in `#lib/routes.ts` (`routes` for static, `paramRoutes` for parameterized). Never hardcode a path like `'/dashboard'` in a component. All navigation goes through `resolve()` from `$app/paths` so the app works under any base path; this also satisfies the `svelte/no-navigation-without-resolve` lint rule.

- Static: `goto(resolve(routes.dashboard))`, `href={resolve(routes.dashboard)}`
- Parameterized: `resolve(paramRoutes.vehicle, { id: vehicleId })` — params go in the object, never interpolated into the string
- With query params: `gotoWithQuery(resolve(routes.expenseNew), { vehicleId })` from `#lib/utils/navigation`, or append to a resolved `href`. Never put a query string inside `resolve()`.
- Runtime-only paths (e.g., a `returnTo` URL param): `gotoDynamic(returnTo)` from `#lib/utils/navigation`

## UI Components

- Compose from the existing kit — shadcn-svelte primitives in `#lib/components/ui/`, app patterns in `#lib/components/common/`. Check before building a custom component. (See `DesignSystem.md` for the inventory.)
- Charts use the shadcn-svelte chart components (built on layerchart). Do not add recharts.
- Use semantic color tokens (`text-foreground`, `bg-background`, `text-muted-foreground`, `border-input`) instead of hardcoded Tailwind colors (`text-gray-900`, `bg-white`).
- Loading spinners are `LoaderCircle` from `@lucide/svelte` with `animate-spin`. No custom CSS spinners.
- Import icons from `@lucide/svelte` (the Svelte 5 package), not `lucide-svelte`. `.svelte` components use barrel imports — `import { Car, Fuel } from '@lucide/svelte'`. Plain `.ts` modules import each icon on its own (`import Car from '@lucide/svelte/icons/car'`), because the barrel makes everything that imports the module, such as the sync code, load every icon (`no-icon-barrel-in-modules.test.ts`). The `ui/` components' deep imports are upstream code and fine as-is. Don't mix emoji strings with Lucide icons in the same UI.
- Do not modify shadcn-svelte registry components (`#lib/components/ui/`) to fix warnings or lint issues. They are upstream-managed; diverging creates maintenance burden on registry updates. Tolerate warnings there (`eslint.config.js` already scopes the Svelte rules off for that directory).
- Form and form-like pages (vehicle, expense, insurance, odometer, settings, profile, providers) must wrap their content in `<FormLayout>` from `#lib/components/common/form-layout.svelte`, which applies the shared centered `max-w-2xl`. Never use inline `max-w-*` on a form page wrapper.

## Frontend Architecture

### Directory Layout (`frontend/src/lib/`)

| Directory | Purpose |
|---|---|
| `components/` | Svelte components by domain (vehicles, expenses, analytics, …), `ui/` for shadcn primitives, `common/` for app-level patterns |
| `services/` | API layer: `api-client.ts` (base) plus one `<domain>-api.ts` per domain, and `api-transformer.ts` for backend↔frontend shapes |
| `stores/` | Rune-based state modules (`app.svelte.ts`, `auth.svelte.ts`, `offline.svelte.ts`, `provider-catalog.svelte.ts`, `settings.svelte.ts`, `theme.svelte.ts`) — not `svelte/store` writables — plus the plain sign-out modules `session-end.ts` and `sign-out-hooks.ts` |
| `types/` | TypeScript type definitions (main barrel: `types/index.ts`) |
| `utils/` | Shared utility functions (formatters, validation, filters, calculations) |
| `constants/` | App constants: `auth-providers.ts`, `currencies.ts`, `expense-categories.ts`, `expense-category-descriptions.ts`, `limits.ts`, `messages.ts`, `providers.ts`, `regions.ts`, `time-periods.ts`, `ui.ts`, `vehicle-catalog.json` |
| `hooks/` | Svelte 5 reactive hooks (e.g., `is-mobile.svelte.ts`) |
| `theme/` | Theme registry and color-space helpers |
| `active-trip/` | The trip in progress: its banner and start/end sheets, auto check-ins and the offline trip queue |
| `location/` | Device location fixes, the location chip, and the cross-tab notice that saved locations were cleared |
| `vendor/` | Stand-ins for chart dependencies, swapped in by aliases in `vite.config.ts` |

### Rules

- API calls: use the domain service (`vehicleApi`, `expenseApi`, `settingsApi`, …) when it has the method you need; fall back to `apiClient` only for endpoints no service covers. Never use raw `fetch()` in components, stores, or utils — `api-client.ts` is the only exception.
- Types: define in `#lib/types/`. Avoid `any`; use proper types or `unknown` with type guards. Don't redefine a backend shape that `api-transformer.ts` already declares.
- Utilities: reuse from `#lib/utils/` (and `#lib/constants/` for shared maps). Don't reimplement existing logic in components.

Routes live in `frontend/src/routes/` under SvelteKit file-based routing; `#lib/routes.ts` is the canonical list.

## Backend Architecture

### Directory Layout (`backend/src/`)

| Directory | Purpose |
|---|---|
| `api/` | Route handlers by domain: admin, audit, auth, signup, vehicles, drivers, expenses, financing, insurance, odometer, photos, providers, reminders, calendar, settings, shares, transfers, roles, sync, trips, location, analytics, assistant, community, push |
| `db/` | Database connection, schema, migrations, seeding |
| `middleware/` | Hono middleware: auth, rate-limit, error-handler, idempotency, body-limit, activity tracking |
| `utils/` | Shared utilities: calculations, money, logger, validation, unit-conversions, vehicle-stats |
| `permissions/` | Permission registry, role templates, the route map and route guard, `authorize()` and the resolver (see `Permissions.md`) |
| `scripts/` | Operator scripts: `recover-admin.ts`, `rotate-provider-keys.ts`, `gen-vapid-keys.ts` |
| `test-helpers/` | Shared test setup, fakes, provider contracts and the source-scan ratchets |

### Rules

- Most domains under `api/` have a `routes.ts` with their Hono route definitions (`admin/` and `audit/` don't; see [APIConventions.md](APIConventions.md#domain-structure)). Most also have a `repository.ts` (or a domain-named one such as `insurance/claims-repository.ts`) holding the data access — follow the split the domain you're touching already uses.
- Every route maps to a permission, or is marked public with a reason. Declare a feature's permissions in a `capabilities.ts` next to its `routes.ts`; see `Permissions.md`.
- Use Biome for linting and formatting (not ESLint/Prettier). `bun run all:fix` chains `lint:fix`, `format:fix`, and `check:fix`.
- Schema changes go through generated migrations in `backend/drizzle/` and `backend/drizzle-pg/`: edit `db/sqlite/schema.ts`, then `bun run db:generate` and `bun run db:generate:pg`. Migrations apply automatically at startup via `runMigrations()`. Never use `drizzle-kit push` for a schema change — see `DatabaseMigrations.md`.

## Money (integer minor units)

All monetary values are stored AND computed as **integer minor units of the owner's currency** (`minorUnitScale`: 1 for the `noDecimals` currencies in `backend/src/shared-currencies.json`, such as JPY and HUF, 1000 for the `threeDecimals` currencies, such as KWD and BHD, and 100 for the rest; "cents" below means this unit). The pinned list, not `Intl`, decides the digits, because Bun and the browsers disagree for some currencies. The 25 money columns (expenses.{expenseAmount,groupTotal}, vehicles.{purchasePrice,salePrice}, vehicleFinancing.{originalAmount,paymentAmount,residualValue,excessMileageFee}, insuranceTerms.{deductibleAmount,coverageLimit,totalCost,monthlyCost,paymentAmount,premiumTotal,feesTotal,refundTotal}, insuranceTermVehicles.premiumAmount, insuranceCoverages.{limitPerPerson,limitPerAccident,limitAmount,limitPerDay,deductible}, insuranceTermDiscounts.amount, insuranceClaims.payoutAmount, reminders.expenseAmount) are `integer`, NOT `real`. Their 23 field names are listed in `MONEY_CENTS_FIELDS` (`api/sync/money-rescale.ts`); `paymentAmount` and `expenseAmount` each name a column on two tables. Dollars exist ONLY at two edges; everything in between (sums, splits, balances, analytics) is integer cents.

- **Input edge (major units → minor units):** every money Zod validator wraps the amount in `moneyDollarsToCents` (`backend/src/utils/money.ts`), which parses to thousandths (`PARSED_SCALE`); the route's `*FromApi` helper or `parsedToMinor` then converts that to the owner's scale and refuses digits the currency doesn't have. The non-Zod CSV import produces stored minor units directly. Never store a client amount without converting.
- **Display edge (cents → dollars):** convert at the API RESPONSE boundary — per-entity `*ToApi` helpers (`utils/money.ts`) + `api/analytics/api-transform.ts` for analytics. The frontend dollar contract is unchanged; do NOT convert inside repositories or analytics (they read/compute cents).
- **NOT money** (stay `real`/number): `apr` (%), `volume` (gal/kWh), `businessMileageRate` ($/mile rate), mileage, percentages, normalized scores (e.g. analytics `fleetHealthScore`). Whether an analytics field is money depends on its builder, not its name.
- **Backup/restore:** backup `currentVersion` is `'4.1.0'` (`3.1.0` stored minor units of the backup's own `currencyUnit`; `3.2.0` adds optional photo files; `3.3.0` adds trip check-ins; `4.0.0` adds structured insurance; `4.1.0` adds the former-member attribution on expenses). Restore accepts older backups and same-major ones up to the current minor, and refuses newer ones (`backupVersionError`). Older backups go through the ordered `BACKUP_UPGRADE_STEPS` before coercion: the `2.0.0` step ×100s pre-cents dollar amounts, the `3.1.0` step rescales cents (2.0.0 and 3.0.0 backups) to the currency's minor unit, and the `4.0.0` step (`structuredInsurance`) fills the structured insurance fields from 3.x terms. The ZIP path and the Google **Sheets** mirror (which records its version in a `Metadata` tab) run the same steps; see `BackupRestore.md` for mirrors that predate the tab and for changing the format. `MONEY_CENTS_FIELDS` (the columns the `2.0.0` and `3.1.0` steps convert) is drift-guarded by `money-cents-fields-guard.test.ts`.
- **Changing currency:** when `PUT /settings` changes `currencyUnit` to one with a different scale, `updatePreferencesWithCurrency` rescales every money column the user owns, plus absolute reminder splits, in the same transaction, with the backup step's `rescaleMoneyTables` (halves away from zero, split parts by largest remainder). Migration `0028_money_minor_units` did the same once for existing data, but only for the zero-decimal currencies it lists: it did not rescale three-decimal accounts, which the backup `3.1.0` step does.
- Adding a new money column? Make it `integer`, add it to `MONEY_CENTS_FIELDS`, add its input transform + display conversion, and update the guard.
- **Displayed amounts are pinned:** `backend/src/utils/__tests__/money-capture.test.ts` seeds the sample garage (once in USD, once in whole yen), reads every money-bearing GET route and compares it with `__fixtures__/money-capture.jsonl`. A change to how money is stored or converted must leave it passing. Only when a displayed amount is meant to change, rewrite the capture with `UPDATE_MONEY_CAPTURE=1 bun test src/utils/__tests__/money-capture.test.ts` and explain the diff in the PR.

## Code Hygiene

`CodeQualityRules.md` adds the frontend-only rules: the shadcn/Tailwind styling rules, the status and accent color tokens, the ESLint-config rule, the static source-scan guards and the chart-color contract. The rules below apply to the whole repo:

- No comments in code. CLAUDE.md quality bar #6 states the rule and its narrow exceptions; rename or extract before reaching for a comment.
- Pages add no bottom clearance of their own: below `lg`, `routes/+layout.svelte` pads `<main>` past the phone bottom bar (`list-pages-bottom-bar-clearance.test.ts`).
- Never access browser-only APIs (`window`, `document`, `PerformanceObserver`) at module top level or without a guard — including `window.location` inside event handlers, since SvelteKit may SSR the component. Guard with `browser` from `$app/env` or initialize lazily.
- An array index access can yield `undefined` — guard (or narrow) before dereferencing. The frontend tsconfig sets `noUncheckedIndexedAccess` so the compiler says so there; `backend/tsconfig.json` does NOT, so on the backend `rows[0].id` type-checks and throws at runtime.
- Memoization caches (`Map`-based) must have a max size to prevent memory leaks. Use LRU eviction or clear on navigation.
- Stubbed or unimplemented API functions must not be called from UI — render a "coming soon" state instead of catching a thrown error.
- Category color/label maps must use the real enum values: `fuel`, `maintenance`, `financial`, `regulatory`, `enhancement`, `misc`. No stale keys like `insurance`, `parking`, `tolls`.
- Branch on the raw enum value (`category === 'fuel'`), never on a display label (`=== 'Fuel'`). `categoryLabels` (`utils/expense-helpers`, derived from `EXPENSE_CATEGORY_INFO`) holds display strings that can be reworded without touching the values, so a label comparison breaks silently.
- Every `{#each}` block needs a key: `{#each items as item (item.id)}`. For index-only arrays (e.g., skeleton placeholders), use `{#each Array(3) as _, i (i)}`. Satisfies `svelte/require-each-key`.
- Use `SvelteMap`, `SvelteSet`, and `SvelteDate` from `svelte/reactivity` instead of the native built-ins when the instance lives in a reactive context (`$state`, `$derived`) — natives don't trigger re-renders on mutation. Satisfies `svelte/prefer-svelte-reactivity`. Exception: a `Map`/`Set` created and consumed inside one `$derived.by()` expression isn't mutated reactively and doesn't need the Svelte variant.
- Remove dead code and `console.log` debug statements, and don't shadow variable names in templates or loops.
