# HLD: Insurance term dates stored as plain dates (`YYYY-MM-DD`), wave A

Status: **narrowed to wave A, for review** (vr-13c). On 2026-12-23 the owner approved storing date-only fields as plain dates. On 2026-12-24 the owner approved D1 and D3 to D6. On 2026-12-29 the owner narrowed the work to wave A. This HLD applies D1 and D3 to D6 to the six wave-A columns. Every other decision here is two-way (section 11), so nothing new needs owner approval.

Approval conditions, which every slice keeps:
- **C1.** Release N is expand only. It adds columns, indexes and triggers, and fills them. It drops and rewrites nothing. The contract comes at least one release later (section 5).
- **C2.** `migratedImage()` and `migratedPglite()` run the backfill, and `PLAIN_DATE_BACKFILL_VERSION` is part of both cache keys (section 6i).
- **C3.** Backups older than 5.0.0 keep restoring, converted at import (section 6e).
- **C4.** The release notes for N say that 5.0.0 backups restore only on N or newer.

## 1. Problem

The forms send a picked day as local noon (`dateOnlyToISO`, `frontend/src/lib/utils/formatters.ts:196-199`), and the backend stores it as epoch seconds. The day is later read back in some zone, and it isn't always the saver's. Pacific/Auckland noon on 1 January is 31 December 23:00 UTC, so a shared viewer in Los Angeles sees 31 December and a different month count. `termBillingMonths` takes a zone on the backend (`backend/src/utils/calculations.ts:158`). The frontend's copy (`frontend/src/lib/utils/insurance.ts:57`) uses the device zone.

Goal: each wave-A column holds the calendar day itself, as `YYYY-MM-DD`, on both engines, in the API and in backups.

## 2. Scope (AC1)

Wave A covers exactly these six columns, on SQLite (`backend/src/db/sqlite/schema.ts`) and on Postgres (`pgTwin`, `backend/src/db/pg/schema.ts:160-161`). All six are epoch-second instants today: an `integer` timestamp on SQLite and an epoch-seconds `bigint` on Postgres.

| Column | Null | Row key | Written today by |
|---|---|---|---|
| `insurance_terms.start_date` | NOT NULL | `id` | The API (`write-plan.ts`, `write-statement.ts:277-284`), restore (`restore.ts:870`) and seed (`seed.ts:302`) |
| `insurance_terms.end_date` | NOT NULL | `id` | The same. Indexed by `it_policy_end_date_idx (policy_id, end_date)` (`schema.ts:263`) |
| `insurance_terms.cancelled_on` | null | `id` | Restore and Sheets restore. The API writes only `null` (`write-plan.ts:74`). |
| `insurance_terms.first_due_date` | null | `id` | A server copy of `start_date` (`structured-sync.ts:91`, `insurance-upgrade.ts:128`) |
| `insurance_term_vehicles.added_on` | null | `(term_id, vehicle_id)`, a compound PK with no `id` (`schema.ts:267-281`) | Restore and Sheets restore. The API writes only `null` (`write-statement.ts:322`). |
| `insurance_term_vehicles.removed_on` | null | `(term_id, vehicle_id)` | The same |

**Later waves, not designed here:** `expenses.date`, `odometer_entries.recorded_at`, `trips.trip_date`, `insurance_claims.claim_date`, `vehicle_financing.start_date`/`first_payment_date`, `vehicles.purchase_date`/`sold_at`, and the reminder dates.

## 3. Storage and the API (D1, D4)

- **Type (D1).** Each column gets a `text` column holding `YYYY-MM-DD` on both engines. Postgres gets it through the existing `pgTwin` `SQLiteText` branch, so the PG type mapping doesn't change. Text days compare and sort correctly. A day is valid when it matches `^\d{4}-\d{2}-\d{2}$` and names a real Gregorian day. `isPlainDate` in the new `backend/src/utils/plain-date.ts` checks this, alongside `plainDayOf` (section 6b) and `noonIn(day, zone)`.
- **Response (D4).** From N, the insurance payloads (`backend/src/api/insurance/payload.ts:26-27,79-90`) send each wave-A field as `"YYYY-MM-DD"` or `null`, under the same field name.
- **Request (D4).** In N, `plainDateInput` replaces `dateInput` on the term fields (`backend/src/api/insurance/validation.ts:24-25,55-56`). It's a union:
  - a plain `YYYY-MM-DD`, stored as is;
  - a legacy ISO instant, converted by section 6d.

  The `endDate > startDate` refine compares the resolved days. Release N+1 removes the instant branch, in S7.
- **What else reads the instant columns in N.** Every other consumer keeps reading the instant columns, unchanged from dev (D10):
  - the in-force predicate (`in-force.ts:33`);
  - overlap and ordering (`insurance/repository.ts:127,208-209,331`);
  - pricing and `termBillingMonths`;
  - the calendar feed (`calendar/feed-data.ts:62,150`);
  - community stats (`community/repository.ts:256-273`);
  - analytics (`analytics/financing.ts:647-648`).

  Their output stays byte-identical to dev, and the existing indexes keep serving them. The contract slice moves them to the day columns (section 5b).

