# HLD: Insurance term dates stored as plain dates (`YYYY-MM-DD`), wave A

Status: **narrowed to wave A, for review** (vr-13c).
- On 2026-12-23 the owner approved storing date-only fields as plain dates.
- On 2026-12-24 the owner approved D1 and D3 to D6.
- On 2026-12-29 the owner narrowed the work to wave A.

This HLD applies D1 and D3 to D6 to the six wave-A columns. Every other decision here is two-way (section 11), so nothing new needs owner approval.

Approval conditions, which every slice keeps:
- **C1.** Release N is expand only. It adds columns, indexes and triggers, and fills them. It drops and rewrites nothing. The contract comes at least one release later (section 5b).
- **C2.** `migratedImage()` and `migratedPglite()` run the backfill, and `PLAIN_DATE_BACKFILL_VERSION` is part of both cache keys (section 6i).
- **C3.** Backups older than 5.0.0 keep restoring, converted at import (section 6e).
- **C4.** The release notes for N say two things. 5.0.0 backups restore only on N or newer. Take a verified database snapshot before upgrading (section 6h).

## 1. Problem

The forms send a picked day as local noon (`dateOnlyToISO`, `frontend/src/lib/utils/formatters.ts:196-199`), and the backend stores it as epoch seconds. The day is later read back in some zone, which isn't always the saver's.

For example, Pacific/Auckland noon on 1 January is 31 December 23:00 UTC. A shared viewer in Los Angeles sees 31 December and a different month count. `termBillingMonths` takes a zone on the backend (`backend/src/utils/calculations.ts:158`), but the frontend's copy (`frontend/src/lib/utils/insurance.ts:57`) uses the device zone.

Goal: each wave-A column holds the calendar day itself, as `YYYY-MM-DD`, on both engines, in the API and in backups.

## 2. Scope (AC1)

Wave A covers exactly these six columns, on SQLite (`backend/src/db/sqlite/schema.ts`) and on Postgres (`pgTwin`, `backend/src/db/pg/schema.ts:160-161`). All six are epoch-second instants today: an `integer` timestamp on SQLite, an epoch-seconds `bigint` on Postgres.

| Column | Null | Row key | Written today by |
|---|---|---|---|
| `insurance_terms.start_date` | NOT NULL | `id` | Both API paths (section 5a), restore (`restore.ts:869-870`) and seed (`seed.ts:302`) |
| `insurance_terms.end_date` | NOT NULL | `id` | The same. Indexed by `it_policy_end_date_idx (policy_id, end_date)` (`sqlite/schema.ts:263`). |
| `insurance_terms.cancelled_on` | null | `id` | Restore and Sheets restore. The API never sets it. |
| `insurance_terms.first_due_date` | null | `id` | A server copy of `start_date` (`structured-sync.ts:91,247`, `insurance-upgrade.ts:128`) |
| `insurance_term_vehicles.added_on` | null | `(term_id, vehicle_id)`, a compound PK with no `id` (`sqlite/schema.ts:267-286`) | Restore and Sheets restore. The API writes `null` on insert and on reset (`write-statement.ts:319-330`, `repository.ts:101-114`). |
| `insurance_term_vehicles.removed_on` | null | `(term_id, vehicle_id)` | The same |

**Later waves, not designed here:** `expenses.date`, `odometer_entries.recorded_at`, `trips.trip_date`, `insurance_claims.claim_date`, `vehicle_financing.start_date`/`first_payment_date`, `vehicles.purchase_date`/`sold_at`, and the reminder dates.

## 3. Storage and the API (D1, D4)

- **Type (D1).** Each column gets a `text` column holding `YYYY-MM-DD` on both engines. Postgres gets it through the existing `pgTwin` `SQLiteText` branch.
  - A day is valid when it matches `^\d{4}-\d{2}-\d{2}$` and names a real proleptic-Gregorian day from 0001-01-01 to 9999-12-31 (section 6f).
  - `isPlainDate`, `plainDayOf` (section 6b) and `legacyInstantFor` (section 6f) live in the new `backend/src/utils/plain-date.ts`.
- **Response (D4).** From S6, the insurance payloads (`backend/src/api/insurance/payload.ts`) send each wave-A field as `"YYYY-MM-DD"` or `null`, under the same field name.
- **Request (D4).** In N, `plainDateInput` replaces `dateInput` on the term fields (`backend/src/api/insurance/validation.ts:24-25,55-56`). It's a union of two forms:
  - a plain `YYYY-MM-DD`;
  - a legacy ISO instant, converted as section 6d describes.

  Release N+1 removes the instant branch, in S8.

### 3a. Validation compares effective days

From S3, every write check that compares term dates compares **effective days**:
- the resolved day of each field the request supplies;
- the stored day of each field it doesn't supply;
- for a pending stored cell (instant set, day null), `plainDayOf(instant, resolver)` (section 6b).

No validation in N compares instants. The checks this covers:

| Check | Where it runs today, on instants | In N |
|---|---|---|
| End after start, both supplied | the refine at `validation.ts:75-82` | Compares the resolved days |
| End after start, partial edit | `write-plan.ts:298-301` (one-statement path) and `repository.ts:575-579` (transactional path) | Compares the effective days |
| Maximum term length | `termBillingMonths(…, timeZone)` in `repository.ts:187` and in `write-plan.ts` `fits` | `termBillingMonths` on the effective days, with no zone |
| Overlap with another term of the same car | SQL on instants at `repository.ts:200-213`. In memory in `fits` on the one-statement path. | Effective days, half-open as today (`start < otherEnd && end > otherStart`). On the transactional path, the same single statement loads the candidate terms' days and instants, and the comparison runs in code. The statement count doesn't change. |

Take the reviewer's case. A term starts on 2026-01-01 at Pacific/Pago_Pago noon, stored as 2026-01-01T23:00Z with day 2026-01-01. An Auckland partial edit to `endDate = 2026-01-02` resolves to day 2026-01-02, so it's accepted, even though its noon instant equals the stored start instant.

S3's writer tests cover this case on both paths.

### 3b. What still reads the instant columns in N (D10)

These consumers keep reading the instant columns, unchanged from dev:
- the in-force predicate (`in-force.ts:20-34`);
- ordering (`repository.ts:127,331`);
- pricing, and `termBillingMonths` in pricing;
- premium expense dates (`hooks.ts:67-74`, `write-model.ts:98-109`);
- the calendar feed (`calendar/feed-data.ts:62,150`);
- community stats (`community/repository.ts:256-273`, `community/aggregator.ts:190-195`);
- analytics (`analytics/financing.ts:647-648`).

Their output stays byte-identical to dev, and the contract moves them (section 5c).

