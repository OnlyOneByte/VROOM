# Backup & Restore

## Row Type Coercion

A backup is a ZIP holding `metadata.json` plus one CSV per table, and CSV parsing returns every value
as a string. The exported `coerceRow` in `backup-format.ts` (re-exported by the `backup.ts` barrel)
converts those strings to real JS types using Drizzle column metadata. Both restore paths share it — the ZIP path via `parseZipBackup`, the Sheets
path via `restoreFromSheets` — and there is no second conversion layer.

Branches key on Drizzle's runtime `columnType`, each set listing both SQLite and Pg names:

- timestamp → `new Date(value)`; an invalid date becomes `null`
- boolean → `true` only for `"true"`, `"1"`, `"TRUE"`
- JSON text → `JSON.parse`; a parse failure becomes `null`
- integer and real → comma-stripped `Number()`, non-numeric → `null`; integer also `Math.round`s.
  Never `parseInt`/`parseFloat` here — both stop at the first separator, so a Sheets-formatted
  `"12,345"` odometer truncates to `12` without ever being `NaN`.
- `""`, `"null"`, `"NULL"`, `"undefined"` → `null`, with two exceptions: boolean → `false`, and a
  NOT NULL column carrying a static `default` resolves to that default. Writing `null` there fails
  the insert and aborts the entire restore, so the user cannot recover any data.

`columnType` is the runtime property, not the TypeScript-level `mode` config:
`integer('col', { mode: 'timestamp' })` yields `SQLiteTimestamp`, not `SQLiteInteger`.

## Backup Versions

`metadata.version` records the format a backup was written in (`CONFIG.backup.currentVersion`,
`4.1.0` today), and restore keeps it as written. `backupVersionError` in `backup-format.ts` accepts
any older version, and the current major with a minor at or below the current one. It refuses a newer
major or minor with a message telling the user to update VROOM, and a version that isn't a number.

An older backup reaches the current shape through `BACKUP_UPGRADE_STEPS`, an ordered list of
`{ to, upgrade(tables) }`. `upgradeBackupTables` runs every step whose `to` is newer than the
backup, on the raw rows, before `coerceRow`. Both restore paths call it: `parseZipBackup`, and
`restoreFromSheets` with the mirror's version.

There are three steps:

- **`2.0.0`, to cents:** a pre-2.0.0 backup stored dollar floats, so this step multiplies the
  `MONEY_CENTS_FIELDS` columns by 100. `coerceRow` then rounds them, since float products such as
  12.34 × 100 land just below the integer.
- **`3.1.0`, to the minor unit of the backup's own currency** (scale `minorUnitScale`). Backups labelled `3.0.0` were written while every currency was still stored in cents, so they go through this step too:
  - The scale is 1 for the currencies in `noDecimals` in `backend/src/shared-currencies.json`, 1000 for those in `threeDecimals`, and 100 for the rest. The list is pinned rather than read from `Intl`, because Bun and the browsers disagree on the digits of some currencies (HUF, IDR, COP, PKR, IRR and others).
  - The currency is the backup's `userPreferences.currencyUnit`. A backup without preferences (restore keeps the account's own in that case) uses the account's currency.
  - A 2.0.0 or 3.0.0 backup holds cents, so `centsToMinorUnits` rescales each money column, rounding halves away from zero.
  - The legs of a split group and the absolute allocations of a reminder split are rescaled together with `rescaleParts`: each part is floored, and the units left are handed out by largest remainder, compared in whole numbers. Ties go to the leg with the lower `id`, and to the earlier allocation in a reminder split. So the parts still add up to the rounded total.
  - An absolute reminder split without an allocations list is left as it is.
  - A two-decimal currency is left as it is. A three-decimal one is multiplied by 10, so 1234 cents of KWD become 12340.
  - Migration `0028_money_minor_units` applies the same rules to stored data, once (`money_unit_migrations` records it), but only for the zero-decimal currencies it lists. It leaves a three-decimal account's amounts as they were, so for those currencies this step and the migration do not agree. `migration-0028.test.ts` checks that they agree for a forint user.