## 4. Frontend date handling

- **N writes as dev does (D11).** All three term writers already send the device zone: `createPolicy`, `addTerm` and `updateTerm` (`frontend/src/lib/services/insurance-api.ts:38,52,63`), read through `knownTimeZoneOrNone` (`backend/src/api/insurance/fast-routes.ts:44-47`). The forms keep sending noon instants with `timeZone`, and N derives exactly the day the device showed (section 6d). So an N bundle still works against a rolled-back N−1 server (section 6h).
- **N reads days.** Most read helpers already accept a plain day:
  - `toDateInputValue` (`formatters.ts:201-202`), `formatDate` (`formatters.ts:185-193`) and `getDaysRemaining` (`insurance.ts:19-24`);
  - `termBillingMonths` (`insurance.ts:44-47`);
  - `stillOnTerm` (`insurance-coverage.ts:4-5`), and the sorts at `insurance.ts:226,264,297`, which compare values of one form.

  The one site that misreads a plain day is `dashboard-data.ts:112`. It calls `new Date(lastTerm.endDate)`, which is UTC midnight and so the day before, west of UTC. S4 fixes it, so the response change and its readers land in one PR.
- **N+1 writes plain days (S7).** The term forms send the picked day: `dateOnlyToISO` goes from `InsuranceTermForm.svelte:317-318`, `InsurancePolicyForm.svelte:316-317` and `changedTermDate` (`insurance.ts:105-108`). The types become a `PlainDate` string alias. A guard test forbids `new Date(<wave-A field>)`.

### 4a. Offline and persisted client state (AC15)

No outbox carries these dates:
- The four outboxes are expenses, readings, reminders and vehicles (`frontend/src/lib/utils/sync/outbox-queues.ts:3-8`). There's also the active-trip queue (`lib/active-trip/trip-queue-db.ts`). None of them holds an insurance term or term-car field: `QueuedVehicleEdit.payload` is `UpdateVehicleRequest` (`lib/types/vehicle.ts:43-61`).
- Insurance writes are never queued. `insurance-api.ts` calls `apiClient` directly, and `saveOrQueue` is used only by `VehicleForm.svelte`, `ReminderForm.svelte` and `routes/reminders/+page.svelte`.

Two persisted stores do hold these dates, and neither holds a queued write:
- **The IndexedDB read cache** (`frontend/src/lib/utils/read-cache.ts:3-31`). It stores response bodies for `/insurance`, `/insurance/vehicles/:id/policies` and `/analytics/insurance`. A body cached from N−1 holds instants, and the tolerant readers above show it as dev does. The cache isn't cleared and `DB_VERSION` isn't bumped. It refreshes on the next online read.
- **Back drafts in sessionStorage** (`back-draft.svelte.ts:9-12`). `InsurancePolicyForm.svelte:86-87,125-157` saves `startDate`/`endDate` as the date input's `YYYY-MM-DD` strings, which are already plain days. They need no upgrade.

So there's no queue to upgrade, and no queued write can be lost.

## 5. Migration (AC3)

### 5a. Expand: release N, S2

- **`schema.ts` gains:**
  - six nullable text columns: `startDateDay: text('start_date_day')`, `endDateDay`, `cancelledOnDay`, `firstDueDateDay` on `insurance_terms`, and `addedOnDay`, `removedOnDay` on `insurance_term_vehicles`;
  - the end-day index (section 6k);
  - two pending partial indexes (section 6a).
- **One custom migration per engine.** `drizzle-kit generate --custom --name insurance_plain_dates_expand` appends a journal entry with the next `when` to `backend/drizzle/` and `backend/drizzle-pg/`. Its SQL is hand-written:
  - `ALTER TABLE … ADD COLUMN`;
  - `CREATE INDEX`;
  - the stale-day triggers (section 6c).

  No generated migration is edited (DatabaseMigrations.md, "Never hand-edit a *generated* migration"). Hand-written DDL needs a hand-written snapshot (DatabaseMigrations.md, "Generating a migration"), so the committed `NNNN_snapshot.json` describes the new `schema.ts`. Two checks prove it:
  - `db:generate` and `db:generate:pg` then print "No schema changes";
  - `migration-general.test.ts` checks the snapshot chain.

  Nothing in it is a rebuild: on both engines these are plain `ADD COLUMN`, `CREATE INDEX` and `CREATE TRIGGER` statements. N−1 runs on the expanded schema unchanged, because Drizzle lists columns explicitly.