## 4. Frontend date handling

- **N writes as dev does (D11).** All three term writers already send the device zone: `createPolicy`, `addTerm` and `updateTerm` (`frontend/src/lib/services/insurance-api.ts:38,52,63`). The server reads it through `knownTimeZoneOrNone` (`backend/src/api/insurance/fast-routes.ts:44-47`). The forms keep sending noon instants with `timeZone`. N derives exactly the day the device showed (section 6d) and stores the instant verbatim (section 5a). So an N bundle still works against a rolled-back N−1 server (section 6h).
- **The days become visible in S6.** Most read helpers already accept a plain day:
  - `toDateInputValue` (`formatters.ts:201-202`), `formatDate` (`formatters.ts:185-193`) and `getDaysRemaining` (`insurance.ts:19-24`);
  - `termBillingMonths` (`insurance.ts:44-47`);
  - `stillOnTerm` (`insurance-coverage.ts:4-5`), and the sorts at `insurance.ts:226,264,297`, which compare values of one form.

  The one site that misreads a plain day is `dashboard-data.ts:112`. It calls `new Date(lastTerm.endDate)`, which is UTC midnight and so the day before, west of UTC. S6 fixes it in the same PR as the response change.
- **N+1 writes plain days (S8).** The term forms send the picked day: `dateOnlyToISO` is removed from `InsuranceTermForm.svelte:317-318`, `InsurancePolicyForm.svelte:316-317` and `changedTermDate` (`insurance.ts:105-108`). The types become a `PlainDate` string alias. A guard test forbids `new Date(<wave-A field>)`.
- **Restore notice (S5).** `RestoreSkippedNotes.svelte` shows the date-conversion notice from section 6e. It's one status alert in an existing component, shipped with the conversion that causes it.

### 4a. Offline and persisted client state (AC15)

No outbox carries these dates:
- The four outboxes are expenses, readings, reminders and vehicles (`frontend/src/lib/utils/sync/outbox-queues.ts:3-8`). There's also the active-trip queue (`lib/active-trip/trip-queue-db.ts`).
- None of them holds an insurance term or term-car field. `QueuedVehicleEdit.payload` is `UpdateVehicleRequest` (`lib/types/vehicle.ts:43-61`).
- Insurance writes are never queued. `insurance-api.ts` calls `apiClient` directly, and `saveOrQueue` is used only by `VehicleForm.svelte`, `ReminderForm.svelte` and `routes/reminders/+page.svelte`.

Two persisted stores do hold these dates, and neither holds a queued write:
- **The IndexedDB read cache** (`frontend/src/lib/utils/read-cache.ts:3-31`). It caches the response bodies of `/insurance`, `/insurance/vehicles/:id/policies` and `/analytics/insurance`. A body cached before S6 holds instants, and the tolerant readers above show it as dev does. The cache isn't cleared, `DB_VERSION` isn't bumped, and the next online read refreshes it.
- **Back drafts in sessionStorage** (`back-draft.svelte.ts:9-12`). `InsurancePolicyForm.svelte:86-87,125-157` saves `startDate`/`endDate` as the date input's `YYYY-MM-DD` strings, which are already plain days. They need no upgrade.

So there's no queue to upgrade, and no queued write can be lost.

## 5. Migration (AC3)

### 5a. Expand: release N

**Schema (S2).** `schema.ts` gains these columns:
- six nullable text columns: `start_date_day`, `end_date_day`, `cancelled_on_day` and `first_due_date_day` on `insurance_terms`, and `added_on_day` and `removed_on_day` on `insurance_term_vehicles`;
- `plain_days_derived integer NOT NULL DEFAULT 0` on both tables. It's a bitmask with one bit per day cell, set when a day was derived from an instant rather than received (section 6h).

It also gains the end-day index (section 6k) and two pending partial indexes (section 6a).

**One custom migration per engine (S2).**
- `drizzle-kit generate --custom --name insurance_plain_dates_expand` appends a journal entry to `backend/drizzle/` and `backend/drizzle-pg/`.
- Its SQL is hand-written: `ADD COLUMN`, `CREATE INDEX`, and the stale-day triggers (section 6c). No generated migration is edited (DatabaseMigrations.md, "Never hand-edit a *generated* migration").
- The snapshot is hand-written to describe the new `schema.ts`. Two checks prove it: `db:generate` and `db:generate:pg` print "No schema changes", and `migration-general.test.ts` checks the snapshot chain.
- Nothing is rebuilt.
- N−1 runs on the expanded schema unchanged, because Drizzle lists columns explicitly.

**Kept internal until S6 (S2).** `ownerTermToApi` spreads the stored term row into the response (`payload.ts:38-42`, fed by `read.ts:254-261`). S2 strips the sidecar keys there through `PLAIN_DATE_SIDECARS`. `sharedTermToApi` and `carToApi` already pick fields explicitly (`payload.ts:22-30,69-90`). The same keys go into `COLUMNS_OUTSIDE_THE_FORMAT` (`backup-format.ts:111`), so ZIP and Sheets backups don't carry them. A test checks that every insurance response has the same key set as dev, on both engines.

**Backfill (S2, D7).** It's non-destructive and idempotent. It fills only `*_day IS NULL` cells whose instant is set, sets their derived bit, and never touches an instant (sections 6a to 6c). It runs at every boot, after `migrate()`:
- SQLite: `STARTUP.sqlite.start` (`backend/src/db/boot.ts:58-63`);
- Postgres: `startPostgres` (`boot.ts:25-44`), after `open(...)`.

A failed chunk rolls back and is logged at error, and boot continues. The read fallback (section 6c) serves pending rows, and the contract guard (section 5b) catches leftovers. A second run finds nothing to do.

**Preflight command (S2).** `bun run db:plain-dates` prints pending and unstorable counts per table, and lists each key. It exits non-zero when any count is non-zero. S4 adds `--rederive` to it.

**Dual write (S3).** Every writer goes through one write contract, `toPhysicalRow(table, logical, zone)` in `backend/src/db/plain-date-columns.ts`. In N it maps each field as follows:

| Input for a field | Day column | Instant column | Derived bit |
|---|---|---|---|
| A legacy instant | `calendarDayIn(instant, zone)` when there's a zone, otherwise section 6b's mapping | The received instant, verbatim, every time, so it's what dev would store for that request | cleared |
| A plain day | the day | `legacyInstantFor(day, zone)` when the day differs from the stored day, otherwise unchanged | cleared |
| `null` | `null` | `null` | cleared |
| Not supplied | unchanged | unchanged | unchanged |

The zone is the request's `timeZone`. Writers without a request use the section 6b resolver. The contract is phase-aware through a code constant: S7 switches it to write the day column only.

