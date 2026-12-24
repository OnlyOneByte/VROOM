# HLD: Date-only fields stored as plain dates (`YYYY-MM-DD`)

Status: approved (vr-13c). The owner approved the direction on 2026-12-23, and on 2026-12-24 approved this HLD and decisions D1 and D3 to D6. Risk: high, because the backup format and the migration are one-way. It's built slice by slice, starting with S1.

Approval conditions. Every slice must keep them:
- **C1.** The backfill is non-destructive and spans one release. Release N only adds `*_day` columns and fills them, and the instant columns stay until the contract (S7), at least one release later (sections 5a and 8).
- **C2.** The backfill runs in `migratedImage()` and `migratedPglite()`, and `PLAIN_DATE_BACKFILL_VERSION` is part of both cache keys (section 9).
- **C3.** Old backups (below 5.0.0) keep restoring, converted at import (section 6).
- **C4.** The release notes for release N state that 5.0.0 backups need that version or newer to restore (sections 6 and 8).

## 1. Problem

Date-only values (a policy term's start and end, a claim day, a purchase day) are saved as an instant. The frontend sends the picked day at **noon local time** (`dateOnlyToISO`, `frontend/src/lib/utils/formatters.ts:196`). The backend stores it as epoch seconds. The calendar day is then recovered by reading that instant in some zone. That zone is not always the saver's:

- A shared viewer in another zone reads a different day. Pacific/Auckland noon on 1 Jan is 31 Dec 23:00 UTC.
- So a month count differs between viewers. `termBillingMonths` takes a zone (`backend/src/utils/calculations.ts:158`), and the frontend has its own copy (`frontend/src/lib/utils/insurance.ts:57`).
- A client that posts a bare `YYYY-MM-DD` gets **UTC midnight**: `dateInput` uses `z.coerce.date` (`backend/src/utils/validation.ts:70-77`). That is a second, inconsistent convention that is already in the data.

Goal: a date-only field is the calendar day itself, `YYYY-MM-DD`, on both engines, in the API, in backups and in the frontend. Nobody's zone is involved in storing or comparing it. A zone is needed only to work out "today" for the viewer.

Non-goals:
- Instants stay instants: `*_at`, `created_at`, sync times, trip `started_at`/`ended_at`, check-ins.
- Reminder schedules stay instants (section 2).
- No change to which records a route returns.
- `expenses.date` moves in a second wave with its own LLD (section 10, S8).

## 2. Inventory (AC1)

How each field is stored today:
- **SQLite:** `integer(..., { mode: 'timestamp' })`, epoch seconds (`backend/src/db/sqlite/schema.ts`).
- **Postgres:** the `pgTwin` mapping `SQLiteTimestamp` → `epochSeconds`, which is a `bigint` of epoch seconds (`backend/src/db/pg/schema.ts:26-30,73-77`). For example, `drizzle-pg/0000_baseline.sql:110-111`.

"Writer" means what produces the instant.

### 2a. Date-only: in scope, wave A

| Table.column | SQLite / PG today | Null | Writers today | Indexes |
|---|---|---|---|---|
| `insurance_terms.start_date` | int ts / bigint | NOT NULL | Term and policy forms, local noon (`InsuranceTermForm.svelte:317`, `InsurancePolicyForm.svelte:316`). Sheets and backup restore. | `it_policy_end_date_idx` is on `end_date` only |
| `insurance_terms.end_date` | int ts / bigint | NOT NULL | Same forms, local noon | `it_policy_end_date_idx (policy_id, end_date)` |
| `insurance_terms.cancelled_on` | int ts / bigint | null | Restore and Sheets only (no route writes it yet) | none |
| `insurance_terms.first_due_date` | int ts / bigint | null | Server copy of `start_date` (`structured-sync.ts:88`, `sync/insurance-upgrade.ts:128`, PG `0032` backfill) | none |
| `insurance_term_vehicles.added_on` | int ts / bigint | null | Restore and Sheets only | none |
| `insurance_term_vehicles.removed_on` | int ts / bigint | null | Restore and Sheets only. Read as a day by `stillOnTerm` (`frontend/src/lib/utils/insurance-coverage.ts:4`) | none |
| `insurance_claims.claim_date` | int ts / bigint | NOT NULL | `ClaimsSection.svelte:181`, local noon | none (ordered by it, `claims-repository.ts:54`) |
| `vehicle_financing.start_date` | int ts / bigint | NOT NULL | `vehicle-form-model.ts:264`, local noon | none |
| `vehicle_financing.first_payment_date` | int ts / bigint | null | `vehicle-form-model.ts:274`, local noon | none |
| `vehicles.purchase_date` | int ts / bigint | null | `vehicle-form-model.ts:250`, local noon | none |
| `vehicles.sold_at` | int ts / bigint | null | `ArchiveVehicleDialog.svelte:72`: `dateOnlyToISO(soldOn)`. Date-only despite the name | none |
| `trips.trip_date` | int ts / bigint | NOT NULL | `TripForm.svelte:169` and `active-trip.svelte.ts:718`, local noon | `trips_vehicle_date_idx`, `trips_user_date_idx` |
| `odometer_entries.recorded_at` | int ts / bigint | NOT NULL | Odometer pages, local noon (`odometer/new/+page.svelte:131`). Trip service copies `trip_date` (`trips/service.ts:190,282`) | `odometer_vehicle_date_idx`, `odometer_user_date_idx` |

### 2b. Date-only: wave B (own LLD, slice S8)

| Table.column | Today | Why it's separate |
|---|---|---|
| `expenses.date` | int ts / bigint, NOT NULL | It is in 5 indexes (`schema.ts:404-408`) and 12 non-test modules use it for ranges and analytics. Writers: the expense form at local noon (`expense-payload.ts:24`), CSV import at UTC midnight (`import-csv.ts:190`), and materialisers. Insurance (`insurance/hooks.ts:74`) and financing copy plain days. Reminders (`reminders/expense-booking.ts:71`) copy the zoned `due_date`. It is the biggest table, and analytics parity needs its own budget and parity work. Until S8, a wave-A plain day that becomes an expense date is converted at the boundary to noon in the owner's zone, which is what the frontend sends today. |

### 2c. Stay instants (out of scope, with reasons)

| Table.column | Reason |
|---|---|
| `reminders.start_date`, `end_date`, `next_due_date`; `reminder_notifications.due_date` | A reminder's schedule has a time of day and fires a push. Its zone is stored beside it (`reminders.time_zone`, `docs/architecture.md:267-272`). The values are zoned instants, and the dates are already planned in that zone (`reminders/validation.ts:35-60`). `rn_reminder_user_due_idx` relies on the instant. |
| `vehicle_financing.end_date` | Stamped `now` by the server when financing closes (`financing/hooks.ts:16`). It's an event time. |
| `vehicles.archived_at`, `users.*_at`, `sync_state.*`, `trips.started_at`/`ended_at`, `trip_drafts.started_at`, `trip_checkins.recorded_at`, `photo_refs.synced_at`, every `created_at`/`updated_at`/`expires_at`/`*_at` | Real instants. |

Seeded and test rows (`db/seed.ts` uses `daysAgo`) carry arbitrary times of day. The mapping in section 5 handles them.

## 3. Storage (AC2)

- **Column type.** `text('<name>')` holding `YYYY-MM-DD` on SQLite. On Postgres it's `text` through the existing `pgTwin` `SQLiteText` branch, so there's no new PG type mapping and `pg-schema-parity` keeps working.
  - Plain dates in this form compare and sort correctly as text, so `it_policy_end_date_idx`, the trips indexes and the odometer indexes keep serving the same predicates.
  - PG `date` was considered and rejected: it needs a new `pgTwin` branch and a driver round-trip type, and it would make the engines diverge.
- **Validity.** It's enforced at every write edge, not by a DB CHECK. `pgTwin` doesn't emit checks, and a SQLite CHECK needs a table rebuild. The edges are:
  - the API (`plainDateInput`, section 4);
  - restore (`coerceRow`, section 6);
  - the backfill (section 5).

  A shared `isPlainDate` checks the regex, a real calendar day (no 2025-02-30) and the year bounds 1900–2100 that `dateInput` uses today.
- **Shared helpers.** These live in `backend/src/utils/plain-date.ts`, with a twin in `frontend/src/lib/utils/plain-date.ts`:
  - `isPlainDate`, `comparePlainDates`, `addMonths(day, n)` (clamped to the month end), `monthsBetween(start, end)`;
  - `todayIn(zone)` (it wraps `calendarDayIn`);
  - `plainDayOf(instant, zone?)`, which is section 5's mapping;
  - `noonIn(day, zone)`, for the boundary to wave-B expenses and for dual-writing during the expand release.
- **Derived logic becomes zone-free:**
  - `termBillingMonths(start, end)` and the frontend copy take plain days, so every viewer sees the same month count. That's the reported bug.
  - In-force is `start_date <= today AND end_date >= today`, with `today = todayIn(viewer zone)` (it replaces `coveredDay` in `insurance/in-force.ts`). It's the same number of queries.
  - The calendar feed emits `DTSTART;VALUE=DATE:YYYYMMDD` directly from the day.
  - Financing `elapsedMonths` takes plain days.

## 4. API contract (AC2)

The field names don't change: `startDate`, `endDate`, `claimDate`, `purchaseDate`, `soldAt`, `tripDate`, `recordedAt`, and the rest.

| | Release N (expand: both forms accepted) | Release N+1 (contract) and later |
|---|---|---|
| Response | `"YYYY-MM-DD"` or `null` | Same |
| Request: `"YYYY-MM-DD"` | Stored as is (no UTC-midnight coercion any more) | Same |
| Request: an ISO instant (`2026-01-01T11:00:00.000Z`) or a `Date` | Accepted. It's mapped to a day with `plainDayOf(instant, zone)`, where zone = the body's `timeZone` when the route takes one (insurance `savingClientZone`, `insurance/routes.ts:65`), otherwise the account's `users.time_zone`, otherwise none. The logger records `legacy instant date input` with the route, so the deprecation is visible. | 400 `Enter the date as YYYY-MM-DD` (`VALIDATION_ERROR`, field path) |
| Insurance body `timeZone` | Still read, both to map legacy instants and as the viewer's "today" zone | Read only for "today". It no longer affects billing months |

- **Input schema.** `plainDateInput` lives in `backend/src/utils/validation.ts`. It replaces `dateInput` for the wave-A fields, and `dateInput` stays for instants and expenses. In N it's a union of a plain string and a legacy instant, transformed to `string`. In N+1 the legacy branch is deleted.
- **Why one release is enough.** N covers queued offline writes and cached bundles that still send instants. A queue that stays offline across both releases is rewritten on the device (section 7), so N+1's 400 never drops a queued write.
- **Response change at N.** Changing the response format at N is a released-contract change (one-way, decision D4). The only first-party consumer is the frontend, and it ships in the same release with a reader that accepts both forms (S5). The Google Sheets mirror is covered under backups.

## 5. Migration and backfill (AC3)

### 5a. Two steps

**Step 1, expand** (release N; SQLite `drizzle/0066_plain_dates_expand.sql`, PG `drizzle-pg/0038_plain_dates_expand.sql`, or the next free numbers):
- `ALTER TABLE ... ADD COLUMN <col>_day text` for every wave-A column. The columns are nullable and have no default, so this is a plain ALTER on both engines with no rebuild.
- `schema.ts` gains them as `startDay: text('start_day')` and so on, and drizzle-kit generates the DDL and the snapshots.
- A hand-written statement adds a **stale-day trigger** per table. It's in the same migration file, with a journal entry above the previous one.
  - SQLite: `AFTER UPDATE OF <col> ... WHEN NEW.<col> IS NOT OLD.<col> AND NEW.<col>_day IS OLD.<col>_day BEGIN UPDATE <t> SET <col>_day = NULL WHERE rowid = NEW.rowid; END`.
  - PG: a `BEFORE UPDATE OF <col>` row trigger that sets `NEW.<col>_day := NULL` under the same condition, with one plpgsql function per table.
  - Purpose: if the build is rolled back to N-1 and N-1 edits a date, the derived day goes stale, and the trigger nulls it so the next N boot backfills it again (section 8).
  - Release N always writes the instant and the day together, and writes the instant only when the day changes, so its own writes never fire the trigger.

**Release N runtime.**
- It reads `*_day` and writes both. The instant it writes is `noonIn(day, ownerZone)`, which is what N-1 itself would store, so N-1 still shows the right day after a rollback.
- The repository maps `startDay` to the API's `startDate`, so routes and payloads see one field.

**Step 2, contract** (release N+1 or later, in a different release cycle from step 1, so the release squash never folds the two into one milestone).

SQLite: first a guard statement, then:
- For nullable columns: `DROP INDEX` where one exists, `ALTER TABLE DROP COLUMN <col>`, `ALTER TABLE RENAME COLUMN <col>_day TO <col>`, then recreate the index.
- For NOT NULL columns, a table rebuild (SQLite can't add NOT NULL in place):
  - `insurance_claims`, `trips` and `odometer_entries` have no FK children, so the generated `__new_` rebuild is safe.
  - **`insurance_terms` is a parent** of `insurance_term_vehicles`, `insurance_coverages` and `insurance_term_discounts` (cascade) and of `insurance_claims.term_id` (set null).
  - `DROP TABLE` runs those actions while foreign keys are on, and `PRAGMA foreign_keys` is a no-op inside the migrator's transaction (`schema.ts:777`). So the rebuild goes child-first: copy the four children into `__keep_*` tables, delete them, rebuild the parent, reinsert the children, then drop the `__keep_*` tables.
  - The migration test asserts that every child row and its `term_id` survive.
- Drop the stale-day triggers.

PG: the guard, then `DROP TRIGGER`/`FUNCTION`, `DROP COLUMN <col>`, `RENAME COLUMN <col>_day TO <col>`, `SET NOT NULL` where the field had it, and recreate the indexes on the renamed columns.

The guard (both engines) fails the migration if any row still has `<col> IS NOT NULL AND <col>_day IS NULL`:
- On SQLite, by inserting the count into a temp table with `CHECK (n = 0)`.
- On PG, with `DO $$ ... RAISE EXCEPTION $$`.

Drizzle runs all pending migrations in one transaction (drizzle-orm 0.45.4 `sqlite-core/dialect.js:657-675`, and the same on PG), so a failed guard rolls everything back and leaves the database as it was.

In `schema.ts`, the contract removes the integer columns and gives the text columns back their original names. drizzle-kit can't generate a type change plus rename without prompts, so the SQL is hand-written (DatabaseMigrations.md, "A data backfill that changes a column's declared type must also change `schema.ts` and ship a snapshot"), and the generated snapshot is committed.

### 5b. Where the backfill runs: a boot step in `backend/src/db`

New module: `backend/src/db/plain-date-backfill.ts`.

**Staged migrate.** It replaces the single `migrate()` call on each engine. For SQLite, that's `STARTUP.sqlite.start` in `boot.ts:82`. For PG, it's `bunSqlStart().migrate` in `connection.ts:107`, so the `PostgresStart` interface doesn't change:
- `readMigrationFiles(config)` splits at a barrier: migrations whose journal `when` is ≥ `PLAIN_DATE_CONTRACT_WHEN`. That's the contract's `when`, and it survives the squash, because a milestone keeps the cycle's highest `when` and the expand milestone is older.
- `db.dialect.migrate(prefix, db.session, cfg)` → `backfillPlainDates(asyncDb)` → `migrate(rest)`. Until the contract slice exists, the barrier is `Infinity`, so it's migrate all, then backfill.
- This is the only new primitive in `db/`. It's about 40 lines and uses drizzle's public `readMigrationFiles` plus the dialect's `migrate(list, session, config)`, which `migrate()` calls itself.
- A database jumping from before N straight to N+1 or later still gets expand → backfill → contract, in that order.

**The backfill:**
- It uses raw SQL with frozen table and column names, not the `schema.ts` objects, so it keeps working after the contract removes the integer columns from the schema.
- Pending rows are `<col> IS NOT NULL AND <col>_day IS NULL`, read per table in id-ordered chunks of 500, with each chunk written in one transaction.
- Each row's owner is resolved by join: terms → policy → `user_id`, term vehicles → term → policy, claims → policy, financing → vehicle, vehicles, trips and odometer → `user_id`.
- After the contract, the backfill finds no `*_day` columns. It checks `PRAGMA table_info` or `information_schema` first and returns.

### 5c. Time-zone mapping: `plainDayOf(instant, zone?)`

1. **Zone resolution.** The writer's `users.time_zone`, when the row records a writer (`created_by` on trips and odometer). Otherwise the owner's `users.time_zone`. Otherwise the owner's most recently updated non-null `reminders.time_zone`. Otherwise none. Only zones that pass `storedTimeZone` (`utils/time-zone.ts:10`) count.
2. **Exactly 00:00:00 UTC → the UTC date.** That's a bare `YYYY-MM-DD` that `dateInput` or CSV import coerced. A real local noon at UTC+12 is the same date, and UTC−12 is uninhabited.
3. **A zone is known → the calendar day in that zone** (`calendarDayIn`). This is exact for any time of day the writer's zone produced (noon, midnight, seeded times) and has no DST edge cases.
4. **No zone.** Noon-anchored writes put the UTC hour at `12 − offset`.
   - Hours 01–21 map to the UTC date for every inhabited offset.
   - Hours 22–23 are ambiguous: −10/−11 (Hawaii, American Samoa) means the UTC date, and +13/+14 (NZ summer, Tonga, Samoa, Kiribati) means the next day.
   - These rows take the **UTC date** and are counted and logged as `ambiguous` with table and id (a warn line at boot), so the choice is never silent.

Examples, all saved through `dateOnlyToISO`:

| Saved day | Saver zone | Stored instant | Zone known | Result |
|---|---|---|---|---|
| 2026-01-01 | Pacific/Auckland (+13) | 2025-12-31T23:00Z | Auckland | 2026-01-01 |
| 2026-01-01 | Pacific/Honolulu (−10) | 2026-01-01T22:00Z | Honolulu | 2026-01-01 |
| 2026-01-01 | Pacific/Kiritimati (+14) | 2025-12-31T22:00Z | none | 2025-12-31 (ambiguous, logged) |
| 2026-01-01 | bare string via API | 2026-01-01T00:00Z | Los_Angeles | 2026-01-01 (rule 2) |
| 2026-07-01 | America/Los_Angeles (−7) | 2026-07-01T19:00Z | none | 2026-07-01 |

Slice S0 shrinks rule 4's set before the backfill runs. Every authenticated write that already carries a client `timeZone` records it with the existing `rememberTimeZone`, one release before N.

### 5d. Idempotency

The backfill is row-based. It only fills `*_day IS NULL` rows from the instant, and the result depends only on the instant and the resolved zone. A second run finds nothing. A crash part way leaves the committed chunks, and the next boot resumes. Two PG replicas booting at once write the same values. No marker table is needed, so the backup-coverage exclusion list doesn't change.

### 5e. Failure handling

- An error in a chunk rolls back that chunk. `runMigrations` logs `Plain-date backfill failed` with the table, the error and the rows left, and rethrows. The server doesn't start, the same as a failed migration today (`boot.ts:105-120`). The fix is to restart after fixing the cause, since the backfill resumes.
- An invalid stored zone is treated as unknown (rule 4).
- An instant outside 1900–2100 is still mapped, and an `out_of_range` count is logged. Nothing is dropped.
- At the end, a summary info line gives the per-table counts: `filled`, `ambiguous`, `out_of_range`.
- The contract guard (5a) is the backstop. It refuses to drop an instant column whose day is missing.

## 6. Backups (AC4)

- **Version bump.** `CONFIG.backup.currentVersion` goes from `4.0.0` to **`5.0.0`** in release N (`config.ts:528`). It's a major, because old data needs an upgrade step (BackupRestore.md, "Changing the format" step 1).
- **Format.** In 5.0.0, wave-A columns carry `YYYY-MM-DD` under their usual names, in ZIP CSV and Sheets alike.
  - During N, the exporter writes the `*_day` value into the `<col>` cell and leaves the `*_day` columns out of the file.
  - The importer fills both physical columns, and `noonIn(day, ownerZone)` gives the instant.
  - So the file format is the same before and after the contract.
- **Restoring an old backup** (any version below 5.0.0, ZIP or Sheets):
  - A new step, `{ to: '5.0.0', upgrade: instantsToPlainDates }`, is added to `BACKUP_UPGRADE_STEPS` (`backup.ts:163`). It runs on raw rows before `coerceRow`.
  - It converts each wave-A cell with `plainDayOf`. The zone chain is: the backup's own `reminders.timeZone` for that owner, then the restoring account's `users.time_zone`, then none.
  - The step signature (`backup.ts:117-120`) becomes `upgrade(tables, { currency, timeZone })`. Both call sites (`backup.ts:1034`, `restore.ts:497`) pass the account's zone next to its currency.
  - The step is tolerant: a cell already matching `YYYY-MM-DD` is kept. That covers a Sheets mirror whose `Metadata` tab was deleted, which is read as 2.0.0.
  - Rows that rule 4 maps are counted in the restore result's warnings.
- **`coerceRow`** (`backup.ts:234`). Wave-A columns are `SQLiteText`, so they're no longer turned into `Date`.
  - A new `PLAIN_DATE_COLUMNS` check validates them with `isPlainDate`.
  - An invalid NOT NULL value fails validation with the existing `rows` reason (`BACKUP_CHECK_REASONS`), so nothing is silently nulled.
- **A new backup on an older server.** `backupVersionError` (`backup.ts:212-222`) on a 4.x build refuses 5.0.0 with its existing "made by a newer version of VROOM … Update VROOM" message, for ZIP and Sheets alike. Sheets writes `CONFIG.backup.currentVersion` into `Metadata` (`google-sheets-service.ts:593`).
  - Nothing is half-restored, and the file stays valid for the newer server.
  - We don't write a 4.x-compatible copy. It would need an instant in a zone, which is the bug being fixed.
- **Release notes (C4).** Release N's notes say that backups made by N use format 5.0.0 and restore only on N or newer, and that older backups keep restoring on N. S4 adds that line to the release PR's notes draft, and the release PR checks it's there.
- **Fixtures and tests.** A frozen `fixtures/backup-5.0.0-plain-dates/`, with hash pin and restore test (`backup-format-fixture.test.ts` pattern).
  - Upgrade tests: the frozen `backup-4.0.0-insurance` fixture restored with account zones Pacific/Auckland, Pacific/Honolulu and none, asserting exact days. Plus a 5.0.0 file refused under a `currentVersion` of 4.0.0.
  - `BackupRestore.md` gets a `5.0.0` step entry.

## 7. Frontend date handling

- **Types.** `frontend/src/lib/types/{insurance,vehicle,financing,trip,odometer}.ts` type the wave-A fields as `PlainDate` (a `string` alias documented by the name, not a brand).
- **Writers send the picker's value as is.** That means dropping `dateOnlyToISO` at:
  - `InsuranceTermForm.svelte:317-318` and `InsurancePolicyForm.svelte:316-317`;
  - `insurance.ts:107` (`changedTermDate`) and `ClaimsSection.svelte:181`;
  - `vehicle-form-model.ts:250,264,274` and `ArchiveVehicleDialog.svelte:72`;
  - `TripForm.svelte:169` and `active-trip.svelte.ts:718`;
  - both odometer pages.

  `dateOnlyToISO` stays for `expenses.date` until S8.
- **Readers stop parsing these fields with `new Date(...)`:**
  - `stillOnTerm` becomes a plain string comparison against `todayIn(device zone)`.
  - `termBillingMonths` and `effectiveTermCost` use `monthsBetween`.
  - `financing-calculations.ts:669` uses `addMonths` on the plain day.
  - Display goes through `formatDate`, which already shows `YYYY-MM-DD` at local noon (`formatters.ts:186-193`).
  - `toDateInputValue` already passes plain strings through.
  - Comparisons in the form validators (`new Date(startDate) >= new Date(endDate)`) become `comparePlainDates`.
- **Tolerant reader first (S5).** Before the backend switches its output, the readers accept both forms. A value with a `T` is read through `toDateInputValue` in the device zone. Then `dev` is never broken between merges.
- **Offline queue.** `utils/sync/pending-rows.ts` and the outboxes (`odometer-outbox.ts`, `outbox-ops.ts`) get a one-time versioned pass on load. Queued wave-A fields holding an ISO instant are rewritten to `toDateInputValue(value)` in the device zone, which is the zone that wrote them. So a queue that stays offline past N+1 replays without a 400, and offline writes never drop.
- **Guards.**
  - `no-utc-date-input.test.ts` `RAW_DATE_ONLY_PERSISTED` currently forbids sending raw form dates. It's narrowed to the keys that are still instants (`date` for expenses, reminder dates).
  - A new rule forbids `new Date(<wave-A field>)`.
  - The zone-pinned tests (`insurance-saved-term-views-plus13.test.ts`, `insurance-dates-pinned-zones.test.ts`) gain cases for Pacific/Kiritimati (+14), Pacific/Honolulu (−10) and a shared viewer in a zone other than the saver's that sees the same month count.

## 8. Rollout and rollback (AC5)

Releases and their order: S0 and S5 (release N−1) → S1–S4 and S6 (release N) → S7 (release N+1 or later, at least one release after N).

| Point | Roll back how | Data effect |
|---|---|---|
| After S0 or S1 only | Reinstall the previous build | None. S1 adds nullable columns and triggers that older builds ignore. |
| Release N → N−1 | Reinstall N−1. The instant columns are still dual-written with N−1's convention, so N−1 reads correct days. | No loss. N−1 edits fire the stale-day trigger, inserts leave `*_day` null, and the next N boot backfills them again. N's **backups (5.0.0) won't restore on N−1**: it refuses them loudly. Use an N−1 backup (retention keeps up to 50) or the database itself. |
| Release N+1 → N | Not by reinstalling alone: N needs the instant columns that N+1 dropped. Restore the database copy taken before the upgrade (SQLite file or PG dump), or install N on a fresh database and restore a 5.0.0 backup, which N reads. | Writes made since the upgrade are lost unless they're in a 5.0.0 backup. Covered by release notes and an upgrade banner. |
| A backfill result an owner disputes (an ambiguous row) | During N: fix the day in the UI. The original instant is still stored, and the boot log lists the ids. After N+1: only an older backup still has the instant. | — |

The one-way parts:
1. The **contract migration (S7)**: it drops the instant columns, so the original instants are gone (D6).
2. The **5.0.0 backup format**: older builds can't restore it (D5).
3. The **API response format** change to `YYYY-MM-DD` (D4).
4. The **backfill's ambiguous-row choice** becomes permanent at the contract (D3).

Everything before S7 is reversible by reinstalling a build.

## 9. Test-DB templates (AC6, vr-fb9)

- `migratedImage()` (`backend/src/db/__tests__/migration-helpers.ts:157-176`) and `migratedPglite()` (`backend/src/db/__tests__/start-pglite.ts:78`) build their template through the same staged path as boot: the SQL prefix up to the barrier, then `backfillPlainDates` on the template's async handle (SQLite: `openAsyncDatabase(source)`; PGlite: `drizzle(engine)`, splitting the `PgDialect().migrate` list it already passes at `start-pglite.ts:82`), then the rest.
- Each cache key gets `PLAIN_DATE_BACKFILL_VERSION`, a constant exported by `plain-date-backfill.ts` and bumped whenever the mapping changes:
  - the SQLite key at `migration-helpers.ts:159`;
  - `snapshotKey` at `start-pglite.ts:66`.
- On an empty template the backfill fills nothing. It runs so the template is exactly what production boot produces, and so a contract migration in the journal is applied behind the barrier the way it is in production.
- vr-fb9 confirmed that there's no separate regeneration step, and that both templates rebuild in process when a new journal entry lands.
- Per-migration tests (`applyMigrationsUpTo`) call the exported `backfillPlainDates` between the expand and contract steps:
  - `migration-0066.test.ts` seeds multi-zone rows, applies expand, backfills, and asserts the days.
  - The contract test asserts that the guard rejects a pending row, and that the child rows of a rebuilt `insurance_terms` survive.
  - Both run on SQLite and PGlite.

## 10. Slices (AC7)

| # | Slice | Size | Area / paths | Depends on |
|---|---|---|---|---|
| S0 | Record the client time zone on every write that already sends `timeZone` (insurance, financing, trips), using `rememberTimeZone`. Ships one release before N. | S | backend/api | — |
| S1 | Expand migrations (SQLite and PG), the stale-day triggers, `plain-date-backfill.ts` with `plainDayOf`, the staged migrate in `boot.ts`, the template hooks plus key version (section 9), and the migration tests on both engines | M | backend/data: `src/db/**`, `drizzle*/**` | S0 shipped (soft) |
| S2 | `utils/plain-date.ts` and `plainDateInput` (both forms). Insurance terms, term vehicles and claims read the day and dual-write. Payloads emit plain dates. In-force, billing months, calendar feed, community, currency rescale and Sheets columns switch over. Parity tests on both engines. | L | backend/insurance, analytics, calendar | S1, S5 |
| S3 | The same switch for vehicles (`purchase_date`, `sold_at`), financing (`start_date`, `first_payment_date`), trips and odometer | M | backend/vehicles, financing, trips, odometer | S2 |
| S4 | Backup 5.0.0: version bump, the `instantsToPlainDates` step with zone context, `coerceRow` plain-date columns, the exporter mapping during N, the Sheets path, the frozen fixture, `BackupRestore.md`, the release-notes line (C4) | M | backend/sync | S2, S3 (same release) |
| S5 | Frontend tolerant reader: the `plain-date.ts` twin, `PlainDate` types, readers that accept both forms. No change to what's sent yet. Ships in release N−1. | M | frontend | — (first) |
| S6 | Frontend writers send plain days, the offline queue rewrite, the guard updates, zone-pinned tests | M | frontend | S2, S3, S5 |
| S7 | Contract (release N+1 or later): guard, drops and renames, the child-first `insurance_terms` rebuild, dropped triggers, schema rename, barrier `when`, rejecting legacy instants (`plainDateInput` keeps only the plain branch), docs (`DatabaseMigrations.md` staged migrate) | M | backend/data plus validation | N released |
| S8 | `expenses.date`, wave B: its own LLD (analytics parity, budgets, materialisers, CSV import, 6.0.0 backup step) | L (LLD first) | backend and frontend | S7 |

S0 and S5 ship in release N−1. S1–S4 and S6 must all land in one release cycle, and the release PR checks that S4 is in whenever S2 is.

## 11. Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 (approved) | Store wave-A date-only fields as `text` `YYYY-MM-DD` on both engines (not PG `date`) | one-way once S7 ships | A new migration pair to another type, plus another backup bump | PG-native date arithmetic in SQL (`date - date`). Plain-date strings still compare correctly. |
| D2 | Two steps (expand with dual-write, then contract a release later), with stale-day triggers during expand | two-way until S7 | Before S7, drop the columns and triggers in a new migration | — |
| D3 (approved) | Backfill zone chain: writer → owner → owner's reminder zone → UTC-hour rule, with ambiguous 22–23 UTC rows taking the UTC date and being logged | one-way at S7 (instants dropped) | Before S7, re-run with a new `PLAIN_DATE_BACKFILL_VERSION`. After it, only old backups hold the instant. | Re-deriving disputed days from the original instant after the contract |
| D4 (approved) | The API emits `YYYY-MM-DD` under the same field names from release N, and accepts instants only in N | one-way (released API format) | Another contract change for clients | Clients that parse these fields as instants |
| D5 (approved) | Backup format 5.0.0 (major). 4.x builds refuse these files. Old backups convert at import. | one-way (backup format) | A 6.0.0 step to undo, and 5.0.0 files keep existing | Restoring new backups on 4.x builds |
| D6 (approved) | The contract drops the instant columns (and rebuilds `insurance_terms` child-first on SQLite) | one-way (destructive migration) | Restore from a pre-upgrade database copy | Rollback below N without a database copy |
| D7 | A staged-migrate barrier in `src/db/boot.ts`, keyed by the contract's journal `when`, with the TS backfill between the stages | two-way | Remove the wrapper once no supported upgrade path crosses N | — |
| D8 | Reminders and `vehicle_financing.end_date` stay instants. `expenses.date` waits for wave B. | two-way | A later LLD can add them | — |
| D9 | No DB CHECK on the format. It's validated at the API, restore and backfill. | two-way | A later rebuild can add a CHECK | — |
| D10 | Template DBs run the backfill inside the staged build, and the backfill version is in both cache keys (vr-fb9) | two-way | Test-only | — |

## 12. Risks and open questions

- **Rule 4 is a guess.** A user with no zone saved in Honolulu or Kiritimati gets the UTC date. Mitigations: S0 shrinks this set, the rows are logged, and they stay fixable through release N. Open: should N show the owner a "check these dates" notice listing their ambiguous rows? That's UI and isn't in these slices, so it would be a follow-up.
- **A skipped release.** Pre-N → N+1 relies on the staged migrate. The contract guard turns a bug there into a refused boot, not a loss.
- **The SQLite child-first rebuild** of `insurance_terms` is the riskiest SQL. It's covered by a row-for-row test of every child table on a seeded database.
- **Cached PWA bundles.** With S5 in release N−1, every bundle that can meet an N server already has the tolerant reader.
- **Shared editors.** Insurance tables record no writer, so a term an editor saved in a far-off zone is read in the owner's zone. Up to one day can shift, but only where the two zones put noon on different UTC dates (for example Honolulu and Auckland). Open: should the backfill take a sharer's zone when the policy has exactly one editor? It isn't proposed here.
- **Query budgets.** In-force and range predicates keep their shape (text instead of integer bounds), so the counts shouldn't change. S2 and S3 re-measure them.
