# HLD: copy handed-over photos into the recipient's storage during the deletion grace period (vr-47jr)

Slice S2b of the account-deletion re-plan (vr-qah5). Builds on S2a's purge
(`backend/src/api/auth/deletion-purge.ts`) and its lock order. Owner decision (12-29): copy on
hand-over. TPM fallback: a recipient with no connected storage at purge time loses those refs,
recorded in an audit row. A recipient with storage whose copy keeps failing blocks the purge.

## Problem

A photo can sit in the departing account's storage while it belongs to someone else's record.
The common case is a car transferred to another account (`vehicle_transfers`): the photo row
moves to the new owner (`photos.user_id = t.to_user_id`), but its bytes stay in the leaver's
storage (`photo_refs.provider_id` names a `user_providers` row of the leaver). The existing
hand-over copy (`photos/hand-overs.ts`, the sync worker) covers only accepted transfers with
`copy_photos` and a still-valid `photo_hand_overs` row, inside a 7-day patience window.

Today the purge refuses to run while any such ref exists (`photosElsewhereNeedTheAccount`
returns `photos_elsewhere`), so the account is never deleted. The leaver's provider row can't
be kept: `user_providers.user_id` cascades from `users`, and the sealed credentials' AAD
includes the owner's user id, so no other account can open them.

## Goals and non-goals

Goals (AC1 to AC11 of vr-47jr):
- Find each recipient exactly (AC1).
- Copy those photos into the recipient's own storage during the grace period, idempotently,
  using only each owner's own credentials (AC2).
- Make the purge copy, block or drop each remaining ref under S2a's locks (AC3), with the five
  tests (AC4 to AC8).
- No schema change, no backup change (AC9). Nothing user-visible (AC10). No new provider
  capability or scope (AC11).

Non-goals: a notice asking recipients to connect storage (vr-y3cg); any frontend, notification,
role or split change; deleting the leaver's objects (the existing purge never deletes remote
objects, and still won't); changing the transfer hand-over flow.

## Design

### 1. Recipients (AC1)

The "owner of the photo's record" is the expression S2a already uses, `photoEntityOwner()`,
moved unchanged from `deletion-purge.ts` into the new module `auth/deletion-photo-copy.ts`.
The purge imports it from there, so there is no import cycle. Written out as SQL (`:leaver` is
the departing account's id):

```sql
-- OWNER(p) :=
coalesce(
  case p.entity_type
    when 'vehicle'          then (select v.user_id from vehicles v where v.id = p.entity_id)
    when 'expense'          then (select v.user_id from vehicles v where v.id =
                                   (select e.vehicle_id from expenses e where e.id = p.entity_id))
    when 'odometer_entry'   then (select v.user_id from vehicles v where v.id =
                                   (select o.vehicle_id from odometer_entries o where o.id = p.entity_id))
    when 'insurance_policy' then (select ip.user_id from insurance_policies ip where ip.id = p.entity_id)
    when 'insurance_claim'  then (select ip.user_id from insurance_claims c
                                   join insurance_policies ip on ip.id = c.policy_id
                                   where c.id = p.entity_id)
  end,
  p.user_id)
```

**Recipient query**: one statement, the same text on SQLite and Postgres:

```sql
select r.id as ref_id, r.photo_id, r.provider_id as from_provider_id, r.storage_ref,
       p.file_name, p.mime_type, p.entity_type, p.entity_id, p.user_id as photo_user_id,
       OWNER(p) as recipient_id
from photo_refs r
join user_providers up on up.id = r.provider_id
join photos p on p.id = r.photo_id
where up.user_id = :leaver
  and OWNER(p) <> :leaver
order by r.id
```

Every row is a photo_ref on a record the leaver doesn't own, pointing at one of the leaver's
providers, and its recipient is that record's owner. This is the AC1 definition, and the same
predicate as S2a's first `photos_elsewhere` branch, so the purge and the copy agree on scope.

Each row then falls into exactly one class. The purge and the copier share these predicates as
SQL fragments:

| Class | Predicate (added to the recipient query) | Copy step | Purge |
|---|---|---|---|
| **safe** | `exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id where o.photo_id = r.photo_id and ou.user_id = OWNER(p) and o.status = 'active')` | skip | cascades with the leaver's provider (no loss: the recipient already holds an active copy) |
| **odd** | not safe and `p.user_id <> OWNER(p)` | skip | blocks with `photos_elsewhere`, as today |
| **copyable** | not safe, not odd, and `RECIPIENT_HAS_STORAGE` | copy | gets one more copy attempt; any still left blocks with `photos_elsewhere` |
| **no storage** | not safe, not odd, and not `RECIPIENT_HAS_STORAGE` | skip | dropped with the leaver's providers and counted in the audit |

```sql
-- RECIPIENT_HAS_STORAGE :=
exists (select 1 from user_providers s
  where s.user_id = OWNER(p) and s.domain = 'storage' and s.status <> 'disabled'
    and (p.mime_type like 'image/%' or s.provider_type not in (:photoOnlyTypes)))
```

`:photoOnlyTypes` comes from the storage descriptors (`features.photoOnly`, so
`google-photos` today). "Connected, writable" therefore means the same thing as in the
existing hand-over queue (`queueHandOverCopies`: domain storage, not `disabled`) and in
`copyTarget` (which accepts a provider only if it takes the MIME type). `error` and
`needs_reauth` count as connected: the user can fix them, so their photos are recoverable and
must block rather than drop.

The **odd** class exists because reads go through `providerForRef(ref, photo.userId)`. A photo
row naming a third account, neither the leaver nor the record's owner, can't be served from
the owner's storage after a repoint. That shape doesn't come from any current write path
(uploads write `user_id = owner`, and transfers move it to `to_user_id`). Keeping today's block
for it means no unexpected shape is ever dropped silently. Photo rows that name the leaver on
another account's record (S2a's second branch) keep blocking too, unchanged.