- **Backfill (D7).** It's non-destructive and idempotent: it fills only `*_day IS NULL` cells whose instant is set, and never touches an instant (sections 6a to 6c). It runs at every boot, after `migrate()`:
  - SQLite: `STARTUP.sqlite.start`, `backend/src/db/boot.ts:58-63`, after `migrate(db, …)`;
  - Postgres: `startPostgres`, `boot.ts:25-44`, after `open(...)` and before `refreshPlannerStats`.

  A failed chunk rolls back on its own and is logged at error. Boot continues, because the read fallback (section 6c) serves pending rows and the contract precondition catches leftovers. A second run finds nothing to do. Concurrent PG boots are safe because every update is a compare-and-set. N adds no lock and no change to the migrator.
- **Dual write (S3).** Every N writer goes through one mapper, `toPhysicalRow(tableKey, logicalRow, zone)` in `backend/src/db/plain-date-columns.ts`. It writes the day into `*_day`, and writes the instant column only when the day changes:
  - a legacy instant is stored verbatim;
  - a plain input is stored as `noonIn(day, zone)`.

  The instant column therefore always reads, in the writer's zone, as the saved day, as on dev. The writers that use it:
  - `write-plan.ts`, and through it `write-statement.ts`;
  - `structured-sync.ts:81-95`;
  - restore (`restore.ts:810-885`);
  - the 4.0.0 upgrade step (`insurance-upgrade.ts`);
  - the seed (section 6j).

  The legacy columns are kept.

### 5b. Contract: later slice S6, preconditions only (D6)

S6 is one slice, release N+1 or later, with its own LLD. Before it can merge and run:
1. Release N has shipped, and no process older than N can still write. The S6 release notes require stopping the fleet before the upgrade.
2. No row is pending (an instant set and its day null). The migration re-checks this inside its own transaction, after taking exclusive table locks and doing a final fill, and aborts with nothing applied if a row is still pending.
3. Every consumer in section 3's list reads the day columns. `termBillingMonths` and the in-force predicate are zone-free. Same-day ties are ordered `(day, created_at, id)`, with tests on both engines.
4. The statements run in this order:
   - drop the stale-day triggers (SQLite refuses `DROP COLUMN` on a column a trigger names);
   - drop the pending indexes;
   - drop `it_policy_end_date_idx`;
   - drop and rename the columns;
   - rename the day index back to `it_policy_end_date_idx`.
5. On SQLite, `insurance_terms` is rebuilt child-first for its NOT NULL columns. Its children are `insurance_term_vehicles`, `insurance_coverages`, `insurance_term_discounts` (cascade) and `insurance_claims.term_id` (set null) (`schema.ts:272,297,330,348`). `PRAGMA foreign_keys` is a no-op inside the migrator's transaction (`schema.ts:783`). A `foreign_key_check` runs after the rebuild. On Postgres it's `DROP`, `RENAME` and `SET NOT NULL`.
6. `toPhysicalRow` becomes the identity on the renamed text columns. The backfill module and `PLAIN_DATE_BACKFILL_VERSION` are deleted.
7. The upgrade instructions include a verified pre-contract database copy: the SQLite file, or `pg_dump -Fc` checked with `pg_restore --list`.

## 6. Answers

### 6a. Backfill cursor and update key (AC4)

| Table | Pending predicate (repeated literally, so the partial index serves it) | Cursor | Update key and log identity |
|---|---|---|---|
| `insurance_terms` | `start_date_day IS NULL OR end_date_day IS NULL OR (cancelled_on IS NOT NULL AND cancelled_on_day IS NULL) OR (first_due_date IS NOT NULL AND first_due_date_day IS NULL)` | `id > :after ORDER BY id LIMIT 500`. Index: `it_plain_day_pending_idx ON (id) WHERE <predicate>` | `id` |
| `insurance_term_vehicles` | `(added_on IS NOT NULL AND added_on_day IS NULL) OR (removed_on IS NOT NULL AND removed_on_day IS NULL)` | `(term_id > :t OR (term_id = :t AND vehicle_id > :v)) ORDER BY term_id, vehicle_id LIMIT 500`. Index: `itv_plain_day_pending_idx ON (term_id, vehicle_id) WHERE <predicate>` | `(term_id, vehicle_id)`. Never `term_id` alone, which would give one car's dates to another. |

How a chunk runs:
- It reads the key, the instants, the days and the owner. For a term the owner is `insurance_policies.user_id`. For a term car it's the term's policy's owner.
- Zones come from one batched statement per chunk (section 6b).
- The updates commit together. The cursor moves past a row whose compare-and-set misses, so a pass always ends. A miss stays pending for the next boot.
- The log line counts per table: `filled`, `ambiguous`, `cas_missed`, `unstorable`. Each ambiguous or unstorable row is logged with its key.

Test (S2, both engines): one term with **two cars** whose `added_on` and `removed_on` differ. Each car must get its own days.

### 6b. A total zone mapping (D3, AC5)