**Writers routed through it (S3), on both paths:**

| Path | When it runs | Writes |
|---|---|---|
| One-statement | `oneStatement: true` (Postgres) | `fast-routes.ts` → `write-plan.ts` → `write-statement.ts:277-284` (term inserts and updates), `:303-316` (term-car inserts), `:319-330` (term-car resets, which null `added_on`/`removed_on` and so their days) |
| Transactional | `oneStatement: false` (SQLite, `db/dialect/registry.ts:62`), or a fast-path decline | `routes.ts:246-259` → `repository.ts:262` (create). `routes.ts:377-386` → `:483` (add term). `routes.ts:422-446` → `:602-603,627` (edit). The term-car inserts at `:101-114`. |
| Server | no request | `structured-sync.ts:247`, which copies `first_due_date_day` from `start_date_day`. Restore (`restore.ts:869-885`), the 4.0.0 step (`insurance-upgrade.ts:128`) and the seed (section 6j). |

The routes already hand `timeZone` to both paths (`routes.ts:255,386,439`). S3 passes it on into `toPhysicalRow`, not only into `assertTermFits`.

`plain-date-writers.test.ts` runs each route on both engines. It also runs the transactional path on Postgres, by stubbing `insuranceOneStatement.applies` (`one-statement.ts:3`). So both paths are exercised on both engines. Each case asserts the following:
- no pending row is left;
- the instant is verbatim;
- the derived bits are cleared;
- a Honolulu account saving 2026-01-01 from Auckland stores day 2026-01-01.

The legacy columns are kept.

### 5b. Contract: later slice S7, preconditions only (D6)

S7 is one slice with its own LLD. It merges and runs only when all of these hold:
1. **Supported upgrade path.** The database booted an N-or-later build after the last pre-N process stopped writing, and `bun run db:plain-dates` reports 0 pending and 0 unstorable. Upgrading straight from N−1 to the contract release isn't supported, and the release notes say so. The contract migration does no fill: the D3 worker runs only after `migrate()`, and S7 removes it. The remedy for a refused upgrade is to reinstall N, boot it, and re-check.
2. **Guard in the contract's own SQL.** The contract migration refuses to apply anything, on both engines, when a row is pending or unstorable. The migrator applies pending migrations in one transaction. The S7 LLD shows the guard in SQL. SQLite can't use `RAISE()` outside a trigger, but a `CHECK`-constrained temp-table insert of the pending count works. So no staged runner enters migration history.
3. **Fleet stopped.** No process of any version writes while the contract migrates.
4. **Snapshot.** A verified pre-contract database copy exists: the SQLite file copied with the server stopped, or `pg_dump -Fc` checked with `pg_restore --list`.
5. **Consumers switched.** Every consumer in section 3b reads the day columns, through the boundary policy in section 5c, with tests on both engines. Same-day ties are ordered `(day, created_at, id)`.
6. **Populated end-to-end contract test (S7 LLD).** The test starts from a database built by the real migrations. It holds terms with rows in every child table: `insurance_term_vehicles`, `insurance_coverages` and `insurance_term_discounts` (cascade), and `insurance_claims.term_id` (set null) (`sqlite/schema.ts:272,297,330,348`). The expand triggers and indexes are present, and `start_date`/`end_date` are NOT NULL. After the contract, on both engines:
   - every child row and every link is preserved, with equal row counts and foreign-key values before and after;
   - `start_date`/`end_date` are still NOT NULL;
   - no expand trigger remains;
   - the final index exists as `it_policy_end_date_idx (policy_id, end_date)`.

   The index is created under its final name, because SQLite has no `ALTER INDEX … RENAME`. A `foreign_key_check` alone doesn't count: replacing a parent table can cascade-delete or null children without reporting a violation.

### 5c. Day and instant at the contract boundary (S7 precondition 5)

After S7, insurance code holds wave-A values as `PlainDate` strings. Where a consumer still needs an instant, it converts at a named adapter in `utils/plain-date.ts`. No later-wave field is redesigned.

| Consumer | Policy after S7 |
|---|---|
| Premium expense dates (`hooks.ts:67-74`, `write-model.ts:98-109`). `expenses.date` stays an instant until its own wave. | `legacyInstantFor(startDay, zone)`, the same instant N writes for that request. Byte-identical to N. |
| In-force (`in-force.ts:20-34`) | `start_date <= today AND end_date >= today`, where `today = calendarDayIn(now, viewer zone)` |
| Ordering (`repository.ts:127,331`) | The text day, then `(created_at, id)` |
| Pricing, analytics (`analytics/financing.ts:647-648`) and `termBillingMonths` | Months from the two days, with no zone |
| Calendar feed (`feed-data.ts:150`) | `end_date >= calendarDayIn(today − 1 day, feed zone)` |
| Community window (`community/repository.ts:272-273`) | Compares the days with the window bounds' UTC days |
| Community proration (`community/aggregator.ts:190-195`) | `utcNoonOf(day)` for both ends. This server-wide aggregate is zone-free. The S7 test pins the exact output for UTC-saved terms. For other terms, the change is at most the saver's offset over the term's length. |

## 6. Answers

### 6a. Backfill cursor and update key (AC4)

| Table | Pending predicate (repeated literally, so the partial index serves it) | Cursor | Update key and log identity |
|---|---|---|---|
| `insurance_terms` | `start_date_day IS NULL OR end_date_day IS NULL OR (cancelled_on IS NOT NULL AND cancelled_on_day IS NULL) OR (first_due_date IS NOT NULL AND first_due_date_day IS NULL)` | `id > :after ORDER BY id LIMIT 500`. Index: `it_plain_day_pending_idx ON (id) WHERE <predicate>`. | `id` |
| `insurance_term_vehicles` | `(added_on IS NOT NULL AND added_on_day IS NULL) OR (removed_on IS NOT NULL AND removed_on_day IS NULL)` | `(term_id > :t OR (term_id = :t AND vehicle_id > :v)) ORDER BY term_id, vehicle_id LIMIT 500`. Index: `itv_plain_day_pending_idx ON (term_id, vehicle_id) WHERE <predicate>`. | `(term_id, vehicle_id)`. Never `term_id` alone, which would give one car's dates to another. |

How a chunk runs:
1. It reads the key, the instants, the days and the owner. A term's owner is `insurance_policies.user_id`, and a term car's owner is the owner of the term's policy.
2. Zones come from one batched statement per chunk (section 6b).
3. The updates commit together.
4. The cursor moves past a row whose compare-and-set misses, or that is unstorable, so a pass always ends. Such a row stays pending.
5. The log counts, per table: `filled`, `ambiguous`, `cas_missed`, `unstorable`. Each ambiguous or unstorable row is logged with its key.

