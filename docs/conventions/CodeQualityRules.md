# Frontend Code Quality Rules

Overview.md carries the shared rules, under three headings:

- **"UI Components"** — semantic color tokens, compose from the kit, `LoaderCircle` spinners,
  `@lucide/svelte` imports, `FormLayout` on form pages.
- **"Frontend Architecture" → "Rules"** — no `any`, no raw `fetch`, domain API services over
  `apiClient`, one canonical utility/type per concept.
- **"Code Hygiene"** — SSR guards on browser APIs, `undefined` on array
  index access, keyed `{#each}`, `svelte/reactivity` collections, and branching on enum values
  rather than display labels.

DesignSystem.md carries the component kit and the token table. This doc carries what neither
states: the rules below, the guards the test suite enforces statically, and the chart-color
contract.

## Frontend-only rules

- Never put an `!important` (`!`) prefix on a Tailwind class handed to a shadcn `Button` — pass the
  class plainly or pick a `variant`. The `!` fights the component's own styles and breaks theming.
- Validation error borders are `border-destructive`, never `border-red-*`. `no-theme-clashing-colors`
  fails a `.svelte` file that uses a `bg-`/`text-`/`border-` palette class from any Tailwind colour
  family.
- A status or accent color is a theme token too, including in a plain `.ts` helper that returns
  class strings — `utils/sync/sync-status.ts` is the reference: `text-destructive` for
  offline/failed, `text-warning` for pending/syncing/conflicts, `text-success` for synced. Never
  `text-green-500` / `bg-blue-100` for a status pill or a financing/payment accent. The guard only
  scans `.svelte` files, so a palette class returned from a `.ts` helper still passes the build.
- Guard `console.error` in client error handlers (`hooks.client.ts` `handleError`) with
  `import.meta.env.DEV`. A production build must not dump raw error objects to the console.
- Never switch an ESLint rule off globally in `eslint.config.js` to clear a warning. Scope the
  exception to the files that need it — the `src/lib/components/ui/**` block is the pattern — or
  fix the code. `svelte/require-each-key`, `svelte/prefer-svelte-reactivity` and
  `no-useless-assignment` each catch real bugs.

## Static source-scan guards

Committed scans under `src/lib/utils/__tests__/` fail `npm run test` on a whole bug class, not
just the site that first hit it. The table names the helper to use instead; use it rather than
working around a failure.

| Guard | Fails on | Use instead |
|---|---|---|
| `no-theme-clashing-colors` | a bare `bg-`/`text-`/`border-` + `white`, `black` or any Tailwind palette colour (`gray-N`, `yellow-N`, `green-N`…, read from `tailwindcss/theme.css`) in a `.svelte`; an `rgb()`/`hsl()`/hex literal in an `app.css` declaration | a semantic theme token or `var(--token)` (a `dark:`-prefixed variant is fine; the three dialog, alert-dialog and sheet scrim overlays are allowlisted) |
| `no-hardcoded-currency` | a literal `($)` / `(€)` / `(£)` label suffix | `getCurrencySymbol` / `formatCurrency` (`utils/formatters`) |
| `no-utc-date-input` | `.toISOString().split('T')[0]` or `.slice(0, 10)` as an `<input type="date">` value | `toDateInputValue` (`utils/formatters`) — date-only values persist at noon local, so the UTC date is off by a day |
| `no-utc-month-parse` | `new Date(month + '-01')` | `parseMonthToDate` (`utils/chart-formatters`) |
| `no-native-dialogs` | a `confirm()` / `alert()` call | `common/ConfirmDialog.svelte` |
| `no-interpolated-arbitrary-class` | an interpolated arbitrary value (`h-[{height}px]`) — Tailwind scans source text, so no CSS is generated and the utility is silently dead | a literal arbitrary value, or inline `style=` |
| `expense-category-maps` | a label/icon/badge lookup in `expense-helpers.ts` missing a key of the `ExpenseCategory` union (`fuel`, `maintenance`, `financial`, `regulatory`, `enhancement`, `misc`), or an extra key | add the category to `EXPENSE_CATEGORY_INFO` (`constants/expense-categories`); the maps in `chart-colors` and `expense-helpers` derive from it |
| `category-color-label-convergence` | a second category → color, label, or icon map anywhere under `src`; a badge/chart/icon rendering that stops resolving to the one assignment; a component printing a category as the bare enum value instead of its label; a `--chart-N` token in `app.css` that `StatCard`'s icon map and type don't both list | assign each category's color, label, and icon once, in `EXPENSE_CATEGORY_INFO` (`constants/expense-categories`), and derive every rendering from it; the ordered list must match `EXPENSE_CATEGORIES` in `backend/src/db/types.ts` |
| `no-small-or-faded-text` | an arbitrary text size below 12px (`text-[10px]`, `text-[0.7rem]`), or a text token faded with an opacity suffix (`text-muted-foreground/60`, `text-primary/80`) | `text-xs` or larger, and the plain token (`text-muted-foreground`) |
| `no-hand-written-load-error` | an error message beside a Retry or Try again button written by hand in a `.svelte` file (a ratchet: the listed files are the ones still to convert) | `common/LoadErrorCard.svelte` |
| `no-icon-barrel-in-modules` | a plain `.ts` module (tests excluded) importing the whole `@lucide/svelte` barrel | one import per icon, `import Car from '@lucide/svelte/icons/car'`; `.svelte` components may keep the barrel |
| `no-hand-rolled-page-title` | an `<h1>` in a `.svelte` file outside the tolerated pages (landing, auth, legal) | `common/page-header.svelte` (title, description, back and actions snippets) |
| `await-blocks-catch` | an `{#await}` block in a `.svelte` file with no `{:catch}` branch, so a failed load crashes the page | a `{:catch}` branch; for a lazy-loaded part, `lazyChunk` (`utils/lazy-chunk.svelte.ts`): `LoadErrorCard` with `onRetry={chunk.retry}` for a section, `chunk.open()` for a dialog's toast, or an empty branch for a decorative part |
| `assistant-safe-render` | `{@html}` on the assistant surface, which renders untrusted LLM output | a plain-text node with `whitespace-pre-wrap` |
| `_helpers/no-duplicate-file-walker` | a new guard re-declaring `collectSvelteFiles` | import `__tests__/_helpers/collect-svelte-files` |

A new guard goes in the `__tests__/` folder next to what it pins; route-local layout pins live
with the route (e.g. `routes/reminders/__tests__/reminder-card-mobile-stack.test.ts`).

## Chart colors

- Series colors come from `CHART_COLORS` in `#lib/utils/chart-colors`. A category's color is
  assigned exactly once, in `EXPENSE_CATEGORY_INFO` (`#lib/constants/expense-categories`); every
  surface derives its own rendering from it — `getCategoryChartColor` (a CSS color value, for a
  chart fill or legend swatch) and `getCategoryBadgeClasses` in `expense-helpers` (a Tailwind
  `text-*`/`bg-*` pair, for a badge). Never hardcode a hex or build a second category map.
- The tokens are `var(--chart-1)` … `var(--chart-8)` — plain `var()`, not `hsl(var(--chart-N))`,
  since the values are oklch under Tailwind v4. Eight exist so a fleet of ≥6 vehicles gets
  distinct series colors; `theme/theme-registry.ts` defines all eight per theme and
  `theme/__tests__/theme-contrast.test.ts` pins each at ≥3:1 against `card`.
