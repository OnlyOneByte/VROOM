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

1. **File in.** `ImportCsvSource.svelte` hands the file or pasted text to
   `ImportExpensesForm.loadFile` / `handlePasteBlur`
   (`frontend/src/lib/components/expenses/import-expenses/import-expenses-form.svelte.ts:167`,
   `:186`), which calls `#detect` (`:216-266`). `#detect` resets every pick to the manual
   defaults (`iso`, `miles`, `gallons_us`, `:224-226`) and posts the first 8192 characters through
   `expenseApi.detectImportSource` (`frontend/src/lib/services/expense-api.ts:191`).
2. **Detection, server side.** `POST /expenses/import/detect`
   (`backend/src/api/expenses/routes.ts:723-742`) runs `detectImportFormat`
   (`backend/src/api/expenses/import-mapping-presets.ts:520`) over `IMPORT_FORMATS` (`:493`:
   Fuelio, then the `MAPPING_PRESETS`) and returns `{ id, label, vehicleColumn?, defaults? }`.
   `defaults` comes from `presetDefaults` (`:375-386`):
   - **Date order**: `inferDateOrder` (`:119`) reads the date column; a value counts only when the
     import accepts it in exactly one of `mdy`/`dmy`. The field is resolved only when that order
     and the earlier dialog's looser reading (`earlierDialogDateOrder`, `:123`) both equal the
     preset's order (`settlesOnPresetOrder`, `:366-373`).
   - **Units**: `resolveFileColumns` (`:330-342`) reads a unit word on the odometer and volume
     headers through the shared vocabulary in `import-unit-labels.ts`. Distance is resolved only
     when the header names the preset's unit; volume only when the label is `sure` and equals the
     preset's (`unresolvedChoices`, `:348-360`). A bare `gal` is a hint, not sure.
   - `defaults` carries one value per field (file evidence, else the preset's) and `unresolved`,
     the fields the person must pick. It cannot say whether a value came from the file or from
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
   `:268-279`).
5. **Import.** The preview and the import post the same mapping to `POST /expenses/import`
   (`routes.ts:639-713`). `pickedMapping` (`import-mapping-presets.ts:447-462`) applies the
   request's value, then the header's, then the preset's; `presetNativeCsv` (`:464-480`) adds the
   re-import warning when a choice differs from the preset (`reimportWarningFor`, `:403-409`),
   because dedupe keys come from the converted rows (`repository.ts:734-751`).
6. **Remember.** `commit` (`import-expenses-form.svelte.ts:348-369`) holds the picks before the
   request (`#holdPicks`, `:422-431`) and saves them only after a successful non-dry-run import
   (`holdImportPicks().save`, `import-picks-memory.ts:98-120`), and only if the owner and the
   sign-out mark are unchanged. Sign-out clears them (`forgetImportPicks`, `:122-125`, called from
   `frontend/src/lib/utils/device-data.ts:61`).
7. **Other CSVs.** An unrecognised file goes to manual mapping; units seed from the target car
   (`#seedManualUnitsFromTarget`, `:403-407`), the date format starts at `iso`, and nothing is
   remembered.

### Gaps against the goal

