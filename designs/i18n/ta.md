# TA: translating the VROOM frontend (vr-lyq, #966)

Step one of vr-lyq. This assessment describes the translation setup the frontend already has,
compares three ways to grow it to every route and more languages, recommends one, and lays out
the slices. The owner chooses the languages and the route order (§9); nothing here is built yet.

## 1. Where things stand

Paraglide is already wired in and two languages ship: English (base) and Spanish.

| Piece | Where |
|---|---|
| Compiler and Vite plugin, `@inlang/paraglide-js` ^3.5.1 (3.5.1 installed) | `frontend/package.json:50` |
| Message file format plugin, `@inlang/plugin-message-format` ^4.6.4 | `frontend/package.json:51` |
| Project: `baseLocale: "en"`, `locales: ["en", "es"]`, `pathPattern: ./messages/{locale}.json` | `frontend/project.inlang/settings.json` |
| Messages: 625 keys in each file | `frontend/messages/en.json`, `frontend/messages/es.json` |
| Compiler options: `outdir: ./src/lib/paraglide`, `strategy: ['cookie', 'preferredLanguage', 'baseLocale']` | `frontend/scripts/i18n.ts:63-67` |
| Key and placeholder guard `messageKeyProblems()` and its build hook `messageKeysPlugin()` | `frontend/scripts/i18n.ts:28-49`, `:51-61` |
| Standalone compile (`npm run i18n`), chained into `prepare`, `check`, `lint`, `type-check` | `frontend/package.json:21-24`, `:38`, `:42`; `frontend/scripts/i18n.ts:69-80` |
| Vite plugins: key guard first, then `paraglideVitePlugin({ ...paraglideOptions, emitTsDeclarations: true })` | `frontend/vite.config.ts:7-8`, `:19-20` |
| Server: `paraglideMiddleware` picks the request locale and fills `<html lang="%lang%">` | `frontend/src/hooks.server.ts:3`, `:13-19`; `frontend/src/app.html:2` |
| Saved choice: `language: Locale \| null` in user settings, applied on sign-in | `frontend/src/lib/types/settings.ts:181`; `frontend/src/lib/stores/auth.svelte.ts:259` |
| Switch: `applyLanguage()`, `LANGUAGE_NAMES`, a Language card in Settings | `frontend/src/lib/utils/language.ts:14`, `:26-35`; `frontend/src/lib/components/settings/cards/LanguageCard.svelte` |
| Generated output, git-ignored and lint-ignored | `frontend/src/lib/paraglide/`; `frontend/eslint.config.js:28` |
| Tests: key guard, shell text in Spanish, per-area Spanish render tests | `frontend/src/__tests__/translations.test.ts`; `frontend/src/lib/components/dashboard/__tests__/dashboard-spanish.test.ts`, `expenses/__tests__/expenses-spanish.test.ts`, `expenses/form/__tests__/expense-form-spanish.test.ts` |

Already converted (they import `m` from `#lib/paraglide/messages.js`): the shell (root layout,
navigation, nav sheet, sync status, PWA prompts, dialogs and sheets, `LoadErrorCard`,
`ConfirmDialog`), `/auth`, `/dashboard`, `/expenses`, `/expenses/new` and `/expenses/[id]/edit`.
Everything else is English literals.

The locale is never in the URL: the cookie (`PARAGLIDE_LOCALE`), then the browser's languages,
then English. A signed-in user's saved choice overrides the browser through `applyLanguage()`.

## 2. Goals and non-goals

Goals: every user-facing route can render in each shipped language; dates, numbers and money
follow the reader's language and region; no converted route can regain an English literal; the
bundle cost of each slice is measured and its budget raised on purpose, not by drift.

Non-goals: text the backend writes (push notifications, calendar feed titles, emails, audit
details), the legal pages (`/privacypolicy`, `/termsofservice`: a translation of a legal text needs
its own review, and English stays the binding version), `/dev/gallery` (dev only), right-to-left
layout, and machine translation in CI.

## 3. Approaches

All three keep the message files, the `m.key()` call sites and the key guard. They differ in how a
route gets the other languages' text.