Test (S2, both engines): one term with **two cars** whose `added_on` and `removed_on` differ. Each car must get its own days.

### 6b. A total zone mapping (D3, AC5)

`plainDayOf(instant, evidence)` returns `{ day, ambiguous, source }` or `unstorable`. The resolver takes an account's zone evidence, `{ accountZone, reminders }`:
- The backfill and the read fallback pass the live account.
- A zoneless write passes the writer's account.
- A restore passes the account as it will be once the restore commits (section 6e).

The rules apply in this order:
1. **Zone.** The owner's `users.time_zone` (`source: account`). If that's unset, the zone of the most recently updated reminder in the evidence with a non-null `time_zone`, by `updated_at` desc then `id` desc (`source: reminder`). If neither exists, there's no zone (`source: none`). Only zones that pass `storedTimeZone` (`backend/src/utils/time-zone.ts:10`) count. Insurance rows record no writer, so D3's writer step doesn't apply.
2. **Exactly 00:00:00 UTC** gives the UTC date. That's a bare `YYYY-MM-DD` that `dateInput`'s `z.coerce.date` stored (`backend/src/utils/validation.ts:70-77`).
3. **A known zone** gives the local date in that zone, at any time of day.
4. **No zone** gives the UTC date, for every instant. It's flagged `ambiguous` only when the UTC hour is 22 or 23. That's the approved ambiguous-hour rule, unchanged.
   - A noon-anchored save lands at UTC hour `12 − offset`. So for every offset from −09:30 to +12:00 the UTC date is the saved day, including at UTC hour 00. For example, 2014-01-01T00:30Z was noon in Pacific/Norfolk (+11:30) and gives 2014-01-01.
   - Hours 22–23 are noon at −10 or −11, which gives the UTC date, or noon at +12:45, +13 or +14, which gives the next day.

Every instant gets exactly one result. The resulting day is formatted era-aware, which makes it storable or `unstorable` (section 6f).

| Saved day | Saver zone | Stored instant | Evidence | Day |
|---|---|---|---|---|
| 2026-01-01 | Pacific/Auckland | 2025-12-31T23:00Z | account Auckland | 2026-01-01 |
| 2026-01-01 | Pacific/Auckland | 2025-12-31T23:00Z | no account zone, newest reminder Pacific/Honolulu | 2025-12-31, decided by the reminder's zone |
| 2026-01-01 | Pacific/Kiritimati | 2025-12-31T22:00Z | none | 2025-12-31, ambiguous, logged |
| 2014-01-01 | Pacific/Norfolk | 2014-01-01T00:30Z | none | 2014-01-01 |
| 2026-01-01 | bare string | 2026-01-01T00:00Z | Los Angeles | 2026-01-01 (rule 2) |

### 6c. A chunk never writes a day from a superseded instant (AC6)

The update compares-and-sets against the instant it read:

```sql
UPDATE insurance_terms
SET start_date_day = :day, plain_days_derived = plain_days_derived | 1
WHERE id = :id AND start_date_day IS NULL AND start_date = :readInstant
RETURNING 1
```

The term-car update is the same, keyed by `term_id = :t AND vehicle_id = :v`. Each race comes out safe:
- **An older instance changes the instant after the read and before this update.** The `WHERE` no longer matches, the update changes 0 rows, and the cell stays pending. On Postgres READ COMMITTED, an update that waits on the row lock re-checks its `WHERE` against the committed version, so the same holds.
- **An older instance changes the instant after this update commits.** The stale-day trigger in the expand migration clears the day and its derived bit:
  - SQLite has one trigger per column: `AFTER UPDATE OF start_date ON insurance_terms WHEN NEW.start_date IS NOT OLD.start_date AND NEW.start_date_day IS OLD.start_date_day BEGIN UPDATE insurance_terms SET start_date_day = NULL, plain_days_derived = plain_days_derived & ~1 WHERE id = NEW.id; END`. On term cars, the key is `term_id = NEW.term_id AND vehicle_id = NEW.vehicle_id`.
  - Postgres has one plpgsql function per table, on `BEFORE UPDATE OF <cols>`. Under the same condition, using `IS DISTINCT FROM`, it sets `NEW.<col>_day := NULL` and clears the bit.

  An N writer never sets off the trigger, because it writes the day in the same statement as the instant. An insert from an older instance has a null day, so the row is pending again.
- **Read fallback (D9, S5).** A null day on a set instant is read as `plainDayOf(instant, live evidence)`. It's one batched statement, run only when a loaded row has a null day, so it adds nothing to the measured budgets. The insurance read path and the backup exporter both use it.

### 6d. Legacy writes that carry no zone (AC7)

- **With a zone.** The first-party writers send `timeZone` on every term write (section 4). A legacy instant with a valid zone gets day `calendarDayIn(instant, timeZone)`, which is exactly the day that device showed. The instant is stored verbatim on both paths (section 5a).
- **With no zone.** These are third-party clients, or requests whose zone `knownTimeZoneOrNone` discarded as invalid.
  - The request takes section 6b's mapping with the writer's account evidence, so it gets the day the backfill would give that instant.
  - The write succeeds, the instant is stored verbatim, and the response returns the stored day.
  - It's logged as `legacy zoneless date input`, with the route and the `source` (`account`, `reminder`, `none`, or `none` with `ambiguous`).
- **Server-side writers with no request.** These pass resolver evidence, never a hard-coded UTC: UTC is only rule 4's outcome when no zone exists.
  - `structured-sync` copies `first_due_date_day` from `start_date_day` and needs no zone.
  - Restore uses section 6e's evidence.
  - The seed uses the seeded account's evidence (section 6j).
- **N+1 (S8).** An instant gets `400 Enter the date as YYYY-MM-DD` (`VALIDATION_ERROR`, with the field path). Insurance writes aren't queued (section 4a), so no queued write is lost. An N tab still open on N+1 sees the error and reloads.

### 6e. Backup 5.0.0 (D5, AC8)

**Version.** `CONFIG.backup.currentVersion` goes from `4.1.0` to `5.0.0` (`backend/src/config.ts:524`). It's a major, because old data needs an upgrade step (BackupRestore.md, "Changing the format").

**The logical format is independent of N's physical columns.** `PLAIN_DATE_FIELDS` in `plain-date-columns.ts` lists the six logical keys (`insuranceTerms.startDate`, …, `insuranceTermVehicles.removedOn`), with their nullability and their N sidecar keys. The sidecars and `plainDaysDerived` are outside the format from S2 on (section 5a).

