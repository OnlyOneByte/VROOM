# One-pager: account deletion photo copy, S2b follow-up (vr-p37g)

Follow-up to the vr-47jr HLD (`designs/vr-47jr/hld.md`). It covers only the leftovers approved at
the vr-47jr re-plan. Code: `backend/src/api/auth/deletion-photo-copy.ts` and its test
`backend/src/api/auth/__tests__/account-deletion-photo-copy.test.ts`. No schema, API, UI, backup
or `db/` change, and no new behaviour beyond AC1 to AC7. Must merge before vr-vvck and vr-lyul.

## Problem

The grace-period copier (download from the leaver's storage, upload to the recipient's,
read back, repoint `photo_refs` in a locked transaction) had four loose ends:

1. If the repoint transaction's commit wasn't confirmed (`RepointNotConfirmed`), the copier always
   kept the upload, including when the transaction had in fact rolled back. That orphans an object in
   the recipient's storage. Deleting it unconditionally is worse: if the commit landed, the ref then
   points at a deleted object and the photo is lost.
2. A recipient-side ref with `status = 'active'` but `storage_ref = ''` (a hand-over that never
   stored anything) counted as "the recipient already has a copy". That suppressed the copy, and at
   the purge it let the leaver's ref cascade away with no copy and no drop audit row: silent loss.
3. The cursor prune (`forgetSettledCursors`) has to stay correct, and bind no list, with more resume
   points than one SQLite batch (`SQLITE_BATCH_SIZE`).
