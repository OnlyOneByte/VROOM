# TA: import presets remember units and date format per source app (vr-xxg1)

Builds on vr-bp9 (the per-device pick memory) and GitHub #2111. Design only; the owner decides
afterwards. Line numbers are as of this branch.

## Problem

Someone who imports a Fuelly or Drivvo export every month answers the same questions each time:
the date order and the odometer and volume units the file doesn't settle. vr-bp9 already
remembers the last picks, but only in this browser, only until sign-out, and the dialog still
waits for a "Confirm filled-in choices" click. It also loses the memory whenever the file says
something different from the file the pick was made for (see "Gaps" below). The goal is that a
repeat import from the same app needs no picks, on any device, without ever overriding what the
file itself proves.

## Today's flow (AC1)

This section describes the code as it is. The proposal starts at "Options".

1. **File in.** `ImportCsvSource.svelte` hands the file or pasted text to
   `ImportExpensesForm.loadFile` / `handlePasteBlur`
   (`frontend/src/lib/components/expenses/import-expenses/import-expenses-form.svelte.ts:167`,
   `:186`), which calls `#detect` (`:216-266`). `#detect` resets every pick to the manual
   defaults (`iso`, `miles`, `gallons_us`, `:224-226`) and posts only the first 8192 characters
   (`:235`) through `expenseApi.detectImportSource` (`frontend/src/lib/services/expense-api.ts:191`).