| | A. Paraglide as configured (recommended) | B. Paraglide per-locale builds | C. Runtime catalogs |
|---|---|---|---|
| How | Each message compiles to one function holding every locale's string; Vite tree-shakes unused messages per route (`outputStructure: virtual-modules`, the Vite default) | `experimentalStaticLocale` compiles one client build per locale; the server serves the build for the request's locale | One JSON catalog per locale, fetched at start (i18next or a small loader); messages looked up by key |
| Bytes per route | Grows with messages × locales: ≈ 15 B gzip per message per extra locale (§6) | One locale only; extra languages cost nothing per route | Catalog is loaded whole, not per route; per-route JS stays flat |
| Work | Already in place; each route is a slice | N builds in CI and the image, adapter-node routing per locale, a service worker precache per locale; the option is marked experimental | Rewrite of the 625 existing call sites' imports, a loader before first paint, catalog precache for offline |
| Type safety, tree-shaking | Kept | Kept | Lost (string keys) |
| Offline PWA | Unchanged | Precache must follow the locale; a language switch needs a second precache | Catalogs must be precached; a stale catalog shows raw keys |
| Fits up to | About three locales before the extra-locale cost (≈ 1 to 4 KB a route each) needs a budget pass every time | Any number | Any number |

Recommendation: **A**. It is what ships, it keeps type-checked keys and tree-shaking, and for two
or three languages its cost is a few KB per route, which the per-slice budget rule (§6) keeps
visible. Revisit B only if the owner wants more than three languages; it changes the deployment
layout, so it would need its own design.

## 4. Strings: extraction, sync and the guard (AC2)

**Source of truth.** `messages/en.json` is the base; every other `messages/<locale>.json` has the
same keys. Keys are `<area>_<purpose>` in snake case, the prefixes in use today being `nav_`,
`sync_`, `common_`, `layout_`, `pwa_`, `auth_`, `dash_`, `exp_`, `expf_`, `cat_`. A route group adds
its own prefix (`veh_`, `ins_`, `rem_`, `trip_`, `ai_`, `ana_`, `set_`, `adm_`, `pub_`).