- **`4.0.0`, structured insurance** (`structuredInsurance` in `insurance-upgrade.ts`). It fills the 4.0 fields from each term's 3.x values, with the same rules as the `0060` (SQLite) and `0032` (Postgres) backfill:
  - The premium total and each car's share come from the backup's premium expenses, falling back to the term's total cost.
  - The payment plan comes from the free-text frequency.
  - The newest non-empty policy number and agent details move up to the policy. An older term with a different number keeps it as an override.
  - The old Deductible and Coverage limit become `other` coverages marked `fromBefore`.
  - `insurance-backup-4.test.ts` checks on both databases that this step and the backfill agree.

### Rollback and old backups

- **Restoring an older backup:** a backup taken before the minor-unit migration is a 2.0.0 or
  3.0.0 backup in cents. Restoring it on a newer build runs the `3.1.0` step once. For a
  zero- or two-decimal currency that gives the same amounts the migration would have stored; for
  a three-decimal currency the step multiplies by 10 and the migration doesn't.
- **Rescaling can't run twice:** a 3.1.0 or later backup is never rescaled again, and an export
  after a restore is written in the current format (`4.1.0` today). For a Sheets mirror this relies on its `Metadata` tab: a mirror whose tab was deleted is read as 2.0.0 and rescaled again.
- **Merging into another currency:** a merge restore into an account whose currency differs in decimals from the backup's mixes two scales, as it already mixed two currencies before 3.1.0.
  - An account with no settings row holds its money at the default (USD) scale only because no row says otherwise. So a merge into such an account, of a backup whose settings are in a currency with other decimals, refuses with the existing "The currency changed while this backup was being read. Reload and try again." 409 and writes nothing when the account already owns a car, insurance policy, expense or reminder, or when a default settings row was committed after the backup was read and kept the backup's settings out (`restore-currency-guard.ts`). A retry finds the row the first request created and merges as above. Replace, a backup without settings, and a backup in a two-decimal currency skip this check (`restore-no-row-merge.test.ts`).
- **Rolling back the build:** a build older than 3.1.0 refuses 3.1.0 backups with its "newer
  version" message. To roll back, reinstall that build and restore a backup it made. Once the minor-unit database migration has run, rolling back the build also needs the database from before it (that backup, or a copy of the database file), because the older build reads stored amounts as cents.
- **Tests:** `backup-minor-units.test.ts` covers each case, including a cents-holding 3.0.0 yen
  backup, and pins the frozen `fixtures/backup-3.1.0-jpy/` fixture.

A Sheets mirror records its version in a `Metadata` tab, written last on every sync. A mirror
without the tab was last synced by an older build: it counts as 1.x dollars only when its
Expenses header row is present and lacks `createdBy` (added in the same release as cents), and as
2.0.0 cents otherwise, which the `3.1.0` step then rescales. Never infer the unit from cell values: one hand-edited `45.50` would rescale
every amount.

### Changing the format

1. Bump `currentVersion`: the minor for an addition an older backup can do without, the major
   for anything that needs an upgrade step to read old data. Either way, older builds refuse the
   new backups: the gate reads only up to its own minor.
2. Add a `BACKUP_UPGRADE_STEPS` entry when old rows need changing to fit. A new column an older
   backup lacks needs none if it is nullable or NOT NULL with a static default, since `coerceRow`
   leaves it unset or fills the default. A NOT NULL column without one needs a step.
3. Add a frozen fixture for the new version next to
   `backend/src/api/sync/__tests__/fixtures/backup-2.0.0/`, and never edit an existing one:
   `backup-format-fixture.test.ts` pins the 2.0.0 fixture's hash and checks it still restores,
   and a new fixture gets the same two tests.

