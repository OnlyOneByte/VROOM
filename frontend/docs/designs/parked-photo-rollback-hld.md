# HLD: reliable photo rollback and orphan cleanup for parked-expense edits

Ticket vr-nzf, split from vr-1w3 (PR #3470). Status: **needs design approval** before a build
ticket starts. Area: frontend (offline outbox). No backend or schema change.

## 1. Problem

Editing a parked expense (`needsAttention && !synced && !serverId`) can replace its receipt photos.
`replaceParkedExpense` (`frontend/src/lib/utils/sync/expense-outbox.ts:434-490`) does this today:

1. If the vehicle or day changed, pick a new `clientId`; otherwise keep the old one (`:442-443`;
   the server replays a POST by `clientId` + vehicle, `backend/src/api/expenses/routes.ts:1063-1066`,
   so the key must stay stable when it can).
2. Read the old photos into memory (`previousPhotos`, `:448-451`). A failed read gives `null`, and the
   overwrite **still goes ahead**, with nothing to restore.
3. Overwrite the photos **in place** under `clientId` (`:452`).
4. Commit the row. On refusal (`not-parked` or `failed`), `undoPhotos` writes `previousPhotos` back
   and **ignores the result** (`:455-459`, `:478-485`). With a new `clientId`, the "undo" is
   `savePendingPhotos(newKey, [])`, a fire-and-forget delete (`outbox-photos.ts:38-40`).
5. After a commit with a new `clientId`, delete the old key, swallowing errors (`:486-488`).

What can go wrong:

- **Old photos not restored:** steps 2 and 4 can lose the only copy of the receipts the row still
  points to.
- **Orphans:** the new key after a refused commit (step 4), and the old key after a successful one
  (step 5). Orphans are never collected, and they count against the browser-wide quota
  (`queuedPhotoTotals` counts every array in the store, `outbox-photos.ts:51-56`), so they can block
  queueing for every account on the device.
- **Discard misses them:** sign-out (`stores/auth.svelte.ts:262-276`) and Settings › Device storage
  (`DeviceStorageCard.svelte:27` → `utils/device-data.ts:66-77`) delete only the photos that a
  queued row references (`takeOfflineQueue`, `expense-outbox.ts:504-514`; `outbox.ts:41-42`).

Why the earlier fixes failed review (vr-1w3 rounds 1-5): an undo journal must be replayed, and a
replay can overwrite a newer edit. A startup sweep of unreferenced keys can delete:

- photos that an older-build tab has saved but not yet committed (it writes photos first, then
  the row: `addOfflineExpense` `:412-416`, readings `odometer-outbox.ts:269-280`);
- another account's photos, because the store has no owner;
- photos that a legacy row references only by `id`, because `queuedClientIds` (`:232-236`) reads
  raw rows without the `clientId ?? id` fallback that `normalizeQueued` applies (`:317-328`).

## 2. Goals and non-goals

Goals:

- (G1) A refused or failed parked edit never leaves the row pointing at photos it didn't have
  before the edit.
- (G2) Every photo copy that this build writes and that ends up unreferenced is eventually deleted,
  and is never deleted while any row of any account, written by any build, can still reference it.
- (G3) Sign-out discard and device-data removal delete all of the account's photos, orphans
  included.

Non-goals:

- Changing how the server dedupes by `clientId`, or changing delivery.
- Collecting untagged blobs written by older builds. These are never deleted automatically (§5.6).
- Counting quota per account. This is a follow-up (§10).

## 3. Constraints we design around

| Constraint                                                                        | Where                                             | Consequence                                                                                                                                                                 |
| --------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Older builds open `vroom_offline_photos` at **version 1** with one store `photos` | `offline-outbox-db.ts:8-15`                       | No db version bump and no new object store: an old tab would get `VersionError` and lose every photo read and write. New records go in the same store, under prefixed keys. |
| Older builds treat a non-array value as "no photos"                               | `outbox-photos.ts:53-55,68-71`                    | Sidecar records (plain objects) are invisible to old builds' quota and loaders.                                                                                             |
| Older builds read and deliver photos by `clientId`                                | `expense-delivery.ts:112-122,368-381`             | The committed photos of any row an old build might send must sit under `row.clientId`. A separate `photoKey` per edit would make old tabs deliver no receipt.               |
| Older builds never send parked rows                                               | `getPendingExpenses`, `expense-outbox.ts:668-670` | While a row stays parked, its photos can be swapped without any tab uploading a half-state.                                                                                 |
| Older builds rebuild a replaced row from form fields                              | `replaceParkedExpense` `:466-475`                 | Fields they don't know (`photoStage`) are dropped when they edit. A drop counts as "a different edit won", never as "ours".                                                 |
| Old-build photo writes are not locked or tagged, and take seconds                 | add and replace paths above                       | Any delete must wait out a grace period far longer than one write window.                                                                                                   |
| IDB transactions can't await `crypto.subtle`                                      | the platform                                      | Hashes are computed before a transaction. Inside it we compare records written in the same store (`rev`, `hash`).                                                           |
| Readings share the store, keyed by `reading.clientId`                             | `odometer-outbox.ts:269,286-293`                  | References include every outbox kind.                                                                                                                                       |

## 4. Design overview

Replace "overwrite in place, then undo" with **stage, commit while parked, promote, un-park**.
Every step either leaves the old photos untouched or can be resumed from durable state, so no undo
is ever needed. Replace "sweep what's unreferenced" with **owner-tagged, two-pass, grace-period
collection**, which can only delete keys that this build wrote for the signed-in account.

```
form save ──► stage:<uuid> + meta ──► commit 1 (row: new fields, photoStage{key,rev}, still parked)
                                            │
                       lock vroom-photos:<clientId>
                                            ▼
                 promote: one IDB txn  stage:<uuid> ─► <clientId>,  meta:<clientId>.rev = rev
                                            │
                                            ▼
                 commit 2 (only if row.photoStage.rev === rev): clear photoStage, un-park
```

## 5. Design

### 5.1 Reference identity

One pure helper, `photoKeysOf(rawRow): string[]`, in `outbox-photos.ts`. It returns the photo keys
a stored row keeps alive:

- expense create: `clientId ?? id`. This is the same fallback as `normalizeQueued`, applied to
  **raw** rows, so legacy rows without `clientId` count. If `photoStage.key` is present, it is
  added too.
- expense change rows (`kind: update | delete`): none, because they carry no photos.
- reading rows: `clientId`.
- unknown shapes: `clientId` and `id` when they are strings. Erring toward keeping is the safe
  direction.

`referencedPhotoKeys()` collects `photoKeysOf` over **every** row source, of **every** owner:
`allOutboxRows()` (all IDB outbox keys: `<owner>`, `odometer:<owner>`, `reminders:`, `vehicles:`),
`scopedLocalRows()` (`vroom_offline_expenses:<owner>`), and the legacy unscoped
`vroom_offline_expenses`. If any source fails to read, the result is "unknown" and **no delete
runs**. Today's `deleteUnqueuedPhotos` (`expense-outbox.ts:238-249`) already returns early in this
case; the helper keeps that behaviour and replaces `queuedClientIds`. Every delete decision in
this design goes through it: discard, cleanup and refusal.

### 5.2 Account scoping

New-build writes tag each photo key with a sidecar `meta:<key>` in the same `photos` store,
written in the **same transaction** as the photos (`savePendingPhotos` gains an `owner` argument):

```ts
interface PhotoMeta {
	owner: string | null; // queue owner (user id) at write time
	kind: 'expense' | 'reading';
	rev: string; // uuid of the write that produced this content
	hashes: string[]; // SHA-256 hex per file, same order as the File[]
	writtenAt: number; // Date.now() at write
	retiredAt?: number; // set when this build's own commit stopped referencing the key
	orphanSeenAt?: number; // first cleanup pass that found it unreferenced (§5.5)
	orphanSeenHashes?: string[]; // hashes observed on that pass
}
```

Scoping rules:

- **Delete candidates** are only keys whose meta has `owner === signed-in owner`. An untagged key,
  or one tagged `null` (queued while signed out), is never a candidate for cleanup. It goes only
  when a discarded row of the owner references it, which is today's behaviour.
- **References** are browser-wide (§5.1). Another account's row keeps a key alive even if the key is
  tagged with this owner. This doesn't happen with uuid keys, but the rule costs nothing.
- `queuedPhotoTotals` skips `meta:` values already, because they are not arrays. `stage:` values are
  arrays and keep counting against quota while they exist, as they should.

### 5.3 Multi-tab and mixed-version safety

- **New-build tabs** serialise on a per-key Web Lock, `navigator.locks.request('vroom-photos:' +
key)`. The promotion, the retired-key delete, the cleanup delete of that key, and new-build
  delivery's `photos.slice(index + 1)` rewrite (`expense-delivery.ts:120`,
  `odometer-outbox.ts:292`) all take it, so none of them interleaves with another on the same key.
  `active-trip.svelte.ts:78-79` already uses the same pattern, including the fallback of running
  without a lock when `navigator.locks` is missing. Cleanup passes also take a browser-wide
  `vroom-photo-cleanup` lock with `ifAvailable: true`, so only one tab sweeps at a time.