`plainDayOf(instant, zone?)` returns `{ day, ambiguous }`. It's applied in this order:
1. **Zone.** The owner's `users.time_zone`. If that's unset, the zone of the owner's most recently updated reminder with a non-null `time_zone` (by `updated_at` desc, then `id` desc). If neither exists, there's no zone. Only zones that pass `storedTimeZone` (`backend/src/utils/time-zone.ts:10`) count. Insurance rows record no writer, so D3's writer step doesn't apply here.
2. **Exactly 00:00:00 UTC** gives the UTC date. That's a bare `YYYY-MM-DD` that `dateInput`'s `z.coerce.date` stored (`backend/src/utils/validation.ts:70-77`).
3. **A known zone** gives `calendarDayIn(instant, zone)` (`time-zone.ts:53`), at any time of day.
4. **No zone** gives the UTC date, for every instant. It's flagged `ambiguous` only when the UTC hour is 22 or 23. That's the approved ambiguous-hour rule, unchanged.
   - A noon-anchored save lands at UTC hour `12 − offset`. So for every offset from −09:30 to +12:00 the UTC date is the saved day, including UTC hour 00. For example, 2014-01-01T00:30Z was noon in Pacific/Norfolk (+11:30) and gives 2014-01-01.
   - Hours 22–23 are noon at −10/−11, which gives the UTC date, or at +12:45/+13/+14, which gives the next day.

Every instant whose UTC year is 0000–9999 gets exactly one day. An instant outside that range can't be written as `YYYY-MM-DD`. It's `unstorable` (section 6f).

