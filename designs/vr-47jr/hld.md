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
| **safe** | `exists (select 1 from photo_refs o join user_providers ou on ou.id = o.provider_id where o.photo_id = r.photo_id and ou.user_id = OWNER(p) and o.status = 'active' and ou.status not in ('needs_reauth', 'error'))` | skip | cascades with the leaver's provider (no loss: the recipient already holds an active copy) |
| **odd** | not safe and `p.user_id <> OWNER(p)` | skip | blocks with `photos_elsewhere`, as today |
| **copyable** | not safe, not odd, and `RECIPIENT_HAS_STORAGE` | copy | gets one more copy attempt; any still left blocks with `photos_elsewhere` |
| **no storage** | not safe, not odd, and not `RECIPIENT_HAS_STORAGE` | skip | dropped with the leaver's providers and counted in the audit |

```sql
-- RECIPIENT_HAS_STORAGE :=
exists (select 1 from user_providers s
  where s.user_id = OWNER(p) and s.domain = 'storage' and s.status <> 'disabled')
```

**No storage** therefore means no non-disabled storage row at all (TPM ruling, round 4). Any
non-disabled storage blocks with `photos_elsewhere` and never drops: storage in `error` or
`needs_reauth`, and photo-only storage (Google Photos) for a PDF. The user can fix each of
these (reconnect, or connect storage that takes the file), so the photos stay recoverable. This
matches the existing hand-over queue (`queueHandOverCopies`: domain storage, not
`disabled`). For the same reason an active copy in `error` or `needs_reauth`
storage doesn't make a row **safe**: that storage rejects reads now, so the row stays copyable
and blocks until the recipient reconnects or another target takes the copy.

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
   due; due accounts get their attempt from the purge. Each account is handed on as a
   **request** `(id, deletion_due_at)`, and every later check is bound to that pair.
2. For each request, run `copyLeaverPhotos(request, now, limit)`: the recipient query filtered to
   the **copyable** class and to refs that name a stored object (`r.status = 'active' and
   r.storage_ref <> ''`: a `pending` or `failed` ref has nothing to read), keyset-paged by `r.id`, at most `PHOTO_COPY_BATCH = 200` refs per
   account per run. The page starts after a **cursor** kept per request in memory (the last
   ref id the previous run attempted); a page shorter than the limit clears it, so the next run
   starts from the first ref again. The purge's attempt (§3) uses and advances the same cursor,
   so a due account that stays blocked moves on past its failing refs from one daily run to the
   next and wraps to the start after its last page. Each `copyPhotosForPendingDeletions` run
   first drops only the cursors whose account is gone or no longer has that request
   (`deletion_due_at` null, or a later request with a new due time, whose cursor nothing reads
   again); a due account keeps its cursor. The cursors are checked against one read of the
   accounts that have a deletion request (`users where deletion_due_at is not null`, on
   `users_deletion_due_idx`), which binds nothing per cursor, so any number of cursors stays
   under the bind limit. A full page of refs that keep failing therefore can't starve
   the refs after it: they get their attempt on the next run, and the failing ones come round
   again after that. A restart loses the cursor, which only means starting from the first ref.