2. **Detection, server side.** `POST /expenses/import/detect`
   (`backend/src/api/expenses/routes.ts:723-742`) runs `detectImportFormat`
   (`backend/src/api/expenses/import-mapping-presets.ts:520`) over `IMPORT_FORMATS` (`:493`:
   Fuelio, then the `MAPPING_PRESETS`) and returns `{ id, label, vehicleColumn?, defaults? }`.
   `defaults` comes from `presetDefaults` (`:375-386`), over that sample only:
   - **Date order.** `inferDateOrder` (`:119`) counts a value only when the import accepts it in
     exactly one of `mdy`/`dmy`. `dateOrderIn` (`:95-103`) returns `null` both when no value
     settles an order and when values settle both orders, so "no evidence" and "conflicting
     evidence" look the same. The field is resolved when that reading equals the preset's order
     and the earlier dialog's reading (`earlierDialogDateOrder`, `:123`, regex `:110`) does not
     prove another one: an inconclusive earlier reading counts as the preset's order
     (`?? preset.dateFormat` in `settlesOnPresetOrder`, `:366-373`). So a Fuelly date like
     `03/25/2026T08:30:00`, which the earlier regex skips (no word break after the year) but the
     import reads only as month-first, resolves `mdy`.
   - **Units.** `resolveFileColumns` (`:330-342`) reads a unit word on the odometer and volume
     headers through the shared vocabulary in `import-unit-labels.ts`. Distance is resolved only
     when the header names the preset's unit; volume only when the label is `sure` and equals the
     preset's (`unresolvedChoices`, `:348-360`). A bare `gal` is not sure: it settles gallons but
     leaves US vs UK open (`ANY_GALLON`, `import-unit-labels.ts:35`, `:140`).
   - `defaults` carries one value per field (file evidence, else the preset's) and `unresolved`,
     the fields the person must pick. It does not say whether a value came from the file or from
     the preset.
   - Formats with no `defaults` ask nothing: Fuelio reads its units from its own headers
     (`fuelio-import.ts:118-125`), and Simply Auto splits the date over columns (`dateParts`,
     `import-mapping-presets.ts:203`), so `presetDefaults` returns `undefined` (`:376`).
3. **Seeding and memory, client side.** `#seedChoicesFromPreset` (`import-expenses-form.svelte.ts:409-420`)
   calls `rememberedPicksFor` (`import-picks-memory.ts:75-86`). That reads
   `localStorage['vroom.import.picks:<owner>']` (`:6`, `:34-36`), shaped
   `{ [presetId]: { [field]: { pick, fileSaid } } }`, validated against fixed lists (`:26-30`,
   `:42-53`). A remembered pick is used only for an **unresolved** field whose `fileSaid` equals
   this file's `defaults[field]`. Used picks go into `rememberedChoices`; every unresolved field,
   remembered or not, stays in `pendingChoices`.
4. **Picking.** `ImportFormatChoices.svelte:43-53`, `:79-150` shows a select per field the preset
   has; an unremembered pending field shows `Choose…`. `ImportSourceDetection.svelte:42-61` names
   the filled-in fields. `ImportExpensesDialog.svelte:103-113` shows the "Confirm filled-in
   choices" button (`confirmRememberedChoices`, form `:371-376`); any `setManual*` call settles
   its field (`:325-341`, `#settle` `:433-436`). The preview waits while `needsChoices` (`:110`,
   `:268-279`). `presetImportMapping` (`frontend/src/lib/utils/import-mapping-helpers.ts:107-123`)
   sends the same `dateFormat` whether the value was remembered or picked by hand.
5. **Import.** The preview and the import post the same mapping with the whole file to
   `POST /expenses/import` (`routes.ts:639-713`). `pickedMapping`
   (`import-mapping-presets.ts:447-462`) uses the request's date order only when it is `mdy` or
   `dmy`; anything else, such as the `iso` that a legacy preset request sends
   (`backend/src/api/expenses/__tests__/import-preset-replay.test.ts:61-63`), falls back to the
   preset's order. For units it takes the request's value, then the header's, then the preset's.
   The importer trusts that mapping for every row. `presetNativeCsv` (`:464-478`) adds the
   re-import warning (`reimportWarningFor`, `:403-409`) whenever `choicesDifferingFromPreset`
   (`:421-435`) finds anything: a choice that differs from the preset, a date order the first
   8192 characters leave open (`leavesDateOrderOpen`, `:441-445`), or a newly matched odometer or
   volume header that leaves its unit open (`:411-419`). The last two warn even when the
   submitted value equals the preset's, because dedupe keys come from the converted rows
   (`repository.ts:734-751`).
6. **Remember.** `commit` (`import-expenses-form.svelte.ts:348-369`) holds the picks before the
   request (`#holdPicks`, `:422-431`) and saves them only after a successful non-dry-run import
   (`holdImportPicks().save`, `import-picks-memory.ts:98-120`), and only if the owner and the
   sign-out mark are unchanged. Sign-out clears them (`forgetImportPicks`, `:122-125`, called from
   `frontend/src/lib/utils/device-data.ts:61`).
7. **Other CSVs.** With no detected format, `detectionOutcome`
   (`frontend/src/lib/components/expenses/import-expenses/import-detection.ts:10-22`) leaves a
   native VROOM CSV (`isNativeImportHeaders`, `import-mapping-helpers.ts:52-55`) unmapped, with
   no target car filled in, and it imports as VROOM's own format. Any other unrecognised file goes
   to manual mapping: columns are guessed, units seed from the target car
   (`#seedManualUnitsFromTarget`, form `:403-407`), the date format starts at `iso`, and nothing
   is remembered.

### Gaps against the goal

- Per device and wiped at sign-out: a phone import after a desktop one asks again.
- A remembered pick still costs a confirm click.
- The `fileSaid` match is a proxy for "the file says nothing new", and it misses the common case:
  a user who picked `dmy` for a Fuelly file whose dates proved `dmy` (`fileSaid: dmy`) is asked
  again for the next file whose dates settle nothing (`fileSaid: mdy`, the preset's).
- Detection sees 8192 characters; nothing checks a remembered or picked date order against the
  rest of the file.

## Options: where to remember (AC2)

| | A. Client storage (today, extended) | B. Server: JSON column on `user_preferences` | C. Server: new `import_choices` table | D. Server: a key inside an existing JSON column |
|---|---|---|---|---|
| Follows the account across devices and sign-out | No | Yes | Yes | Yes |
| Schema change | None | One column, SQLite + Postgres | One table, SQLite + Postgres | None |
| Settings API | n/a | Leaks in: `GET /settings` spreads the whole row (`backend/src/api/settings/routes.ts:252-261`) and `PUT /settings` derives its schema from the table (`:210-250`) and forwards parsed fields (`:293-305`, `:375-406`), so a client saving a stale settings snapshot overwrites a newer choice unless S1 also omits it from both | Untouched | Same leak, inside a column the PUT already merges |
| Older releases | An older cached tab reads the same key and shape; a new shape under the same key would be misread | An older build never selects the column, but its Replace restore on SQLite deletes and re-inserts the preferences row without it (`backend/src/db/row-locks.ts:149-151`, `backend/src/api/sync/restore-preferences.ts:49-53`, `backend/src/api/sync/restore.ts:538-546`, `:580-582`, `:1034-1047`), resetting it to the default after a rollback | Never read, written or deleted by an older build; its restore only touches tables it knows (`deleteUserData`, `restore.ts:549`) | Older builds re-save those columns through `PUT /settings` and validate them (`backup-format.ts:245-262`), so an unknown key could be dropped or rejected |
| Backups | n/a | `COLUMNS_OUTSIDE_THE_FORMAT` (`backup-format.ts:121`) plus a restore carry-over | `EXCLUDED_BY_DESIGN` entry and the CLAUDE.md list | In backups whether wanted or not |
| Cost | Least | S migration, but also Settings GET/PUT exclusion, restore carry-over, and a rollback limitation that can't be fixed | S migration and a small repository | Rejected: misread risk |

**Recommendation: C.** It is the only server option that no older build and no existing API can
overwrite. A table `import_choices` in `backend/src/db/sqlite/schema.ts` and
`backend/src/db/pg/schema.ts`, following `trip_drafts` (`sqlite/schema.ts:614-622`):

| Column | Type |
|---|---|
| `user_id` | text, FK to `users.id` `ON DELETE CASCADE` |
| `source` | text, the format id (`fuelly`, `drivvo`, …) |
| `date_format`, `distance_unit`, `volume_unit` | text, nullable |
| `updated_at` | timestamp |

Primary key `(user_id, source)`. A write upserts one source's row, so other sources are never
touched. Values are checked on every read against the backend's lists (`DATE_ORDERS`,
`DistanceUnit`, `VolumeUnit`); an unknown value, such as one a newer release wrote, reads as
absent and that field is asked. No CHECK constraint, so a newer release can add a value without
rebuilding the table. Only the signed-in account's rows are read or written (`c.get('user').id`
in both import routes), so no one sees another account's choices. Choices belong to the account,
not a car, so a vehicle transfer moves nothing.