- Per device and wiped at sign-out: a phone import after a desktop one asks again.
- A remembered pick still costs a confirm click.
- The `fileSaid` match is a proxy for "the file says nothing new", and it misses the common case:
  a user who picked `dmy` for a Fuelly file whose dates proved `dmy` (`fileSaid: dmy`) is asked
  again for the next file whose dates settle nothing (`fileSaid: mdy`, the preset's).

## Options: where to remember (AC2)

| | A. Client storage (today, extended) | B. Server: JSON column on `user_preferences` | C. Server: new table | D. Server: a key inside an existing JSON column |
|---|---|---|---|---|
| Follows the account across devices and sign-out | No | Yes | Yes | Yes |
| Schema change | None | One NOT NULL column with a static default, SQLite + Postgres | New table, coverage-list entry | None |
| Older releases | An older cached tab reads the same key and shape; a new shape under the same key would be misread or overwritten | Never selected or written by an older build (Drizzle names columns); its inserts fill the default | Same as B | Older builds validate and re-save those columns (the `PUT /settings` merge, the JSON-shape checks in `backup-format.ts:245-262`), so a key they don't know could be dropped or rejected |
| Backups | n/a | Kept out with `COLUMNS_OUTSIDE_THE_FORMAT` (`backup-format.ts:121`), no format bump | `EXCLUDED_BY_DESIGN` entry and the CLAUDE.md list | Rides along inside a backed-up column, so it is in backups whether wanted or not |
| Cost | Least | S migration + restore carry-over | More code than B for one small map per user | Rejected: misread risk |

**Recommendation: B.** A `user_preferences.import_choices` JSON column
(`backend/src/db/sqlite/schema.ts:434`, plus `backend/src/db/pg/schema.ts`), `NOT NULL DEFAULT '{}'`
(`jsonb` on Postgres), one row per account, deleted with the account by the existing cascade. Only the signed-in
account's row is read or written (`c.get('user').id` in both routes), so no one sees another
account's choices.

Shape, validated on every read (unknown sources, fields, values or keys are ignored, as
`validPicks` does today):

```json
{ "fuelly": { "dateFormat": { "value": "dmy", "from": "pick" },
              "distanceUnit": { "value": "kilometers", "from": "file" } } }
```

`value` uses the allowed lists in `import-picks-memory.ts:26-30`; `from` is `file` (the file
proved it) or `pick` (the person chose it). A write replaces only the imported source's entry, so
another source's entry, written by any release, survives.

**Older releases must not misread new state:**
- *Database*: an older build, including one rolled back onto the migrated database, never reads
  the column and its inserts get the static default. The column is additive in both
  `drizzle/` and `drizzle-pg/`.
- *Backups*: the column is listed in `COLUMNS_OUTSIDE_THE_FORMAT`, so `backupColumns` (`:127`)
  leaves it out of the ZIP and the Sheets mirror and `coerceRow` (`:133-138`) strips it from a
  restored row. `currentVersion` stays `4.1.0` (`config.ts:524`), and older builds keep restoring
  new backups. Putting it in the backup would need a 4.2.0 bump, after which every older build
  refuses every new backup (`BackupRestore.md` § Changing the format) for a convenience
  preference. Restore keeps the account's current value: the replace path can delete and
  re-insert the preferences row (`restore.ts:580-582`, `:1036-1047`), so the column joins the
  carried set beside the location and check-in settings (`restore-preferences.ts:11-37`,
  `restore.ts:1155-1175`).
- *API*: the detect response only gains optional fields; an older cached frontend ignores them
  and keeps using its local memory.
- *Client storage*: the new frontend stops reading and writing `vroom.import.picks:<owner>` and
  never reuses that key with another shape. Sign-out keeps clearing it, so old copies age out.

**In backups: no**, by design (see above and owner question 2).

## Yielding and overriding (AC3)

The server decides, so the rule lives in one tested place. `presetDefaults` gains a per-field
`evidence`: `proven` (dates that settle an order; a whole unit word, or a `sure` volume label),
`hint` (a bare `gal`) or `none`. `POST /import/detect` reads the caller's entry for the detected
format and returns `remembered`, the fields it may fill. Per field:

| What the file says | Memory | Result |
|---|---|---|
| Settles it (not in `unresolved`) | any | The file's value, not asked (today) |
| `proven`, still unresolved (differs from the preset, or the earlier reading disagreed) | same value | Filled, not asked (subject to owner question 1); the preview still shows the re-import warning |
| `proven`, still unresolved | another value, or none | The file wins: memory not used, asked as today |
| `hint` or `none` | a value | Filled from memory, not asked (subject to owner question 1) |
| `hint` or `none` | none | Asked as today |

So a confident detection always beats memory, and memory only fills what the file can't answer.
Memory beats the preset's default. `from` is not used by the rule today; it records whether the
value was the person's choice, so the dialog can say so and a later rule can weigh it.

**Overriding.** Every select stays editable. A filled field is labelled "From your last Fuelly
import" (the current `rememberedNote`); changing it settles that field for this import and
re-runs the preview. The import writes what was actually sent, so the override becomes the new
memory after a successful, non-dry-run import, and never after a preview or a failed import.
Writing happens on the server in `POST /expenses/import` from the request's mapping and the file
(no new endpoint), so imports from an older cached frontend teach it too, and the sign-out and
account-switch guards in `holdImportPicks` are no longer needed. The write runs after the import
commits; if it fails it is logged and the import still succeeds.

## Slices (AC4)

Each is S, and each leaves the app working.

1. **S1, column and backup exclusion** (backend, data-safety). Add `import_choices` to both
   schemas with SQLite and Postgres migrations, list it in `COLUMNS_OUTSIDE_THE_FORMAT`, carry
   the current value through replace and merge restore, and note the column in
   `BackupRestore.md`. Tests: the backup CSV and Sheets columns lack it; a restore keeps the
   account's value; the 2.0.0 and 4.1.0 fixtures still restore; `currentVersion` is unchanged.
2. **S2, remember on import** (backend). A settings-repository method (registered in
   `contextOn`) writes the source's entry after a successful non-dry-run import of a format with
   `defaults`, merging per source. Tests: dry run, failure, all-duplicate import, other sources
   kept, invalid stored JSON ignored, another account untouched.
3. **S3, evidence and `remembered` in detect** (backend). `evidence` from `presetDefaults`,
   `remembered` from the table above; update `AddingAnImportFormat.md`. Tests: one per table row,
   including the `fileSaid` gap case above.
4. **S4, frontend reads the server** (frontend). Seed from `remembered`; keep the confirm button
   so behaviour is unchanged apart from the source; stop reading and writing local memory, keep
   the sign-out clear; drop the now-unused hold/save code. Tests: the existing
   `import-picks-memory.test.ts` cases rewritten against the response.
5. **S5, no confirm click** (frontend, only if owner question 1 is yes). Remembered fields leave
   `pendingChoices`, so the preview runs at once; the label stays; the e2e evidence spec
   `import-preset-choices.evidence.spec.ts` gets before/after shots.

## Decisions

| # | Decision | Door | Cost to reverse | Closes |
|---|---|---|---|---|
| 1 | Remember on the server in a `user_preferences` JSON column, not client storage, a new table or an existing JSON column | one-way | A later migration to drop the column once on `main` | Nothing listed; per-device memory remains possible |
| 2 | Keep the column out of backups (`COLUMNS_OUTSIDE_THE_FORMAT`) and keep the current value on restore | one-way | Adding it later needs a backup minor bump, after which older builds refuse new backups | Restoring import memory onto a new server |
| 3 | Persisted shape `{ source: { field: { value, from } } }`, validated on read, unknown keys ignored, per-source writes | one-way | A reader that accepts both shapes | Nothing |
| 4 | The server writes memory in `POST /expenses/import` after a successful non-dry-run import; best effort | two-way | Move the write; not yet released | Nothing |
| 5 | Detect returns optional `evidence` and `remembered`; the yield rule lives on the server | two-way | Additive; a client that lacks them asks as today | Nothing |
| 6 | Yield order: the person's pick, then proven file evidence, then memory, then the preset's default | two-way | Change the rule; nothing persisted depends on it | Nothing |
| 7 | Key by format id only (Fuelly, Drivvo, any future format with `defaults`); no memory for manual-mapping CSVs | two-way | Add a key later; the shape allows new sources | Nothing |
| 8 | Stop using the local memory without copying it to the server; each user picks once more per source | two-way | Read the old key again; sign-out still clears it | Nothing |
| 9 | Drop the confirm click for remembered fields (S5) | two-way | Restore the button | Nothing; pending owner question 1 |

## Owner questions (AC5)

1. Should a remembered choice fill in without the confirm click, so a repeat import goes straight
   to the preview (S5), or keep the click?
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