3. Per ref, outside any transaction:
   1. **Checkpoint.** One statement: a read of the leaver's `users` row with an `exists` on the
      ref and, when a target is given, that target's `user_providers` columns as scalar
      subqueries by id, so the request, the ref's owner and source, and the destination come
      from one snapshot and nothing can commit between them before provider I/O starts. The
      request still has the same `deletion_due_at` (else **cancelled**), and the ref is still at
      the leaver's provider with the same `storage_ref` that was read (the object that is, or
      will be, downloaded), `OWNER(p)` is still the selected recipient and the row is still
      **copyable** (else **moved**). Moved skips the ref with no further provider call; cancelled
      also stops the rest of that account's batch. The checkpoint runs here, again immediately
      before the download (step 3) and again immediately before each upload (step 5), after
      every awaited preparation, so a cancelled request, a car that changed hands, or a photo
      whose other source ref was copied a moment ago (two leaver refs for one photo: primary and
      backup) never starts a new external call. This also covers append-only storage (Google
      Photos), whose delete is a no-op: no upload starts once ownership has moved.
   2. **Default lookup.** `registry.getDefaultProvider(recipient, category)`, the call the
      recipient's photo endpoint makes first. If it throws anything but `ValidationError` or
      `NotFoundError` (unreadable credentials, say), the endpoint would fail before it looked
      for a ref, so the ref is skipped this run: no download, no upload, the purge blocks and
      retries. A clean lookup, or none (`ValidationError`/`NotFoundError`: no default, or
      it is turned off or gone), goes on.
      **Targets**, tried lazily in order: the recipient's default storage for the category
      first, then their other storage oldest first. A spare is reached only after a clean
      lookup (or no default), when the default refuses the MIME type, fails its upload, or is
      unhealthy; a default that throws while it opens in this loop ends the candidates. Only storage whose status is not
      `disabled`, `needs_reauth` or `error` is a target, and one that already holds an
      active ref for this photo is left out. Each target is opened on its own when its turn
      comes (`registry.createProviderInstance(row)` for a row read for the recipient, which
      decrypts it under the recipient's own AAD, then `resolveProviderFolderPath`); a spare
      that fails to open is logged at warn and the next is tried, and one that doesn't accept the
      MIME type is passed over. The opened row is kept as the **destination snapshot**. No target
      at all means skip, before any download.
   3. `source = registry.getProvider(fromProviderId, leaverId)`. This decrypts the leaver's row
      under the leaver's own AAD. Checkpoint, then `bytes = source.download(…, { maxBytes:
      MAX_FILE_SIZE })` inside `withTimeout(…, OPERATION_TIMEOUTS.DOWNLOAD)`.
   4. For each opened target in turn: checkpoint, which also compares the target's current
      `user_providers` row with the destination snapshot it was opened from (same recipient,
      `storage`, not `disabled`, `needs_reauth` or `error`, same `provider_type`, `config` and
      `credentials`: the check the repoint transaction makes, read without locks, in the same
      statement as the request and ownership check). A target
      that has become unhealthy, or whose settings were edited in place since it was opened (a
      bucket switched while the source downloaded), is skipped, so no byte goes to the old
      settings. Then step 5.
   5. `stored = dest.upload(…)`. If it throws, log at warn and try the next target. Once an
      upload succeeds, no other target is tried for that ref in this run, whatever follows. A
      failed target is never grounds to drop: if every target fails the ref stays and the purge
      blocks. The hand-over queue's `copyTarget` is unchanged.
   6. **Checkpoint before read-back.** The same checkpoint, with the destination snapshot
      comparison, runs once more after the upload returns. Cancelled, moved or an unusable
      target deletes the upload (best effort) and starts no read-back; cancelled also stops
      that account's batch, so no later download or upload starts. If the checkpoint itself
      throws (a dropped DB connection), the repoint has not started, so the upload is known to
      be unreferenced: it is deleted (best effort) and the error is logged as in step 9.
   7. **Read-back.** `dest.download(stored)` through the recipient's own instance, and its
      sha256 compared with the source bytes'. A failed read (a bucket that allows PutObject but
      denies GetObject, say) or a mismatch deletes the upload (best effort) and leaves the ref.
   8. Run the **repoint transaction** with the snapshot. If it reports `lost`, or throws before
      its writes finished (a lock or a statement failed, so the transaction rolled back), call
      `dest.delete(stored)` (best effort, logged on failure) through the same instance, so the
      cleanup reaches the storage that took the bytes, and leave the ref for the next run.
      If it throws **after** its writes finished, the commit's outcome is unknown (Postgres can
      commit and then lose the connection before it acknowledges `COMMIT`). The error becomes
      `RepointNotConfirmed` and the upload is **kept**: if the commit landed, the recipient's
      only ref points at it; if it didn't, the ref is still at the leaver's storage, the purge
      blocks on it and the next run copies again, leaving one orphan object at the recipient.
   9. Any error is caught per ref and logged at warn (ref id, photo id, error code; never the file
      name). The ref stays as it was, and the loop moves on.

**Repoint transaction** (`repointToRecipient`, one `asyncDb.transaction`). One lock statement
first (`lockAll`, one CTE per row, each waiting on the one before):

```sql
select 1 from vehicles where id = :carOfTheRecord                 FOR SHARE   -- R1 (car-based records only)
select 1 from user_providers where id = :target                  FOR SHARE   -- R2a
select 1 from user_providers where id = :source                  FOR SHARE   -- R2b
select 1 from users where id = :leaver                            FOR SHARE   -- R3
select 1 from photos where id = :photoId                          FOR SHARE   -- R4
select 1 from photo_refs where id = :refId                        FOR UPDATE  -- R5
```

Then, under those locks, `lost` unless all of these hold:
- the **still waiting** read of step 3.1 (same request, ref still at the leaver's provider with
  the downloaded `storage_ref`, still `active`, same recipient, still copyable; this covers a cancelled request and a changed owner);
- the destination row still exists, still belongs to the recipient, is `storage`, isn't
  `disabled`, `needs_reauth` or `error` (read under R2a, so a health check can't flip it
  before the commit), and has the same `provider_type`, `config` and `credentials` as the snapshot (an
  S3 bucket edited in place during the upload makes the copy `lost`; token refreshes don't
  rewrite `credentials`, so they don't);
- no active ref for the photo is at the target.

Then the writes:

```sql
delete from photo_refs where photo_id = :photoId and provider_id = :target     -- a pending or failed hand-over ref
insert into photo_refs (id, photo_id, provider_id, storage_ref, external_url, status, retry_count, synced_at)
  values (:newId, :photoId, :target, :stored.externalId, :stored.externalUrl, 'active', 0, :now)
