# Sheets sync overlap: run-scoped staging or per-mirror serialization (one-pager)

Ticket vr-k2ag, size S, area backend (design only). Found in review of vr-hswi (PR #3615); the
behaviour is on `dev` today. All line references are to this branch.

## Problem

A Sheets sync writes the whole account into staging tabs, then swaps them in for the live tabs.
Staging tabs are found by one fixed title per table, so two syncs of the same spreadsheet at the
same time use the same staging tabs. Either run can then delete the other's staging tabs, write
into them, or publish them half-written.

### Today's flow (`backend/src/api/providers/services/google-sheets-service.ts`)

| Step | Lines | What it does |
|---|---|---|
| Entry | 460-488 | `createOrUpdateVroomSpreadsheet` resolves the folder (490-512), finds the mirror by name `VROOM Data - <displayName>` (514-525) or creates it, then calls `updateSpreadsheetWithUserData`. |
| Live roster | 560-575, 581 | `ensureRequiredSheets` adds any missing live tab by title. |
| Snapshot | 582-600 | `backupService.createBackup(userId)`, plus a `Metadata` row with `CONFIG.backup.currentVersion` (594). |
| Staging names | 421, 609 | `stagingTitles = <live title> + '__vroom_staging'`. The same name in every run. |
| Pre-clean | 610, 658-667 | `deleteSheetsByTitle(stagingTitles)`: reads the tab list (659), keeps every tab whose title is a staging title (662), deletes those tabs by `sheetId` (663-665). |
| Stage | 612-628 | One `addSheet` batch for all staging titles (613-618). Then, in parallel, one `values.update` per table, addressed by title: `<title>__vroom_staging!A1:<col><rows+1>` (619-628, 680-686). |
| Stage failure | 629-632 | `deleteSheetsByTitle(stagingTitles)` again, by title, then rethrow. |
| Promote | 635-655 | Re-reads the tab list (635) into `idByTitle` (636). One batch: `deleteSheet` for every live title it finds (638-643), then `updateSheetProperties` renaming whatever tab now carries each staging title to the live title and index (644-654). Sent at 655. A promote failure is not caught: its staging tabs stay until the next run's pre-clean. |

Callers: `GoogleDriveStrategy.executeSheetsSync` (`backend/src/api/providers/backup-strategies/google-drive-strategy.ts:55-82`),
run by `BackupOrchestrator.execute` (`backend/src/api/sync/backup-orchestrator.ts:181`), from a manual
sync (`backend/src/api/sync/routes.ts:142`) and from the inactivity auto-sync
(`backend/src/api/sync/activity-tracker.ts:83`).

### When two runs overlap

The only guard is an in-process mutex per user (`backup-orchestrator.ts:28-30`, `135-157`, taken at
190). It is released only when the strategy's work settles (395-403), so on one instance a manual
sync during a scheduled one returns `in_progress`. It does not cover:

1. **Two instances** (several backends on one Postgres, or two containers on one SQLite file during
   a blue/green or rolling upgrade): each has its own `backupMutex`. Each instance's auto-sync and a
   manual sync routed to the other instance run at once.
2. **A run past the TTL** on one instance: `acquireMutex` treats an entry older than
   `MUTEX_TTL_MS = 2 × OPERATION_TIMEOUTS.BACKUP` (20 min, `backup-orchestrator.ts:28`,
   `utils/timeout.ts:68`) as free (138). `withTimeout` (293-297) stops waiting at 10 min but doesn't
   cancel the Google calls, so a run stuck in a slow call can still be writing when the next one starts.

### The exact overlaps (runs A and B, one spreadsheet)

- **D1, B deletes A's unfinished tabs.** A is in Stage (613-628). B's Pre-clean (610) finds
  `Vehicles__vroom_staging` and the rest by title and deletes them (662-665). A's next
  `values.update` either fails (no such tab) or, if B's `addSheet` (613) already re-created the
  titles, lands in **B's** tabs.
- **D2, A's failure deletes B's tabs.** A's `addSheet` fails because B's tabs already carry the
  titles ("already exists"), or A's write fails after D1. A's Stage-failure cleanup (630) deletes by
  title, which is now B's tabs.
- **P1, A publishes B's unfinished tabs.** After D1, A finishes its writes and reaches Promote. 635
  returns the staging tabs B created. Some may hold A's rows (A wrote into them), some B's, some
  are still empty because B hasn't written yet. A's batch renames them all to live (644-654). The
  mirror now mixes two snapshots and empty tables. `values.update` overwrites only rows
  `1..n+1`, so a tab B wrote after A, with fewer rows, keeps A's trailing rows: rows deleted between
  the two snapshots come back on a Sheets restore.
- **P2, B deletes A's just-published tabs.** B's Pre-clean reads the tab list (659) while A's
  staging tabs exist. A's Promote renames them to live. B's delete (665) goes by `sheetId`, and the
  ids survived the rename, so B deletes A's live tabs. If B then fails, the mirror has no live tabs
  and `readSpreadsheetData` (705-758) cannot read the required ones until the next sync.
- **P3, B's Promote deletes every live tab.** If A renamed the staging tabs away between B's stage
  and B's 635, B's `idByTitle` has no staging titles: B's batch deletes the live tabs and renames
  nothing. Sheets refuses only when that would leave no sheet, so any other tab in the spreadsheet
  (a user's own tab, or a third run's staging tab) lets it through.

## Options

### A. Run-scoped staging, bound by id, with a compare-and-swap publish

- Each run picks `runId = <Date.now() base36>_<6 random base36>` and stages into
  `<live title>__vroom_staging_<runId>`. Base36 keeps the title space-free (the 420 comment). The
  longest title stays under 60 characters, within Sheets' limit of 100.
- It keeps the `sheetId`s from its own `addSheet` reply (`replies[i].addSheet.properties.sheetId`).
  Its writes go to its own titles, its cleanup deletes only its own ids, and Promote renames only
  its own ids. No run ever selects a tab by another run's title.
- **Compare-and-swap publish.** After `ensureRequiredSheets`, the run reads the tab list once (S0)
  and keeps the ids of the live tabs. Promote's single batch deletes exactly those S0 ids and
  renames its own staging ids. `batchUpdate` is all or nothing, and `deleteSheet` on an id that no
  longer exists fails the whole batch. So if any other run published after S0, the ids are gone and
  this run's publish fails with nothing applied, instead of writing over a newer publish.
  The run then deletes its own staging tabs and fails with
  `SyncError(CONFLICT_DETECTED, 'Another backup to this spreadsheet finished first')`. The run does
  not count as a success, so the sync anchor doesn't move and the next sync writes its changes.
- After any Promote failure, including an ambiguous one (a timeout or 5xx after Google applied it),
  the run re-reads the tab list and deletes only its ids that still carry its own staging title.
  Only this run renames its tabs, so a tab still titled with its `runId` is unpublished.

**Crashed-run cleanup.** A crashed run's tabs keep their unique name, so nobody's pre-clean finds
them by title. Instead, each run's Promote batch also deletes every run-scoped staging tab in S0
whose `runId` time is older than `MUTEX_TTL_MS` (20 min, longer than the 10 min strategy timeout).
The sweep goes in the same batch as the compare-and-swap. A stale run that published after S0 has
removed S0's live ids, so the batch fails and its tabs stay. A stale run that publishes later finds
its own ids gone and fails atomically too. Nothing half-written is ever published. Clock skew
between instances only matters if it reaches minutes against a 20-minute margin. Legacy
`__vroom_staging` tabs are left alone (see the next point).

**Mixed N−1/N during a rolling upgrade.** N−1 selects only the legacy titles (609, 610, 630, 645),
so it never deletes, writes into or publishes N's tabs. N never touches the legacy titles. If N−1
publishes after N's S0, N's publish fails (the compare-and-swap), so N never overwrites N−1 by
accident. N−1 still replaces whatever is live, from a fresh read (635), so an N−1 run that ends
after N's replaces N's publish with a complete N−1 snapshot. That is last-writer-wins, as on
`dev`. Two N−1 runs still collide with each other (D1 to P3) until the upgrade finishes. N's
run-scoped tabs can be the "other tab" that lets an N−1 P3 batch through. That window ends with the
upgrade, and on `dev` a user tab does the same. Leftover legacy tabs from a crashed N−1 run are
swept in S4, one release later, when no N−1 can run.

**vr-hswi's newer-version check.** PR #3615 is not on this branch. This design assumes its shape:
before writing, the sync reads the live `Metadata` version and refuses to write over a mirror in a
newer backup format than this server's (the rule in `backupVersionError`,
`backend/src/api/sync/backup-format.ts:91-101`). On its own that is check-then-act: between the
check and Promote, a newer instance can publish, and the older run's Promote (638-643) deletes the
newer tabs anyway. With A, the check reads S0's tab ids first and the `Metadata` values second. Any
publish after S0 removes those ids, so the publish fails. Check and publish therefore act on the
same mirror state, across instances, with no lock. An N−1 build without the check (or with it but
without the compare-and-swap) is not protected from that race. That is as on `dev`, and it ends
with the upgrade. Staging tabs never affect the check, because `readSpreadsheetData` reads only
the exact live titles (717-736).