**Validation, in both parsers:**
- `coerceRow` (`backup-format.ts:123`, used by ZIP and by Sheets at `restore.ts:494-510`) checks `PLAIN_DATE_FIELDS` before its timestamp branch. A logical plain-date key keeps its trimmed string, even though the N column is still a timestamp.
- `TABLE_SCHEMAS` (`backup-format.ts:102-105`) is built with `createInsertSchema(table, overrides)`. The overrides make each logical key `isPlainDate`, with the field's nullability. A bad value fails with the existing `rows` reason, and nothing is silently nulled.

**Mapping to N's columns.** Both restore modes insert through `toPhysicalRow` at `restore.ts:869-885`:
- in N, `startDateDay: day` and `startDate: legacyInstantFor(day, zone)`;
- after S7, `startDate: day`.

The file format is the same before and after the contract.

**Export.** `backup-read.ts` emits the day under the logical key, using the read fallback for pending rows. ZIP and the Sheets mirror both take their rows from `createBackup` (`google-sheets-service.ts:582`).

**Old backups (< 5.0.0, ZIP or Sheets).** A new step, `{ to: '5.0.0', upgrade: insuranceInstantsToDays }`, goes into `BACKUP_UPGRADE_STEPS` (`backup-format.ts:41-45`), after `structuredInsurance`. It runs on raw rows, before `coerceRow`. It parses each instant as `coerceRow` does today, then applies section 6b's `plainDayOf`, the backfill's rule. `upgradeBackupTables` (`backup-format.ts:47-59`) takes `{ currency, evidence }`, and both callers pass it (`backup-service.ts:368`, `restore.ts:486`).
- **Evidence is the account as it will be once this restore commits.** That's the data set the backfill would see if the same rows had been restored as instants.
  1. The restoring account's `users.time_zone`. Backups don't carry `users`.
  2. Otherwise, the newest reminder zone among the reminders the account will hold:
     - **replace:** only the backup's reminder rows that the restore inserts. The target's reminders are deleted first (`restore.ts:579`), and the backup's are inserted at `:925-933`, filtered the same way.
     - **merge:** the account's current reminders plus the backup reminder rows the merge inserts.
  3. Otherwise none, which gives the UTC date, with hours 22–23 flagged (rule 4). UTC is used only here.

  Take the reviewer's case: no account zone, a live Honolulu reminder, and a newer Auckland reminder present only in the archive. Both modes pick Auckland, because after either mode the account's newest reminder is the Auckland one. So 2025-12-31T23:00Z becomes 2026-01-01. Take the reverse case: an Auckland reminder only in the backup, and a newer Honolulu reminder only in the target. Replace picks Auckland and gives 2026-01-01. Merge picks Honolulu and gives 2025-12-31.
- **In N, the converted cell keeps the file's original instant verbatim and its derived bit set.** The step returns the original instants beside the logical rows, keyed by row key and field, and only N's `toPhysicalRow` reads them. So N−1 shows the cell as dev would after the same restore, and `--rederive` can repair it (section 6h). After S7 the side map is unused.
- **Provenance and warning.** The restore result gains `dateConversion: { converted, ambiguous, source, zone, otherAccount }`:
  - `source` is `account`, `backup-reminder`, `account-reminder` or `none`. `backup-reminder` is evidence the file itself carries. `account` and `account-reminder` come from the destination account.
  - `otherAccount` is true when the backup's `metadata.userId` isn't the restoring user.
  - The restore notice (section 4) appears when `converted > 0` and at least one of these holds: `source` is `none`, `ambiguous > 0`, `source` is `account-reminder`, or `otherAccount` is true with `source` `account`. It reads: "{n} insurance dates were converted to calendar days using {zone, or UTC}. A date saved near midnight in another time zone may show one day off. Check these terms, or set your time zone in Settings and restore again." The same counts are logged.

**Tests (S5, both engines):**
- a frozen `fixtures/backup-5.0.0-insurance/`, with its hash pin;
- the frozen 4.x insurance fixture, restored with account zones Auckland, Honolulu and none, asserting exact days;
- the two reminder cases above, in replace and merge;
- parity with the backfill: restore the 4.x fixture, null the six day columns and the bits, run the backfill, and assert identical days, in both modes;
- a 5.0.0 file refused under `currentVersion` 4.1.0;
- the notice conditions.

### 6f. Stored range equals restore range; input bounds are separate (AC9)

- **Storable** is defined on the resulting day: 0001-01-01 to 9999-12-31, AD, proleptic Gregorian. `isPlainDate` enforces it, and so do the backfill, the read fallback, export, both restore validators and the 5.0.0 step. So any day the database holds exports and restores.
- **The conversion is era-aware.** `plainDayOf` reads `year`, `month`, `day` and `era` from `formatToParts`, and pads the year to four digits.
  - A BC era, or a year above 9999, gives `unstorable`.
  - `calendarDayIn` (`time-zone.ts:53-55`) isn't used for this, because it prints `1-06-01` for 0001-06-01T12:00Z.
  - The bound applies to the resulting day, not the input instant. 9999-12-31T22:00Z in Pacific/Kiritimati is 10000-01-01 locally, so it's `unstorable`.
- **The legacy projection, `legacyInstantFor(day, zone)`.** It's the first instant at or after 12:00 local on that day. It falls back to `dayT12:00Z` in two cases:
  - the zone skipped that day, like 2011-12-30 in Pacific/Apia;
  - the result's UTC year falls outside 0001–9999.

  So every storable day has a representable instant. N−1 shows the surrogate as a neighbouring day in that zone. In N the day column is authoritative.
- **Input bounds, for new API values only.**
  - A plain day must have a year from 1900 to 2100 (`DATE_OUT_OF_RANGE_MESSAGE`, `validation.ts:64`). The check is skipped when the value equals the field's stored day, so a term holding an older out-of-range day can still be edited.
  - A legacy instant keeps today's UTC-year check (`validation.ts:70-77`). Its day may be 1899-12-31 or 2101-01-01, which is storable.
- **Unstorable instants.** They can come only from a hand-edited restore cell, never from the API.
  - The 5.0.0 step refuses such a file with the `rows` reason.
  - Rows already in the database stay pending, untouched, and are listed by `db:plain-dates`. Until an operator fixes the instant, the read fallback and export show the nearest storable day.
  - The contract refuses to run while any exist (section 5b).
- **Round-trip test (S5, both engines).** Through the backfill, a 5.0.0 ZIP and Sheets export and restore, and a 4.x-fixture restore, the following hold:
  - 2100-12-31T22:00Z with owner Pacific/Kiritimati gives 2101-01-01;
  - 1900-01-01T01:00Z with owner America/Los_Angeles gives 1899-12-31;
  - 0001-06-01T12:00Z with owner UTC gives `0001-06-01`;
  - 9999-12-31T22:00Z with owner Kiritimati is unstorable: refused in a 4.x file, and pending in the backfill;
  - a 5.0.0 day of 2011-12-30 restored into a Pacific/Apia account keeps the day, with the surrogate 2011-12-30T12:00Z;
  - 0001-01-01 into Etc/GMT-14 and 9999-12-31 into Etc/GMT+12 give in-range surrogates.