4. AC2, AC4 and AC5 (cancellation before the read-back, a single-statement final checkpoint, copy
   only from an active, stored source whose key hasn't changed) need explicit tests that hold them.

## What is already in place (from vr-47jr, kept as is)

- `checkpoint()` (`deletion-photo-copy.ts:281`) is one `SELECT … FROM users WHERE id = :leaver`.
  It reads `users.deletion_due_at`, and as scalar subqueries: `exists refStillWaits(...)` (same
  ref id, same source provider, same `storage_ref` as downloaded, source provider still the
  leaver's, `photoEntityOwner() = recipient`, `copyable()`) and the destination `user_providers`
  row's owner, domain, type, status, config and credentials. `copyOne` calls it right before
  `upload()`. `refusedBeforeRepoint` calls it right before the read-back `download()`. No other
  awaited query sits between it and the provider call. This covers AC4.
- `requestVerdict` returns `cancelled` when `deletion_due_at` is null or changed. Before the read-back
  that makes `settle` remove the upload (best effort, `removeUnusedUpload` logs and swallows) and
  leave the ref, and `copyLeaverPhotos` breaks the account's batch on `cancelled`. This covers AC2.
- `copyCandidates` and `refStillWaits` both use `copyable()`, which includes `namesAStoredObject()`
  (`status = 'active' and storage_ref <> ''`). `repointToRecipient` re-runs the same checkpoint
  inside the locked transaction (`stillTheSameMove`), so a changed `storage_ref` or status there
  means `lost`: no repoint, and the upload is removed. This covers AC5.
- `forgetSettledCursors` is one statement, `select id, deletion_due_at from users where
  deletion_due_at is not null`. It binds no per-cursor list; the in-memory map is filtered against
  the result. This covers AC3 without a code change.

## Changes

### AC1: delete an upload only on a known rollback or `lost`

`settle()`'s catch around `repointToRecipient`:

- `lost` returned, or any error other than `RepointNotConfirmed` (thrown before any write in the
  transaction, so the transaction rolled back): remove the upload, as today.
- `RepointNotConfirmed` (the writes ran and the commit outcome is unknown): call a new
  `mayReferenceUpload(written, photo)`. A plain read is not enough on Postgres: the COMMIT can still
  be completing on the server after the client lost the connection, and a read on another pooled
  connection would not see it yet. So the re-read first waits for the repoint's transaction to
  settle. `referencedOnceSettled` opens its own transaction, takes `FOR SHARE` on the leaver's
  source ref (the repoint holds that row `FOR UPDATE` and deletes it, so this waits until it
  commits or rolls back; on SQLite a new transaction already waits for the open one), then, in a
  new READ COMMITTED statement that sees the settled outcome, runs
  `select id from photo_refs where photo_id = :photo and provider_id = :target and storage_ref =
  :uploadedKey`.
  - No row: the transaction rolled back, so remove the upload (best effort).
  - A row: the commit landed, so keep the upload. The ref is readable.
  - The re-read itself throws, including a lock wait cut off by the connection's 30 s
    `statement_timeout`: the outcome is still unknown, so keep the upload and log it. An
    orphaned object is recoverable. A ref pointing at a deleted object is not.
- The error is rethrown in every case, so the batch logs it and the purge keeps waiting, as today.

### AC6: a recipient-side ref is "already copied" only when active and stored

Require `storage_ref <> ''` alongside `status = 'active'` in the three places that decide
"the recipient already holds a copy":

- `recipientHoldsReadableCopy()`, the SQL behind `copyable()`, `waitsOnACopy()` and `droppable()`.
  `deletion-purge.ts` takes its verdict from `othersPhotosAtItsStorage` (built from these), so it
  needs no edit of its own. An empty-key recipient ref now makes the leaver's ref `copyable` (the
  recipient has storage, so the purge's last copy attempt runs) or `droppable` (no storage, so it is
  counted in the drop audit row).
- `heldBy()`, used to skip destinations that already hold the photo, and `activeAtTarget()`, used in
  the locked repoint, both reuse `namesAStoredObject()`. An empty-key ref at the target is replaced
  by the repoint, as the existing pending-ref replacement already does.

### AC3, AC2, AC4, AC5: tests only

No code change. Tests are added or cited as listed below.

## Test plan (SQLite here, Postgres in CI via `postgres-suites.txt`)

| AC | Test (in `account-deletion-photo-copy.test.ts`) |
|---|---|
| AC1 | "a repoint whose commit is not confirmed keeps its upload, which the recipient then reads after the purge"; "a repoint whose acknowledgement is lost while its commit is still in flight waits for it, keeps its upload, and the recipient reads it after the purge"; "a repoint whose acknowledgement is lost while its transaction is still open waits for its rollback, then removes its upload, and the ref stays"; "a repoint whose acknowledgement is lost and whose transaction rolled back removes its upload, and the ref stays"; "a repoint whose acknowledgement is lost and whose ref cannot be read again keeps its upload". On a pooled Postgres server (`account-deletion-two-connections.test.ts`, run by `test:postgres-locks`): "a repoint whose acknowledgement is lost while it still holds its locks makes the re-read wait until it %s" (commits: upload kept, ref readable; rolls back: upload removed, ref stays), which also asserts the re-read is blocked behind the repoint's backend |
| AC2 | "a request cancelled during a successful upload reads nothing back, removes the upload and starts no later download" |
| AC3 | new: "with more resume points than one batch, a run forgets the cancelled ones and keeps the rest, in one statement that binds nothing" (`SQLITE_BATCH_SIZE + 1` cursors); existing "a run looks every resume point up in one statement…" |
| AC4 | "the last checks before the upload and before the read-back each read the request, the car owner and the storage in one statement"; "a car that changes hands during the upload…"; "a cancelled request starts no further upload or download"; "storage whose settings change during the %s…" |
| AC5 | "%s on the leaving storage is never copied" (pending with an empty key, failed, active with an empty key); "a source ref that %s once its bytes are downloaded is not uploaded" and "a source ref that %s during the read-back is not repointed, and the upload is removed", each with a changed key, a pending empty-key ref, and status-only changes to failed and to pending that keep the downloaded key |
| AC6 | new: "an active recipient ref with no key is not taken as the copy, so the purge copies the photo and the recipient reads it"; new: "an active ref with no key at the recipient side is counted in the drop audit row, not taken as a copy" |
| AC7 | `bun run type-check`, `bun run check`, and every existing vr-47jr test in the file stays green |

The new AC1 tests are titled "a repoint whose acknowledgement is lost and…", so they aren't
confused with the `lost` outcome.

## Decisions

| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Unknown commit outcome and a failing re-read means keep the upload (possible orphan) rather than delete it (possible dangling ref) | two-way: the ticket specifies "delete only if the ref doesn't reference that object" | one branch in `mayReferenceUpload` | nothing; orphans can be swept later |
| Re-read in its own transaction after a share lock on the source ref, matching by (photo, target provider, uploaded key) | two-way | one function; a lock wait is bounded by statement_timeout | nothing |
| Tighten "already copied" in the shared SQL fragment rather than adding a purge-specific check | two-way | revert three predicates | nothing; purge and copier stay on one definition |
| No code change for AC2, AC3, AC4 or AC5: vr-47jr already meets them, and they get tests | two-way | none | nothing |

## Risks and open questions

- A leaver-side ref that is `pending` with an empty key, on someone else's record, whose recipient has
  storage, is never `copyable` but still `waitsOnACopy`. The purge keeps waiting on it, as on dev;
  this ticket doesn't change that. If it should be dropped or audited instead, that's a follow-up,
  not this ticket.
- Orphaned uploads after a doubly unknown outcome are only logged, not swept. That's a follow-up if
  wanted.
- `deletion-photo-copy.ts` is 795 lines, against a file-size cap of 800. Any further growth needs a
  split (a follow-up), not an allowlist entry.