**Cost.** Code in one function plus a sweep. No schema, no migration, no new table for the backup
coverage guard. The same on SQLite and Postgres.

### B. Serialize writers per mirror (DB advisory lock or lease row)

- **Advisory lock.** The existing `writerLock` is `pg_advisory_xact_lock`
  (`backend/src/db/dialect/sql.ts:197`): it lasts as long as a transaction, and on SQLite it is
  `null` (`sql.ts:91`). A sync is minutes of Google I/O. Holding a transaction that long pins a
  pool lane, and the default `DATABASE_POOL_SIZE` is 1 (`docs/deployment.md:113`), so it stalls
  the whole instance. A session-level `pg_advisory_lock` needs its own pinned connection per run.
  SQLite has nothing, so two containers on one SQLite file stay unprotected.
- **Lease row.** A new table (`mirror_key` PK, `run_id`, `expires_at`), taken with an upsert that
  replaces only expired leases. It works on both engines, but needs migrations in `drizzle/` and
  `drizzle-pg/`, a schema entry, and a new `EXCLUDED_BY_DESIGN` entry (plus the CLAUDE.md list). The
  key has to exist before the spreadsheet is found (514-525), so it is the user or provider row,
  not the spreadsheet id.

**Crashed-run cleanup.** A session lock is freed when its connection drops. A lease runs out at its
TTL. Either way the staging names stay shared, so the next run's pre-clean (610) still deletes the
crashed tabs, as today. But a run that is only slow, not dead, loses its lease at the TTL and
overlaps the next one exactly as today (case 2 above). Closing that needs heartbeats and a fencing
check at publish, and Google Sheets cannot check a DB token inside a `batchUpdate`.