### 6g. Sheets mirror version marker (AC10)

- **Written in the same publish (S1, one release before N).** Each sync draws a fresh generation id. The `Metadata` tab gains a `generation` column with that id. The final `batchUpdate` that swaps the staged tabs in (`google-sheets-service.ts:633-655`) also creates or replaces the spreadsheet-level developer metadata `vroom.backup = {"version", "generation"}`. Sheets applies a `batchUpdate` atomically, so the marker and the tabs it describes appear together. Developer metadata isn't a cell or a tab, and deleting the `Metadata` tab doesn't remove it.
- **Read as one generation (S1 and later).**
  1. `readSpreadsheetData` (`:705-758`) reads the marker with the `spreadsheets.get` that lists the tabs, adding `developerMetadata` to the field mask.
  2. It reads every grid.
  3. It reads the marker again.
  4. It accepts the data only when both marker reads are equal, and the `Metadata` tab's `generation`, when the marker exists, matches it. Every publish changes the generation, so equal reads mean no publish happened in between.
  5. On a mismatch it retries the whole read once, then refuses: "The mirror changed while it was being read, or was written by an older version. Sync it again from this server and retry."
- **The version** is the marker's, when both reads have one. Otherwise it's the `Metadata` tab's. Otherwise it's today's layout inference (`:740-752`), which applies only to a mirror with no marker on either read. It goes through `backupVersionError` (`backup-format.ts:90`), so a reader from S1 on refuses 5.0.0 with its "made by a newer version" message. That holds even when the `Metadata` tab is gone, and even when a 5.0.0 sync lands mid-read.
- **Tests (S1):**
  - a fake Sheets client publishes between the first marker read and the grids, absent→5.0.0 and 4.1.0→5.0.0, and the reader retries, then refuses as newer;
  - a static mirror with the `Metadata` tab deleted and a 5.0.0 marker is refused;
  - an unmarked legacy mirror is inferred as today;
  - a marker whose generation doesn't match the `Metadata` tab, as after a pre-S1 build syncs, is refused after the retry.
- **Ordering.** S1 must reach a release before S5 merges. "N−1" in this HLD means a release that contains S1.
- **Named residual.** A build older than S1 can't be changed. It still infers 2.0.0 for a mirror without a `Metadata` tab, as it does for 4.x mirrors today (BackupRestore.md, "Rescaling can't run twice"). The release notes say not to delete the `Metadata` tab.

### 6h. Rollback to N−1 (AC11)

Three operations are kept apart.

**1. Reinstalling the N−1 executable with the sidecars kept.** This is the supported rollback, and it's two-way: reinstalling N resumes where it stopped.

| Kept | Lost while on N−1 |
|---|---|
| Every row. N stores every received instant verbatim (section 5a), so for every first-party write (D11) the instant column is byte-identical to what dev would store after the same requests. That includes a legacy Los Angeles client resubmitting a day an Auckland save already set. | Day parity across zones, the original bug. A day N saved for an Auckland request on a Honolulu account shows in Honolulu as dev would, 2025-12-31. |
| Plain-day requests (third-party only in N) hold `legacyInstantFor(day, writer zone)` instead of dev's UTC midnight. Restored 4.x rows hold the file's instant. Restored 5.0.0 rows hold `legacyInstantFor`. | Restoring N's 5.0.0 ZIPs and N-synced mirrors. N−1 refuses both loudly (section 6g), with nothing half-restored. Its next mirror sync rewrites the mirror as 4.1.x. |
| The day columns, bits, indexes and triggers. N−1's migrator applies nothing, because the database's newest migration is newer than its journal. Its queries list their columns. Its edits fire the triggers, which clear those days, and the next N boot re-derives them as derived. | Any day N−1 edits loses N's value for that cell, as with any edit. |
| N bundles still open. They send noon instants with `timeZone`, which N−1 accepts as dev does. | — |

**2. Dropping the sidecars, or bulk re-deriving every day from the instants.** Neither is a rollback, and neither is reversible. Once N has written, a sidecar can hold a day its instant doesn't reproduce. An Auckland request on a Honolulu account stores 2026-01-01 with instant 2025-12-31T23:00Z, and re-deriving gives 2025-12-31. Nothing records which N write that was, except the cleared derived bit. No slice or runbook does either before S7. The repair below touches derived cells only.

**3. Returning the database to its pre-N state.** This undoes N's writes, and it needs a verified pre-N database snapshot taken just before the upgrade (C4): the SQLite file copied with the server stopped, or `pg_dump -Fc` checked with `pg_restore --list`. Two things don't serve:
- A 4.1.x portable backup covers one account's data and leaves out server tables (`EXCLUDED_BY_DESIGN`).
- An executable downgrade keeps N's writes.

Any row edited during N, including a user correcting a day in the form, loses its pre-edit instant, exactly as an edit does on dev. Only that snapshot holds the old value. A pre-contract copy taken later doesn't.

**Repair of a derived day (S4).** `bun run db:plain-dates -- --rederive [--user <id>] [--zone <IANA>] [--apply]`:
- It's a dry run unless `--apply` is given, and it logs before and after per key.
- It touches only cells whose derived bit is set, which the backfill or a 4.x restore wrote. It recomputes `plainDayOf(instant, --zone or the live resolver)`.
- It compare-and-sets on the key, the bit still set, the instant equal to what it read, and the day equal to what it read. So a newer N write, which clears the bit, and a changed instant both survive.
- It never changes an instant.

It's for an owner who set an account zone after an ambiguous fill, or for a mapping fix. A mapping fix bumps `PLAIN_DATE_BACKFILL_VERSION`, which only re-keys the test templates, and then runs `--rederive`.

What else can fix a day:
- A user fixing a day they entered uses the edit form. That write is authoritative and clears the bit.
- `added_on`/`removed_on` aren't editable in the UI. A derived one is repaired only by `--rederive`, and an authoritative one only by a restore.
- Re-derivation exists only until S7, which drops the instants and the bits.

### 6i. Test templates (C2, AC12)

