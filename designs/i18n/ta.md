# TA: translating the VROOM frontend (vr-lyq, #966)

Step one of vr-lyq. This assessment describes the translation setup the frontend already has,
compares three ways to grow it to every route and more languages, recommends one, and lays out
the slices. The owner chooses the languages and the route order (§9); nothing here is built yet.

## 1. Where things stand (AC1)

Paraglide is already wired in and two languages ship: English (base) and Spanish.

| Piece | Where |
|---|---|
| Compiler and Vite plugin, `@inlang/paraglide-js` ^3.5.1 (3.5.1 installed) | `frontend/package.json:50` |
| Message file format plugin, `@inlang/plugin-message-format` ^4.6.4 | `frontend/package.json:51` |
| Project: `baseLocale: "en"`, `locales: ["en", "es"]`, `pathPattern: ./messages/{locale}.json` | `frontend/project.inlang/settings.json` |
| Messages: 625 keys in each file, all plain strings | `frontend/messages/en.json`, `frontend/messages/es.json` |
| Compiler options: `outdir: ./src/lib/paraglide`, `strategy: ['cookie', 'preferredLanguage', 'baseLocale']` | `frontend/scripts/i18n.ts:63-67` |
| Key and placeholder guard `messageKeyProblems()` and its build hook `messageKeysPlugin()` | `frontend/scripts/i18n.ts:28-49`, `:51-61` |
| Standalone compile (`npm run i18n`), chained into `prepare`, `check`, `lint`, `type-check` | `frontend/package.json:21-24`, `:38`, `:42`; `frontend/scripts/i18n.ts:69-80` |
| Vite plugins: key guard first, then `paraglideVitePlugin({ ...paraglideOptions, emitTsDeclarations: true })` | `frontend/vite.config.ts:7-8`, `:19-20` |
| Server: `paraglideMiddleware` picks the request locale and fills `<html lang="%lang%">` | `frontend/src/hooks.server.ts:3`, `:13-19`; `frontend/src/app.html:2` |
| Saved choice: `language: Locale \| null` in user settings, applied on sign-in | `frontend/src/lib/types/settings.ts:181`; `frontend/src/lib/stores/auth.svelte.ts:259` |
| Backend contract: `UI_LANGUAGES = ['en', 'es']`, `language: z.enum(UI_LANGUAGES)`, a test that it equals the frontend `locales`; stored as plain text | `backend/src/api/settings/routes.ts:55`, `:242`; `backend/src/api/settings/__tests__/language-preference.test.ts:61-64`; `backend/src/db/sqlite/schema.ts:444` |
| Switch: `applyLanguage()`, `LANGUAGE_NAMES`, a Language card that saves the choice, then applies it | `frontend/src/lib/utils/language.ts:14`, `:26-35`; `frontend/src/lib/components/settings/cards/LanguageCard.svelte:25-32` |
| Generated output, git-ignored and lint-ignored | `frontend/src/lib/paraglide/`; `frontend/eslint.config.js:28` |
| Tests: key guard, shell text in Spanish, per-area Spanish render tests | `frontend/src/__tests__/translations.test.ts`; `frontend/src/lib/components/dashboard/__tests__/dashboard-spanish.test.ts`, `expenses/__tests__/expenses-spanish.test.ts`, `expenses/form/__tests__/expense-form-spanish.test.ts` |

Partly converted (they import `m` from `#lib/paraglide/messages.js`): the shell (root layout,
navigation, nav sheet, sync status, PWA prompts, `LoadErrorCard`, `ConfirmDialog`), `/auth`,
`/dashboard`, `/expenses`, `/expenses/new` and `/expenses/[id]/edit`. None of them is converted end
to end: what they load lazily, and the shared components they use, still hold English. For
example `/expenses` opens `ImportFromPhotosDialog.svelte` (`routes/expenses/+page.svelte:582`), which
renders `Import receipts from Photos` (`ImportFromPhotosDialog.svelte:146`), and every date field
opens `date-picker-calendar.svelte`, which says `Type a date` (`:84`). Everything else is English.

The locale is never in the URL: the cookie (`PARAGLIDE_LOCALE`), then the browser's languages,
then English. A signed-in user's saved choice overrides the browser through `applyLanguage()`.

## 2. Goals and non-goals

Goals: every user-facing route can render in each shipped language; dates, numbers and money
follow the reader's language and region without changing how typed input is read; no converted
route can regain an English literal; the bundle cost of each slice is measured and its budget
raised on purpose, not by drift.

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
| Bytes per route | Grows with messages × locales: ≈ 16 B gzip per message per extra locale (§6) | One locale only; extra languages cost nothing per route | Catalog is loaded whole, not per route; per-route JS stays flat |
| Work | Already in place; each route is a slice | N builds in CI and the image, adapter-node routing per locale, a service worker precache per locale; the option is marked experimental | Rewrite of the 625 existing call sites' imports, a loader before first paint, catalog precache for offline |
| Type safety, tree-shaking | Kept | Kept | Lost (string keys) |
| Offline PWA | Unchanged | Precache must follow the locale; a language switch needs a second precache | Catalogs must be precached; a stale catalog shows raw keys |
| Fits up to | About three locales before the extra-locale cost (1.4 to 4.8 KB a route each once converted, §6) needs a budget pass every time | Any number | Any number |

Recommendation: **A**. It is what ships, it keeps type-checked keys and tree-shaking, and for two
or three languages its cost is a few KB per route, which the per-slice budget rule (§6) keeps
visible. Revisit B only if the owner wants more than three languages; it changes the deployment
layout, so it would need its own design.