### 2. Copy job path (AC2)

No new scheduler. The daily `session_cleanup` job (`auth/session-purge.ts`,
`purgeExpiredSessions`) gains one step, `copyPhotosForPendingDeletions(now)`, which runs right
before `purgeDueDeletions`:

1. Page through `users` where `deletion_due_at > now` and `id <> DEMO_USER_ID`, ordered
   `(deletion_due_at, id)` with keyset paging. This mirrors `duePage`, but for accounts not yet
   due; due accounts get their attempt from the purge.
2. For each account, run `copyLeaverPhotos(leaverId, limit)`: the recipient query filtered to the
   **copyable** class, keyset-paged by `r.id`, at most `PHOTO_COPY_BATCH = 200` refs per account
   per run. Across the 7 daily runs that is 1,400 refs per account; anything left is handled at
   the purge and on later runs.
3. Per ref, outside any transaction:
   1. `target = copyTarget({ user_id: recipient, mime_type })`. This is the existing chooser in
      `photos/hand-overs.ts`, exported: the recipient's default provider for the category, else
      their oldest non-disabled storage that accepts the type. `null` means skip.
   2. `source = registry.getProvider(fromProviderId, leaverId)`. This decrypts the leaver's row
      under the leaver's own AAD.
   3. `bytes = source.download({ providerType, externalId: storage_ref }, { maxBytes: MAX_FILE_SIZE })`,
      inside `withTimeout(…, OPERATION_TIMEOUTS.DOWNLOAD)`.
   4. `dest = registry.getProvider(target, recipient)`. This decrypts the recipient's row under the
      recipient's own AAD. `pathHint = registry.resolveProviderFolderPath(target, recipient, category)`.
   5. `stored = dest.upload({ fileName: p.file_name, buffer: bytes, mimeType, entityType, entityId, pathHint })`.
   6. Run the **repoint transaction** (below). If it reports `lost`, call
      `dest.delete({ providerType, externalId: stored.externalId })` (best effort, logged on failure)
      so no stray copy is left in the recipient's storage.
   7. Any error in steps 2 to 5 is caught per ref and logged at warn (ref id, photo id, error
      code; never the file name). The ref stays as it was, and the loop moves on.

