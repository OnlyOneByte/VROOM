# TA: converting shared cars' spending into the viewer's currency (vr-qmux)

Design only. It comes out of the vr-nx2 interim call. The owner decides afterwards whether to
build it.

## Problem

A car shared with you keeps its owner's currency. Since vr-nx2, the dashboard and the vehicles
list leave that car's spending out of your total when its currency isn't yours, and show it on a
line of its own. This assessment looks at converting it, as an option, into the viewer's currency
so the total can include it. It covers where a rate comes from, where the rate is kept, how
backups carry it, how the result is rounded, and how a converted total is labelled.

## 1. Today (AC1)

**Backend: every amount is in its owner's currency and minor unit.**

- `backend/src/permissions/grants.ts:546` reads each car's `ownerCurrency` from the owner's
  `user_preferences.currency_unit` when it checks access. `backend/src/api/vehicles/routes.ts:424-434`
  puts it on every vehicle in `GET /vehicles` (`ownerCurrency`), with money scaled by
  `minorUnitScale(ownerCurrency)`.
- `GET /api/v1/expenses/summary` (`backend/src/api/expenses/routes.ts:536-555`) totals one scope:
  your own cars, or one `vehicleId`. It converts minor units to major with the scale from
  `moneyScaleAtCheck` (`backend/src/api/settings/money-scale.ts:8-24`), which is the car owner's
  currency for a shared car. The server never adds amounts across currencies. It has no exchange
  rate anywhere, apart from the approximate band table for community stats
  (`backend/src/api/community/usd-rates.json`, 67 currencies, documented in
  `docs/architecture.md:488` as a table to change rarely).
- Scales come from `backend/src/shared-currencies.json` (152 currencies: 31 with no decimals,
  5 with three, the rest with two) through `minorUnitScale` (`backend/src/utils/money.ts:17`).
  The frontend reads the same file (`frontend/src/lib/utils/formatters.ts:70-82`, `toMinor`,
  `fromMinor`).
- A transfer between accounts with different currencies is refused
  (`backend/src/api/transfers/routes.ts:77`, `backend/src/api/transfers/accept.ts:130`), so the
  two currencies only ever meet through sharing.

**Frontend: the separate total is built in one place.**

- `frontend/src/lib/components/dashboard/period-spend.ts:14-23` (`sharedSummaries`) fetches one
  summary per shared car and tags it with `v.ownerCurrency`. `loadPeriodSpend` (`:25-46`) adds the
  owned summary and the running cost per distance (own cars only).
- `frontend/src/lib/components/dashboard/period-data.ts:129-142` (`periodSpendIn`) splits shared
  rows by currency. Rows in the viewer's currency join the total, the buckets and the previous
  period. Rows in another currency only add to `byVehicle` (through `combinePeriodSpend`'s
  `vehicleOnly`, `:85-111`), and `keptApartByCurrency` (`:118-127`) sums them into one
  `{ currency, amount }` per currency.