**Extraction** is done by hand, one route group per slice, file by file: the literal moves to
`en.json`, the translation goes in the same key of every other locale, and the template calls
`m.<key>()`. Paraglide has no Svelte extractor, and an automatic one would also pick up class
names and log text. Numbers, dates and money reach a message already formatted (§5), as named
placeholders (`{amount}`), never concatenated around it. Plurals use the message format's plural
selector (Paraglide's compiled `plural()` uses `Intl.PluralRules`), not a `_one` key next to the
plain key as the 19 `*_one` keys do now (for example `sync_pending_one` / `sync_pending`,
picked at `frontend/src/lib/utils/sync/sync-status.ts:71`): that split is right for English and Spanish but wrong for languages with more plural forms.

**Keeping the files in sync** (exists): `messageKeyProblems()` reports a key missing or empty in
any locale, a key that is not in English, and a placeholder set that differs from English. It runs
in `npm run i18n`, so it fails `lint`, `type-check` and `check`; at Vite `buildStart`, so it fails
the build; and in `src/__tests__/translations.test.ts`. A PR that adds an English string without its
translations cannot pass CI.

**Gaps the setup slice closes:**
- *Unused keys.* `messageKeyProblems()` also reports a key no source file calls as `m.<key>(`.
  The static scan is exact once dynamic access is banned: turn on Paraglide's own ESLint rule
  `no-dynamic-message-access` (exported as `@inlang/paraglide-js/eslint`), which also stops an
  `m[key]` lookup from pulling every message into a route.
- *Stale translations.* The guard can't tell that English changed under an existing key. The rule,
  written into `docs/conventions/SveltePatterns.md`: change what a string means, rename its key.
  The renamed key is then missing in every other locale, and the guard asks for the translation.

**Guard against hard-coded strings** (new, `frontend/src/lib/utils/__tests__/no-hardcoded-copy.test.ts`).
It uses the existing ratchet helper (`src/lib/utils/__tests__/_helpers/debt-ratchet.ts`, the same
shape as `no-hardcoded-currency.test.ts`) over `collectSvelteFiles()`:
- Matcher: parse each `.svelte` file with `svelte/compiler` and flag a markup text node with a run of
  two or more letters, a static value of `aria-label`, `title`, `placeholder`, `alt`, `label` or
  `description`, and a string literal passed to `toast.*()`. An allowlist covers text that is not
  language (`VROOM`, unit symbols such as `km`, `mi`, `kWh`, `L`, provider brand names). Console
  and thrown-error text is not flagged.
- `tolerated`: the files that offend today, generated once in the setup slice. Each route slice
  deletes its files from the list; the ratchet's stale-entry test fails until it does, and its
  new-site test fails if any converted file, or any new file, gains a literal.
- The fixture probe proves the matcher on `<p>Save</p>` (flagged), `<p>{m.common_close()}</p>` and
  `<span>km</span>` (not flagged).
- It lives in `src/lib/utils/__tests__/no-*`, so it runs in every frontend `check related`.

Plain TS modules with user-facing text (`src/lib/utils/error-handling.ts`,
`src/lib/services/api-client.ts`, `src/lib/utils/server-messages.ts`) are outside the matcher,
because their literals mix log and user text. Each is converted by the slice that owns it and
covered by that slice's Spanish render test.

**Per slice**, besides the guard: one "<group> in Spanish" test in the pattern of
`dashboard-spanish.test.ts` (`overwriteGetLocale(() => 'es')`, render, assert the Spanish copy and
a formatted amount).

## 5. Dates, numbers and currency (AC3)

All display formatting already goes through `frontend/src/lib/utils/formatters.ts`, and
`frontend/eslint.config.js:164-190` bans `toFixed`, `toLocaleString`, `toLocaleDateString` and a
literal `'en-US'` everywhere else. The formatters, which stay the only way to format:

| Formatter | Lines | Locale used |
|---|---|---|
| `currentLocale()` | `formatters.ts:9-11` | `navigator.language`, else `en-US` |
| `numberFormat()` (cached `Intl.NumberFormat` per locale and options) | `:20-29` | `currentLocale()` |
| `dateTimeFormat()` (cached `Intl.DateTimeFormat` per locale, zone and options) | `:36-45` | `currentLocale()` |
| `formatDateWith()`, `formatDate()` | `:91-93`, `:190-193` | via `dateTimeFormat()` |
| `formatCurrency()`, `formatRate()`, `getCurrencySymbol()` | `:95-105`, `:107-122`, `:132-136` | via `numberFormat()`; the currency is the user's setting (`userCurrency()`, `:13-15`), never the locale |
| `currencyName()`, `currencyLabel()` (`Intl.DisplayNames`) | `:140-160` | `currentLocale()` |
| `formatNumber()`, `formatNumberUpTo()`, `formatBytes()` | `:162-171`, `:84-89` | via `numberFormat()` |
| `plainDecimal()`, `toDateInputValue()` | `:124-130`, `:201-208` | fixed machine format for `<input>` values; stays as is |
| `formatRelativeTime()`, `formatCompactRelativeTime()` | `:214-248` | English text (`'Never'`, `'Today'`, `` `${weeks} week${…}s ago` ``, `'Just now'`) |
| Chart labels and ticks `formatMonthLabel()`, `formatDayLabel()`, `formatDateTick()`, axes | `frontend/src/lib/utils/chart-formatters.ts:22-44`, `:106-115` | via `formatDateWith()` / `formatCurrency()` / `formatNumber()` |
| Date entry order and hint `dateOrder()`, `dateEntryHint()` | `frontend/src/lib/utils/date-entry.ts:23`, `:30` | takes a locale argument |
| Server message templates (`money`, `distance`) | `frontend/src/lib/utils/server-messages.ts:18-19` | via `formatCurrency()` / `formatNumber()` |

Three changes, all in the setup slice; the first two inside `formatters.ts`:

1. **The format locale follows the UI language.** Today a Spanish UI on an `en-US` browser prints
   "Mar 3, 2026" inside Spanish sentences. `currentLocale()` returns the first entry of
   `navigator.languages` whose language subtag equals Paraglide's `getLocale()` (so `es-MX` and
   `en-GB` keep their regional date and number style), else `getLocale()` itself. Every formatter
   above picks this up with no change at its call sites, and both caches already key on the locale
   (`formatters.ts:22`, `:38`). The currency stays the user's setting and the distance and volume
   units stay in `units.ts`: language never changes what is measured, only how it is written.