**Repoint transaction** (`repointToRecipient`, one `asyncDb.transaction`):

```sql
select 1 from user_providers where id = :fromProviderId and user_id = :leaver  FOR SHARE   -- L1
select provider_id from photo_refs where id = :refId                           FOR UPDATE  -- L2
-- lost unless L1 found the row and L2 still reads :fromProviderId
-- lost if (photo_id, a provider the recipient owns) already has an active ref
delete from photo_refs
  where photo_id = :photoId and provider_id = :target and status <> 'active'
update photo_refs
  set provider_id = :target, storage_ref = :stored.externalId, external_url = :stored.externalUrl,
      status = 'active', error_message = null, retry_count = 0, synced_at = :now
  where id = :refId and provider_id = :fromProviderId
```

- **One ref, repointed in place.** The row keeps its id, so a photo never has zero refs or two
  refs for the same bytes, and the `(photo_id, provider_id)` unique index can't be hit: the
  delete clears a superseded pending or failed hand-over ref at the target first.
- **Leaver's object untouched.** No `delete` call is made on the source provider. The leaver's
  object stays until the account's storage goes with the purge, as it does today.
- **Credentials.** Each provider row is opened only by `getProvider(id, itsOwner)`.
  `user_providers` rows are never updated, copied or re-sealed. No credential leaves its row.
- **Idempotent.** A repointed ref no longer matches `up.user_id = :leaver`, so a second run gets
  zero rows and makes zero provider calls. A ref a repoint lost to is caught by the `where`
  guard and the L2 re-check.
- **Resumable.** Each ref commits on its own. A crash between upload and repoint leaves one
  orphan object in the recipient's storage and an unchanged ref, and the next run copies again.
  That is a duplicate file, never a loss.
- A later `dropStaleHandOvers` removes any `photo_hand_overs` row for a repointed ref, because
  `stillValid` requires `up.user_id = t.from_user_id`. Existing code, no change.

### 3. Purge (AC3)

`tryPurge(userId, now)` becomes:

1. `await copyLeaverPhotos(userId, PHOTO_COPY_BATCH)`: **the one more copy attempt** (a). Same
   code as the grace step, outside the purge transaction.
2. `purgeAccount(userId, now)`. S2a's transaction and lock order are unchanged
   (`holdRoleManagers` → prefs share → own cars update → cars with its expenses no key update →
   shares share → **leaver's `user_providers` update** → roles → reminders → `users` update →
   sessions). Then `blockerOf` replaces S2a's first `photos_elsewhere` branch with:
   - any **copyable** or **odd** row → return `photos_elsewhere`. The transaction rolls back,
     nothing is written, and the daily job retries tomorrow (a). This also covers a ref
     committed after step 1 while the purge waited on its locks.
   - S2a's second branch (a photo row naming the leaver on another account's record) → still
     `photos_elsewhere`.
3. In `removeAccount`, before `removeItsPhotosAndStorage`: select the **no storage** rows
   grouped by recipient, `count(distinct r.photo_id)` per recipient. For each recipient, insert
   one `audit_events` row with action `account.photos_dropped`, actor kind `system`, actor null,
   target type `user`, target id = the recipient, details `{"count": n}`. No file name, entity id,
   storage ref or leaver id goes in it (b). Those refs are then removed by the existing
   `delete from user_providers where user_id = :leaver` cascade, together with **safe** refs.
   The photo rows stay: they belong to the recipient's record. A photo left with no ref behaves
   as it does today after a provider is disconnected.
4. Everything after that is today's code, untouched (c): photo rows the leaver owns, role
   hand-off, former-member attribution, the user delete, the `account.deleted` audit.

The tally keeps its keys. `photos_elsewhere` now means "a recoverable photo still waits on a
copy".