## 4. Strings: extraction, sync and the guard (AC2)

**Source of truth.** `messages/en.json` is the base; every other shipped `messages/<locale>.json`
has the same keys. Keys are `<area>_<purpose>` in snake case, the prefixes in use today being
`nav_`, `sync_`, `common_`, `layout_`, `pwa_`, `auth_`, `dash_`, `exp_`, `expf_`, `cat_`. A route
group adds its own prefix (`veh_`, `ins_`, `rem_`, `trip_`, `ai_`, `ana_`, `set_`, `adm_`, `pub_`).

**Extraction** is done by hand, one slice at a time, file by file: the literal moves to `en.json`,
the translation goes in the same key of every shipped locale, and the code calls `m.<key>()`.
Paraglide has no Svelte extractor, and an automatic one would also pick up class names and log
text. Numbers, dates and money reach a message already formatted by `formatters.ts` (§5), as named
inputs (`{amount}`), never concatenated around it, and never through the message format's own
`{x: number}` function, which formats with Paraglide's locale rather than the display locale.

**Plurals.** The 19 `*_one` keys (for example `sync_pending_one` / `sync_pending`, picked at
`frontend/src/lib/utils/sync/sync-status.ts:71`) suit English and Spanish but not languages with
more plural forms. They move to the plugin's variant form, an array holding one
`{ declarations, selectors, match }` object (`@inlang/plugin-message-format` README, "Complex
Messages", README.md:165-181):

```json
"exp_count": [{
  "declarations": ["input count", "input countText", "local countPlural = count: plural"],
  "selectors": ["countPlural"],
  "match": { "countPlural=one": "{countText} expense", "countPlural=*": "{countText} expenses" }
}]
```

Two inputs, because the selector and the display are different values. Paraglide's `plural()`
runs `Intl.PluralRules.select(Number(input))` (installed `paraglide-js/dist/compiler/registry.js:81-82`),
and `Number('1,001')` is `NaN`, so the raw count goes in `count` and the formatted
`formatNumber(count, 0)` goes in `countText`. Today `routes/expenses/+page.svelte:254-262` passes
only the formatted value; its conversion passes both.

**Keeping the files in sync.** `messageKeyProblems()` today reports a key missing or empty in a
shipped locale, a key not in English, and a placeholder set that differs from English. It runs in
`npm run i18n` (so it fails `lint`, `type-check` and `check`), at Vite `buildStart` (so it fails the
build) and in `src/__tests__/translations.test.ts`. It treats every non-string as missing
(`scripts/i18n.ts:34-38`), which would reject a plural message even in English. The setup slice
changes it so each message is checked by shape:

- *Shape.* A message is a non-empty string, or a one-element array of
  `{ declarations: string[], selectors: string[], match: Record<string, string> }`. Anything else is
  reported, in every locale including English.
- *Inputs.* A plain message's inputs are its `{name}` placeholders; a variant message's are its
  `input <name>` declarations. Each locale must declare exactly English's inputs, so a call site
  that compiles against English works for every locale.
- *Variants.* Each `local <name> = <input>: plural` names a declared input. Each selector is a
  declared local. Each match key has one `<selector>=<value>` part per selector, the value being a
  category that `new Intl.PluralRules(locale).resolvedOptions().pluralCategories` lists or `*`.
  Every locale has the all-`*` branch, so a count whose category the translator didn't list still
  renders. Every `{name}` in a variant is a declared input.
- *Display versus selector.* An input used only as a plural selector never appears as `{name}` in
  a variant, so the raw count is never shown unformatted.
- *Unused keys.* A key that no source references is reported. A reference is any static access in
  `src/**/*.{ts,svelte}` (outside `src/lib/paraglide/`): `m.<key>` whether called or not (the auth
  route stores `m.auth_error_email_exists_title` in a map at `routes/auth/+page.svelte:26` and calls
  it as `authErrorMessage.title()` at `:173`), `m['<key>']` with a literal, and a named import
  `{ <key> }` from the messages module. Paraglide's ESLint rule `no-dynamic-message-access`
  (`@inlang/paraglide-js/eslint`), turned on in `eslint.config.js`, rejects computed `m[expr]` and
  copies of the catalog, so those three forms are every way code can reach a message. It also keeps
  a lookup from pulling every message into a route.
- *Staged locales.* A `messages/<x>.json` whose locale is not in `locales` is a translation in
  progress (§7). It must pass shape, inputs, variants and "not in English", but may miss keys;
  `npm run i18n -- --coverage` prints how much of each staged locale is done. The message plugin
  imports only the files of `settings.locales` (installed
  `plugin-message-format/dist/index.js:1756-1767`), so a staged file never reaches a bundle.
- *Stale translations.* The guard can't tell that English changed under an existing key. The rule,
  written into `docs/conventions/SveltePatterns.md`: change what a string means, rename its key.
  The renamed key is then missing in every other locale, and the guard asks for the translation.

Its tests (`translations.test.ts`) run each rule on fixture projects: a plural message passes in
`en` and `es`; one with an extra input in `es`, a missing `*` branch, an `es` category `few`, a
selector shown as `{count}`, or a placeholder that isn't declared each fail; a key used only
through a map counts as used, and a key used nowhere is reported; a staged locale missing keys
passes and one with a key English lacks fails.

**Guard against hard-coded strings** (new, `frontend/src/lib/utils/__tests__/no-hardcoded-copy.test.ts`).
It uses the existing ratchet helper (`src/lib/utils/__tests__/_helpers/debt-ratchet.ts`, the same
shape as `no-hardcoded-currency.test.ts`). It parses each `.svelte` file with `svelte/compiler`
(markup and both scripts) and each `src/lib/**/*.ts` file with the TypeScript parser, and flags a
string literal or template-literal text with a run of two or more letters in any of these sinks:

| Sink | Example in the code today |
|---|---|
| A markup text node | `<Dialog.Title>Import receipts from Photos</Dialog.Title>` (`ImportFromPhotosDialog.svelte:146`) |
| A copy attribute or prop, static or `{expression}`: `aria-label`, `aria-description`, `title`, `placeholder`, `alt`, `label`, `description`, `message`, `hint`, `heading`, `subtitle`, and any prop ending in `Label`, `Title`, `Text`, `Message` or `Description` | `title="Couldn't load this chart"` (`ExploreTab.svelte:341`) |
| A `{...}` expression in markup, including both arms of `?:` and both sides of `??` and `\|\|` | `{list.narrowed ? 'Limited to a saved list.' : 'Follows the environment.'}` (`admin/PrivateNetworkCard.svelte:72`) |
| An argument to a notification or error sink: `toast()`, `toast.*()`, `appStore.showSuccess/showError/showWarning/showInfo()`, `appStore.addNotification()`, the message argument of `lazyChunk()` | `appStore.showSuccess('Link copied')` (`CalendarFeedCard.svelte:121`) |
| An object property named `label`, `title`, `description`, `message`, `placeholder`, `hint`, `text` or `detail` (option lists, notifications, tab definitions) | `{ value: 'system', label: 'Auto' }` (`settings/cards/ThemeCard.svelte:9`) |
| An identifier in any sink above that names a `const` in the same file initialised with a literal, followed to that literal | `const OFFERS_FAILED = "Couldn't load ownership offers"` then `title={OFFERS_FAILED}` (`routes/vehicles/+page.svelte:31`, `:257`) |
| Any other literal that reads as prose: a capitalised word followed by another word, or words ending in `.`, `!` or `?` | `return on.length === 0 ? 'Nothing yet' : …` (`CalendarFeedCard.svelte:55`) |

Not flagged: `class`, `id`, `href`, `data-*` and event names; import specifiers; `console.*()`
arguments and `new Error()` messages (log text); literals compared with `===` or used as object
keys; and an allowlist of text that is not language (`VROOM`, unit symbols such as `km`, `mi`,
`kWh`, `L`, provider and brand names). A false positive goes on that allowlist, by file and
literal, in the test; there is no in-source marker, since comments are banned.

- `tolerated`: the files that offend today, generated once in the setup slice. A slice deletes its
  files from the list; the ratchet's stale-entry test fails until it does, and its new-site test
  fails if a file not on the list, new or converted, gains a literal.
- *Converted routes.* The same test keeps a `CONVERTED_ROUTES` list and fails if any file in a
  listed route's import closure (its layouts and page, static and lazy `import()`, followed through
  `#lib/` and relative paths) is still in `tolerated`. A route is marked converted only when that
  holds, so `/expenses` is not listed until `ImportFromPhotosDialog.svelte` is clean.