- **Older-build tabs** take no lock and write no meta. Three things keep them safe:
  1. **Grace period.** Cleanup deletes a key only if two passes **at least 24 h apart** both find it
     unreferenced with the same content (§5.5). An old tab's photo-then-row window is seconds, so
     an in-flight old write always shows up as a reference or as changed content before the second
     pass.
  2. **Candidates are tagged keys only.** An old build writes only untagged keys, or overwrites a
     tagged key's content without updating its meta. Overwritten content changes the hash, which
     resets the pass (§5.4). So bytes that came from an old build are never deleted by cleanup.
  3. **Parked until promoted.** The row stays parked through the swap (§5.7), so an old tab can't
     upload a half-swapped row.
- **Old build edits the same parked row during our swap.** Its commit drops `photoStage`, so our
  commit 2 refuses (§5.4) and our stage key becomes a tagged orphan. Its own photos sit under its
  `clientId` and are never candidates. **Residual risk:** if our promotion lands between its photo
  write and its row commit, its row ends up with our photos. This needs the same parked row saved
  in two tabs of different builds within milliseconds. No data is lost (both sets were the user's),
  and the risk ends once old builds age out. It is documented, not claimed closed.

### 5.4 Retry and settle identity

- Each edit attempt gets `rev = crypto.randomUUID()`. It is written to the staged meta and to the
  row as `photoStage: { key: 'stage:<uuid>', rev }`.
- **Commit 2** (un-park) runs inside `changeQueue`. It applies only when the stored row has the same
  `id`, the same `clientId`, is still editable-parked, and has `photoStage.rev === rev`. Otherwise
  it returns `null` (no write), and the attempt counts as superseded.
- **Promotion** happens in one readwrite transaction on `photos`. It reads `stage:<uuid>` and
  `meta:stage:<uuid>` and checks `meta.rev === rev`, then puts the value under `clientId`, puts
  `meta:<clientId>` with the same `rev` and hashes, and deletes both stage records. Because the
  check and the swap are one transaction, a promotion retried late can't apply a stale stage.
- **Resume** runs on queue load (`loadOutbox`, `expense-outbox.ts:299-315`) and when the parked
  form opens. For each parked row with `photoStage`, under the key lock:
  - the stage exists and `meta:stage.rev === row.photoStage.rev`: promote, then commit 2;
  - `meta:<clientId>.rev === row.photoStage.rev` (promotion already done): commit 2 only;
  - neither (the stage was evicted or deleted): clear `photoStage`, keep the row parked, and set
    `attentionReason` to a new "photos need re-attaching" message. The old photos under `clientId`
    are untouched, and the form shows them.
    A row whose `photoStage` an older build dropped is never touched by resume, because it no longer
    has one.
- Nothing settles from an in-memory snapshot. Each decision rereads the row and meta, and compares
  `rev`. Timestamps are not used for this: `timestamp` survives edits (`:472`).

### 5.5 Replacement detection by content, and the two-pass collection

Content identity is the per-file SHA-256 of the bytes (`crypto.subtle.digest` over
`await file.arrayBuffer()`), stored in `meta.hashes`. Name, size, type and `lastModified` are never
the test. It is used in three places:

1. **No-op detection at save.** If the form's files hash to the stored `meta:<clientId>.hashes` and
   the `clientId` is unchanged, skip staging (today's `keepsStoredPhotos` path, now decided by
   content). Without meta (a key from an old build), hash the stored files once to compare.
2. **Cleanup.** A pass records `orphanSeenAt` and `orphanSeenHashes` in the candidate's meta. The
   second pass deletes the key only if it is still unreferenced, still tagged with the owner, at
   least 24 h has passed, and the stored bytes hash to the same `orphanSeenHashes`. Any difference
   clears both fields and starts over. The delete itself runs in one transaction that rechecks
   `meta.rev` and `orphanSeenAt`, so a concurrent new-build write (which always rewrites meta)
   aborts it.
3. **Old-build overwrite of a tagged key.** The stored bytes no longer match `meta.hashes`, so the
   meta is treated as untrustworthy. The key is dropped from candidates and the stale meta is
   deleted, which makes the key untagged and never auto-deleted.

Candidates are tagged keys that are either `stage:*` or carry `retiredAt`. A live `clientId` key
that is still referenced is never a candidate. A tagged `clientId` key that loses its reference
some other way (a discard that failed half-way) becomes one through `retiredAt`, which the discard
sets before it deletes.

When `crypto.subtle` is missing (not a secure context): no hashes are written, so there's no
no-op detection (always stage), and no cleanup deletes. Discard still works (§5.6).

When it runs: once per signed-in session after `offlineQueueReady()`, and at most once per 6 h,
tracked in localStorage `vroom_photo_cleanup:<owner>`. It stays off the critical path
(`requestIdleCallback` or `setTimeout`) and is best effort. A failure only delays collection,
because every delete is preceded by its checks.

### 5.6 Device-data removal and sign-out discard

`removeDeviceData(owner, { keepUnsynced })` (`device-data.ts:66-77`) and the sign-out path that
calls it gain one step, `discardOwnerPhotos(owner, keep)`. It runs after `clearOfflineQueue`
finishes, so the rows are gone first:

- It deletes every key whose meta has `owner === owner`, **and** every key that the owner's
  discarded rows referenced (today's list from `takeOfflineQueue` and `outbox.ts:41-42`), together
  with their meta.
- It skips keys in `referencedPhotoKeys()`. With `keepUnsynced: true`, the kept rows are still
  queued, so their photos survive automatically. With `false`, the rows are gone. If row removal
  failed (`takeOfflineQueue` returns `[]` on a failed write, `:511`), the rows are still there and
  their photos survive. No grace period applies here: the user asked to remove this account's data,
  and anything still referenced is skipped.
- If reading the references fails, it deletes nothing and records the owner in localStorage
  `vroom_photo_discards` (a list of owner ids). Every app start retries pending discards whoever is
  signed in, because the delete is scoped to the discarded owner's tags.
- The sign-out fallback `.catch(() => clearOfflineCaches(...))` (`auth.svelte.ts:271-273`) also
  records the pending discard, so a failed module load can't skip it.
- Untagged legacy orphans are reported, not deleted. `DeviceStorageCard` can show "N older photos
  on this device aren't linked to any entry" and offer a delete of exactly those, guarded by
  references. That UI is a follow-up, not part of this design's build.

### 5.7 The rollback story

`replaceParkedExpense(id, expense, photos)` becomes:

| #   | Step                                                                                                                                                                                              | If it fails or is refused                                                                  | State left                                                                           | User sees                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 0   | Find the parked row. Hash the form files. Decide new or same `clientId`. If the hashes equal the stored ones and the key is unchanged, go to the plain field commit (today's `keepsStoredPhotos`) | Not parked: `not-parked`                                                                   | unchanged                                                                            | "not parked" message (exists)                                                                                     |
| 1   | Write `stage:<uuid>` and its meta (owner, rev, hashes) in one transaction, after the quota check                                                                                                  | `failed`                                                                                   | Old photos and row untouched. Nothing written, or a tagged stage orphan              | "couldn't save" (exists)                                                                                          |
| 2   | Commit 1: row gets the new fields, `clientId`, `photoStage{key,rev}`, and **stays parked**                                                                                                        | refused: `not-parked`; error: `failed`. Then delete the stage under its lock (best effort) | Old row and photos untouched. At worst a tagged stage orphan, collected later (§5.5) | as today                                                                                                          |
| 3   | Promote under `vroom-photos:<clientId>` (one transaction, rev-checked)                                                                                                                            | resume later                                                                               | Row has the new fields, `photoStage` set, still parked, old photos under `clientId`  | `saved`, with a toast that photos are still being saved; the row stays in "needs attention" until resume finishes |
| 4   | Commit 2: clear `photoStage` and un-park, if `rev` still matches                                                                                                                                  | superseded (another edit won): stop; error: resume later                                   | Photos are new and consistent. Still parked until resume clears it                   | same as 3                                                                                                         |
| 5   | With a new `clientId`: set `retiredAt` on `meta:<oldClientId>`, then delete it under its lock                                                                                                     | ignored                                                                                    | Tagged retired orphan, collected later                                               | nothing                                                                                                           |

Properties:

- At every row, the row references either the old photos (steps 0-2) or exactly the photos staged
  for its own `rev` (steps 3-5). G1 holds without any undo write, so no undo journal exists to
  replay.
- Every leftover is a tagged `stage:` or retired key, which §5.5 collects. G2 holds.
- A crash between steps resumes from the row plus meta (§5.4).
- Reported outcomes stay the same as today: `ReplaceParkedResult` remains
  `'saved' | 'not-parked' | 'photos-unreadable' | 'failed'`.
- `photos-unreadable` (`photos === null`) is unchanged, except that it never overwrites anything.
- **Fix:** today a failed read of the old photos still lets the overwrite go ahead (§1, step 2).
  Under this design there is no overwrite before the commit, so the gap is gone.
- Plain `addOfflineExpense` and reading writes keep their order (photos, then row), but now write
  meta. A refused row write sets `retiredAt` before its best-effort delete, so a failed delete is
  collected later.

## 6. Contracts and data shapes (all device-local)

| Thing                                                              | Change                                  | Old builds                                                                                                                                                       |
| ------------------------------------------------------------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `photos` store values                                              | unchanged `File[]` under `clientId`     | unchanged                                                                                                                                                        |
| new keys `stage:<uuid>`                                            | `File[]`                                | counted in quota and otherwise ignored (they never ask for that key)                                                                                             |
| new keys `meta:<key>`                                              | `PhotoMeta` object                      | ignored (not an array)                                                                                                                                           |
| `OfflineExpense.photoStage?`                                       | `{ key: string; rev: string }`          | survives sync transforms (it isn't sent: `offlineExpenseToBackend` picks fields). Dropped when an old build edits the row, which the design treats as superseded |
| `attentionReason`                                                  | new message "photos need re-attaching"  | shown as text                                                                                                                                                    |
| localStorage `vroom_photo_cleanup:<owner>`, `vroom_photo_discards` | new                                     | ignored                                                                                                                                                          |
| BroadcastChannel `vroom_offline_outbox`                            | unchanged; commits 1 and 2 already post | unchanged                                                                                                                                                        |

Backups: the photo store is device-local and not in backup/restore, so `EXCLUDED_BY_DESIGN` is
not touched. No server schema, API or migration change.

## 7. Rollout

Each phase ships on its own and is safe if a later one never lands:

1. **Tagging and references.** `photoKeysOf` / `referencedPhotoKeys` (fixes the legacy `id` gap in
   today's `deleteUnqueuedPhotos`), meta on every new-build write, and `discardOwnerPhotos` with
   pending-discard retry. Deletes nothing new except tagged keys of a discarded owner, guarded by
   references.
2. **Staged parked edit**: stage, commit, promote, resume (§5.4, §5.7), plus the per-key lock in
   delivery's slice rewrite.
3. **Collection** (§5.5), behind a constant that is on by default. Ship it in the release _after_
   phase 1, so that tagged keys exist before any pass looks for them. The 24 h grace covers any
   mixed-version overlap after that.

Reverting: phases 2 and 3 revert cleanly in code. Rows left with `photoStage` behave like normal
parked rows in a build without phase 2 (the field is ignored), and their stage keys stay tagged
orphans for a later phase 3. Data written by phase 1 is additive.

## 8. Alternatives considered

| Option                                                                                                       | Why not                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep the in-place overwrite, make undo durable (a journal of previous photos), replay on start (vr-1w3 r1-3) | A replay can overwrite a newer edit made since (stale snapshot), and the journal entries are orphans of their own. Rollback can still fail, and roll-forward can't. |
| Startup sweep of unreferenced keys (vr-1w3 r4-5)                                                             | Deletes an older-build tab's pre-commit photos, and has no owner scoping. Fixed here by tag-only candidates and two passes with a grace period.                     |
| A new photo key per edit (`photoKey` on the row, separate from `clientId`)                                   | Old builds deliver by `clientId` (`expense-delivery.ts:374`) and would sync the row with no receipt, silently.                                                      |
| Always give the edited row a new `clientId`                                                                  | Loses server replay dedup (`routes.ts:1063-1066`) for a POST that may already have landed.                                                                          |
| Bump the db version and add a `meta` store                                                                   | Old tabs fail to open the db with `VersionError`: every photo read and write breaks.                                                                                |
| Un-park at commit 1 and promote lazily before delivery                                                       | An old-build tab could deliver the row with the old photos before promotion.                                                                                        |
| Compare receipts by name, size and `lastModified`                                                            | The review rejected it: a replaced photo can match on all three (the camera reuses `image.jpg`, and copies keep `lastModified`).                                    |

## 9. Decisions

| Decision                                                                                                    | Door                                                                             | Cost to reverse                                                                                     | Closes off                                      |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Roll forward through a staged copy instead of undo-on-refusal                                               | two-way until shipped; then one-way-ish: rows with `photoStage` exist on devices | a later build must keep resume or treat `photoStage` as inert (cheap: §7)                           | the undo-journal approach                       |
| Sidecar `meta:` and `stage:` keys in the existing v1 `photos` store, no version bump                        | **one-way** once shipped                                                         | the key prefixes become a device-local format that every later build must keep reading and ignoring | a separate meta store until old builds are gone |
| Delete candidates are only tagged keys of the signed-in owner. Untagged legacy blobs are never auto-deleted | **one-way** (choosing what may be deleted, and a failure could lose data)        | loosening it later needs its own safety argument                                                    | silent collection of pre-existing orphans       |
| A 24 h two-pass grace before any cleanup delete                                                             | two-way                                                                          | change one constant                                                                                 | none                                            |
| References are browser-wide, across all owners and all outbox kinds                                         | two-way                                                                          | code only                                                                                           | none (it can only keep more)                    |
| SHA-256 per file as content identity                                                                        | two-way                                                                          | the format lives in meta and can be versioned                                                       | none                                            |
| Pending-discard ledger retried by whoever signs in next, scoped to the discarded owner's tags               | **one-way** (it deletes data on the user's request, across sessions)             | remove the retry, and leftovers wait for that owner's own cleanup                                   | none                                            |
| Same `ReplaceParkedResult` set. A pending promotion reports `saved`, and the row stays parked until resumed | two-way                                                                          | UI copy                                                                                             | none                                            |

## 10. Risks and open questions

- The residual mixed-version race (§5.3) stays until old builds age out.
- Hashing up to 150 MB of photos on save costs time on low-end phones. Hash once per file, at
  attach time, and cache by `File` identity in the form state. To measure in the build ticket.
- Browser eviction of the photo db while the outbox db survives is out of scope. Resume reports it
  as "photos need re-attaching" rather than syncing without a receipt.
- Open: whether the "older photos not linked to any entry" control in Device storage is wanted.
  It is a follow-up with its own UI evidence.
- Quota per account (orphans or another account's queue can block this account) is a follow-up.

## 11. Test plan for the build ticket (each fails without its fix)

Unit (`fake-indexeddb`, as the sync tests already use):

1. `photoKeysOf` counts a raw legacy row with no `clientId` by `id`. `referencedPhotoKeys` includes
   rows of another owner, `odometer:` rows, and the unscoped localStorage queue. A read error gives
   "unknown", and no delete runs.
2. A refused commit 1 (`not-parked`, and a forced `failed`) leaves the stored photos under
   `clientId` byte-identical to before, including when reading the previous photos throws.
3. Promotion fails after commit 1: the row is still parked with `photoStage`. Resume promotes it and
   un-parks it. Resume after the promotion transaction but before commit 2 runs commit 2 only.
4. Stale retry: rev A is staged, rev B is committed; a late resume or commit 2 for A doesn't touch
   the row or the photos.
5. An old-build-shaped edit (the row rewritten without `photoStage`) makes our commit 2 a no-op, and
   our stage key ends up tagged and unreferenced.
6. Cleanup: an untagged unreferenced key is never deleted. A tagged key of another owner is never
   deleted. A tagged stage key is deleted only on a second pass at least 24 h later (fake timers)
   with unchanged bytes. The same key rewritten with different bytes but the same name, size and
   `lastModified` restarts the pass.
7. No-op detection: the same bytes under a new file name skip staging. Different bytes with the
   same metadata stage.
8. `removeDeviceData(owner, { keepUnsynced: false })` deletes the owner's tagged orphans and their
   referenced keys, and keeps a key that another owner's row references. With `keepUnsynced: true`
   it keeps the kept rows' photos. A failed reference read records a pending discard that the next
   start completes. The sign-out fallback path records it too.
9. Lock: two promotions or cleanups of the same key in parallel run one after the other (a mocked
   `navigator.locks`), with fallback when `navigator.locks` is missing.

No visible UI changes beyond the new attention-reason copy. Its state gets an evidence capture in
`frontend/e2e/<feature>.evidence.spec.ts` in the build ticket (UIQuality.md:467).