**Why the attempt runs before the transaction rather than inside it.** AC3(a) reads "under
S2a's locks". The attempt's network I/O (a download and an upload, each with a timeout of up
to minutes) runs just before the locked transaction, not inside it. The locked transaction
then re-checks and decides, so every decision about a ref is made under S2a's locks. The
outcome is the same as an in-transaction attempt:
- A failed copy leaves the ref in its class, so the locked check sees it and rolls back.
- A successful copy has already repointed the ref, so the locked check sees it as gone.

Holding S2a's locks across network calls would block every writer on SQLite (one writer
connection) for the whole transfer. On Postgres it would hold `FOR UPDATE` on the leaver's
user row, its cars and the role-manager lock for minutes, stalling admin role edits
server-wide (`holdRoleManagers`). **This deviates from the literal wording, and the TPM is
asked to confirm it (Q1).** If an in-transaction attempt is required instead, the alternative
is: upload outside, then run the repoint statements inside the purge transaction after S2a's
locks. That adds two statements to the purge and no network I/O under the locks.

### 4. Lock order and interleavings

The serialisation point is the leaver's `user_providers` row. The purge takes it `FOR UPDATE`
(S2a, unchanged). The repoint takes it `FOR SHARE` (L1) before touching any `photo_refs` row
(L2). Both take that row before any ref, so no cycle exists between them. The repoint's
`update` changes `provider_id`, so the FK check takes `FOR KEY SHARE` on the recipient's
provider row. The purge never locks recipient rows, so this adds no edge.

| Order (Postgres) | What happens | Result |
|---|---|---|
| Repoint holds L1 or L2, then the purge starts | The purge's `user_providers … FOR UPDATE` waits on the repoint, which commits. The purge's check then sees no ref at the leaver's storage. | One ref, at the recipient. `purged` (if nothing else blocks). |
| The purge holds its locks, then the repoint starts | The repoint's L1 waits. If the purge proceeds, it deletes the provider: L1 finds no row (READ COMMITTED re-check), so the repoint returns `lost` and deletes its upload. If the purge blocks (the ref is copyable), it rolls back: L1 gets the row, and the repoint commits. | No lost or double ref in either case. No deadlock. |
| Two copiers (two instances) on one ref | The second waits on L2, then sees `provider_id` changed: `lost`, and it deletes its upload. | One ref. |
| A sync worker mid-upload of a hand-over pending ref that the repoint deleted | Its later `updateStatus` updates zero rows. | One ref. A possible duplicate object in the recipient's storage, never a loss. |

On SQLite, `rowLock()` and `lockAll()` are no-ops and the async driver serialises transactions
on its one connection (`async-sqlite.ts` queue), so the repoint and the purge can't interleave.

### 5. Failure handling