- **When the hook runs.** The backfill runs only when the migrations folder's journal (`meta/_journal.json`) lists the `insurance_plain_dates_expand` tag. `readJournaledMigrations` already reads that file for SQLite (`migration-helpers.ts:147-156`). The Postgres template reads the same file in its folder. No engine-specific introspection is needed.
  - In any other folder the hook is skipped and the template is byte-identical to today. That covers the custom folders with only tables `t`, `a`, `b` and `c` (`migration-helpers.test.ts:120-157`, `start-pglite.test.ts:124-200`), which stay unchanged and must pass.
  - Production boot always has the tag.
- **SQLite: one core, a sync driver.** The backfill core is a generator, `backfillSteps()`. It yields each statement as a Drizzle `sql` object and receives that statement's rows. It uses `UPDATE … RETURNING 1`, so every step is a read. Two drivers run it:
  - `runPlainDateBackfillSync(db)` takes the sync bun:sqlite Drizzle handle, which is the adapter. Boot already holds it (`getDb()`, `boot.ts:59`). `migratedImage()` (`migration-helpers.ts:157-177`) wraps its `source` with `drizzle(source)` and calls the driver after `applyMigrationsUpTo(...)`, before `source.serialize()`, inside the existing `try`. The function stays synchronous, so `openMigratedDatabase(dir)` and its callers are unchanged.
  - `runPlainDateBackfill(appDb)` is the async driver, for Postgres.
- **Postgres.** `migratedPglite()` (`start-pglite.ts:78-87`) is already async. After `PgDialect().migrate(...)`, the same `buildDataDir` callback runs `await runPlainDateBackfill(openAsyncPostgres(pgliteConnection(engine)).db)`. That's the `PgConnection` adapter that `migratedPostgres` already builds its app handle from (`test-helpers/http-client.ts:79-91`). `migratedPostgres` gets the same call after its `migrate`.
- **Cache keys.** `PLAIN_DATE_BACKFILL_VERSION` is exported by `backend/src/db/plain-date-backfill.ts`. It's appended to the SQLite template key (`migration-helpers.ts:159`) and to `snapshotKey` (`start-pglite.ts:66-67`).
- **Tests (S2):**
  - A fixture folder holds the expand migration, then a data migration that inserts a legacy term at 22:00Z and one at 12:00Z. Its templates must hold the filled days.
  - A copy of the real folder cut before the expand migration builds with no hook and no error.

### 6j. Seed (AC13)

`seedGarageRows` (`backend/src/scripts/seed.ts:202`) inserts terms and term cars directly (`seed.ts:278-305`). `initializeDatabase` calls `bootDatabase()` first (`seed.ts:418-422`), and the backfill with it. The demo garage runs the same seed through `seedGarage` (`seed.ts:198`, `src/api/auth/demo.ts:41`).

In S3, the seed builds each term's days as plain days, `calendarDayIn(daysAgo(n), zone)`, from the seeded account's evidence (section 6b). It inserts them through the same `toPhysicalRow` as the API and restore. N's seed writes both columns with the bits cleared. After S7 it writes days only, with no other change.

Tests (both engines):
- S3: seed an account, then assert no pending rows, and that each stored day equals the planned day.
- S5 extends it: a 5.0.0 export of the account validates.
- S6 extends it: every insurance payload field is a plain day.

### 6k. Index for the new end-date column (AC14)

`index('it_policy_end_date_day_idx').on(table.policyId, table.endDateDay)` in `schema.ts` mirrors `it_policy_end_date_idx (policy_id, end_date)` (`sqlite/schema.ts:263`). Both engines get it in the expand migration.
- N runs no route predicate on it, because validation compares days in code (section 3a). It's checked with `EXPLAIN` on both engines in S2, before S7 moves ordering, overlap and in-force onto it.
- At the contract the final index exists as `it_policy_end_date_idx` on the day column, created under that name (section 5b, precondition 6).
- The two pending partial indexes (section 6a) serve the backfill's predicate.

## 7. Slices (AC16)

Each slice merges into `dev` on its own and leaves every reader, writer and backup path coherent. The order is: non-destructive slices (S1–S6), then the destructive contract (S7), then the UI (S8). Each slice depends on the one before it, so the order is enforced.

| # | Slice | Size | Paths | Depends on | Coherent alone because |
|---|---|---|---|---|---|
| S1 | Sheets version marker and generation: published with the tabs, read as one generation (section 6g) | S | `api/providers/services/google-sheets-service.ts` | — | Additive. The recorded version is still 4.1.0. |
| S2 | Expand: columns, bits and indexes, the custom migration on both engines (with the triggers and the hand-written snapshot), `utils/plain-date.ts`, the backfill core and both drivers, the boot hooks, `db:plain-dates`, the gated template hooks and both cache keys, the sidecars stripped in `payload.ts` and kept outside the backup format | M | `src/db/**`, `drizzle*/`, `api/insurance/payload.ts`, `api/sync/backup-format.ts`, `test-helpers/http-client.ts`, `package.json` | — | Nobody reads the days. Responses keep dev's key set, and backups stay 4.1.0. |
| S3 | Dual write on both paths, `plainDateInput`, effective-day validation (section 3a), the server writers, the seed, and `plain-date-writers.test.ts` | M | `api/insurance/*`, `api/sync/restore.ts`, `insurance-upgrade.ts`, `scripts/seed.ts` | S2 | Responses are still instants, both columns are written, and validation accepts both forms |
| S4 | `--rederive` repair (section 6h) | S | `src/db/plain-date-backfill.ts`, `scripts/` | S3 | Dry run by default. It touches derived cells only. |
| S5 | Backup 5.0.0: the version bump, logical validation, the read fallback for export, `toPhysicalRow` on restore, the 5.0.0 step with its evidence rule, `dateConversion` and the notice, the fixtures, the range round-trip, `BackupRestore.md`, and the release-notes line (C4) | M | `api/sync/*`, `api/insurance/read.ts` (fallback), `config.ts`, `docs/conventions/BackupRestore.md`, `frontend/…/backup/RestoreSkippedNotes.svelte` and its result type | S4, and S1 already in a release | The API still shows instants. ZIP and Sheets carry the exact day, and both restore modes write both columns. |
| S6 | Payloads send days (D4), using S5's fallback, plus the `dashboard-data.ts:112` fix, zone-pinned frontend tests (Auckland, Honolulu, Los Angeles, and a shared viewer seeing the same month count), and parity tests showing the section 3b consumers unchanged | S | `api/insurance/{read,payload}.ts`, `frontend/src/lib/components/dashboard/dashboard-data.ts` | S5 | Every day the API shows already round-trips through ZIP and Sheets |
| S7 | Contract, once the section 5b preconditions hold, with the section 5c boundary, under its own LLD | L | `src/db/**`, `drizzle*/`, the section 3b consumers | S6, and N released | One PR. The guard refuses an unprepared database with nothing applied. |
| S8 | UI: the forms send plain days, `PlainDate` types, the `new Date(<field>)` guard, and the server's instant branch removed (section 6d) | S | `frontend/src/lib/{components/insurance,utils,services}`, `api/insurance/validation.ts` | S7 | It runs on the contracted schema. N's server already accepts plain days. |