2. **Relative times use `Intl.RelativeTimeFormat`** for counted units (days, weeks, months, years;
   the compact form with `style: 'narrow'`), which gets plurals and word order right in every
   language for no message bytes, and messages for the two fixed words (`common_never`,
   `common_just_now`). "Today" and "Yesterday" come from `numeric: 'auto'`.
3. **The `_one` plural pairs** move to plural selectors (§4).

Tests: `formatters.test.ts` (already in `npm run test:tz`, Pacific/Auckland) gains cases for an `es`
UI on `es-MX` and on `en-US` navigators, and relative times in `es`.

## 6. Bundle budgets (AC4)

**How it was measured.** A local production build of this tree (`npm run build`, then
`npm run bundle-budget`, which reports each route's first-load JS, gzip), done twice: once as
shipped (`en`, `es`) and once with `locales: ["en"]` in `project.inlang/settings.json` (restored
afterwards). The second build keeps the message functions and drops only the Spanish strings, so
the difference is the cost of one locale.

**Measured cost of a locale:**
- Shared entry and root layout: +0.8 KB (114.7 → 115.5), which every route pays.
- Converted routes' own messages: `/dashboard` +1.2 KB for 85 messages, `/expenses` +1.8 KB for 111,
  `/expenses/new` +2.9 KB for 168, `/auth` +1.0 KB for 20 (long sign-in copy). That is about
  14 to 18 B gzip per message per locale; this TA uses **15 B**.
- Moving an English literal into a message adds about **6 B** gzip in the base locale (the compiled
  wrapper `(e={},_={})=>(_.locale??E(),…)` and the call site), from gzipping the real `en.json`
  strings in compiled form against inline template form.

So converting a route while `en` and `es` ship costs about **21 B per string**, and each further
language about **15 B per message** on every converted route plus 0.8 KB on the shared entry.
Lazily loaded chunks (most of `/analytics`, sheets and dialogs behind `import()`) are not in any
first-load row, so they cost bytes but no budget.

**Strings per route** were counted on each route's static import graph minus the shell (text nodes,
the attributes in §4, capitalised multi-word literals). Spot checks put it close to the real copy
(for example 21 strings on `src/routes/vehicles/+page.svelte`, all real); treat it as ±30 %.