| Failure | Grace step | Purge |
|---|---|---|
| Recipient has no storage (or only disabled storage, or only photo-only storage for a PDF) | skip, logged at debug | dropped, with an audit row per recipient |
| `copyTarget` returns null although `RECIPIENT_HAS_STORAGE` holds (every provider fails to instantiate) | skip | blocks (`photos_elsewhere`), retried daily |
| Source download fails (leaver's credentials revoked, object missing, timeout) | ref unchanged, logged at warn | blocks, retried daily (see risk R2) |
| Upload fails (recipient's credentials, quota, timeout) | ref unchanged, logged at warn | blocks, retried daily |
| The repoint transaction loses | the upload is deleted (best effort) | the locked check decides as usual |
| The process dies mid-copy | at most one orphan object at the recipient | the next run redoes it |
| The leaver cancels during grace | refs already repointed stay at the recipient. Nothing is lost, and the leaver's object still exists. | n/a |

No copy failure flips the `session_cleanup` job status. A blocked purge doesn't flip it today
either. The existing `Account deletion stays blocked` info log names the reason.

### 6. The #1568 conditions

Issue #1568 can't be read from this sandbox. These are the conditions as the ticket restates
them, each with where it is kept.

| Condition | Kept by |
|---|---|
| The leaver's provider row isn't kept or transferred | No `user_providers` write at all. The purge deletes the leaver's rows exactly as S2a does. |
| Credentials decrypted only under their owner's AAD, nothing re-sealed | `getProvider(fromProviderId, leaverId)` for the read, `getProvider(target, recipientId)` for the write. No credential column is read outside `createProviderInstance`. |
| A recoverable photo is never dropped | Only the **no storage** class drops. Copyable and odd rows block and retry. Safe rows already have an active copy at the recipient. |
| A drop is recorded, without names or content | One `account.photos_dropped` row per recipient, holding only `count`. |
| Under S2a's locks, no new deadlock | §4, and AC8's two-connection test asserts `pg_stat_database.deadlocks` is unchanged. |
| Nothing user-visible until vr-0w3o | No route, response, notification or frontend change. The new audit action has no frontend label, the same as `account.deleted` today (the admin list falls back to the key). |
| No new self-hoster configuration | Only `download`, `upload` and `delete` on existing providers (AC11: not blocked). |
| Schema additive or none, backup unchanged | None. No migration, and no backup format or fixture change (AC9). |

### 7. Files

- New `backend/src/api/auth/deletion-photo-copy.ts`: `photoEntityOwner`, class fragments,
  recipient query, `copyLeaverPhotos`, `repointToRecipient`, `copyPhotosForPendingDeletions`.
- `backend/src/api/auth/deletion-purge.ts`: imports the above, the blocker split, the drop
  audit, and the `tryPurge` attempt.
- `backend/src/api/auth/session-purge.ts`: the grace step.
- Outside the lease (`lease_needed`):
  - `backend/src/api/audit/audit-log.ts`: `'account.photos_dropped': ['count']`, added to
    `SYSTEM_AUDIT_ACTIONS` (the route-map test needs every action to be used).
  - `backend/src/api/photos/hand-overs.ts`: `export` on `copyTarget`, reused rather than copied.
- `backend/src/test-helpers/postgres-suites.txt`: list the new SQLite/Postgres suite.

### 8. Tests

New `auth/__tests__/account-deletion-photo-copy.test.ts`. It runs on SQLite here and on
Postgres in CI through `postgres-suites.txt`, with fake buckets through the existing
`createProviderInstance` spy:
- **AC4**: car transferred, the leaver schedules deletion, grace step, purge at the deadline →
  `purged`. The recipient's `GET /api/v1/photos/vehicle/:car/:photo/thumbnail` returns the
  original bytes, and the only ref is at the recipient's provider. Before the purge, the
  leaver's bucket still holds the object.
- **AC5**: two recipients with no storage (2 photos and 1 photo) → `purged`, refs gone, photo
  rows kept, and exactly two `account.photos_dropped` rows with details `{"count":2}` and
  `{"count":1}`, containing no file name.
- **AC6**: the recipient's bucket `upload` throws → `photos_elsewhere`. User, providers, refs,
  photos and deadline are unchanged, with no `account.deleted` or drop audit. With the bucket
  fixed, the next `purgeDueDeletions` purges.
- **AC7**: the grace step twice. The second run makes zero download or upload calls, and the ref
  rows are byte-identical.
- **AC2**: the spy records `(row.id, row.userId)`, and only `(leaver row, leaver)` and
  `(recipient row, recipient)` occur. `user_providers` rows are unchanged after the copy. A
  `lost` repoint deletes its upload. A superseded pending ref at the target leaves one ref.

Existing tests: on inspection, the by-record-owner loop and `account-deletion-every-table.test.ts`
(~605) name the leaver on the photo row, and the hand-over-gone case has a recipient with
storage, so all of them keep `photos_elsewhere` unchanged. The one ref whose recipient had no
storage, `account-deletion-two-connections.test.ts` (~1486), now gives that recipient storage so
the test keeps proving that a ref committed while the purge waits still blocks it.

The **AC8** cases are added to the existing `account-deletion-two-connections.test.ts` suite
(Postgres only, `skipIf(!POSTGRES_LOCK_TEST_URL)`, already in `test:postgres-locks`), reusing its
holder, blocker and `pg_blocking_pids` helpers.
- **Repoint first**: `repointToRecipient` runs with a gate after its L1 and L2 lock statement and
  keeps its transaction open. The purge starts, and a gate polls `pg_blocking_pids` until the
  purge waits on the repoint. The repoint commits → `purged`, with one ref at the recipient.
- **Purge first**: a blocker holds a session row `FOR SHARE`, so the purge waits after taking the
  provider lock. `repointToRecipient` starts, and the gate waits until its pid is blocked by the
  purge. The blocker commits → the purge returns `photos_elsewhere` and rolls back, then the
  repoint commits, leaving one ref at the recipient. A no-storage variant gives `purged`, with
  the repoint `lost` and zero refs.
- Both orders: `pg_stat_database.deadlocks` is unchanged, and `count(*)` of refs per photo is ≤ 1
  and as expected.

## Alternatives rejected

- **Copy inside the purge transaction**: network I/O under S2a's locks (see the "why" in §3).
- **Insert a new ref, then delete the leaver's**: two rows, so a window with a double ref or (on
  a failed delete) a stray one. An in-place repoint is one row throughout.
- **Reuse the transfer hand-over flow (`photo_hand_overs` and the sync worker)**: that flow is
  tied to accepted transfers with `copy_photos` and a 7-day patience window, and it creates
  pending refs that the sync worker fills. It doesn't cover a ref whose hand-over row is gone,
  or `copy_photos = false`. Widening it would change transfer behaviour, which is out of scope.
- **Re-seal the leaver's credentials for the recipient**: forbidden by #1568 (AAD per owner).

## Rollout and reversal

There is no flag. The deletion request route exists, but nothing in the UI reaches it before
vr-0w3o. Reverting the code restores S2a's block. Refs already repointed stay valid: they are
ordinary active refs in the recipient's own storage. Drops can't be undone, which is why the
**no storage** class is drawn narrowly (Q2).

## Open questions for the TPM

- **Q1**: Accept the copy attempt just before the locked transaction, with the decision made
  under the locks (§3), instead of network I/O inside it?
- **Q2**: "No connected storage" includes a recipient whose only storage is `disabled`, or is
  photo-only (Google Photos) for a PDF. Both drop at the purge. The alternative is to block
  those too, which would leave the purge blocked until the recipient changes their setup.
- **Q3**: A source download that fails forever (the leaver revoked the app at Google, or the
  object was deleted by hand) blocks the purge forever under AC3(a). Accept for this slice,
  with a follow-up?

## Out of scope (follow-ups)

- vr-y3cg: a grace-period notice asking recipients to connect storage.
- Making a permanently blocked purge visible to admins (Q3), and classifying "source object
  missing" as unrecoverable.
- Cleaning up an orphan object left by a crash between upload and repoint.

## Decisions

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Recipient = `photoEntityOwner()` (S2a's expression), exact query in §1 | two-way | Code only. This is what AC1 specifies. | nothing |
| D2 | The purge's copy attempt runs just before its transaction. The decision is made under S2a's locks. | two-way | Move the repoint into the purge transaction: about 20 lines, no data impact | nothing |
| D3 | "No connected storage" = no non-disabled storage row accepting the MIME type. A recipient in that class has their refs dropped at the purge. | **one-way** | Dropped refs can't be recovered once the leaver's provider row is gone | Recovering those photos later (Q2) |
| D4 | Repoint the existing ref row in place, and delete a superseded non-active ref at the target in the same transaction | two-way | Code only. Refs stay valid either way. | nothing |
| D5 | New audit action `account.photos_dropped`: target = recipient, details `{count}` only | **one-way** | Stored audit rows keep the name. Renaming later needs a data migration of `audit_events`. | nothing |
| D6 | The odd class (photo row names a third account) keeps blocking, as today | two-way | Code only | nothing |
| D7 | `PHOTO_COPY_BATCH = 200` refs per account per run, on the daily job | two-way | A constant | nothing |
| D8 | Photo rows stay when their refs are dropped | two-way | Deleting them later is possible. Keeping them loses nothing. | nothing |