Releases:
- **N−1:** a release containing S1.
- **N:** S2 to S6, cut once S6 has merged. Patch releases on N keep accepting instants.
- **N+1:** S7, then S8. N+1 isn't cut until both have merged, so instants are accepted in exactly one release line (N) and refused from N+1. If S7 slips, N+1 slips with it. S8 can't merge first.
- Upgrading to N+1 is supported only from a database that has booted N (section 5b, precondition 1).

## 8. Writers and readers at each point

| Build | Writes | Reads |
|---|---|---|
| N−1 against an N database | Instants only. The trigger clears the days it makes stale, and its inserts are pending. | Instants |
| N | Through `toPhysicalRow`: the day, plus the instant (verbatim for instant input) | Instants until S6. Then the day, with the read fallback (section 6c) on a null day. |
| N+1 (after S7, S8) | Plain input only, the day only | The day |

## 9. Tests, by slice

- **S1:** the Sheets generation cases (section 6g).
- **S2:**
  - the migration on both engines;
  - the response key set equal to dev's;
  - the backfill: two cars on one term, a compare-and-set miss, the trigger after an older-style update, every row of section 6b's table, and idempotency on a second run;
  - `db:plain-dates` counts and exit code;
  - the template sequencing case, and the pre-expand folder.
- **S3:**
  - both write paths on both engines (section 5a);
  - the section 3a cases, including Pago Pago and Auckland;
  - the seed.
- **S4:** `--rederive` repairs a derived ambiguous cell after an account zone is set. It skips an N-written cell and a cell whose instant changed. Dry run writes nothing.
- **S5:** backups, evidence and range (sections 6e and 6f).
- **S6:** payloads, and parity of the unchanged consumers against the dev reference (backend rule 5).
- **S7:** the section 5b preconditions, in its LLD.
- **S8:** the instant refusal, the forms and the guard.

## 10. Risks

- **Rule 4's hours 22–23 are a guess.** They apply only when there's no account zone and no reminder zone. Each case is logged with its key, and it's repairable with `--rederive` until S7.
- **Shared editors.** Insurance rows record no writer. So a term an editor saved before N from a far-off zone is read in the owner's zone. From N on, the request's zone decides.
- **Rolling Postgres deploys during N.** Older replicas leave pending rows until the next N boot, and reads cover them meanwhile. Precondition 1 requires a boot after they stop.
- **A build older than S1** still misreads a mirror that has no `Metadata` tab (section 6g). That residual already exists today.

## 11. Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 (approved) | Wave-A columns are `text` `YYYY-MM-DD` on both engines, not PG `date` | one-way at S7 | A new migration pair and a backup bump | PG-native date arithmetic |
| D3 (approved) | Backfill zone: owner, then the newest reminder zone, then none. Exact 00:00Z gives the UTC date. With no zone, the UTC date, with hours 22–23 flagged. It's made total (section 6b), and the choice is unchanged. | one-way at S7 | Before S7: `--rederive` can redo derived cells (section 6h). After S7: only pre-contract copies hold the instant. | Re-deriving after the contract |
| D4 (approved) | The insurance payloads send `YYYY-MM-DD` from S6, in N. Instants are accepted in N only, and refused from N+1 (S8). | one-way (released API format) | Another API change | Clients that parse these fields as instants |
| D5 (approved) | Backup format 5.0.0, a major. Older backups convert at import, and 4.x refuses 5.0.0. | one-way (backup format) | A 6.0.0 step, while 5.0.0 files keep existing | Restoring new backups on 4.x |
| D6 (approved) | The contract drops the instant columns, in the later slice S7 | one-way (destructive) | Restore the pre-contract copy | Rollback below N without that copy |
| D7 | The backfill runs at every boot after `migrate()`, with a compare-and-set per cell. No staged migrator, no lock. A failure is logged and boot continues. | two-way | Code only. The contract does no fill. Its guard is SQL in its own migration, and the supported path is to boot N first (section 5b), so no runner enters migration history. | — |
| D8 | Stale-day triggers in the expand migration | two-way | A later migration drops them, as S7 does | — |
| D9 | The read fallback for null days, through the backfill's resolver | two-way | Code only | — |
| D10 | Write validation compares effective days from S3. The section 3b consumers stay on instants through N. | two-way | Code only. S7 moves the consumers. | — |
| D11 | N's forms keep sending noon instants with `timeZone`. They send plain days from N+1 (S8). | two-way | Code only | — |
| D12 | Sheets marker and generation published in the swap batch. Reads accept one generation, or retry and refuse. (AC10, as the ticket specifies.) | two-way | Stop writing it, and readers fall back to the `Metadata` tab | — |
| D13 | Storable range is 0001–9999 AD on the resulting day, era-aware. `legacyInstantFor` falls back to UTC noon. API input bounds stay 1900–2100 (AC9). | two-way | Code only. Input bounds can move without touching stored data. | — |
| D14 | No DB CHECK on the format. The API, restore, the backfill and `toPhysicalRow` enforce it. | two-way | A later rebuild can add one | — |
| D15 | Two pending partial indexes, plus `it_policy_end_date_day_idx` (AC14) | two-way | `DROP INDEX` | — |
| D16 | Template hooks run the backfill when the journal lists the expand tag, with `PLAIN_DATE_BACKFILL_VERSION` in both cache keys (C2) | two-way | Test-only | — |
| D17 | `plain_days_derived` provenance bits, and the `--rederive` repair limited to derived cells | two-way | A later migration drops the column, as S7 does. Dropping it earlier loses only the ability to re-derive, and no day changes. | — |
| D18 | Old-backup zone evidence is the account as it will be after the restore, with `dateConversion` and the notice | two-way | Code only. Rows already restored keep the file's instant and their derived bit, so `--rederive` can redo them. | — |
| D19 | Instant input is stored verbatim on every write | two-way | Code only | — |
| D20 | Slice order S1 to S8, each depending on the one before | two-way | Unmerged plan | — |

No one-way decision beyond D1 and D3 to D6 remains.

Expand with sidecar columns and dual write is what the ticket specifies (AC3), so it's two-way under the decisions skill. Once N has written, though, a sidecar can hold an authoritative day its instant doesn't reproduce (section 6h). So the reversible step is reinstalling N−1 with the sidecars kept, never dropping them. The wide-scope decisions from earlier drafts are gone, and D7 to D20 are this HLD's own numbers.