**Per route.** Caps from `frontend/bundle-budgets.json`. "Now" is this tree with `en` + `es`;
"en only" is the second build. "After" is now + strings × 21 B. The last column is what one more
language adds once every route is converted (0.8 KB shared + the route's messages × 15 B).

| Route | Status | en only (KB) | Now (KB) | Cap | Headroom | Strings | Convert (KB) | After (KB) | vs cap | +1 language (KB) |
|---|---|---|---|---|---|---|---|---|---|---|
| shared entry + root layout | mostly converted | 114.7 | 115.5 | 116 | 0.5 | ~20 | +0.4 | 115.9 | fits | +0.8 |
| `/` | to convert | 121.4 | 122.3 | 123 | 0.7 | 22 | +0.5 | 122.8 | fits | +1.2 |
| `/admin` | to convert | 122.1 | 122.9 | 123 | 0.1 | 3 | +0.1 | 123.0 | fits | +0.8 |
| `/admin/audit` | to convert | 156.9 | 157.7 | 158 | 0.3 | 55 | +1.1 | 158.8 | **over** | +1.6 |
| `/admin/health` | to convert | 127.5 | 128.3 | 129 | 0.7 | 32 | +0.7 | 129.0 | fits | +1.3 |
| `/admin/roles` | to convert | 158.5 | 159.4 | 160 | 0.6 | 24 | +0.5 | 159.9 | fits | +1.2 |
| `/admin/settings` | to convert | 161.4 | 162.2 | 163 | 0.8 | 76 | +1.6 | 163.8 | **over** | +1.9 |
| `/admin/users` | to convert | 166.2 | 167.0 | 165 | -2.0 | 71 | +1.5 | 168.5 | **over** | +1.9 |
| `/analytics` | to convert | 201.7 | 202.6 | 206 | 3.4 | 48 | +1.0 | 203.6 | fits | +1.6 |
| `/analytics (line view)` | to convert | 292.4 | 293.2 | 296 | 2.8 | 48+ | +1.0 | 294.2 | fits | +1.6 |
| `/assistant` | to convert | 125.1 | 125.9 | 127 | 1.1 | 29 | +0.6 | 126.5 | fits | +1.2 |
| `/auth` | converted | 120.3 | 122.0 | 125 | 3.0 | – | 0 | 122.0 | fits | +1.1 |
| `/dashboard` | converted | 158.2 | 160.3 | 162 | 1.7 | – | 0 | 160.3 | fits | +2.3 |
| `/dev/gallery` | not converted | 328.1 | 328.9 | 331 | 2.1 | – | 0 | 328.9 | fits | +0.8 |
| `/expenses` | converted | 193.6 | 196.1 | 197 | 0.9 | – | 0 | 196.1 | fits | +3.0 |
| `/expenses/new` | converted | 211.4 | 215.1 | 217 | 1.9 | – | 0 | 215.1 | fits | +3.8 |
| `/expenses/[id]/edit` | converted | 211.3 | 215.0 | 217 | 2.0 | – | 0 | 215.0 | fits | +3.8 |
| `/insurance` | to convert | 127.6 | 128.4 | 131 | 2.6 | 23 | +0.5 | 128.9 | fits | +1.1 |
| `/insurance/[id]` | to convert | 194.3 | 195.1 | 197 | 1.9 | 169 | +3.5 | 198.6 | **over** | +3.3 |
| `/insurance/new` | to convert | 175.8 | 176.6 | 179 | 2.4 | 95 | +1.9 | 178.5 | fits | +2.2 |
| `/insurance/[id]/edit` | to convert | 175.8 | 176.6 | 179 | 2.4 | 95 | +1.9 | 178.5 | fits | +2.2 |
| `/insurance/[id]/terms/new` | to convert | 163.2 | 163.9 | 166 | 2.1 | 83 | +1.7 | 165.6 | fits | +2.0 |
| `/insurance/[id]/terms/[termId]/edit` | to convert | 163.1 | 163.9 | 166 | 2.1 | 82 | +1.7 | 165.6 | fits | +2.0 |
| `/privacypolicy` | not converted | 121.0 | 121.8 | 122 | 0.2 | – | 0 | 121.8 | fits | +0.8 |
| `/profile` | to convert | 115.0 | 115.8 | 116 | 0.2 | 0 | 0 | 115.8 | fits | +0.8 |
| `/reminders` | to convert | 165.1 | 166.0 | 167 | 1.0 | 66 | +1.4 | 167.4 | **over** | +1.9 |
| `/reminders/new` | to convert | 178.3 | 179.4 | 182 | 2.6 | 96 | +2.0 | 181.4 | fits | +2.5 |
| `/reminders/[id]/edit` | to convert | 178.3 | 179.4 | 182 | 2.6 | 96 | +2.0 | 181.4 | fits | +2.5 |
| `/settings` | to convert | 162.0 | 163.0 | 164 | 1.0 | 48 | +1.0 | 164.0 | fits | +1.6 |
| `/settings/account` | to convert | 150.1 | 150.9 | 154 | 3.1 | 81 | +1.7 | 152.6 | fits | +2.0 |
| `/settings/account/delete` | to convert | 150.8 | 151.6 | 154 | 2.4 | 58 | +1.2 | 152.8 | fits | +1.7 |
| `/settings/ai` | to convert | 131.5 | 132.3 | 133 | 0.7 | 58 | +1.2 | 133.5 | **over** | +1.6 |
| `/settings/community` | to convert | 120.2 | 121.0 | 121 | 0.0 | 18 | +0.4 | 121.4 | **over** | +1.1 |
| `/settings/connections` | to convert | 121.3 | 122.1 | 123 | 0.9 | 14 | +0.3 | 122.4 | fits | +1.0 |
| `/settings/data` | to convert | 131.2 | 132.0 | 132 | 0.0 | 24 | +0.5 | 132.5 | **over** | +1.2 |
| `/settings/display` | to convert | 162.4 | 163.5 | 164 | 0.5 | 52 | +1.1 | 164.6 | **over** | +1.7 |
| `/settings/location` | to convert | 157.9 | 158.7 | 159 | 0.3 | 61 | +1.3 | 160.0 | **over** | +1.7 |
| `/settings/providers/new` | to convert | 162.1 | 162.9 | 163 | 0.1 | 112 | +2.3 | 165.2 | **over** | +2.4 |
| `/settings/providers/[id]/edit` | to convert | 163.5 | 164.3 | 165 | 0.7 | 123 | +2.5 | 166.8 | **over** | +2.6 |
| `/settings/server` | to convert | 117.4 | 118.2 | 119 | 0.8 | 4 | +0.1 | 118.3 | fits | +0.9 |
| `/settings/storage` | to convert | 180.8 | 181.6 | 185 | 3.4 | 151 | +3.1 | 184.7 | fits | +3.0 |
| `/setup` | to convert | 129.3 | 130.1 | 131 | 0.9 | 17 | +0.3 | 130.4 | fits | +1.0 |
| `/termsofservice` | not converted | 118.9 | 119.7 | 120 | 0.3 | – | 0 | 119.7 | fits | +0.8 |
| `/trips` | to convert | 129.9 | 130.7 | 131 | 0.3 | 35 | +0.7 | 131.4 | **over** | +1.3 |
| `/vehicles` | to convert | 132.8 | 133.9 | 134 | 0.1 | 30 | +0.6 | 134.5 | **over** | +1.6 |
| `/vehicles/new` | to convert | 177.7 | 178.4 | 179 | 0.6 | 149 | +3.1 | 181.5 | **over** | +3.0 |
| `/vehicles/[id]` | to convert | 169.5 | 170.6 | 173 | 2.4 | 139 | +2.9 | 173.5 | **over** | +3.1 |
| `/vehicles/[id]/edit` | to convert | 177.9 | 178.7 | 179 | 0.3 | 149 | +3.1 | 181.8 | **over** | +3.0 |
| `/vehicles/[id]/odometer/new` | to convert | 146.1 | 147.1 | 148 | 0.9 | 25 | +0.5 | 147.6 | fits | +1.3 |
| `/vehicles/[id]/odometer/[entryId]/edit` | to convert | 163.4 | 164.5 | 167 | 2.5 | 40 | +0.8 | 165.3 | fits | +1.6 |

What this means:
- **Converting every route with `en` + `es`**: 18 rows go over their cap by 0.1 to 3.5 KB. Each
  slice raises the caps of its own routes in `bundle-budgets.json`. `scripts/bundle-budget.mjs:131-141`
  already fails a changed cap with under 2 KB of room, so each new cap is the measured size plus
  about 2 KB, rounded up, and the PR says why.
- **The shell's remaining ~20 strings** (`error-handling.ts`, `api-client.ts`, `lazy-chunk.svelte.ts`)
  add about 0.4 KB to every route; they go in the first route slice, which raises `shared` and
  checks every row.
- **Each language beyond Spanish** breaks `shared` (0.5 KB of room against +0.8 KB) and so every
  route. Adding one is its own slice that raises every cap by its measured cost: today 0.8 KB on
  an unconverted route and up to 3.7 KB on the expense forms; once every route is converted, the
  last column (0.8 to 3.8 KB, largest on the expense, vehicle and insurance forms).
- **Already over on this tree:** `/admin/users` is 167.0 KB against a cap of 165, before any i18n
  work. This tree carries the unmerged admin delete-account change (vr-qn41), the likely cause;
  it has to be back under its cap before R10 measures `/admin/users`.

## 7. Slice plan (AC5)

Sizes from the per-group string counts of every file the group can load, lazy chunks included
(S under about 150 strings, M up to about 450). Each route slice: move its strings to messages in
every shipped locale, delete its files from the guard's `tolerated` list, add its Spanish render
test, and raise its routes' caps by the measured amount.

| # | Slice | Size | What |
|---|---|---|---|
| S0 | Setup | S | §5's three formatter changes with tests; unused-key check in `messageKeyProblems()`; `no-dynamic-message-access` in `eslint.config.js`; `no-hardcoded-copy.test.ts` with today's `tolerated` list; the translations section in `docs/conventions/SveltePatterns.md`. No route copy changes. |
| L1… | Add language *X*, one slice per language from Q1 | M | Add *X* to `project.inlang/settings.json` and `LANGUAGE_NAMES` (`language.ts:14`), translate every existing message (625 today), raise every cap by the measured cost. Runs after S0. It stays M only while it lands before most route slices; after them it would translate several thousand messages, so it splits into one slice per route group. |
| R1 | Shell remainder and public pages: `+error`, `/`, `/setup`, `/profile`, shell TS text | S | ~60 strings; raises `shared`. |
| R2 | Garage: `/vehicles`, `/vehicles/[id]`, odometer routes | M | ~350 strings (`routes/vehicles`, `components/vehicles`, `components/drivers`). |
| R3 | Vehicle forms and financing: `/vehicles/new`, `/vehicles/[id]/edit` | M | ~360 strings (forms, `components/financing`). |
| R4 | Insurance: every `/insurance` route | M | ~310 strings. |
| R5 | Reminders: every `/reminders` route | S | ~135 strings. |
| R6 | Trips and Assistant: `/trips`, `/assistant` | S | ~120 strings. |
| R7 | Analytics: `/analytics` and its lazy tabs, chart copy | M | ~420 strings (`components/analytics`, `components/charts`). |
| R8 | Settings, everyday: `/settings`, `display`, `location`, `account`, `account/delete`, `data`, `community`, `connections` | M | ~420 strings. |
| R9 | Settings, storage and AI: `providers/*`, `storage`, `ai`, `server` | M | ~400 strings. |
| R10 | Admin: every `/admin` route | M | ~230 strings. |

R1 to R10 are independent after S0 and can run in any order, which is Q2.

## 8. Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Keep Paraglide with every locale inlined per message (approach A) | **one-way** | Low today; grows with every converted route. Switching to B later keeps the call sites; switching to C rewrites every `m.*` import. | Per-route bytes that stay flat as languages grow, until B is designed |
| D2 | The locale stays out of the URL (cookie, then browser, then English) | two-way | It is the shipped behaviour; adding a URL strategy later is a separate design | nothing |
| D3 | Each language the owner picks ships as a selectable locale | **one-way** | Removing a shipped language strands users who chose it (their saved `language` falls back to the browser) and every later PR must keep translating it, since the key guard requires every locale | Dropping it quietly later |
| D4 | The format locale follows the UI language, keeping the browser's region when its language matches | two-way | One function, `currentLocale()` | nothing |
| D5 | Currency and units never follow the language | two-way | It is today's behaviour; code only | nothing |
| D6 | Relative times use `Intl.RelativeTimeFormat`, plurals use plural selectors | two-way | Code and messages only | nothing |
| D7 | Strings move by hand, one route group per slice | two-way | Process only | nothing |
| D8 | Hard-coded-copy guard is a vitest ratchet over parsed Svelte markup, not an ESLint rule | two-way | Replace the test | nothing |
| D9 | Changing a string's meaning means renaming its key | two-way | Convention only | nothing |
| D10 | Each slice raises its own routes' caps to measured + about 2 KB | two-way | Lower the caps later | nothing |
| D11 | Legal pages, `/dev/gallery` and backend-written text stay English in this initiative | two-way | Each can become its own slice | nothing |

D1 and D3 go to the TPM.

## 9. Owner questions

1. **First languages.** English and Spanish already ship. Keep Spanish, and which other languages,
   if any, come next, in order? Each one is an L slice (§7) and costs about 0.8 to 3.8 KB of
   first-load JS per route (§6). More than three in total points to approach B.
2. **Route order.** In what order should R1 to R10 (§7) run? With no preference, the order is
   R1, R2, R3, R5, R4, R8, R7, R6, R9, R10: daily use first, then what fewer people open.

## 10. Risks

- The string counts are a heuristic (±30 %). Each slice measures its own build before changing caps.
- Translation quality: no reviewer who reads the language is in the loop. A PR adding or changing
  a locale's text asks a fluent reader to review, or says it was not reviewed.
- Measured locally, not in CI. CI's build can differ by about 0.1 KB a row.