**Older releases must not misread new state:**
- *Database*: the table is additive in `drizzle/` and `drizzle-pg/`. An older build, including
  one rolled back onto the migrated database, never reads, writes or deletes it. Its Replace and
  Merge restores delete and re-insert only the tables in its own `deleteUserData`, so a
  same-server restore on either build leaves the rows. Its account deletion removes the `users`
  row (`backend/src/api/auth/deletion-purge.ts:353`) and the FK cascade removes the choices
  (`PRAGMA foreign_keys = ON`, `backend/src/db/connection.ts:42`).
- *Settings API*: nothing changes, because the table is not part of `user_preferences`.
- *Import API*: the detect response and the import request only gain optional fields. Zod strips
  unknown keys (`columnMappingSchema` is a plain `z.object`,
  `backend/src/api/expenses/import-mapping.ts:49`), so an older server ignores the new request
  field, and it sends no `remembered` either, so the client never fills from memory against it.
- *Client storage*: the new frontend stops reading and writing `vroom.import.picks:<owner>` and
  never reuses that key with another shape. A rolled-back frontend finds the old shape it
  expects, or nothing. Sign-out keeps clearing it.

**In backups: no.** The table goes on `EXCLUDED_BY_DESIGN`
(`backend/src/api/sync/__tests__/backup-table-coverage.test.ts:7-35`) and the CLAUDE.md list.
Putting it in would need a backup minor bump (`currentVersion` `4.1.0`, `config.ts:524`), after
which every older build refuses every new backup (`BackupRestore.md` § Changing the format), and
all that for a convenience preference. Restore neither reads nor replaces it, so a restore on the
same server keeps the choices and a restore onto a new server starts without them (owner
question 2).

## Yielding and overriding (AC3)

The server decides, so the rule lives in one tested place.

**Evidence per field.** `presetDefaults` gains a per-field `evidence`, read from the sample:

| Field | States |
|---|---|
| Date order | `proven` (one order; `dateOrderIn` changes to return `conflict` apart from `null`), `conflict` (values settle both orders), `none` |
| Odometer unit | `proven` (a whole unit word), `none` |
| Volume unit | `proven` (a `sure` label), `gallons` (a bare `gal`: US or UK, never liters), `none` |

`POST /import/detect` reads the caller's row for the detected format and returns `remembered`,
the fields it may fill. Memory only fills a field still in `unresolved`; a resolved field keeps
the file's value, as today.

| Evidence for an unresolved field | Memory | Result |
|---|---|---|
| `proven` (differs from the preset, or the earlier reading disagreed) | the same value | Filled; the preview still shows the re-import warning |
| `proven` | another value, or none | The file wins: asked as today |
| `conflict` | any | Asked as today; memory is not used |
| `gallons` | `gallons_us` or `gallons_uk` | Filled |
| `gallons` | `liters`, or none | Asked as today; memory is not used |
| `none` | a value | Filled |
| `none` | none | Asked as today |

So memory never contradicts anything the file establishes, even partly, and only beats the
preset's default.

**Full-file recheck for dates.** Units come from the header, which is always in the sample; date
evidence can sit past character 8192. The import mapping gains an optional `filledFromMemory`
list: the fields the dialog filled from `remembered` that the person has not changed. For
`dateFormat` in that list, `POST /expenses/import` (preview and commit) reads both orders over
the whole file before mapping. If the whole file proves the same order, or nothing, it goes on.
If it proves the other order or conflicts, nothing is imported: a preview returns
`choicesNeeded: [{ field: 'dateFormat', fileSays: 'mdy' | null }]`, and a commit returns a
validation error with no rows written. The dialog moves the field back to pending, preselecting
the file's order when it proved one. An explicit pick has no marker and is trusted as today, and
so is every request from an older client.

Example: a month-first Fuelly file whose first 8192 characters hold `03/04/2026` and other
ambiguous dates, with `03/25/2026` further down, and a remembered `dmy`. Detect fills `dmy`. The
preview's recheck finds the file proves `mdy` and asks instead of reading March 4 as April 3.

**Overriding.** Every select stays editable. A filled field is labelled "From your last Fuelly
import" (the current `rememberedNote`); changing it drops the field from `filledFromMemory`,
settles it, and re-runs the preview. Confirming the filled-in choices does not count as a pick.

**What is remembered.** After a commit succeeds (not a dry run, not a failed request; also when
every row was a duplicate), `POST /expenses/import` upserts the values the parser actually
used: `pickedMapping`'s `dateFormat`, `distanceUnit` and `volumeUnit`, for the fields the format
has `defaults` for. That is the request's value when valid, otherwise the header's or the
preset's. A legacy `iso` request is stored as the preset's order, since that is how the rows were
read, and the next import reproducing that reading keeps the dedupe keys stable. No provenance
is stored: the rule above depends only on evidence and value, and the label doesn't need it.
Writing on the server means imports from an older cached frontend count too, and the sign-out and
account-switch guards in `holdImportPicks` are no longer needed. The write runs after the import
commits; if it fails it is logged and the import still succeeds.

## Slices (AC4)

Each is S, and each leaves the app working.

1. **S1, table** (backend, data-safety). `import_choices` in both schemas with SQLite and
   Postgres migrations; a repository registered in `contextOn` with a validated read and a
   per-source upsert; `EXCLUDED_BY_DESIGN` and the CLAUDE.md list; a line in `BackupRestore.md`.
   Tests: the coverage guard, `account-deletion-every-table.test.ts`, Replace and Merge restore
   leave the rows, unknown values read as absent, another account's rows are never returned,
   `GET /settings` unchanged.
2. **S2, remember on import** (backend). `toNativeImportCsv` returns the effective choices; the
   route upserts them after a successful commit. Tests: dry run and failed request write nothing;
   an all-duplicate commit writes; a legacy `iso` request stores the preset's order; a header unit
   and a submitted unit are stored as used; other sources kept; a failed write still returns the
   import; another account untouched.
3. **S3, evidence and `remembered` in detect** (backend). Split `conflict` from `null` in
   `dateOrderIn`, add `gallons` for volume, return `evidence` and `remembered` per the table;
   update `AddingAnImportFormat.md`. Tests: one per table row, including the `fileSaid` gap case,
   a bare `gal` with remembered liters (not filled), and a conflicting sample (not filled).