delete from photo_refs where id = :refId                                        -- cascades its photo_hand_overs row
```

- **Same ref lifecycle as a finished hand-over.** The recipient gets a new ref row, and the
  leaver's ref is deleted with its `photo_hand_overs` row, exactly what `finishHandOvers` does
  when the sync worker completes a hand-over. In one transaction there is never a moment with
  zero or two refs for the photo at these two providers. Because the recipient's ref has a new
  id, a hand-over cleanup that already selected the leaver's ref id deletes nothing, and a
  later transfer from the recipient creates its own hand-over row for the new ref
  (`accept-records.ts`'s `not exists (… hx.ref_id = hr.id)` sees none).
- **Leaver's object untouched.** No `delete` call is made on the source provider. The leaver's
  object stays until the account's storage goes with the purge, as it does today.
- **Credentials.** Each provider row is opened only by `getProvider(id, itsOwner)`.
  `user_providers` rows are never updated, copied or re-sealed. No credential leaves its row.
- **Idempotent.** A copied photo has no ref at the leaver's storage any more, or the recipient
  holds a readable copy, so a second run gets zero rows and makes zero provider calls.
- **Resumable.** Each ref commits on its own, and the cursor moves on past failures. A crash
  between upload and repoint leaves one orphan object in the recipient's storage and an
  unchanged ref, and the next run copies again. That is a duplicate file, never a loss.

### 3. Purge (AC3)

`tryPurge(request, now)` becomes:

1. `await copyLeaverPhotos(request, now)`: **the one more copy attempt** (a). Same code as the
   grace step, outside the purge transaction.
2. `purgeAccount(userId, now)`. S2a's transaction and lock order are unchanged up to the
   sessions (`holdRoleManagers` → prefs share → own cars update → cars with its expenses no key
   update → shares share → **leaver's `user_providers` update** → roles → reminders → `users`
   update → sessions). Where S2a checked its first `photos_elsewhere` branch, the purge now
   first asks whether **any** ref sits at the leaver's storage (one `limit 1` read). Its
   provider rows are already held `FOR UPDATE`, and a new or moved ref needs `FOR KEY SHARE`
   on its provider row through the foreign key, so that answer can't change before the commit.
   None means nothing to copy or drop: no recipient lock, no classification, and the purge
   sends exactly S2a's statements (c). Otherwise it
   **locks what the decision reads**, each in turn:
   - the recipients' `storage` rows in `user_providers`, `FOR SHARE`, by id (a provider can't
     be enabled, edited or removed under the decision);
   - the recipients' `users` rows, `FOR UPDATE`, by id (inserting a provider takes `FOR KEY
     SHARE` on its owner's row through the foreign key, so no recipient can connect new storage
     until the purge ends);
   - the photo rows of those refs, `FOR SHARE`, by id (a transfer can't move them to another
     owner).

   Then **one classification query** reads every ref at the leaver's storage on another
   account's record, with two flags per row: waits (copyable or odd) and drops (no storage).
   Both the blocker and the audit come from that one result, so they can't disagree:
   - any row that waits → `photos_elsewhere`. The transaction rolls back, nothing is written,
     and the daily job retries tomorrow (a). This also covers a ref committed after step 1
     while the purge waited on its locks.
   - S2a's second branch (a photo row naming the leaver on another account's record) → still
     `photos_elsewhere`.
3. In `removeAccount`, before `removeItsPhotosAndStorage`: from that same result, count the
   **no storage** rows per recipient (`count(distinct photo_id)`). For each recipient, insert
   one `audit_events` row with action `account.photos_dropped`, actor kind `system`, actor null,
   target type `user`, target id = the recipient, details `{"count": n}`. No file name, entity id,
   storage ref or leaver id goes in it (b). Those refs are then removed by the existing
   `delete from user_providers where user_id = :leaver` cascade, together with **safe** refs.
   The locks above hold until that cascade commits, so the decision is still true when it runs.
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

Every transaction that touches these rows takes them in one order: **cars → `user_providers`
→ `users` → photos → photo refs**. The purge (S2a) takes its cars, then the leaver's providers
`FOR UPDATE`, then the leaver's `users` row, and only deletes photos and refs (through the
cascade) at the end. The repoint takes R1 (the record's car) before R2 (both providers, the
source and the **target**), then R3 (the leaver's `users` row), R4 (the photo) and only then R5
(the ref). R2 takes the target's row (R2a) before the source's (R2b). Both are `FOR SHARE`,
and the leaver's purge takes the recipients' rows only `FOR SHARE`, so holding R2a while
waiting on R2b adds no cycle with it. The recipient's own purge running at the same time on
another instance is the known residual below. Its writes then need `FOR KEY SHARE` on the target provider and the photo for the new
ref's foreign keys, which it already holds. So the repoint never holds a ref while waiting for
a provider, a car or a user row.

The purge's new recipient locks come after the leaver's own rows, in the same order
(providers `FOR SHARE` → users `FOR UPDATE` → photos `FOR SHARE`), and none of them is
`FOR UPDATE` on a row the repoint takes before it.

| Order (Postgres) | What happens | Result |
|---|---|---|
| Repoint holds its locks, then the **leaver's** purge starts | The purge's `user_providers … FOR UPDATE` waits on R2 (or its car lock waits on R1, if the leaver has expenses on that car). The repoint commits; the purge's check sees no ref at the leaver's storage. | One ref, at the recipient. `purged` (if nothing else blocks). |
| The leaver's purge holds its locks, then the repoint starts | The repoint waits on R2 (holding at most the car share and the target's share, which the purge only takes `FOR SHARE`). If the purge proceeds, R2 finds the source row gone and the check returns `lost`, and the upload is deleted. If the purge blocks (copyable), it rolls back and the repoint commits. | No lost or double ref. No deadlock. |
| Repoint holds its locks, then the **recipient's** purge starts | The recipient's purge takes its own cars `FOR UPDATE` first and waits on R1. The repoint commits; the recipient's purge then deletes the recipient's photo and its new ref with the account. For records without a car (insurance), the recipient's purge waits on R2 at its providers instead. | One ref until the recipient goes, then none. No deadlock. |
| The recipient's purge holds its locks, then the repoint starts | The repoint waits on R1 (or R2) holding nothing the purge needs. The purge deletes the photo and its refs and commits; the repoint finds them gone: `lost`. | No ref, no deadlock. Before this round the repoint locked the ref before the target provider's key share, which was a cycle with this purge. |
| The recipient disconnects the target during a repoint | The disconnect route locks the provider `FOR UPDATE` before it deletes its refs, the same order as the repoint: whichever is first, the other waits. If the disconnect goes first, R2 finds the target gone: `lost`. | No ref left on a deleted provider. |
| A transfer of the recipient's car during a copy | The transfer locks the car (`no key update`) before it moves the photo rows; the repoint's R1 conflicts with it. Whichever is second re-reads after the other commits: the repoint sees a new owner (`lost`), or the transfer moves a photo whose ref is already at the recipient's storage and creates its own hand-over row for it. | The photo's ref never ends up in a former owner's storage. |
| The leaver cancels during a copy | `cancelDeletion` updates the leaver's `users` row, which R3 holds `FOR SHARE`. If the cancel commits first, the check sees a different `deletion_due_at`: `lost`. | No copy is committed for a cancelled request. |
| Two copiers (two instances) on one ref | The second waits on R5, then finds the ref gone: `lost`, and it deletes its upload. | One ref. |
| A recipient connects storage during the purge | The insert waits on the purge's `FOR UPDATE` of the recipient's `users` row. | The purge's drop, and its audit row, describe what was true when it committed. |

On SQLite, `rowLock()` and `lockAll()` are no-ops and the async driver serialises transactions
on its one connection (`async-sqlite.ts` queue), so the repoint and the purge can't interleave.

Known residual: two purges running at once on two instances, where each account holds photos
for the other, can each wait on the other's providers. Postgres detects it, aborts one, and
that purge is counted `failed` and retried on the next run; nothing is written. The same shape
already exists in S2a for two accounts with expenses on each other's cars.

### 5. Failure handling

| Failure | Grace step | Purge |
|---|---|---|
| Recipient has no storage, or only disabled storage | skip | dropped, with an audit row per recipient |
| Recipient's only storage is in `error` or `needs_reauth`, or is photo-only (Google Photos) for a PDF | skip: never a target | blocks (`photos_elsewhere`), retried daily, until the recipient fixes their storage |
| The recipient's only active copy is in storage that `needs_reauth` or is in `error` | that copy doesn't count as safe; another target is tried, else skip | blocks (`photos_elsewhere`), retried daily, until the recipient reconnects |
| The recipient's default lookup throws anything but `ValidationError`/`NotFoundError` (unreadable credentials, bad config) | skip the ref: no download, no upload | blocks, retried daily |
| A spare fails to open | logged at warn, the next target is tried; with none left, skip | blocks, retried daily |
| A target turns `disabled`, `needs_reauth` or `error`, or its settings are edited in place, before its upload | not written to; the next target is tried | the locked check decides as usual |
| The checkpoint after a successful upload throws (DB connection lost) | the repoint hasn't started, so the upload is deleted (best effort); the ref stays, logged at warn | blocks, retried daily |
| Source download fails (leaver's credentials revoked, object missing, timeout) | ref unchanged, logged at warn; the cursor moves on | blocks, retried daily; the purge's attempt moves the same cursor on (see risk R2) |
| Upload fails at one target (credentials, quota, timeout) | the next target is tried; if all fail the ref is unchanged | blocks, retried daily |
| The copy can't be read back through the recipient's storage, or reads back other bytes | the upload is deleted (best effort), the ref stays, no other target is tried | blocks, retried daily |
| The destination changed during the upload or the read-back (edited, disabled, needs signing in again, in error, removed) | the checkpoint before read-back, or else the locked check (`lost`); the upload is deleted through the instance that wrote it; no other target is tried | the locked check decides as usual |
| The repoint transaction loses, or throws before its writes finished (rolled back) | the upload is deleted (best effort), the ref stays, no other target is tried this run | the locked check decides as usual |
| The repoint throws after its writes finished (commit not acknowledged) | the upload is kept (`RepointNotConfirmed`, logged at warn): never delete an object a committed ref may point at | committed: no ref waits, the purge proceeds and the recipient reads the kept copy; not committed: blocks, retried daily, one orphan object at most |
| The leaver cancels while an upload succeeds | the checkpoint before read-back sees it: no read-back, the upload is deleted (best effort), the batch stops | n/a |
| The source ref names no stored object (`pending` or `failed`, or an empty `storage_ref`: a backfill still filling it) | never a copy source: no download, no upload | as S2a today: with recipient storage it waits (`photos_elsewhere`) until it is filled and copied, or the recipient holds a readable copy from another ref, which makes it **safe** |
| The source ref changes its `storage_ref` or leaves `active` after it was read | the next checkpoint, or the locked check (`lost`), refuses it: nothing uploaded, or the upload is deleted | the locked check decides as usual |
| The process dies mid-copy | at most one orphan object at the recipient | the next run redoes it |
| The leaver cancels during grace | the next checkpoint (before every download and upload) stops that account's batch, so no new download or upload starts, and no copy commits after the cancel. Refs already copied stay at the recipient: nothing is lost, and the leaver's object still exists. | n/a |

No copy failure flips the `session_cleanup` job status. A blocked purge doesn't flip it today
either. The existing `Account deletion stays blocked` info log names the reason.

### 6. The #1568 conditions

Issue #1568 can't be read from this sandbox. These are the conditions as the ticket restates
them, each with where it is kept.

| Condition | Kept by |
|---|---|
| The leaver's provider row isn't kept or transferred | No `user_providers` write at all. The purge deletes the leaver's rows exactly as S2a does. |
| Credentials decrypted only under their owner's AAD, nothing re-sealed | `getProvider(fromProviderId, leaverId)` for the read, `createProviderInstance(row)` on a row read with `getProvidersByDomain(recipientId, 'storage')` for the write. No credential column is read outside `createProviderInstance`. |
| A recoverable photo is never dropped | Only the **no storage** class drops, decided by one classification under locks that keep it true until the cascade. Copyable and odd rows block and retry. Safe rows already have an active copy in the recipient's readable storage. |
| A drop is recorded, without names or content | One `account.photos_dropped` row per recipient, holding only `count`. |
| Under S2a's locks, no new deadlock | §4 (one order: cars → providers → users → photos → refs, for the leaver's purge, the recipient's purge, transfers and disconnects), and AC8's two-connection tests assert `pg_stat_database.deadlocks` is unchanged in each order. |
| Nothing user-visible until vr-0w3o | No route, response, notification or frontend change. The new audit action has no frontend label, the same as `account.deleted` today (the admin list falls back to the key). |
| No new self-hoster configuration | Only `download`, `upload` and `delete` on existing providers (AC11: not blocked). |
| Schema additive or none, backup unchanged | None. No migration, and no backup format or fixture change (AC9). |

### 7. Files

- New `backend/src/api/auth/deletion-photo-copy.ts`: `photoEntityOwner`, class fragments,
  recipient query, the purge's recipient locks and single classification, `copyLeaverPhotos`,
  `repointToRecipient`, `copyPhotosForPendingDeletions`.
- `backend/src/api/auth/deletion-purge.ts`: imports the above, the blocker split, the drop
  audit from the same classification, and the `tryPurge` attempt.
- `backend/src/api/auth/session-purge.ts`: the grace step.
- Outside the auth folder (granted in round 2):
  - `backend/src/api/audit/audit-log.ts`: `'account.photos_dropped': ['count']`, added to
    `SYSTEM_AUDIT_ACTIONS` (the route-map test needs every action to be used).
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
- Round 3 regressions: the copy replaces the ref with a new id and no hand-over row, and the
  recipient can hand the car on with photos (the next owner reads them); a cleanup holding the
  old ref id can't remove the copy; a car that changes hands during the download makes no
  upload, and during the upload makes the copy `lost` with the upload removed; storage edited
  during the upload makes it `lost`; a cancelled request starts no further download or upload;
  a failing default falls through to the recipient's other storage; one photo held in two
  leaver storages is uploaded once; a full batch of failing refs doesn't starve the next ref,
  and stays retryable; an active copy in `needs_reauth` storage doesn't count as safe.
- Round 4 regressions: a request cancelled while its storage opens makes no download or upload
  for the rest of the batch; one cancelled after a refused upload makes no upload at the next
  storage and no later download; a car that changes hands while the recipient's storage is
  prepared gets no upload, with a delete that does nothing (append-only); a fallback that fails
  to open doesn't keep the copy from a healthy default; storage in `needs_reauth` or `error` is never written to and the
  purge waits; a run drops the cursor of a cancelled request; a recipient whose only storage is
  in `error`, or is Google Photos for a PDF, blocks the purge and nothing is dropped.
- Round 5: a default turned off leaves the copy to a spare that the recipient's endpoint reads
  after the purge; a default that throws while opening gets no copy anywhere and the purge
  waits; a target that needs signing in again before its upload isn't written to; one that
  needs signing in again or is in error by the repoint doesn't take the ref, its upload is
  removed and no spare is tried; a repoint that throws after an upload removes it and tries no
  spare; a copy that can't be read back, or reads back other bytes, is removed and the ref
  stays; on the scheduled path, a ref behind 200 failing ones is copied within two runs.
- Round 6: a repoint whose commit isn't acknowledged keeps its upload, and the recipient reads it
  after the purge; a request cancelled during a successful upload reads nothing back, removes
  the upload and starts no later download; a leaver with no ref at its storage takes none of the recipient locks, so S2a's
  lock-order tests (`account-deletion-lock-order.test.ts`, `split-former-member.test.ts`) keep
  their exact lists.
- Round 7: storage whose settings change while the source downloads gets no upload; settings
  changed during the upload are caught by the checkpoint before read-back, and during the
  read-back by the locked check; a target that needs signing in again or is in error during the
  read-back reaches the locked check, which refuses it; a checkpoint that throws after an upload
  removes that upload.
- Round 8: the checks right before the upload and right before the read-back are each one
  statement that reads the request, the ref's owner and the target storage (traced with
  `traceStatements`); the locked repoint makes the same check under its locks.
- Round 9: a `pending` or `failed` ref, or one with an empty `storage_ref`, on the leaving
  storage is never copied, and the recipient reads the real photo after the purge; a source ref
  whose `storage_ref` changes, or that leaves `active`, after its download gets no upload, and
  during the read-back doesn't take the repoint and its upload is removed; a run looks its
  cursors up in one statement whose text doesn't grow with the number of cursors.

Existing tests: on inspection, the by-record-owner loop and `account-deletion-every-table.test.ts`
(~605) name the leaver on the photo row, and the hand-over-gone case has a recipient with
storage, so all of them keep `photos_elsewhere` unchanged. The one ref whose recipient had no
storage, `account-deletion-two-connections.test.ts` (~1486), now gives that recipient storage so
the test keeps proving that a ref committed while the purge waits still blocks it.

The **AC8** cases are added to the existing `account-deletion-two-connections.test.ts` suite
(Postgres only, `skipIf(!POSTGRES_LOCK_TEST_URL)`, already in `test:postgres-locks`), reusing its
holder, blocker and `pg_blocking_pids` helpers. Each asserts `pg_stat_database.deadlocks` is
unchanged and the refs per photo are exactly as expected.
- **Repoint first, leaver's purge**: `repointToRecipient` holds its lock statement open behind a
  gate; the purge waits on it; the repoint commits → `purged`, one ref at the recipient.
- **Purge first, leaver's purge**: a blocker holds a session row, so the purge waits holding the
  leaver's providers; the repoint queues behind it; the purge returns `photos_elsewhere` and the
  repoint commits. A no-storage variant gives `purged` with the drop audit and the repoint `lost`.
- **Repoint first, recipient's purge** (the recipient is due too): the recipient's purge waits on
  the repoint's car lock; the repoint commits; the purge removes the photo with the account.
- **Purge first, recipient's purge**: the repoint queues behind the recipient's purge, which
  completes; the repoint is `lost`, no ref is left.
- **Storage connected during the purge**: the recipient's provider insert waits on the purge;
  the purge drops with one audit row, and the insert then lands.

## Alternatives rejected

- **Copy inside the purge transaction**: network I/O under S2a's locks (see the "why" in §3).
- **Repoint the existing ref row in place** (round 2): it kept the ref id, so the old hand-over
  row stayed attached to a ref now in the recipient's storage, which broke the recipient's next
  hand-over, and an in-flight cleanup holding that id could delete the copy. A new ref plus the
  delete of the old one, in one transaction, matches `finishHandOvers` and has neither problem.
- **Reuse the transfer hand-over flow (`photo_hand_overs` and the sync worker)**: that flow is
  tied to accepted transfers with `copy_photos` and a 7-day patience window, and it creates
  pending refs that the sync worker fills. It doesn't cover a ref whose hand-over row is gone,
  or `copy_photos = false`. Widening it would change transfer behaviour, which is out of scope.
- **Re-seal the leaver's credentials for the recipient**: forbidden by #1568 (AAD per owner).
- **A persistent copy cursor**: needs a column; the in-memory cursor gives the same progress
  with no schema change, and losing it on restart only restarts from the first ref.

## Rollout and reversal

There is no flag. The deletion request route exists, but nothing in the UI reaches it before
vr-0w3o. Reverting the code restores S2a's block. Copies already made stay valid: they are
ordinary active refs in the recipient's own storage. A revert can't bring back the leaver's
refs and hand-over rows the copies replaced; nothing needs them, since the recipient's ref serves
the photo and the leaver's object is still in the leaver's storage until the purge. Drops can't
be undone, which is why the **no storage** class is drawn narrowly (Q2).

## Open questions for the TPM

- **Q1** (answered in round 2: accepted): the copy attempt runs just before the locked
  transaction, with the decision made under the locks (§3).
- **Q2** (answered in round 4): "No connected storage" means no non-disabled storage at all.
  Only a recipient with no storage, or only `disabled` storage, has refs dropped. Photo-only
  storage for a PDF, and storage in `error` or `needs_reauth`, block with `photos_elsewhere`.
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
| D3 | "No connected storage" = no non-disabled storage row at all (MIME type not considered). A recipient in that class has their refs dropped at the purge. | **one-way** | Dropped refs can't be recovered once the leaver's provider row is gone | Recovering those photos later (Q2) |
| D4 | A copy inserts a new ref at the recipient's storage and deletes the leaver's ref and its hand-over row, in one transaction | **one-way** (per row) | A code revert stops new copies but can't restore the replaced refs or hand-over rows. Reads don't need them: the recipient's ref serves the photo. | Re-running a hand-over from the leaver's ref after a copy |
| D5 | New audit action `account.photos_dropped`: target = recipient, details `{count}` only | **one-way** | Stored audit rows keep the name. Renaming later needs a data migration of `audit_events`. | nothing |
| D6 | The odd class (photo row names a third account) keeps blocking, as today | two-way | Code only | nothing |
| D7 | `PHOTO_COPY_BATCH = 200` refs per account per run, on the daily job, from an in-memory cursor per request, shared with the purge's attempt and pruned at the start of each run only when the account is gone or no longer has that request | two-way | A constant and a map | nothing |
| D8 | Photo rows stay when their refs are dropped | two-way | Deleting them later is possible. Keeping them loses nothing. | nothing |
| D9 | A copy counts as safe only in storage that isn't `needs_reauth` or `error` | two-way | Code only; a stricter rule only blocks more purges | nothing |
| D10 | The purge locks the recipients' storage rows, `users` rows and the photos before it decides | two-way | Code only; the locks last for the purge transaction | nothing |
