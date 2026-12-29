# vr-f67a: tell hand-over recipients without storage to connect it before the purge (one-pager)

Size: filed S, area backend/auth. This one-pager says why it can't ship as S inside the auth lease
and asks for one decision. It's a refile of vr-y3cg, and the work stops at the same wall.

## Problem

`scheduleDeletion` (backend/src/api/auth/deletion.ts) starts the 7-day grace period. At purge,
`othersPhotosAtItsStorage` (deletion-photo-copy.ts) counts the `droppable` photos per recipient:
the photos on another account's record that sit in the leaver's storage, where the recipient has no
storage row that isn't `disabled`. `recordDroppedPhotos` (deletion-purge.ts) then writes one
`account.photos_dropped` audit row per recipient. The recipient is never told beforehand.

## Why the existing in-app path can't carry this notice as it stands

The only in-app notification store is `share_notifications`, which the dashboard
`SharingUpdatesCard` and push read through `GET /api/v1/shares/notifications`:

- `vehicle_id` is `NOT NULL` with an FK to `vehicles`. A dropped photo can sit on an insurance
  policy or claim, which has no car, and one recipient can have photos on several cars. AC1 asks for
  one notice per recipient.
- It has no column for a photo count or a purge date. AC1 needs both.
- `kind` is a TS enum in `backend/src/db/types.ts`, `describe()` is in
  `backend/src/api/shares/notifications.ts`, and the frontend card builds its links from the
  vehicle id (`LINKED_TABS`) and ignores the `url` field. So a link to `/settings/storage` needs a
  frontend change.
- `reminder_notifications` requires a reminder. `account_events` is the security log in Settings,
  not a notification.

Every option touches paths outside this ticket's lease (auth, signup, roles, permissions,
middleware): `backend/src/db/**`, `backend/drizzle*/`, `backend/src/api/shares/**`, and
`frontend/src/lib/components/dashboard/**` plus the frontend types. Two of the options add a
migration, which is a one-way door. So this needs a decision before code.

## Options

**A. Store notices in a new table (recommended).** Add a `deletion_storage_notices` table on both
engines: `id`, `recipient_id` (FK users, cascade), `leaver_id` (FK users, cascade), `photo_count`
int, `due_at` timestamp, `is_read` bool, `created_at`, and a unique key on
`(recipient_id, leaver_id, due_at)`.
- Write: at grace start, in the same write as the arm. On Postgres it's one more CTE in
  `writeInOneStatement`, `insert … select` grouped by recipient over `onOthersRecordAtItsStorage`
  and `droppable()` (read-only reuse of deletion-photo-sql.ts), with `on conflict do nothing`, so
  the round trips stay at 8. On SQLite it's one more statement in `writeInSteps`, so the budget
  goes 9 to 10. The insert only runs when this call armed the request, and the unique key makes a
  re-run a no-op (AC2).
- Read: `GET /api/v1/shares/notifications` returns these alongside the share rows in the same
  statement (`union all`), so its budget stays at 3. Kind is `storage_needed`, `vehicleId` is null,
  the body reads "N photos on cars handed over to you will be removed on <date>. Connect storage to
  keep them.", and the url is `/settings/storage`. No file names. A notice drops out of the read
  when the recipient has any storage row that isn't `disabled` (connecting storage clears it,
  AC2), or when the leaver's `deletion_due_at` no longer equals `due_at` (cancelled). The
  leaver's purge removes it through the cascade. An unread notice sorts ahead of the share rows,
  so newer updates can't push it past the list limit. Its own mark-read route marks it read; the
  mark-all route leaves it alone, so a notice that arrived after the card loaded is never
  dismissed unseen, and the card's mark-all hides only the share rows.
- Backup: add the table to `EXCLUDED_BY_DESIGN` under "records of what passed between accounts on
  this server", next to `share_notifications`, and to the CLAUDE.md list.
- Frontend: add `storage_needed` to the `ShareNotification` kind, allow a null `vehicleId`, and
  have the card link the body to `paramRoutes.settingsStorage`.
- Purge and copy logic: unchanged (AC3).

**B. Derive the notice when reading, with no schema change.** `GET /shares/notifications` works out
the notice each time from the pending leavers, their storage, and the droppable photos per
recipient. That covers no duplicates and clearing on connect without extra code. Against it: it
can't be marked read, because no read state is stored. That means a frontend change to hide the
mark-read button for this kind. It also runs the `photoEntityOwner` case expression over every
pending leaver's refs on each dashboard load. Owner ruling: DB performance comes first.

**C. Put it in `share_notifications` by making `vehicle_id` nullable and adding count and date
columns.** On SQLite that migration rebuilds the table, and every share reader and the frontend type
then has to handle a null vehicle. It costs more than A and gains nothing.

## Decisions

| Decision | Door | Cost to reverse | Closes |
|---|---|---|---|
| A new `deletion_storage_notices` table and migration on both engines (option A) | one-way | a drop migration; rows are short-lived and excluded from backup | nothing listed in product options |
| The notice surfaces in the existing share-notifications list and card, not on a new endpoint | two-way | revert the union and the card branch | nothing |
| Write at grace start, inside the arm write (no new job) | two-way | move the insert to the daily copy job | nothing |
| The photo count is fixed at grace start, not recounted on each read | two-way | recount in the read | nothing |
| Re-size to M and widen the lease to db/, drizzle*/, api/shares/, the backup-coverage test, CLAUDE.md, and the frontend card and types (or split off a frontend ticket) | two-way | n/a | nothing |

## Asks for the TPM

1. Choose A, B or C.
2. Widen the lease: `backend/src/db/sqlite/schema.ts`, `backend/src/db/pg/schema.ts`,
   `backend/src/db/schema.ts`, `backend/src/db/types.ts`, `backend/drizzle/**`,
   `backend/drizzle-pg/**`, `backend/src/api/shares/notifications.ts`,
   `backend/src/api/sync/__tests__/backup-table-coverage.test.ts`, `CLAUDE.md`,
   `frontend/src/lib/types/share.ts`, and
   `frontend/src/lib/components/dashboard/SharingUpdatesCard.svelte`. Or file the frontend half as
   its own ticket that follows this one.