4. **S4, full-file recheck** (backend). `filledFromMemory` on the mapping, the recheck in preview
   and commit, `choicesNeeded` and the commit error. Tests: the month-first example above (preview
   asks, commit writes nothing), the same file with an explicit `dmy` (imported as today), a
   conflict past the cutoff, and no evidence anywhere (imports).
5. **S5, frontend reads the server** (frontend). Seed from `remembered`; send `filledFromMemory`;
   handle `choicesNeeded`; keep the confirm button so behaviour is unchanged apart from the
   source; stop reading and writing local memory, keep the sign-out clear; drop the hold/save
   code. Tests: the `import-picks-memory.test.ts` cases rewritten against the response, and a
   `choicesNeeded` preview moving the field back to pending.
6. **S6, no confirm click** (frontend, only if owner question 1 is yes). Remembered fields leave
   `pendingChoices`, so the preview runs at once; the label stays; the e2e evidence spec
   `import-preset-choices.evidence.spec.ts` gets before/after shots.

## Decisions

| # | Decision | Door | Cost to reverse | Closes |
|---|---|---|---|---|
| 1 | Remember on the server in a new `import_choices` table, not client storage, a `user_preferences` column or an existing JSON column | one-way | A later migration to drop the table once on `main` | Nothing listed; per-device memory remains possible |
| 2 | Keep the table out of backups (`EXCLUDED_BY_DESIGN`); restore neither reads nor replaces it | one-way | Adding it later needs a backup minor bump, after which older builds refuse new backups | Restoring import memory onto a new server |
| 3 | Row shape: one row per account and source, nullable text values checked on read, unknown values ignored, no CHECK constraint | one-way | A migration and a reader that accepts both shapes | Nothing |
| 4 | Store the values the parser used, written by `POST /expenses/import` after a successful commit, best effort, with no provenance | two-way | Change what future writes store; stored rows still mean "how the last import read the file" | Nothing |
| 5 | Detect returns optional `evidence` and `remembered`; the rule lives on the server | two-way | Additive; a client that lacks them asks as today | Nothing |
| 6 | Yield rule: the person's pick, then file evidence (proven, conflicting or partial), then a compatible memory, then the preset's default | one-way | Once released, rows committed under a memory-filled choice keep their converted values and dedupe keys; changing the rule fixes only later imports, and the person must delete and re-import | Nothing |
| 7 | Recheck a memory-filled date order against the whole file through a `filledFromMemory` request field; explicit picks stay trusted | one-way | A released request field that cached clients keep sending; removing the check reopens wrong dates being committed | Nothing |
| 8 | Key by format id only (Fuelly, Drivvo, any future format with `defaults`); no memory for manual-mapping or native CSVs | two-way | Add a key later; the table takes new sources | Nothing |
| 9 | Stop using the local memory without copying it to the server; each user picks once more per source | two-way | Read the old key again; sign-out still clears it | Nothing |
| 10 | Drop the confirm click for remembered fields (S6) | one-way | Restoring the button only affects later imports; rows already committed without a look at the filled choices stay as stored | Nothing; pending owner question 1 |

## Owner questions (AC5)

1. Should a remembered choice fill in without the confirm click, so a repeat import goes straight
   to the preview (S6), or keep the click? Without it, a wrong memory is only caught on the
   preview before the Import button.
2. Is it right to leave import memory out of backups, so older VROOM builds can still restore new
   backups, at the price of picking again once after restoring onto a new server?
3. Should units be remembered per source app only, as the ticket says, or per source app and
   target car, for someone whose cars use different units in the same app?
4. Should manual-mapping CSVs (apps VROOM doesn't recognise) be remembered too, for example by
   their header row?
5. Is the select in the dialog enough to change a remembered choice, or do you also want a
   "Forget import choices" control in Settings?
6. Is it fine that, after the upgrade, everyone picks once more per source app instead of VROOM
   copying this device's saved picks to the server?
7. When dates later in a file contradict a remembered order, should VROOM ask with the file's
   order preselected (as proposed), or switch to the file's order on its own and say so?