## Photos in a Backup

`3.2.0` adds the photo files, which a backup carries only when asked for
(`GET /sync/backups/download?photos=1`). Each file is a `photos/<photoId>.<ext>` entry, stored
uncompressed, and `metadata.json` lists them in `photoFiles` (`photoId`, `file`, `size`, `sha256`,
`mimeType`). `photosLeftOut` counts the photos left out for the `BACKUP_MAX_PHOTO_MB` budget (newest
first) or because their file could not be read. A backup without photos has neither field. A
`3.2.0` backup with no `photos/` entries needs no upgrade step, so `BACKUP_UPGRADE_STEPS` gains none.

Automatic backups carry photos for a provider whose backup settings have `includePhotos: true`
(off by default, and ignored when `BACKUP_MAX_PHOTO_MB` is 0). The orchestrator reads the data
once: the data-only ZIP is built in memory as before, and the ZIP with photos is written to a temp
folder with the full `BACKUP_MAX_PHOTO_MB` budget. The ZIP strategy sends it with the provider's
`uploadFile` (8 MiB parts for S3 and Drive, one streamed `PUT` for WebDAV), and the folder is removed once every upload of the run
has settled. A restore from a provider downloads up to the data limit plus the photo budget, with
16 MB more for the photo list and the ZIP entry headers.

On restore, once the data commits, `restore-photos.ts` stages the photo files of the user's
restored photos that have no `photo_refs` row and uploads them in the background to the user's
default provider for each category (`GET /sync/restore/photos` reports progress). The frozen
`fixtures/backup-3.2.0-photos/` fixture pins this format and its photo restore.

## Trip Check-ins in a Backup

`3.3.0` adds `trip_checkins.csv`: the check-ins of the user's saved trips. Check-ins of a trip
still in progress are left out, as the trip in progress is. Older backups lack the file, and a
`3.3.0` backup restores on its own, so `BACKUP_UPGRADE_STEPS` gains no step.

- Validation refuses a check-in whose trip isn't in the backup on the same car, and a repeated
  `clientId` within one trip.
- The export takes a check-in only when it belongs to the account and its trip is one of the
  account's trips on the same car. Matching the trip id alone is not enough.
- Restore adds check-ins only for trips the same restore added, on cars the restore kept, in both
  modes. A backup trip whose id is a trip in progress is not restored, nor are the odometer
  readings linked to it. The result counts such trips in `skipped.trips`.
- Points are rounded to the account's current location precision. While the account's location
  is off, no check-ins are restored, and the trips come back without their points.
- The frozen `fixtures/backup-3.3.0-checkins/` fixture pins this format
  (`backup-checkins-fixture.test.ts`).

## Insurance in a Backup

`4.0.0` adds `insurance_coverages.csv`, `insurance_policy_drivers.csv` and
`insurance_term_discounts.csv`, plus the new policy, term and covered-car columns. Each file has a Sheets tab of its own. Older backups go through the `4.0.0` step above.

- Validation refuses a coverage whose term isn't in the backup, or whose car its term doesn't cover. It also refuses a repeated coverage kind on one term or car (`other` may repeat), a driver whose policy is missing, and a discount whose term is missing.
- Restore adds them only under policies and terms the same restore kept, and a car coverage only on a kept car.
- A currency change rescales coverage limits and deductibles, discount amounts and each car's premium share. The shares of one term are rescaled together with `rescaleParts`, so they still add up.
- The frozen `fixtures/backup-4.0.0-insurance/` fixture pins this format
  (`backup-insurance-fixture.test.ts`).

## Former-Member Attribution in a Backup

`4.1.0` adds the expenses column `createdByDeletedAt`, the time the person who wrote the entry
deleted their account. It is in `expenses.csv` and the Sheets `Expenses` tab, right after
`createdBy`. It is nullable, so an older backup or Sheets mirror needs no upgrade step and
restores with no attribution. Restore keeps the value as written.