- Dashboard: `frontend/src/routes/dashboard/+page.svelte:166` calls `periodSpendIn` with
  `settingsStore.settings.currencyUnit`. The hero gets `keptApart` (`:450`), and
  `frontend/src/lib/components/dashboard/DashboardHero.svelte:165-176` shows one line per currency
  with `dash_kept_apart` (`frontend/messages/en.json:573`: "{amount} on cars shared with you, kept
  in {currency} so not in this total"). Vehicle rows carry `currency: v.ownerCurrency`
  (`+page.svelte:188`) and `VehicleRowsCard.svelte:79,86` formats them in it. Recent activity
  formats each expense in its car's currency (`+page.svelte:234`).
- Vehicles list: `frontend/src/routes/vehicles/+page.svelte:68` calls the same `periodSpendIn`;
  each card shows its 30-day spend and running cost in `v.ownerCurrency` (`:210`, `:218`). The
  list has no grand total.
- Guards: `frontend/src/lib/components/dashboard/__tests__/dashboard-data.test.ts:66` ("shared
  cars kept in another currency stay out of the total, buckets and period before, but keep their
  row") and `__tests__/dashboard-hero.test.ts:151`.

**The currency tag can be stale.** `sharedSummaries` tags each summary with the vehicle list's
`ownerCurrency`, loaded once with the page. A period change (`+page.svelte:399-405`) refetches
the summaries but reuses that list. The server scales each summary in the currency at the
summary request (`currencyAtCheck`, `money-scale.ts:8-15`), and the response doesn't say which
one. So if a shared car's owner changes GBP to EUR while the viewer's dashboard is open, the next
€100 summary is still tagged GBP. Today that mislabels the kept-apart line as £100. If the owner
moves from the viewer's currency to another one, the stale tag adds €100 to a USD total as $100.

So the conversion has one natural seam: `periodSpendIn` already holds, per foreign currency, the
amount that is kept apart. It is only safe once each summary says which currency it is in (§4,
slice S1). The arithmetic needs no other server change.

## 2. Rate sources (AC2)

| | A. User-entered rate | B. Bundled table | C. External rate API |
|---|---|---|---|
| What | The viewer types "1 JPY = 0.0062 EUR" once per foreign currency | A JSON table in the release, like `usd-rates.json`, crossed through USD | The server fetches reference rates (an ECB-based service, or one the admin configures) |
| Network calls | None | None | At most one a day, from the server, only while the admin switch is on and at least one account has opted in |
| Offline / air-gapped server | Works | Works | Uses the last fetched rate, labelled with its date. Air-gapped servers never get one |
| Privacy | Nothing leaves the server | Nothing leaves the server | The provider sees the server's IP and when it asks. Fetching the whole table, not single pairs, hides which currencies the server uses. No amounts or user ids are sent |
| Accuracy | As fresh as the user keeps it | Stale up to a release cycle or more. The community table is deliberately approximate and reviewed yearly | Daily |
| Self-hosters | No setup | No setup | The admin must allow outbound traffic, may need an API key (a server secret, excluded from backups like `user_providers`), and owns the provider's terms and rate limits |
| Coverage | Any of the 152 currencies | The 67 in the table, if reused | ECB covers about 30 currencies; others need a paid provider |
| Cost | S/M | S | M, plus a new outbound dependency |

**Offline use.** The PWA serves cached pages when offline (`frontend/src/service-worker/index.ts`),
but the dashboard's summaries come from the server, so the conversion can only run when the
summary does. With A or B the rate arrives with the settings the page already loads, so it adds
no new failure. With C the fetch runs on its own schedule on the server and never blocks a page.
If no rate has been fetched yet, the currency stays kept apart, as it is today.

**Privacy rule.** VROOM makes no outbound call for this unless someone has opted in. With C,
two controls must both be on, and the server checks them right before each request, not only when
the job is scheduled:

1. the admin's server setting (off by default, in `server_settings`, not an env var), and
2. at least one account that has turned on "suggest reference rates" (off by default, a
   preference of its own).

The admin switch alone makes no call: with it on and nobody opted in, the daily job does nothing.
The first request goes out at the first daily run after the first user opts in. Consent can be
withdrawn in two ways. If the admin turns the switch off, or the last opted-in user turns theirs
off, the job makes no further request, starting with the next run. A request already in flight
finishes, and if the gate closed meanwhile its result is thrown away. Turning the admin switch off also deletes the cached
table. A user who opts out stops getting suggestions at once. The rates they already accepted are
kept as their own entered rates. As with community-stats consent (`withoutCommunityConsent`,
`backend/src/api/sync/restore-preferences.ts:39`), a restore never carries the per-user choice
across, and `server_settings` isn't in backups at all. The browser never calls the rate provider:
CSP stays as it is.

**Reusing `usd-rates.json` (B)** would make displayed totals depend on a table whose edits
re-noise community buckets (`docs/architecture.md:488`). The two would then pull in different
directions: the community side wants rare edits, the display side wants fresh rates. If B is
chosen, it should be a separate table.

**Recommendation: A.** It is the only source that needs no network, no setup, and no new
dependency, and it covers every currency. C can come later as an add-on that suggests a rate into
the same per-user field (slice S5), so choosing A first closes nothing off.

## 3. Storage of rates (AC3)

| | None | Per user (recommended) | Per expense date |
|---|---|---|---|
| Shape | Rates computed on demand (B in code, or C fetched on every view) | One current rate per (viewer, source currency, target currency) | A rate per currency pair per day |
| Schema | None | Additive: a JSON column `display_rates` on `user_preferences`, default `{}` | New table, server-wide (fetched public data) or per user |
| Backup format | Unchanged | `user_preferences` is already backed up and restored (`restore-preferences.ts`), so the column travels with it. The format goes from `4.1.0` (`backend/src/config.ts:524`) to `4.2.0` | A server-wide cache can be re-fetched, so it goes on `EXCLUDED_BY_DESIGN` in `backup-table-coverage.test.ts` with that reason. A per-user table needs backup, restore and Sheets support |
| Restore | Nothing to restore | Depends on the mode and on whether the account already has a settings row: see the table below. A 4.2 backup on an older server is refused by `backupVersionError` (`backup-format.ts:100`) with "update VROOM", the existing rule for any minor bump. The Sheets mirror needs its own guard (below) | Per-user: as for per user. Server-wide: rebuilt by the next fetch |
| Works with | B, or C with a network call on every page view (rejected for privacy) | A, and C later | C only, since nobody types daily rates |
| Backend work | None | Settings read/write and validation | The summary must return per-day sums per shared car, including the previous period: an L change across the summary and analytics queries |

Points that hold for the per-user shape:

- Each entry is keyed by its currency pair, source then target:
  `{ "JPY/EUR": { "rate": "0.0062", "setAt": 1735689600, "source": "entered" } }`. A viewer who
  saves JPY→EUR, switches to USD and saves JPY→USD keeps both entries, `JPY/EUR` and `JPY/USD`.
  Only the pairs whose target is the viewer's current currency are applied. The others are kept,
  not deleted, so switching back to EUR uses the JPY→EUR rate again, and a backup holds every
  pair. Saving a pair replaces only that pair. Validation caps the map at 300 pairs, with both
  halves of each key known currencies and different from each other.
- The rate is a decimal string, not a float, so a backup round-trips it exactly. Its key is
  `rate`, so `MONEY_CENTS_FIELDS` (`backend/src/api/sync/money-rescale.ts:8`) never rescales it.
  A test pins that a currency-change restore leaves it alone.
- A rate isn't money in the account's currency, so `restore-currency-guard.ts` has nothing to
  check. The Google Sheets backup lists its columns by hand, so `displayRates` joins the
  `userPreferences` header list (`backend/src/api/providers/services/google-sheets-service.ts:232`),
  which `sheets-header-coverage.test.ts` checks.
- A JSON column rides the existing preferences path, so no new table needs a coverage entry. A
  table `display_rates(user_id, from_currency, to_currency, rate, set_at)` would validate more
  strictly, but it needs its own backup, restore and Sheets wiring. That is more work for at most
  a handful of rows per user.

**Restore, by mode.** A replace writes the backup's settings row. On SQLite it deletes the old
row and inserts the backup's. On Postgres it updates the kept row with every column, and any
column the backup omits goes to its insert default (`importPreferences`,
`restore-preferences.ts:75-90`). A merge inserts the backup's row with `onConflictDoNothing`
(`restore.ts:640`, called from `:1035`), so an existing settings row wins whole.

| Backup | Replace | Merge, account has a settings row | Merge, account has none |
|---|---|---|---|
| 4.1 (no `displayRates`) | `{}`. The live rates are cleared, like every setting the backup lacks, and conversion falls back to kept apart until rates are entered again | The live rates stay. Nothing is imported | `{}` (the default) |
| 4.2 | The backup's rates replace the live ones | The live rates stay. The backup's rates are not imported, like its currency and every other preference | The backup's rates |
| 4.2 on a 4.1 server | Refused | Refused | Refused |

Nearly every account has a settings row, so a merge in practice never changes rates. This TA keeps
that rule: rates are preferences, and a merge keeps preferences as they are. A per-pair merge,
adding backup pairs the live map lacks, would be new behaviour with its own tests. It can be added
later without a format change. S3 pins each cell of the table above with a test on both
databases.

**The Sheets mirror on a rollback.** The restore guard protects a restore, but not the mirror's
writer. `newerMirrorError` (`sheets-mirror-version.ts:34-37`) refuses only a newer major, and
`sheets-mirror-version.test.ts:147` pins that a mirror written by a newer minor of the same major
syncs as today. After a rollback from the 4.2 build to a 4.1 build, the next sync
(`google-sheets-service.ts:474`) rewrites every tab from the older build's backup, with its own
headers (`:597-615`), and stamps `Metadata` 4.1.0. It then deletes the old tabs (`:650-654`), so
`displayRates` drops out of the mirror without any restore guard running. The database itself
keeps the rates, because the column is additive and the 4.1 build never writes it. Rolling forward
brings them back, and the next sync writes them to the mirror again. What is lost is the mirror's
copy. If the database is lost while the older build runs, a restore from the mirror comes back
without rates, and nothing says so. Zip backups made on the older build lack them too, but they
are new files and leave the 4.2 zips in place.

| | How the mirror fares on a rollback | Cost |
|---|---|---|
| R1. Release note only | Rates are silently dropped from the mirror | None, but it is a silent loss, which the quality bar forbids |
| R2. Guard first (recommended) | Slice S0 makes the writer refuse a newer minor too, with the existing "update VROOM … left the spreadsheet as it was" message. A rolled-back server leaves the 4.2 mirror untouched, and the user sees why | S. The pinned test changes from "syncs as today" to "is refused". While rolled back, the mirror isn't updated, though zip backups still work. This holds for every later minor bump, not only this one |
| R3. Bump the format to 5.0.0 | 4.x writers refuse a 5.x mirror already | Misuses the rule that a major bump means an upgrade step for old data (`BackupRestore.md` "Changing the format"), and it is permanent |

With R2 the order matters. S0 ships in a release before S3. S3's release notes name the S0 release
as the earliest safe rollback target. A rollback to a build older than S0 is still unprotected,
and the notes say so: "before rolling back past release N, turn off Sheets sync or keep a zip
backup".

**Recommendation: per user, as a JSON column.** Per expense date is more accurate over long
periods, but it forces C, an L backend change, and a table of fetched data. "All time" totals over
years are where a single current rate drifts most. The label in §4 says which rate was used, so
the figure is honest about that.

## 4. Rounding and labels (AC4)

**Arithmetic.** Work in integer minor units, convert once per source currency, and round once.

0. Use the currency each summary is actually in. After slice S1 the summary response carries
   `currency`, the code the server used for its scale. `moneyScaleAtCheck` returns it with the
   scale, so the two cannot disagree within one response. The frontend tags each row with that
   value, never with the vehicle list's `ownerCurrency`, and the owned summary is treated the
   same way. A row converts only when a saved pair matches it exactly: its own `currency` as the
   source, and the owned summary's `currency` as the target. A row whose currency has no pair,
   or a response without `currency`, stays kept apart and is labelled in the currency the
   response gives. In the open-dashboard case of §1, the new €100 summary arrives tagged EUR.
   With saved rates of 1.25 USD/GBP and 1.08 USD/EUR it adds $108, not $125. Without a EUR rate,
   it shows as "€100 kept apart", never as £100. When a row's currency differs from the list's,
   the page also reloads the vehicle list, so per-car figures follow.
1. For each kept-apart currency `c`, take its period sum and turn it into integer minor units with
   `toMinor(amount, c)` (the server already sends it in `c`'s scale, so this is exact).
2. Convert with the rate as an exact decimal: `minorTo = round(minorFrom × rate × scaleTo / scaleFrom)`.
   Do the multiplication in `BigInt` on the rate's digits, so a large no-decimal amount (IDR,
   KRW) times a small rate loses nothing to floating point. Round half up, as `toMinor` does.
3. Add the converted integers to the viewer's own minor-unit total, then `fromMinor` once.

Examples: ¥7,000 (scale 1) at 0.0062 to EUR (scale 100) gives 7000 × 0.0062 × 100 = 4340 → €43.40.
KWD 12.345 (scale 1000) at 3.25 to USD (scale 100) gives 12345 × 3.25 × 100 / 1000 = 4012.125 → 4012
→ $40.12. $10.00 to JPY at 150 gives 1000 × 150 × 1 / 100 = 1500 → ¥1,500.

Rounding per currency sum, not per expense, keeps the error at half a minor unit per foreign
currency. Converted buckets (ownership, energy, upkeep) are each rounded, so their sum can miss the
converted total by a unit or two. Largest-remainder allocation, the approach
`frontend/src/lib/utils/split-allocations.ts` uses for splits, makes them add up exactly. The
previous period uses the same rate, so the hero's percent change shows a change in spending, not
in the exchange rate.

**What it never touches.** The converted figure is display-only. No expense, export, CSV,
assistant answer, community record or backup amount is ever written in a converted currency, and
the owner's view of their own car is unchanged.

**Labels.**

- Hero total, with a conversion included: "≈ €1,243.40", and under it, in place of today's
  `dash_kept_apart` line, "Includes ¥7,000 from cars shared with you, converted at your rate
  1 JPY = 0.0062 EUR (set 1 Jan 2025)". With a fetched rate it says "the reference rate of
  1 Jan 2025". Screen readers hear "about" for "≈".
- A currency with no rate, or with conversion off, keeps today's line, plus "Add a rate" when the
  option is on.
- Per-car figures (dashboard rows, vehicles list cards) stay in the owner's currency, since that
  is the true amount. A converted figure appears only as a secondary "≈ €43" next to it.
- Buckets and the per-distance line follow the hero. Running cost per distance stays "yours" only,
  as today (`dash_running_scope_yours`), because the analytics query covers only your own cars.

## 5. Slice plan (AC5)

Each slice ships on its own, and the first ones change no data.

| Slice | Size | What | Data change |
|---|---|---|---|
| S0 | S | Backend: the Sheets mirror writer refuses a mirror recorded at a newer minor as well as a newer major (R2 in §3). The test at `sheets-mirror-version.test.ts:147` becomes "is refused and left as it was". It ships in a release before S3 | None. It writes less |
| S1 | S | Backend and frontend: `GET /expenses/summary` adds `currency` (additive field) from `moneyScaleAtCheck`. `sharedSummaries` tags rows with it, and the page reloads the vehicle list when a row's currency differs from the list's. Tests: an owner currency change between two period loads labels the new summary in the new currency, and keeps it out of the total. This fixes today's mislabel (§1) even if nothing else ships | None |
| S2 | S | Frontend: `convertMinor(minor, from, to, rate)` and a `rates` argument to `periodSpendIn` (empty = today's behaviour), with largest-remainder buckets. Unit tests for the §4 examples, a 0/2/3-decimal matrix, buckets adding up, a pair whose target isn't the owned summary's currency being ignored, and the GBP→EUR case from §4 adding $108. Not reachable from the UI yet | None |
| S3 | M | Backend: an additive migration (SQLite `drizzle/` and Postgres `drizzle-pg/`) adds `user_preferences.display_rates` with default `{}`. Settings API read and write with validation (pair keys of known, distinct currencies, a positive decimal string with at most 12 significant digits, at most 300 pairs, and a saved pair's target equal to the account currency). Backup format 4.2.0, the zip and Sheets round trip (the Sheets header list too), a test for each restore cell in §3 on both databases, and a test that money rescaling leaves `rate` alone. Released only after S0 | Additive column. Nothing removed or rewritten |
| S4 | M | Frontend: a Settings card "Cars shared with you in other currencies" with the opt-in switch (off by default), one rate field per foreign currency of your shared cars, and the date it was set. The hero, row and card labels from §4. Loading, empty, error and data states, axe, no mobile overflow, a CI evidence spec | None (uses S3) |
| S5 (optional) | M | Only if the owner picks C. A server setting, off by default, with the provider base URL through `fetchOutbound`, and a per-user "suggest reference rates" preference, off by default and reset on restore. The daily job requests the whole table only when, right before the request, the admin switch is on and at least one account has opted in (§2). It writes `source: "fetched"` suggestions only for opted-in accounts. Tests: no request with the switch on and nobody opted in; no request at the next run after the last opt-out or the switch turning off; the cached table deleted when the switch turns off; and no request on a restore that carried an opt-in | One boolean preference, and a server-wide cache excluded from backups (a server secret too, if the provider needs a key) |

Per-expense-date conversion isn't in the plan: it would be L (§3).

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Conversion is display-only. No converted amount is ever stored, exported or backed up | two-way | Low: nothing is written | Nothing |
| D2 | Convert in the frontend at `periodSpendIn`, not in the summary endpoint, using the `currency` each summary response carries (S1), never the vehicle list's tag | two-way | Low: move the helper to the server later. The additive `currency` field stays either way | Nothing |
| D3 | Rate source: user-entered (A) first, external API (C) only as a later opt-in add-on | two-way for A. C, if built, is one-way | A: low. C adds an outbound dependency and a server setting self-hosters rely on, so dropping it later breaks their setup | C at all, until the owner chooses it |
| D4 | Store one current rate per user per currency pair in `user_preferences.display_rates`, carried in backups (format 4.2.0) | one-way once shipped | High: 4.2 backups must stay restorable for good, and older servers refuse them | A separate rates table without another format bump |
| D5 | Entries keyed by pair, `"JPY/EUR": { rate: decimal string, setAt, source }`, with the direction "1 source = rate target". Saving replaces only that pair, and pairs for another target are kept | one-way once shipped | High: it becomes part of the backup format | Float rates, single-currency keys, and the reverse direction, without a migration step |
| D6 | No per-expense-date rates | two-way | Medium: an additive table and an L summary change later | Nothing |
| D7 | Round once per source-currency sum in exact integer math, half up to the viewer's minor unit, with largest-remainder buckets | two-way | Low: display only | Nothing |
| D8 | Labels: "≈" on any total that includes a conversion, with the rate and its date inline. Per-car figures stay in the owner's currency | two-way | Low: copy and layout | Nothing |
| D9 | Conversion is opt-in, off by default (owner question 3) | two-way | Low: flip a default | Nothing |
| D10 | C's outbound request needs both the admin switch and at least one opted-in account, checked right before each request. The per-user consent never travels through a restore, and the admin switch lives in `server_settings`, not an env var | one-way | A mistake would make network calls nobody agreed to | Carrying consent between servers |
| D11 | Restore keeps today's preference rules for rates: replace writes the backup's map (`{}` from a 4.1 backup), and merge keeps the live settings row whole. No per-pair merge | two-way | Low: a per-pair merge can be added later without a format change | Nothing |
| D12 | Guard the Sheets mirror before the column ships: S0 refuses a newer-minor mirror, released before S3, and S3's notes name the earliest safe rollback target | two-way | Low: relax the check again. While it is in place, a rolled-back server's mirror pauses instead of being rewritten | Silent mirror rewrites by older builds after any later minor bump |

## Owner questions (AC6)

1. **Build it?** Today's separate line is correct apart from the stale currency tag in §1, which
   S1 fixes on its own. This adds a converted total, at a cost of S + S + S + M + M (S0 to S4),
   plus M for S5.
2. **Rate source?** User-entered only (recommended); user-entered now with the external API later
   (S5), which calls out only when the admin has turned it on and at least one user has opted in;
   or a bundled approximate table.
3. **Opt-in?** Off by default, so the dashboard looks as it does today until you turn it on
   (recommended); or on as soon as a rate exists.