| Saved day | Saver zone | Stored instant | Zone found | Day |
|---|---|---|---|---|
| 2026-01-01 | Pacific/Auckland | 2025-12-31T23:00Z | owner Auckland | 2026-01-01 |
| 2026-01-01 | Pacific/Auckland | 2025-12-31T23:00Z | owner unset, reminder Pacific/Honolulu | 2025-12-31 (the reminder's zone decides) |
| 2026-01-01 | Pacific/Kiritimati | 2025-12-31T22:00Z | none | 2025-12-31, ambiguous, logged |
| 2014-01-01 | Pacific/Norfolk | 2014-01-01T00:30Z | none | 2014-01-01 |
| 2026-01-01 | bare string | 2026-01-01T00:00Z | Los Angeles | 2026-01-01 (rule 2) |

### 6c. A chunk never writes a day from a superseded instant (AC6)

The update compares-and-sets against the instant it read:

```sql
UPDATE insurance_terms SET start_date_day = :day
WHERE id = :id AND start_date_day IS NULL AND start_date = :readInstant
RETURNING 1
```

The term-car update is the same, keyed by `term_id = :t AND vehicle_id = :v`. Each race comes out safe:
- **An older instance changes the instant after the read and before this update.** The `WHERE` no longer matches, the update changes 0 rows, and the cell stays pending. On Postgres READ COMMITTED, an update that waits on that row lock re-checks its `WHERE` against the committed version, so the same holds.
- **An older instance changes the instant after this update commits.** The custom migration's stale-day trigger clears the day:
  - SQLite, one trigger per column: `AFTER UPDATE OF start_date ON insurance_terms WHEN NEW.start_date IS NOT OLD.start_date AND NEW.start_date_day IS OLD.start_date_day BEGIN UPDATE insurance_terms SET start_date_day = NULL WHERE id = NEW.id; END`. On term cars the key is `term_id = NEW.term_id AND vehicle_id = NEW.vehicle_id`.
  - Postgres, one plpgsql function per table on `BEFORE UPDATE OF <cols>`: `NEW.<col>_day := NULL` under the same condition, using `IS DISTINCT FROM`.

  An N writer never sets off the trigger, because it changes the instant only when it also changes the day. An insert from an older instance has a null day, so the row is pending again.
- **Read fallback (D9).** A null day on a set instant is read as `plainDayOf(instant, zone)`, with zones from the same resolver. This is one batched statement, and only when a loaded row has a null day, so it adds nothing to the measured budgets. The insurance read path that feeds `payload.ts` and the backup exporter both use it. So a pending row reads as the day the backfill will write.

### 6d. Legacy writes that carry no zone (AC7)

- **With a zone.** The first-party writers send `timeZone` on every term write (section 4). A legacy instant with a valid zone is stored as `calendarDayIn(instant, timeZone)`, which is exactly the day that device showed. It's lossless.
- **With no zone.** These are third-party clients, or requests whose zone `knownTimeZoneOrNone` discarded as invalid. The request takes section 6b's mapping, so it gets the same day the backfill would give that instant. The write succeeds, and the response returns the stored day so the caller can see it.
  - It's logged as `legacy zoneless date input`, with the route and the source: `owner`, `reminder`, `utc` or `utc_ambiguous`.
  - The instant is kept verbatim, so nothing the caller sent is lost.
- **Server-side writers with no request** (restore, seed, `structured-sync`) pass the account's zone, or `UTC`, to `toPhysicalRow`. `first_due_date_day` is copied from `start_date_day`. Between S3 and S5, a restored backup still carries instants. Each one is mapped by section 6b's rule with the account's zones, so a restore leaves no pending row.
- **N+1 (S7).** An instant gets `400 Enter the date as YYYY-MM-DD` (`VALIDATION_ERROR`, with the field path). Insurance writes aren't queued (section 4a), so this can't drop a queued write. An N tab still open on N+1 sees the error and reloads.

### 6e. Backup 5.0.0 (D5, AC8)

- **Version.** `CONFIG.backup.currentVersion` goes from `4.1.0` to `5.0.0` (`backend/src/config.ts:524`). It's a major, because old data needs an upgrade step (BackupRestore.md, "Changing the format").
- **The logical format is independent of N's physical columns.** `PLAIN_DATE_FIELDS` in `plain-date-columns.ts` lists the six logical keys (`insuranceTerms.startDate`, …, `insuranceTermVehicles.removedOn`), with their nullability and their N sidecar keys. The sidecar keys go into `COLUMNS_OUTSIDE_THE_FORMAT` (`backup-format.ts:111`) in S2. Then:
  - `backupColumns` leaves them out of the ZIP headers (`backup-service.ts:281-285`) and out of `SHEET_HEADERS`;
  - `sheets-header-coverage.test.ts` stays green;
  - a 4.1.0 file is unchanged before S5.
- **Validation (both parsers).**
  - `coerceRow` (ZIP at `backup-service.ts:379`, Sheets at `restore.ts:494-510`) checks `PLAIN_DATE_FIELDS` before its timestamp branch (`backup-format.ts:161`). A logical plain-date key keeps its trimmed string. It isn't turned into a `Date`, even though the N column is still a timestamp.
  - `TABLE_SCHEMAS` (`backup-format.ts:102-105`) is built with `createInsertSchema(table, overrides)`. The overrides make each logical key `isPlainDate`, with the field's nullability. A bad value fails with the existing `rows` reason, and nothing is silently nulled.
  - The sidecar keys aren't part of the validated row.
- **Mapping to N's columns.** Both restore modes insert through `toPhysicalRow(key, row, accountZone ?? 'UTC')` at `restore.ts:870-885`. In N that writes `startDateDay: day` plus `startDate: noonIn(day, zone)`. After S6 it writes `startDate: day`. The file format is the same before and after the contract.
- **Export.** `backup-read.ts` emits the day under the logical key, using the read fallback for pending rows. Sidecars never appear in the file. ZIP and the Sheets mirror both take their rows from `createBackup` (`google-sheets-service.ts:582`).
- **Old backups (< 5.0.0, ZIP or Sheets).** A new step, `{ to: '5.0.0', upgrade: insuranceInstantsToDays }`, goes into `BACKUP_UPGRADE_STEPS` (`backup-format.ts:41-45`), after `structuredInsurance`.
  - It runs on raw rows, before `coerceRow`.
  - It parses each instant as `coerceRow` does today, then applies section 6b's `plainDayOf`. That's the same rule as the backfill.
  - Its zone is the restoring account's `users.time_zone`. When that's unset, it uses the most recently updated reminder zone among the account's reminders and the backup's (by `updatedAt` desc, then `id` desc). Otherwise there's no zone.
  - `upgradeBackupTables(version, tables, accountCurrency)` (`backup-format.ts:47-59`) takes `{ currency, zones }` instead. Both callers pass it: `backup-service.ts:368` and `restore.ts:486`.
  - An in-place upgrade and a restore of the same rows into the same account therefore give the same day. An owner in Auckland with a reminder in Honolulu gets Auckland on both paths.
  - The restore result reports how many dates it converted with each zone source, and how many were ambiguous.
- **Tests (S5, both engines).**
  - A frozen `fixtures/backup-5.0.0-insurance/` with its hash pin.
  - The frozen 4.x insurance fixture restored with account zones Auckland, Honolulu and none, asserting exact days.
  - In-place upgrade against restore: identical days.
  - A 5.0.0 file refused under `currentVersion` 4.1.0.

### 6f. Stored range equals restore range; input bounds are separate (AC9)

- **Storable** means any day that `isPlainDate` accepts, from 0000-01-01 to 9999-12-31. That's D1's format itself, not a new limit. The backfill, the read fallback, export, both restore validators and the 5.0.0 step all use this one check, so any day the database can hold exports and restores.
- **Input bounds, for new API values only.**
  - A plain day must have a year from 1900 to 2100 (`DATE_OUT_OF_RANGE_MESSAGE`, `validation.ts:64`). The check is skipped when the value equals the field's stored day: `write-plan.ts` already has the stored term. So a term holding an older out-of-range day can still be edited.
  - A legacy instant keeps today's UTC-year check (`validation.ts:70-77`). Its mapped day may be 1899-12-31 or 2101-01-01, which is storable.
- **Round-trip test (S5, both engines).** Two legacy values survive the boot backfill, a 5.0.0 ZIP and Sheets export and restore, and a 4.1.0-fixture restore:
  - 2100-12-31T22:00Z, owner Pacific/Kiritimati, giving 2101-01-01;
  - 1900-01-01T01:00Z, owner America/Los_Angeles, giving 1899-12-31.
- **Named limit.** An instant whose UTC year is outside 0000–9999 can come only from a hand-edited restore cell, never from the API. It's `unstorable`. The backfill leaves it pending and logs it, and the contract precondition (section 5b) makes an operator fix it first. The 5.0.0 step refuses such a file with the `rows` reason.

### 6g. Sheets mirror version marker (AC10)

- **Where it's written (S1, one release before N).** On every sync, the mirror records `vroom.backupVersion` as spreadsheet-level developer metadata, next to the `Metadata` tab it already writes (`google-sheets-service.ts:590-599`). Developer metadata isn't a cell or a tab. Deleting the `Metadata` tab doesn't remove it, and the UI doesn't show or edit it.
- **How it's read (S1 and later).** It's read with the `spreadsheets.get` that lists the tabs (`google-sheets-service.ts:538-540`, adding `developerMetadata` to the field mask). The version is taken in this order:
  1. the marker, when present;
  2. otherwise the `Metadata` tab;
  3. otherwise today's layout inference (`google-sheets-service.ts:741-752`).

  The result goes through `backupVersionError` (`backup-format.ts:90-100`) as usual. So a reader from S1 on refuses a 5.0.0 mirror whose `Metadata` tab is gone, with its "made by a newer version" message. It doesn't infer 2.0.0 and rescale money. Genuine legacy mirrors have no marker, because no build before S1 wrote one, so they're inferred as before.
- **Ordering.** S1 must reach a release before S5 merges. "N−1" in this HLD means a release that contains S1.
- **Named residual.** A build older than S1 can't be changed. It still infers 2.0.0 for any mirror without a `Metadata` tab, as it already does for 4.x mirrors (BackupRestore.md, "Rescaling can't run twice"). The release notes say not to delete the `Metadata` tab.

### 6h. Rollback to N−1 (AC11)

Reinstalling the N−1 build on an N database:

| Kept | Lost |
|---|---|
| Every row and every instant. N stores the received instant verbatim, or noon in the writer's zone (section 5a), so N−1 shows each N-saved row as dev would have. | Day parity across zones. A viewer, or a traveller, in a zone other than the saver's can again see a different day: the original bug. |
| The day columns, indexes and triggers. N−1's migrator applies nothing, because the database's newest migration is newer than every N−1 journal entry, and N−1's queries list their columns. The triggers keep clearing the days of rows N−1 edits. | Days that N−1 edits or inserts. They're re-derived by the D3 mapping at the next N boot, the same as the first backfill. |
| Backups older than 5.0.0, which N−1 restores as before. | Restoring N's 5.0.0 ZIPs and N-synced mirrors on N−1. N−1 refuses them loudly (section 6g), with nothing half-restored. Take a 4.1.x backup before upgrading. N−1's next mirror sync rewrites the mirror as 4.1.x. |
| N bundles still open: they send noon instants with `timeZone` (D11), which N−1 accepts as dev does. Their readers accept both forms. | — |

No step in N is destructive, so the N−1 rollback needs no database snapshot. A rollback across S6 needs the snapshot from section 5b, step 7.

### 6i. Test templates (C2, AC12)

- **SQLite: one core, a sync driver.** The backfill core is a generator, `backfillSteps()`, which yields each statement as a Drizzle `sql` object and receives that statement's rows. It uses `UPDATE … RETURNING 1`, so every step is a read. Two drivers run it:
  - `runPlainDateBackfillSync(db)` takes the sync bun:sqlite Drizzle handle, which is the adapter here. Boot already holds it (`getDb()`, `boot.ts:59`). `migratedImage()` (`backend/src/db/__tests__/migration-helpers.ts:157-180`) wraps its `source` with `drizzle(source)` and calls the driver after `applyMigrationsUpTo(...)`, before `source.serialize()`, inside the existing `try`. The function stays synchronous, so `openMigratedDatabase` and its callers are unchanged.
  - `runPlainDateBackfill(appDb)` is the async driver, for Postgres (section 5a).
- **Postgres.** `migratedPglite()` (`backend/src/db/__tests__/start-pglite.ts:78-87`) is already async. After `PgDialect().migrate(...)`, the same `buildDataDir` callback runs `await runPlainDateBackfill(openAsyncPostgres(pgliteConnection(engine)).db)`. That's the `PgConnection` adapter `migratedPostgres` already builds its app handle from (`backend/src/test-helpers/http-client.ts:79-91`), and `migratedPostgres` gets the same call after its `migrate`.
- **Cache keys.** `PLAIN_DATE_BACKFILL_VERSION`, exported by `backend/src/db/plain-date-backfill.ts`, is appended to the SQLite template key (`migration-helpers.ts:159`) and to `snapshotKey` (`start-pglite.ts:66-67`). It's bumped whenever the mapping or the core changes.
- **Sequencing test (S2).** A fixture migrations folder has the expand migration and then a data migration that inserts a legacy term at 22:00Z and one at 12:00Z. The templates built from it must hold the filled days, so an empty template can't hide a missing hook.

### 6j. Seed (AC13)

`seedGarageRows` (`backend/src/scripts/seed.ts:202`) inserts terms and term cars directly (`seed.ts:278-305`). `initializeDatabase` calls `bootDatabase()` first, and with it the backfill (`seed.ts:418-435`). The demo garage also runs the seed through `seedGarage` (`src/api/auth/demo.ts:41`).

In S3, the seed builds each term's days with `calendarDayIn(daysAgo(n), zone)` and inserts through the same `toPhysicalRow` as the API and restore. N's seed therefore writes both columns, and after S6 writes days only, with no other change.

Test (S3, both engines): seed an account, then assert there are no pending rows, every insurance payload field is a plain day, and a 5.0.0 export of the account validates.

### 6k. Index for the new end-date column (AC14)

`index('it_policy_end_date_day_idx').on(table.policyId, table.endDateDay)` in `schema.ts` mirrors `it_policy_end_date_idx (policy_id, end_date)` (`schema.ts:263`), and both engines get it in the expand migration.
- N runs no route predicate on the day columns (D10). So the index is in place, and checked with `EXPLAIN` on both engines in S2, before S6 moves the ordering and overlap queries (`insurance/repository.ts:127,208-209,331`) onto it.
- S6 drops the old index and renames this one to `it_policy_end_date_idx` (section 5b, step 4).
- The two pending partial indexes (section 6a) serve the backfill's only new predicate.

## 7. Slices (AC16)

Each slice merges into `dev` on its own and leaves every reader, writer and backup path coherent. The non-destructive slices come first, then the destructive contract, then the UI.

| # | Slice | Size | Paths | Depends on | Coherent alone because |
|---|---|---|---|---|---|
| S1 | Sheets version marker: write it, then read it in the order of section 6g, with tests for a missing tab, a marker that wins, and an unmarked legacy mirror | S | `api/providers/services/google-sheets-service.ts` | — | Additive. The version it records is still 4.1.0. |
| S2 | Expand: `schema.ts` columns and indexes, the custom migration on both engines (columns, indexes, triggers, hand-written snapshot), `utils/plain-date.ts`, the backfill core and both drivers, the boot hooks, the template hooks and both cache keys, the sidecars in `COLUMNS_OUTSIDE_THE_FORMAT`, the migration tests (two cars on one term, a compare-and-set miss, the trigger after an older-style update) | M | `src/db/**`, `drizzle*/`, `api/sync/backup-format.ts`, `test-helpers/http-client.ts` | — | Nobody reads the days yet. Backups stay 4.1.0 with no sidecar columns. |
| S3 | Dual write: the `plain-date-columns.ts` mapper, `plainDateInput` (both forms, section 6d), every writer in section 5a, the seed, and `plain-date-writers.test.ts` (each writer leaves no pending row, on both engines) | M | `api/insurance/*`, `api/sync/restore.ts`, `insurance-upgrade.ts`, `scripts/seed.ts` | S2 | Responses are still instants, and both columns are written |
| S4 | Read days: the read fallback, payloads sending days (D4), the `dashboard-data.ts:112` fix, zone-pinned frontend tests (Auckland, Honolulu, Los Angeles, and a shared viewer seeing the same month count), and parity tests showing the other consumers unchanged (D10) | S | `api/insurance/{read,payload}.ts`, `frontend/src/lib/components/dashboard/dashboard-data.ts` | S3 | Every reader of the response accepts both forms |
| S5 | Backup 5.0.0: the version bump, logical validation and the export mapping, `toPhysicalRow` on restore, the `5.0.0` step with its zone policy and counts, the fixtures, the range round-trip, `BackupRestore.md`, the release-notes line (C4) | M | `api/sync/*`, `config.ts`, `docs/conventions/BackupRestore.md` | S3, and S1 already in a release | The format, both parsers and both restore modes change together |
| S6 | Contract, after its preconditions (section 5b), with its own LLD | L | `src/db/**`, `drizzle*/`, the section 3 consumers | N released | One PR: the schema rename and every consumer switch land together |
| S7 | UI: the forms send plain days, `PlainDate` types, the `new Date(<field>)` guard, and the server's instant branch removed (the N+1 cutoff, section 6d) | S | `frontend/src/lib/{components/insurance,utils,services}`, `api/insurance/validation.ts` | S3, and N released. Not S6. | N accepts plain days, so it can merge in any order with S6 |

Releases:
- **N−1:** a release containing S1.
- **N:** S2, S3, S4 and S5.
- **N+1:** S7 always, whenever S6 ships, so instants are accepted for exactly one release.
- **S6:** N+1 or later.

## 8. Writers and readers at each point

| Build | Writes | Reads |
|---|---|---|
| N−1 against an N database | Instants only. The trigger clears stale days, and inserts are pending. | Instants |
| N | The day, plus the instant when the day changes | The day, falling back on a null day (section 6c) |
| N+1 before S6 | Plain input only. The instant is written as `noonIn(day, zone)`. | The day |
| After S6 | The day only | The day |

## 9. Tests, by slice

- **S2:**
  - the migration on both engines;
  - the backfill: two cars on one term, a compare-and-set miss, the trigger after an older-style update, every row of section 6b's table, and idempotency on a second run;
  - the template sequencing test.
- **S3:** writer coverage, and the seed.
- **S4:** payloads, and parity of the unchanged consumers against the dev reference (backend rule 5).
- **S5:** backups and range (sections 6e and 6f).
- **S1:** the Sheets marker.

## 10. Risks

- **Rule 4's hours 22–23 are a guess.** They apply only when the owner has no account zone and no reminder zone. Each case is logged with its key, and stays correctable through the normal edit form until S6.
- **Shared editors.** Insurance rows record no writer. So a term an editor saved before N from a far-off zone is read in the owner's zone. From N on, the request's zone is used.
- **Rolling Postgres deploys during N.** Older replicas leave pending rows until the next N boot, and reads cover them meanwhile. S6's precondition 1 rules them out before the contract.
- **A build older than S1** still misreads a metadata-less mirror (section 6g). That residual already exists today.

## 11. Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 (approved) | Wave-A columns are `text` `YYYY-MM-DD` on both engines, not PG `date` | one-way at S6 | A new migration pair and a backup bump | PG-native date arithmetic |
| D3 (approved) | Backfill zone: owner, then the owner's latest reminder zone, then none. Exact 00:00Z gives the UTC date. With no zone, the UTC date, with hours 22–23 flagged. It's made total (section 6b), and the choice is unchanged. | one-way at S6 | Before S6: the row still has its instant, and a fixed mapping can re-derive it. After S6: only pre-contract copies hold the instant. | Re-deriving after the contract |
| D4 (approved) | The insurance payloads send `YYYY-MM-DD` from N. Instants are accepted in N only, and refused from N+1 (S7). | one-way (released API format) | Another API change | Clients that parse these fields as instants |
| D5 (approved) | Backup format 5.0.0, a major. Older backups convert at import, and 4.x refuses 5.0.0. | one-way (backup format) | A 6.0.0 step, while 5.0.0 files keep existing | Restoring new backups on 4.x |
| D6 (approved) | The contract drops the instant columns, in the later slice S6 | one-way (destructive) | Restore the pre-contract copy | Rollback below N without that copy |
| D7 | The backfill runs at every boot after `migrate()`, with a compare-and-set per cell. No staged migrator and no lock. A failure is logged, and boot continues. | two-way | Code only. S6 deletes it. | — |
| D8 | Stale-day triggers in the expand migration | two-way | S6 drops them, or an earlier custom migration can | — |
| D9 | The read fallback for null days, through the backfill's own resolver | two-way | Code only | — |
| D10 | Every consumer except the payloads and backups stays on the instant columns through N | two-way | Code only. S6 moves them. | — |
| D11 | N's forms keep sending noon instants with `timeZone`. They send plain days from N+1 (S7). | two-way | Code only | — |
| D12 | The Sheets developer-metadata marker, shipped a release ahead (AC10, as the ticket specifies) | two-way | Stop writing it, and readers fall back to the `Metadata` tab, as today | — |
| D13 | Storable range = D1's whole format. The API input bounds (1900–2100 for a plain day) are kept separate (AC9). | two-way | Code only. The input bounds can move without touching stored data. | — |
| D14 | No DB CHECK on the format. Validity is enforced by the API, restore, the backfill and `toPhysicalRow`. | two-way | A later rebuild can add one | — |
| D15 | Two pending partial indexes, plus `it_policy_end_date_day_idx` (AC14) | two-way | `DROP INDEX` | — |
| D16 | Template hooks run the backfill, with `PLAIN_DATE_BACKFILL_VERSION` in both cache keys (C2) | two-way | Test-only | — |

No one-way decision beyond D1 and D3 to D6 remains. D2 (expand and contract with dual write) is now covered by C1, D7 and D8, and it stays two-way until S6. N's instant column alone still reproduces dev's behaviour, so dropping the day columns before S6 loses nothing dev had. The wide-scope decisions (the old request gate, storable-range format, Sheets refusal rule and UI-edit rewrite, formerly D11, D17, D18 and D20) are gone, and D7 to D16 here are new numbers.