**Mixed N−1/N.** N−1 takes no lock and still uses the shared staging names. N−1 against N collides
in both directions (D1 to P3) for the whole upgrade, which is the overlap the ticket is about.

**vr-hswi's check.** Among N instances, a lock held from the check through Promote makes the check
and the write atomic, but only while the lease is still held. An expired lease, or an N−1
instance, can publish between the check and the write.

**Cost.** Schema and migration (permanent once on `main`), a new excluded table, an engine split
for the advisory lock, and it still leaves the rolling-upgrade and slow-run gaps.

### Comparison

| | A: run-scoped, id-bound, compare-and-swap | B: lock or lease |
|---|---|---|
| N vs N overlap | neither run deletes or publishes the other's tabs; the later publish fails cleanly | serialized while the lease holds |
| Slow run past the TTL | fails atomically, publishes nothing | overlaps as today |
| Crashed run | swept after 20 min inside the compare-and-swap batch | pre-clean by shared title, as today |
| N−1 vs N | N−1 can't reach N's tabs; N never writes over an N−1 publish it didn't see | unprotected both ways |
| SQLite, two processes | covered | advisory lock: no; lease: yes |
| vr-hswi check | check and publish atomic through S0 ids | atomic only under a held lease |
| Schema or migration | none | lease: a table plus two migrations |

## Recommendation

Option A. It closes D1 to P3 for every N run against every other run, N−1 included, on both
engines, with no schema. Keep the in-process mutex as it is: it still saves duplicate work on one
instance. Option B adds a permanent table and still leaves the rolling-upgrade and slow-run gaps.

## Slices (each S)