- The frozen `fixtures/backup-4.0.0-expenses/` fixture is the expense layout from before the
  column, and `fixtures/backup-4.1.0-former-member/` pins this format
  (`backup-former-member-fixtures.test.ts`).

## Cars Handed Over Since the Backup

A backup can hold a car that its owner has since handed to someone else. The restore leaves that
car out in both full and merge mode. It finds those cars by looking for an accepted
`vehicle_transfers` row from the person restoring, on a car now owned by someone else.

- `withoutCars` (`restore-handed-over.ts`) drops the car and everything on it: drivers, financing,
  expenses, odometer readings, trips and check-ins, shares, and the car's covered-car rows and
  coverages.
- It also drops the photos on the car or on its expenses and readings, a reminder whose only car
  was this one, and that reminder's notifications.
- A reminder that also covers another car keeps that car. Its expense split drops the car, and a
  split with fixed amounts drops that car's amount from the reminder's total. A claim stays on its
  policy, with no car.
- A split expense that loses a leg gets a group total equal to the legs that come back.
- Every restored reminder's expense split is narrowed to the cars the reminder covers, so a split
  can't name a car the reminder doesn't cover.
- A car the new owner has since deleted has no car row to match, so the restore brings it back
  for the person restoring.
- The result names each car left out in `skipped.handedOverCars` (`id`, and the name the offer
  used).
- A car that was handed back to the person restoring is theirs again and is restored as usual.
- A full restore keeps the person's photos on cars someone else now owns, as it already does for
  their photos on such cars' expenses and readings.

## Validation Pipeline

1. `parseZipBackup` — compression-ratio and uncompressed-size guards over the entries it inflates
   (`metadata.json` and the table CSVs; `photos/` entries are never inflated here), required-file
   check, CSV parse, `upgradeBackupTables`, then `coerceRow` per row.
2. `validateBackupData` — runs every check and returns all their errors: metadata,
   `backupVersionError`, `createInsertSchema(table)` per row with `validateJsonColumnShapes`,
   `validateReferentialIntegrity`, and `validateUniqueConstraints`. The first check in that order
   with an error puts its `BACKUP_CHECK_REASONS` message first, except a version that parses but
   isn't supported, which leads with its own update message.
3. `restoreFromBackup` — wipe (replace mode only) and insert in ONE transaction on the async
   session (`appContext().asyncDb`). Inside it, the restore re-checks the guard that must hold at
   write time: the account currency is still the one the backup was parsed with.
   On Postgres the transaction's first statement takes the account money lock (`lockAccountMoney()`,
   `pg_advisory_xact_lock` on `account-currency:<userId>`), which a currency change takes too. A
   restore and a currency change in one account therefore run one after the other, and the
   currency check after the lock reads what the other one committed. Preview doesn't take it. Every
   mode then locks the settings row, then the account's cars in a fresh statement
   (`lockAccountRowsForRestore()`), so a car write waits for the restore. On SQLite the single
   writer already serializes them. On Postgres a settings PUT that changes the
   currency reads the settings row after the lock and applies every field it carries (units,
   storage, backup settings, provider defaults) to that row in the same transaction. A currency
   change can wait for a restore; past the statement timeout it fails like any timed-out
   statement and changes no currency and no amount, though in an account that had no settings
   row, the default row its request created before the transaction stays. A replace keeps its plain settings insert, so a default row
   committed after its wipe makes it roll back with the "records that conflict" 409.