- Fixture probes, one per sink: each row of the table above, written as a small component or
  module, is flagged; `<p>{m.common_close()}</p>`, `<span>km</span>`, `class="flex items-center"`,
  `console.error('Load failed')`, `throw new Error('Bad state')`, `{ value: 'auto' }` and
  `if (kind === 'Fuel')` are not. A closure fixture proves that a lazily imported file with a
  literal fails its route's converted entry.
- It lives in `src/lib/utils/__tests__/no-*`, so it runs in every frontend `check related`.

**Per slice**, besides the guard: one "<group> in Spanish" test in the pattern of
`dashboard-spanish.test.ts` (`overwriteGetLocale(() => 'es')`, render, assert the Spanish copy, a
formatted amount and, where the group has a plural, a count of 1,001).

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
| Typed-date order, hint and parse `dateOrder()`, `dateEntryHint()`, `parseDateEntry()` | `frontend/src/lib/utils/date-entry.ts:23`, `:30`, `:51` | the locale passed in: `currentLocale()` from `date-picker-calendar.svelte:45-57` |
| Server message templates (`money`, `distance`) | `frontend/src/lib/utils/server-messages.ts:18-19` | via `formatCurrency()` / `formatNumber()` |

`currentLocale()` also has direct callers: the calendars' month and weekday names
(`ui/calendar/calendar.svelte:18`, `ui/range-calendar/range-calendar.svelte:18`), the loan charts
(`financing/FinancingCharts.svelte:36-39`, `financing/LoanHero.svelte:67-71`), the calendar feed
request (`settings/cards/CalendarFeedCard.svelte:62`) and the insights request
(`services/analytics-api.ts:173`).

**Input versus display.** The only locale-dependent input parser is `parseDateEntry()`: the date
picker reads a typed `03.04.2026` in the order its locale implies and commits it
(`date-picker-calendar.svelte:75-79`). Called directly, it returns `2026-04-03` for `de-DE` and
`2026-03-04` for `en`, and accepts both. Number fields are `type="number"` (`MoneyInput.svelte:52`)
and parse in the browser, not through these formatters. So a change to the format locale must not
reach the date parser, or the same keystrokes would save a different date, and switching back
would not repair the dates saved in between.

Three changes, all in the setup slice; the first two inside `formatters.ts`:

1. **A display locale, separate from the input locale.** A new `displayLocale()` decides how text is
   printed:
   - when the UI language is English, the base locale, it returns `currentLocale()`: English UIs
     print exactly as today, including a German-only browser on Auto, whose UI falls back to
     English and keeps `de-DE` formatting (the case pinned at `formatters.test.ts:338-341`);
   - otherwise it returns the first entry of `navigator.languages` whose language subtag equals
     Paraglide's `getLocale()` (so `es-MX` keeps its regional style), else `getLocale()` itself. A
     Spanish UI on an `en-US` browser then prints "3 mar 2026" instead of "Mar 3, 2026" inside
     Spanish sentences.

   `numberFormat()`, `dateTimeFormat()`, `currencyName()` and `currencyLabel()` switch to
   `displayLocale()`; both caches already key on the locale (`formatters.ts:22`, `:38`). The
   calendars' month names switch in the shared-components slice and the loan charts and insights
   in their groups' slices, since they are display only. `currentLocale()` keeps its definition and
   stays the input of `parseDateEntry()` and `dateEntryHint()`, and of the calendar feed request,
   whose locale the server keeps. The hint shows the order the parser expects, so a Spanish UI on
   an `en-US` browser shows `mm/dd/aaaa` and reads `03/04/2026` as 4 March, as today. The currency
   stays the user's setting and the distance and volume units stay in `units.ts`: language never
   changes what is measured, only how it is written.
2. **Relative times use `Intl.RelativeTimeFormat`** in `displayLocale()` for counted units (days,
   weeks, months, years; the compact form with `style: 'narrow'`), which gets plurals and word order
   right in every language for no message bytes, and messages for the two fixed words
   (`common_never`, `common_just_now`). "Today" and "Yesterday" come from `numeric: 'auto'`.
3. **The `_one` plural pairs** move to variant messages (§4).

Tests: `formatters.test.ts` (already in `npm run test:tz`, Pacific/Auckland) keeps its German case
unchanged and gains: `es` UI on `es-MX` and on `en-US` navigators; `en` UI on a `de-DE` navigator
still prints `1.234,5`; relative times in `es`. A `date-picker-calendar` test pins the input
locale: with a `de-DE` navigator and UI `en`, typing `03.04.2026` commits `2026-04-03`; with an
`en-US` navigator and UI `es`, typing `03/04/2026` commits `2026-03-04`, the same as today.

## 6. Bundle budgets (AC4)

**How it was measured.** Two local production builds of this tree (commit `5972533`), each followed
by `npm run bundle-budget`, which reports each route's first-load JS, gzip: once as shipped (`en`,
`es`) and once with `locales: ["en"]` in `project.inlang/settings.json` (restored afterwards). Both
builds succeeded and both `npm run bundle-budget` runs exited 0 with every row `ok`
(`bundle-budget.mjs:129` collects over-cap rows and `:175` exits 1 on any). The second build keeps
the message functions and drops only the Spanish strings, so the difference is the cost of one
locale.

**Measured cost of a locale:**
- Shared entry and root layout: +0.8 KB (114.7 → 115.5), which every route pays.
- Partly converted routes' own messages, beyond the shared 0.8 KB: `/dashboard` +1.2 KB for the 112
  messages its static graph references, `/expenses` +1.8 KB for 113, `/expenses/new` +2.9 KB for 179,
  `/auth` +1.0 KB for 42 (long sign-in copy). That is 11 to 24 B gzip per message per locale, 16 B on
  the expense routes, which hold the most; this TA uses **16 B**.
- Moving an English literal into a message adds about **6 B** gzip in the base locale (the compiled
  wrapper `(e={},_={})=>(_.locale??E(),…)` and the call site), from gzipping the real `en.json`
  strings in compiled form against inline template form.

So converting a string while `en` and `es` ship costs about **22 B**, and each further language
about **16 B per message** on every route that loads it.

**Strings per route** are the literals the §4 matcher flags in the route's static import graph
(its layouts and page), minus the files of the shared entry. The shared entry and root layout
hold 38 (`error-handling.ts`, `api-client.ts`, `lazy-chunk.svelte.ts`, `push.ts` and others), and
every row loads them. The two analytics rows also load the budgeted first-view chunks:
`bundle-budgets.json:56-69` names `ExploreTab.svelte` with `explore-bar-chart.ts` (or
`explore-line-chart.ts` for the line view), and `bundle-budget.mjs:94-103`, `:114-123` adds their
chunk graphs to those rows. Their strings (98 and 94, for example `Couldn't load this chart` at
`ExploreTab.svelte:341`) are counted in "first view". Other lazily loaded chunks (dialogs, sheets,
the other analytics tabs) are outside every row. The count is a heuristic: spot checks put it within ±30 %.

**Per route.** Caps from `frontend/bundle-budgets.json`; sizes in KB gzip. The projections are
cumulative:
- *Convert all*: every slice done with `en` + `es`. Now + 38 shell strings × 22 B (0.8 KB, every
  row) + the route's strings × 22 B.