| Slice | Change | Depends on |
|---|---|---|
| S1 | Make the fake Sheets client honest (`backend/src/test-helpers/fake-google-clients.ts`): `batchUpdate` all or nothing; `addSheet` with an existing title, `deleteSheet` or rename of an unknown id, and deleting the last sheet all fail like Google's 400s; `addSheet` replies carry `sheetId`; plus `store.pauseAt(method, nth)`, which returns `{ reached, release }` so a test can interleave two runs. Fix any existing test this exposes. It changes shared test setup, so it runs the full backend suite once. | none |
| S2 | Option A in `writeAllSheetsAtomically` and `updateSpreadsheetWithUserData`: `runId`, run-scoped titles, own ids from the `addSheet` reply, the S0 snapshot, the compare-and-swap Promote batch with the stale sweep in it, own-id cleanup after stage or Promote failure, and the `CONFLICT_DETECTED` error. `SHEET_STAGING_SUFFIX` stays the shared prefix. | S1 |
| S3 | Wire vr-hswi's version check to S0: read the tab list, then the `Metadata` values, then compare the versions, with Promote using those S0 ids. | S2, vr-hswi merged |
| S4 | One release after S2 ships: add legacy `<title>__vroom_staging` tabs from S0 to the sweep in the compare-and-swap batch. | S2 released |

## Tests

All in `backend/src/api/providers/services/__tests__/sheets-atomic-backup.test.ts`, new
`describe('overlapping syncs of one mirror')`. Each uses S1's `pauseAt` to stop run A at a point,
runs B to a point, then releases A. A and B snapshot different data (a vehicle seeded between their
`createBackup` calls).

- S2 `a sync that starts while another stages leaves the other's staging tabs and rows alone`:
  pause A after its staging writes, run B to completion, then check A's staging ids and values are
  unchanged until A resumes (D1).
- S2 `neither run publishes the other's staging tabs`: pause A before Promote, let B finish, release
  A. A rejects with `CONFLICT_DETECTED`. The live tabs equal B's snapshot row for row, and no
  staging tab remains. The same with the roles swapped (P1).
- S2 `a run that fails while staging deletes only its own tabs`: fault A's `values.update` while B
  is staged. B's staging tabs survive and B publishes (D2).
- S2 `a publish between another run's tab read and its delete removes nothing of the publisher`:
  A publishes between B's S0 and B's Promote. A's live tabs survive, and B rejects (P2, P3).
- S2 `no live tab mixes rows from two runs`: A has more vehicles than B. Interleave their writes.
  Live `Vehicles` equals exactly one run's rows.
- S2 `a later sync sweeps a crashed run's staging tabs and keeps a young run's`: seed run-scoped
  tabs dated 21 min and 1 min ago. After one sync the old ones are gone and the young ones remain.
- S2 `a promote that Google applied but reported as failed keeps the published tabs`: apply the
  batch, then throw. The live tabs are this run's, and none is deleted.
- S2 `an N-1 run overlapping an N run neither deletes nor publishes the N run's tabs`: run dev's
  `writeAllSheetsAtomically`, copied from the merge-base into
  `__tests__/reference/dev-sheets-write.ts` with its SHA, against an N run in both orders.
- S2 keep the three existing stage-then-swap tests passing, matching staging tabs by the
  `SHEET_STAGING_SUFFIX` prefix.
- S3 `a newer publish after the version check stops the older run's publish`: publish a `Metadata`
  with a newer major format between A's check and A's Promote. A rejects, and the newer mirror stays
  intact.
- S4 `legacy staging tabs are swept once no N-1 can run`.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| Option A (run-scoped, id-bound, compare-and-swap) over a lock or lease | two-way | revert one function; leftover run-scoped tabs are ignored by reads | nothing: a lease can still be added on top |
| Staging title `<live>__vroom_staging_<base36 ms>_<6 base36>` | two-way | for one release, a new format's sweep also has to match this one | nothing |
| A run that loses the compare-and-swap fails with `CONFLICT_DETECTED` and doesn't retry | two-way | code change | nothing |
| Stale sweep after `MUTEX_TTL_MS`, inside the compare-and-swap batch | two-way | change a constant | nothing |
| Keep the in-process mutex | two-way | unchanged code | nothing |
| Legacy-name sweep waits one release (S4) | two-way | ship it sooner or drop it | nothing |
| No DB table or advisory lock | two-way | nothing ships | nothing |

## Risks and out of scope

- Each concurrent run adds a full set of staging tabs, which counts against Sheets' 10M-cell limit.
  A mirror close to half that already fails today, because staging and live tabs exist side by side.
- Out of scope, and a follow-up: two first-ever syncs can each create a spreadsheet
  (`createOrUpdateVroomSpreadsheet` 467-481) or race in `ensureRequiredSheets` (an `addSheet`
  "already exists" fails one run).