4. Per-person grants (overrides and non-share role assignments on the account's cars) are never
   read from or written to a backup. In replace mode the restore reads them from the database
   before the wipe and re-applies them after the insert (`restore-grants.ts`). A role or an allow
   override comes back only if the car came back, the person still holds an accepted share and is
   active, the grantor is the owner or a member, and the role or permission is still grantable. A
   deny override comes back whenever its car does and the person still has a share on it, accepted
   or pending, because dropping it would widen access. A deny on someone with no share left is
   cleaned up, as ending a membership does. Every grant that doesn't come back is listed in the
   result's `grants.dropped`, and the restore dialog lists them by car with a plain reason and no
   person's name. Each entry carries only its kind, car and reason, never a person's id. A person
   who is no longer on the car and one whose account isn't active share one reason,
   `person_not_active`, so the result says no more about an account than the dialog does. The
   dialog can't be closed while a restore is running.
5. Vehicle shares come back from the invitee's email only. A share the database already holds as
   accepted for that car and person stays accepted. Every other share comes back as a pending
   invite to its email, matched to an account by the account's stored email, the same way a new
   invite is, and gets a fresh invite period. A share row without a valid email, or with the owner's
   own, is not restored, and rows that come out as the same person on the same car are restored
   once, the accepted one first. Pending invites past the per-vehicle cap (`SHARE_OPEN_INVITES_PER_VEHICLE`,
   counting the ones already open) are not restored. An accepted share keeps its email only when it is the sharee's
   own. The export fills in the invitee's email for accepted shares made before invites recorded one.

All validation runs before the replace-mode wipe; it is the only thing between a corrupt download and
an emptied account. Download, unzip, decryption and parsing all happen before the transaction opens;
inside it, await only database work. A throw anywhere inside rolls back the wipe with the inserts,
which `restore-atomicity.test.ts` checks by failing the last step of a replace restore.

Coerce at parse time rather than through `createInsertSchema` field overrides: `TABLE_SCHEMAS` is
deliberately bare `createInsertSchema(table)`, so both restore paths share one coercion layer.

## Adding a Table to the Backup

1. `TABLE_SCHEMA_MAP` and `TABLE_FILENAME_MAP` in `backend/src/config.ts`, plus its file in
   `OPTIONAL_BACKUP_FILES`: backups written before the table existed lack that CSV, and the
   required-file check would refuse them.
2. `ParsedBackupData` in `backend/src/types.ts`, and an `ImportSummary` count in `restore.ts`.
3. `createBackup` query, `insertBackupData` insert (FK parents first), `deleteUserData` delete.
4. `SHEET_HEADERS` in `google-sheets-service.ts` — hand-maintained, unlike the schema-derived CSV
   columns; a missing header silently drops the column from a Sheets backup. Add its tab to the
   end of `SHEET_TABS`: the backup swap indexes tabs by position.
5. `validateReferentialIntegrity` / `validateUniqueConstraints` if the table has foreign keys or a
   unique index. Merge mode gates the table's rows on their parent through the `gate` / `mine`
   checks in `insertBackupData`. If the table hangs off a car, also drop its rows in `withoutCars`
   (`restore-handed-over.ts`).

A column the format does not carry yet is listed in `COLUMNS_OUTSIDE_THE_FORMAT` in
`backup-format.ts`, which takes `UNRELEASED_COLUMNS` from `src/db/unreleased-columns.ts` (today the
insurance plain-day columns, which the API leaves out too through `withoutUnreleasedColumns`): `backupColumns` leaves it out of the CSV header and the Sheets header guard,
and `coerceRow` drops it from restored rows, so a backup neither writes nor restores it. Taking it
off that list is a format change (see Changing the format).

New *columns* need no manual mapping — CSV headers, coercion, and Zod validation all derive from
Drizzle metadata. New *tables* do. The invariant is that every table round-trips, and committed guards
enforce it: `backup-table-coverage`, `restore-table-coverage`, `backup-ref-validation-coverage`, and
`backup-unique-constraint-coverage` in `backend/src/api/sync/__tests__/`, plus
`sheets-header-coverage.test.ts` under `providers/services/__tests__/`, all fail when a list above
drifts from the schema. A table that should not be backed up belongs on `backup-table-coverage`'s
`EXCLUDED_BY_DESIGN` allowlist, with a reason.