- *+1 lang today*: one more language added before any more conversion, as measured (now − en only).
- *Convert + 1 lang*: both. Convert all + (+1 lang today) + (38 + the route's strings) × 16 B.

"over" marks a row whose projection exceeds its own cap. The legal pages and `/dev/gallery` stay
English (§2), so they pay only the shell's conversion and the extra locale's shared bytes.

| Route | en only | Now | Cap | Room | Strings | Convert (shell + route) | Convert all | +1 lang today | Now + 1 lang | +1 lang after convert | Convert + 1 lang |
|---|---|---|---|---|---|---|---|---|---|---|---|
| shared entry + root layout | 114.7 | 115.5 | 116 | 0.5 | 38 | +0.8 | **116.3 over** | +0.8 | **116.3 over** | +1.4 | **117.7 over** |
| `/` | 121.4 | 122.3 | 123 | 0.7 | 24 | +1.3 | **123.6 over** | +0.9 | **123.1 over** | +1.8 | **125.4 over** |
| `/admin` | 122.1 | 122.9 | 123 | 0.1 | 3 | +0.9 | **123.8 over** | +0.8 | **123.7 over** | +1.4 | **125.2 over** |
| `/admin/audit` | 156.8 | 157.6 | 158 | 0.4 | 54 | +2.0 | **159.6 over** | +0.8 | **158.4 over** | +2.2 | **161.8 over** |
| `/admin/health` | 127.5 | 128.3 | 129 | 0.7 | 38 | +1.6 | **129.9 over** | +0.8 | **129.1 over** | +2.0 | **131.9 over** |
| `/admin/roles` | 158.5 | 159.3 | 160 | 0.7 | 41 | +1.7 | **161.0 over** | +0.8 | **160.2 over** | +2.1 | **163.1 over** |
| `/admin/settings` | 161.4 | 162.2 | 163 | 0.8 | 93 | +2.8 | **165.0 over** | +0.8 | **163.0 over** | +2.9 | **167.9 over** |
| `/admin/users` | 162.0 | 162.8 | 165 | 2.2 | 75 | +2.4 | **165.2 over** | +0.8 | 163.6 | +2.6 | **167.8 over** |
| `/analytics` | 201.7 | 202.6 | 206 | 3.4 | 41 + 98 first view | +3.8 | **206.4 over** | +0.9 | 203.4 | +3.6 | **210.0 over** |
| `/assistant` | 125.1 | 125.9 | 127 | 1.1 | 31 | +1.5 | **127.4 over** | +0.8 | 126.7 | +1.9 | **129.2 over** |
| `/auth` | 120.2 | 122.0 | 125 | 3.0 | 2 | +0.9 | 122.9 | +1.8 | 123.8 | +2.4 | **125.3 over** |
| `/dashboard` | 158.2 | 160.2 | 162 | 1.8 | 29 | +1.4 | 161.7 | +2.0 | **162.3 over** | +3.1 | **164.8 over** |
| `/dev/gallery` | 328.1 | 328.9 | 331 | 2.1 | – (stays English) | +0.8 | 329.7 | +0.8 | 329.7 | +1.4 | **331.1 over** |
| `/expenses` | 193.5 | 196.1 | 197 | 0.9 | 38 | +1.6 | **197.7 over** | +2.6 | **198.6 over** | +3.7 | **201.5 over** |
| `/expenses/new` | 211.4 | 215.1 | 217 | 1.9 | 33 | +1.5 | 216.6 | +3.7 | **218.7 over** | +4.8 | **221.3 over** |
| `/expenses/[id]/edit` | 211.3 | 214.9 | 217 | 2.1 | 33 | +1.5 | 216.5 | +3.6 | **218.6 over** | +4.8 | **221.2 over** |
| `/insurance` | 127.6 | 128.4 | 131 | 2.6 | 31 | +1.5 | 129.9 | +0.8 | 129.2 | +1.9 | **131.7 over** |
| `/insurance/new` | 175.8 | 176.6 | 179 | 2.4 | 93 | +2.8 | **179.4 over** | +0.8 | 177.4 | +2.8 | **182.2 over** |
| `/insurance/[id]` | 194.3 | 195.1 | 197 | 1.9 | 173 | +4.5 | **199.6 over** | +0.8 | 195.9 | +4.1 | **203.8 over** |
| `/insurance/[id]/edit` | 175.8 | 176.6 | 179 | 2.4 | 93 | +2.8 | **179.4 over** | +0.8 | 177.4 | +2.8 | **182.2 over** |
| `/insurance/[id]/terms/new` | 163.1 | 163.9 | 166 | 2.1 | 78 | +2.5 | **166.4 over** | +0.8 | 164.7 | +2.6 | **169.0 over** |
| `/insurance/[id]/terms/[termId]/edit` | 163.1 | 163.9 | 166 | 2.1 | 76 | +2.4 | **166.4 over** | +0.8 | 164.7 | +2.6 | **168.9 over** |
| `/privacypolicy` | 121.0 | 121.8 | 122 | 0.2 | – (stays English) | +0.8 | **122.6 over** | +0.8 | **122.6 over** | +1.4 | **124.0 over** |
| `/profile` | 115.0 | 115.8 | 116 | 0.2 | 0 | +0.8 | **116.6 over** | +0.8 | **116.6 over** | +1.4 | **118.0 over** |
| `/reminders` | 165.1 | 166.0 | 167 | 1.0 | 90 | +2.8 | **168.8 over** | +0.9 | 166.9 | +2.9 | **171.7 over** |
| `/reminders/new` | 178.2 | 179.4 | 182 | 2.6 | 87 | +2.7 | **182.1 over** | +1.2 | 180.6 | +3.1 | **185.2 over** |
| `/reminders/[id]/edit` | 178.2 | 179.4 | 182 | 2.6 | 87 | +2.7 | **182.1 over** | +1.2 | 180.6 | +3.1 | **185.2 over** |
| `/settings` | 162.0 | 163.0 | 164 | 1.0 | 54 | +2.0 | **165.0 over** | +1.0 | **164.1 over** | +2.5 | **167.5 over** |
| `/settings/account` | 150.0 | 150.9 | 154 | 3.1 | 82 | +2.6 | 153.4 | +0.8 | 151.7 | +2.7 | **156.1 over** |
| `/settings/account/delete` | 150.7 | 151.6 | 154 | 2.4 | 72 | +2.4 | 153.9 | +0.8 | 152.4 | +2.5 | **156.5 over** |
| `/settings/ai` | 131.5 | 132.3 | 133 | 0.7 | 80 | +2.5 | **134.9 over** | +0.8 | **133.1 over** | +2.6 | **137.5 over** |
| `/settings/community` | 120.1 | 120.9 | 121 | 0.1 | 18 | +1.2 | **122.1 over** | +0.8 | **121.7 over** | +1.7 | **123.8 over** |
| `/settings/connections` | 121.3 | 122.1 | 123 | 0.9 | 15 | +1.1 | **123.2 over** | +0.8 | 122.9 | +1.6 | **124.9 over** |
| `/settings/data` | 131.2 | 132.0 | 132 | 0.0 | 26 | +1.4 | **133.4 over** | +0.8 | **132.8 over** | +1.8 | **135.1 over** |
| `/settings/display` | 162.4 | 163.5 | 164 | 0.5 | 57 | +2.0 | **165.5 over** | +1.0 | **164.5 over** | +2.5 | **168.0 over** |
| `/settings/location` | 157.9 | 158.7 | 159 | 0.3 | 58 | +2.1 | **160.8 over** | +0.8 | **159.5 over** | +2.3 | **163.1 over** |
| `/settings/providers/new` | 162.0 | 162.8 | 163 | 0.2 | 122 | +3.4 | **166.3 over** | +0.8 | **163.6 over** | +3.3 | **169.6 over** |
| `/settings/providers/[id]/edit` | 163.5 | 164.3 | 165 | 0.7 | 129 | +3.6 | **167.9 over** | +0.8 | **165.1 over** | +3.4 | **171.3 over** |
| `/settings/server` | 117.4 | 118.2 | 119 | 0.8 | 5 | +0.9 | **119.1 over** | +0.8 | 119.0 | +1.5 | **120.6 over** |
| `/settings/storage` | 180.8 | 181.6 | 185 | 3.4 | 198 | +5.1 | **186.7 over** | +0.8 | 182.4 | +4.5 | **191.2 over** |
| `/setup` | 129.3 | 130.1 | 131 | 0.9 | 21 | +1.3 | **131.3 over** | +0.8 | 130.9 | +1.7 | **133.1 over** |
| `/termsofservice` | 118.9 | 119.7 | 120 | 0.3 | – (stays English) | +0.8 | **120.5 over** | +0.8 | **120.5 over** | +1.4 | **121.9 over** |
| `/trips` | 129.9 | 130.7 | 131 | 0.3 | 44 | +1.8 | **132.5 over** | +0.8 | **131.5 over** | +2.1 | **134.5 over** |
| `/vehicles` | 132.8 | 133.9 | 134 | 0.1 | 23 | +1.3 | **135.2 over** | +1.2 | **135.1 over** | +2.1 | **137.4 over** |
| `/vehicles/new` | 177.6 | 178.4 | 179 | 0.6 | 146 | +4.0 | **182.4 over** | +0.8 | **179.2 over** | +3.7 | **186.0 over** |
| `/vehicles/[id]` | 169.5 | 170.6 | 173 | 2.4 | 153 | +4.1 | **174.7 over** | +1.1 | 171.7 | +4.1 | **178.8 over** |
| `/vehicles/[id]/edit` | 177.9 | 178.7 | 179 | 0.3 | 146 | +4.0 | **182.7 over** | +0.8 | **179.5 over** | +3.7 | **186.3 over** |
| `/vehicles/[id]/odometer/new` | 146.1 | 147.0 | 148 | 1.0 | 25 | +1.4 | **148.4 over** | +1.0 | 148.0 | +1.9 | **150.3 over** |
| `/vehicles/[id]/odometer/[entryId]/edit` | 163.4 | 164.4 | 167 | 2.6 | 38 | +1.6 | 166.1 | +1.0 | 165.5 | +2.2 | **168.3 over** |
| `/analytics (line view)` | 292.4 | 293.2 | 296 | 2.8 | 41 + 94 first view | +3.7 | **296.9 over** | +0.9 | 294.1 | +3.6 | **300.5 over** |

Which caps each scenario crosses (50 rows: `shared` plus 49 route and view rows):

| Scenario | Rows over their own cap | Rows that still fit |
|---|---|---|
| The shell slice alone (+0.8 KB on every row) | 22: `shared`, `/`, `/admin`, `/admin/audit`, `/admin/health`, `/admin/roles`, `/admin/settings`, `/privacypolicy`, `/profile`, `/settings/ai`, `/settings/community`, `/settings/data`, `/settings/display`, `/settings/location`, `/settings/providers/new`, `/settings/providers/[id]/edit`, `/settings/server`, `/termsofservice`, `/trips`, `/vehicles`, `/vehicles/new`, `/vehicles/[id]/edit` | the other 28 |
| Convert all, `en` + `es` | 41 | 9: `/auth`, `/dashboard`, `/dev/gallery`, `/expenses/new`, `/expenses/[id]/edit`, `/insurance`, `/settings/account`, `/settings/account/delete`, `/vehicles/[id]/odometer/[entryId]/edit` |
| One more language today | 26 (see "Now + 1 lang") | 24, for example `/auth` (123.8 against 125) and `/admin/users` (163.6 against 165) |
| Convert all and one more language | 50 | none |

What this means:
- `shared` and each route row are separate checks. Going over `shared` fails `bundle-budget` on that
  row; a route fails only if its own total passes its own cap, which is why `/auth` still fits one
  more language today while `shared` does not.
- Each slice raises the caps it crosses, including `shared` for the shell slice, in the same PR.
  `scripts/bundle-budget.mjs:131-141` fails a changed cap with under 2 KB of room, so each new cap is
  the measured size plus about 2 KB, rounded up, and the PR says why. A slice that crosses no cap
  changes none.
- A language slice raises every row it crosses by its measured cost: 0.8 to 3.7 KB today, 1.4 to
  4.8 KB once every route is converted.

## 7. Slice plan (AC5)

**Who owns a file.** Every file a route can load, statically or through `import()`, belongs to
exactly one slice:
- reached by the shell (root layout, `+error`, and what they load, including the lazy trip and sync
  sheets): **R0**;
- reached by two or more route groups (for example `common/date-picker-calendar.svelte`, used by
  the expense form `ExpenseEntryForm.svelte:207`, the insurance form `InsurancePolicyForm.svelte:25`
  and reminders `ReminderScheduleFields.svelte:6`; the media capture dialog; the chart kit;
  `date-entry.ts`): **R1**;
- reached by one group only: that group's slice.

A slice converts each file it owns whole, so every consumer of a shared file gets the change at
once; the ratchet entry is per file, and no slice deletes it for one consumer. If the owner orders
a route group ahead of R1, that group's slice takes over the shared files it reaches: it converts
each one whole, its `check related` run covers every consumer's tests, and it adds an assertion
for each consumer group that already has a Spanish render test. R1 then shrinks by those files.
A route goes on `CONVERTED_ROUTES` (§4) in the slice that cleans the last file in its closure,
so the guard, not the plan, decides when a route is done.

**Each slice** moves its strings to messages in every shipped locale (and any staged locale whose
author asks), deletes its files from `tolerated`, adds the routes it finishes to
`CONVERTED_ROUTES`, adds its Spanish render test, and raises the caps it crosses (§6).

Sizes from the §4 matcher's count over every file the slice owns, lazy chunks included, ±30 %
(S under about 150 strings, M up to about 450).

| # | Slice | Size | What |
|---|---|---|---|
| S0 | Setup | M | §5's display locale, relative times and plural pairs, with the formatter and date-picker tests; §4's shape, input, variant, unused-key and staged-locale checks in `messageKeyProblems()` with their fixtures; `no-dynamic-message-access` in `eslint.config.js`; `no-hardcoded-copy.test.ts` with today's `tolerated` list and its probes; the translations section in `docs/conventions/SveltePatterns.md`. Only the copy the plural move touches changes. |
| R0 | Shell and public pages | M | ~320 strings: the shell's remaining files (`active-trip/*`, `sync/SyncConflictResolver.svelte`, `sync/UnsyncedItemsDialog.svelte`, `LocationChip.svelte`, the sync outboxes, `error-handling.ts`, `api-client.ts`, `server-messages.ts`, `+error.svelte`) and `/`, `/setup`, `/profile`. Raises `shared` and the other 21 rows §6 lists for the shell slice, and `/`, `/setup` and `/profile` as measured. |
| R1 | Shared components | M | ~335 strings in the ~47 files two or more groups reach: `common/date-picker*`, `common/date-range-*`, `common/MediaCaptureDialog.svelte` and `common/media/*`, `common/pagination-controls.svelte`, `charts/*` (chart kit), `drivers/BalancesCard.svelte`, `drivers/DriversCard.svelte`, `settings/ProviderHealth.svelte` and the other provider cards, `settings/roles/*`, `sync/CachedDataNotice.svelte`, `date-entry.ts`, `insurance-coverage.ts`, `constants/messages.ts`; plus the calendars' display locale (§5). |
| R2 | Expenses and dashboard remainder | S | ~125 strings: `ImportFromPhotosDialog.svelte`, `ImportExpensesDialog.svelte` and `import-expenses/*`, `expense-form-loaders.ts`, `FuelTypeFields.svelte`, and what is left in `routes/expenses/+page.svelte` and `routes/dashboard/+page.svelte`. With R0 and R1, puts `/dashboard` and the three expense routes on `CONVERTED_ROUTES`. |
| R3 | Garage | M | ~320 strings: `/vehicles`, `/vehicles/[id]` (header, cost hero, info, photos, spend and fuel charts, insurance and trips tabs), the odometer routes. |
| R4 | Sharing and drivers | M | ~260 strings: `ShareList`, `ShareVehicleDialog`, `MemberPermissionsSheet`, `PeopleTab`, `HandOverDialog`, `TransferNotices`, `drivers/BackfillDialog`, `CarSharingCard`, `SplittingSection`, `hand-over-wording.ts`. Finishes `/vehicles/[id]` with R3. |
| R5 | Vehicle forms and financing | M | ~265 strings: `/vehicles/new`, `/vehicles/[id]/edit` (`vehicles/form/*`), `financing/*` and `FinanceTab`, including the loan charts' display locale. |
| R6 | Insurance | M | ~275 strings, every `/insurance` route. |
| R7 | Reminders | S | ~145 strings, every `/reminders` route. |
| R8 | Trips and Assistant | S | ~125 strings: `/trips`, `/assistant`. |
| R9 | Analytics | M | ~385 strings: `/analytics`, its tabs and the Explore first view, year review and share card; the insights request's display locale. |
| R10 | Settings, everyday | M | ~305 strings: `/settings`, `display`, `location`, `data`, `community`, `connections`. |
| R11 | Account | M | ~160 strings: `/settings/account`, `/settings/account/delete` (`profile/*`). |
| R12 | Settings, storage and AI | M | ~335 strings: `providers/*`, `storage`, `ai`, `server`. |
| R13 | Admin | M | ~315 strings, every `/admin` route. |

R0 and R1 run first after S0, since every group reaches their files; R2 to R13 can then run in any
order, which is Q2.

**Adding a language.** A selectable language needs the frontend and the backend to agree in one
commit: `LanguageCard.svelte:25-32` saves the choice before applying it, so a locale the backend's
`z.enum(UI_LANGUAGES)` (`backend/src/api/settings/routes.ts:55`, `:242`) doesn't list fails with
400, and `language-preference.test.ts:61-64` already fails CI if the two lists differ. So each
language *x* the owner picks (Q1) is a series:

| # | Slice | Size | What |
|---|---|---|---|
| L*x*.1 … L*x*.n | Stage *x* | M each | Translate existing messages into `messages/x.json` while *x* stays out of `locales`, one key-prefix batch of up to about 450 messages a slice: 625 messages today is two slices, and every route slice done before them adds its strings to the backlog. Nothing ships; §4's staged-locale check keeps the file well formed and `npm run i18n -- --coverage` shows what is left. Route slices that run meanwhile keep adding English keys; the coverage report lists them. |
| L*x*.on | Activate *x* | S | In one PR: add *x* to `locales` in `project.inlang/settings.json`, to `LANGUAGE_NAMES` (`language.ts:14`), and to `UI_LANGUAGES` (`routes.ts:55`); extend `language-preference.test.ts` to round-trip *x*; add an *x* render test; translate whatever the coverage report still lists, since from this commit the existing completeness check applies to *x*; raise the caps it crosses (§6). No migration: `language` is a plain text column (`schema.ts:444`). Needs a backend lease as well as the frontend. |

After activation, every route slice translates into *x* too. A language activated before most route
slices costs fewer bytes up front but makes each later slice translate one more locale; activated
after, its staging backlog is bigger. Either way no route ever shows a partly translated *x*, since
*x* isn't selectable until it is complete.

## 8. Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Keep Paraglide with every locale inlined per message (approach A) | **one-way** | Low today; grows with every converted route. Switching to B later keeps the call sites; switching to C rewrites every `m.*` import. | Per-route bytes that stay flat as languages grow, until B is designed |
| D2 | The locale stays out of the URL (cookie, then browser, then English) | two-way | It is the shipped behaviour; adding a URL strategy later is a separate design | nothing |
| D3 | Each language the owner picks ships as a selectable locale, frontend and backend lists changed together | **one-way** | Removing a shipped language strands users who chose it (their saved `language` stays in the column but `localeFor()` falls back to the browser, and a backup restored elsewhere carries it as text) and every later PR must keep translating it, since the key guard requires every locale | Dropping it quietly later |
| D4 | Display formatting follows the UI language through `displayLocale()`; English UIs print as today | two-way | One function in `formatters.ts`; it changes only printed text, and nothing the app stores is formatted by it | nothing |
| D5 | Typed dates keep reading in the browser's order (`currentLocale()` stays the date parser's input) | two-way | It is today's behaviour, kept | A later change to the parse order is one-way: dates saved under one order can't be told apart afterwards, so it would need its own design |
| D6 | Currency and units never follow the language | two-way | It is today's behaviour; code only | nothing |
| D7 | Relative times use `Intl.RelativeTimeFormat`; plurals use variant messages with a raw selector input and a formatted display input | two-way | Code and messages only | nothing |
| D8 | Strings move by hand; each file has one owning slice, shared files converted whole by R1 or by the first group to reach them | two-way | Process only | nothing |
| D9 | Hard-coded-copy guard is a vitest ratchet over parsed Svelte and TS with a sink list and a converted-routes closure check, not an ESLint rule | two-way | Replace the test | nothing |
| D10 | Unused keys are found by static reference, with `no-dynamic-message-access` on | two-way | Turn off a check and a lint rule | nothing |
| D11 | A new language is staged outside `locales`, then activated in one PR with the backend list | two-way | Process only; staged files ship nothing | nothing |
| D12 | Changing a string's meaning means renaming its key | two-way | Convention only | nothing |
| D13 | Each slice raises the caps it crosses to measured + about 2 KB | two-way | Lower the caps later | nothing |
| D14 | Legal pages, `/dev/gallery` and backend-written text stay English in this initiative | two-way | Each can become its own slice | nothing |

D1 and D3 go to the TPM.

## 9. Owner questions (AC6)

1. **First languages.** English and Spanish already ship. Keep Spanish, and which other languages,
   if any, come next, in order? Each one is two or more staging slices and an activation slice
   (§7), and costs 0.8 to 3.7 KB of first-load JS per route today, 1.4 to 4.8 KB once every route is
   converted (§6). More than three in total points to approach B.
2. **Route order.** After S0, R0 and R1, in what order should R2 to R13 (§7) run? With no
   preference: R2, R3, R5, R7, R6, R10, R11, R9, R8, R4, R12, R13: daily use first, then what fewer
   people open.

## 10. Risks

- The string counts are a heuristic (±30 %), and the §4 matcher will find more or fewer once it
  exists. Each slice measures its own build before changing caps.
- Translation quality: no reviewer who reads the language is in the loop. A PR adding or changing
  a locale's text asks a fluent reader to review, or says it was not reviewed.
- Measured locally, not in CI. CI's build can differ by about 0.1 KB a row.
- The prose net in the guard will flag some non-copy literals at first; the allowlist absorbs them,
  and a long allowlist is a sign the sink list needs a rule instead.
