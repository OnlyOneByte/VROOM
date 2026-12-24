# HLD: reliable photo rollback and orphan cleanup for parked-expense edits

Ticket vr-nzf, split from vr-1w3 (PR #3470). Status: **needs design approval** before a build
ticket starts. Area: frontend (offline outbox). No backend, server schema or migration change.
Revision 2: replaces the stage/promote protocol and the 24 h two-pass sweep of revision 1. §13 maps
each review finding on revision 1 to the section that answers it.

## 1. Problem

Editing a parked expense (`needsAttention && !synced && !serverId`) can replace its receipt photos.
`replaceParkedExpense` (`frontend/src/lib/utils/sync/expense-outbox.ts:434-490`) works like this:

1. Pick a new `clientId` if the vehicle or day changed, otherwise keep it (`:442-443`). The server
   replays a POST by `clientId` + vehicle (`backend/src/api/expenses/routes.ts:1061-1069`).
2. Read the old photos into memory (`:448-451`). A failed read gives `null`, and the overwrite still
   goes ahead.
3. Overwrite the photos in place under `clientId` (`:452`), then commit the row (`:461-476`).
4. On refusal, write the old photos back and ignore the result (`:455-459`, `:478-485`). After a
   rekeyed commit, delete the old key and ignore errors (`:486-488`).

What goes wrong today: the row can be left pointing at photos it didn't have (failed undo or failed
read), orphans are never collected and count against the device-wide quota
(`frontend/src/lib/utils/sync/outbox-photos.ts:51-66`), and discard deletes only the keys that the
removed rows list by `clientId` (`expense-outbox.ts:504-518`, `expense-queue.ts:20-23`,
`outbox.ts:41-50`).

What revision 1 taught us. Any design must hold up against tabs running **older builds**. Those
builds write photos in place before their row, reattach keys from stale views, and un-park rows from
Retry. Locks, tags and grace periods don't bind them. Photos and rows also live in two IndexedDB
databases, so a "move the photos, then the row" protocol always has a window. And a deleter that
guesses ("unreferenced for 24 h") can always be wrong.

## 2. Goals and non-goals

- **G1.** A refused or failed edit never changes the photos the row delivers. No undo exists.
- **G2.** A row is never sent with photos other than the ones committed with its fields.
- **G3.** A send settles only the row version it sent.
- **G4.** Every photo copy written by this design that ends up unreferenced is deleted. Nothing is
  deleted while a row of any account, written by any build, references it, or while a save can still
  commit it.
- **G5.** Sign-out discard and device-data removal delete the account's receipts, orphans
  included, and report honestly whether the deletion is complete.

Non-goals: per-account quota (§10); automatic deletion of untracked blobs written by older builds
(§5.3); the server returning a stale replay for a re-sent `clientId` (§10).

## 3. What older builds do (the constraints)

"Pre-A" means any build older than release A (§7).

| Fact about pre-A code                                                                                                                                    | Where                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Opens `vroom_offline` and `vroom_offline_photos` at **version 1** and closes the connection after every operation                                        | `offline-outbox-db.ts:8-15,20-43`; `outbox-photos.ts:21-34`                                      |
| A photo-store error makes the save fail: `savePendingPhotos` returns `false`, so adds and readings with photos are refused                               | `outbox-photos.ts:37-49`; `expense-outbox.ts:412-413`; `odometer-outbox.ts:268-272`              |
| A photo-load error in the form sets `queuedPhotosUnreadable`, and the parked save passes `photos: null`                                                  | `expense-form-loaders.ts:119-126`; `requeue-expense.ts:44-48`                                    |
| With `photos: null` and the same key, the replace commits fields only. It rebuilds the row from form fields, which **drops unknown fields and un-parks** | `expense-outbox.ts:444,466-475`                                                                  |
| Delivery POSTs and then loads the photos. A non-`ApiError` (a `DOMException`) counts as `transient`, so the row stays queued and is never settled        | `expense-delivery.ts:112-122,310-325`; `classify-failure.ts:6-8`                                 |
| Readings: create, then upload the photos. A transient error stops; nothing is dropped                                                                    | `odometer-outbox.ts:329-335`; `outbox.ts:69-73`                                                  |
| Retry clears `needsAttention` on every parked row, then syncs                                                                                            | `sync-manager.ts:130-143`                                                                        |
| Reads expense rows from the outbox key `<owner>` only. Treats non-array values as "no rows"                                                              | `outboxes.ts:44`; `offline-outbox-db.ts:27,50-53`                                                |
| Refreshes its queue when another tab posts its owner on `vroom_offline_outbox`                                                                           | `expense-outbox.ts:285-289`                                                                      |
| Writes photos in place, before the row, and rewrites them in place as each upload lands                                                                  | `expense-outbox.ts:412-416,452`; `expense-delivery.ts:119-120`; `odometer-outbox.ts:269,291-292` |

Platform facts:

- IndexedDB transactions don't span databases.
- An open at a lower version than the stored one fails with `VersionError`. An upgrade waits until
  every older connection closes, and pre-A closes after each operation.
- Web Locks and `crypto.randomUUID` both need a secure context and shipped in nearly the same
  browser versions. The queue already needs `randomUUID` (`expense-outbox.ts:399`), so a missing
  `navigator.locks` is rare (Firefox 95, some webviews). It is still specified (§5.4, §5.6).
- Open tabs are asked to reload when a new version ships (`routes/+layout.svelte:211`), so old tabs
  are a transition. They are not a steady state.

## 4. Overview

Three ideas replace revision 1:

1. **Fence older builds out instead of racing them.** Release B raises the photo database to
   version 2, after which no pre-A code can read, write or delete a photo. It also moves expense rows
   to an outbox key pre-A never reads. Both are one-way, and §7 gives the rollout.
2. **Never write a photo set in place.** Each save writes its photos as a new immutable set. One row
   transaction then switches the row's fields and its set reference together, as a compare-and-set
   on the row's version. Nothing gets promoted and nothing needs an undo.
3. **One lifecycle log, written in the same transactions as the rows.** An _intent_ is recorded
   before a set exists. A _release_ is recorded in the transaction that drops a reference. One
   deleter drains the releases after a consistent reference scan. No sweep and no grace period.

```
save ─► lock attempt ─► txn: log.intents += a ─► photos db: put set:a (immutable)
                                                        │
        outbox txn (rows + log, one store): require row.seq == loaded seq, parked, no live claim,
        intent a present ─► write fields + photoSet=set:a + seq+1, un-park, drop intent a,
        log.releases += old ref
                                                        │
        drain: scan references (localStorage, then one IDB txn) ─► delete unreferenced releases
```

## 5. Design

### 5.1 The fence and modes

- **Photo db version 2** (release B) adds two stores: `sets` (`File[]` by `set:<attemptId>`) and
  `progress` (upload progress by photo key). It keeps `photos` (the legacy `File[]` by `clientId`
  or `id`). The v2 opener sets `onversionchange = () => db.close()` and waits through `blocked`.
- **Mode** is the photo db version, read on each operation: v1 mode before the flip, v2 mode after
  it. Builds from A onward open without a version number (A) or at 2 (B), so they never get
  `VersionError`.
- **Expense rows move** in v2 mode from `<owner>` to `expenses:<owner>`. This happens on queue load
  and before each expense write, in one outbox transaction: merge by `id` (the v2 copy wins), then
  delete `<owner>`. The transaction then posts the owner on the channel, so pre-A tabs refresh to an
  empty expense view. Rows in v2 format exist only in `expenses:<owner>` in IndexedDB. If the outbox
  database is broken (localStorage mode), a save with photos is refused (`failed`), and a save
  without photos stays in legacy format in localStorage.
- **Proof that the fence holds.** Once the first v2 open completes, every pre-A photo operation
  fails (`VersionError` → the rows of §3). A pre-A operation whose photo transaction finished before
  the flip can still commit its row afterwards (a "straddle"). It commits only to `<owner>`, and
  only with a fresh key (an add) or with the key of a row it finds in `<owner>` (a replace). §5.6
  rule 6 uses exactly this.

What a pre-A tab can still do after the flip, and why it's harmless:

| Action                                    | Result                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Save an expense or reading with photos    | Refused ("couldn't save"), with no write                                                                                             |
| Save without photos                       | The row lands in `<owner>` (or `odometer:<owner>`). A ≥A tab merges and delivers it                                                  |
| Edit, Retry or remove a v2 expense row    | Impossible: it can't see `expenses:<owner>`. Writes to `<owner>` find no row and are refused                                         |
| Deliver an expense or reading with photos | It POSTs or creates, then fails transient at the photo load and never settles. A ≥A tab replays the POST (by `clientId`) and uploads |
| Sign out and discard                      | Removes only what it can see. v2 data stays on the device (kept, not lost: R4)                                                       |

### 5.2 Reference identity

`photoKeysOf(rawRow): PhotoRef[]`, where `PhotoRef = { store: 'photos' | 'sets'; key: string }`,
reads **raw** stored rows:

- Expense create (no `kind`, or a `kind` other than `update`/`delete`): a string `photoSet` gives
  `{sets, photoSet}`. `photoSet: null` gives nothing. A missing `photoSet` (legacy) gives
  `{photos, clientId ?? id}`, the same fallback that `normalizeQueued` applies
  (`expense-outbox.ts:317-328`). Synced rows count until they leave the queue.
- Expense change rows (`update`/`delete`): nothing.
- Readings: `{photos, clientId}`.
- Unknown shapes: `clientId` and `id` (strings) in `photos`, and a string `photoSet`. When unsure, it
  keeps.

`referencedPhotoKeys()` reads (1) every localStorage queue (`vroom_offline_expenses:*` and the
unscoped key), **then** (2) the whole outbox store in **one** readonly transaction. That covers
every array under every key and owner (both expense keys, `odometer:`, `reminders:`, `vehicles:`)
and the intents in the photo log (§5.6). If either read fails, the result is "unknown" and nothing
is deleted.

The order is what makes the scan safe. `moveLocalQueueToOutbox` puts the rows into IDB and only then
removes them from localStorage (`offline-storage.ts:68-82`). If read (1) misses a row, that removal
came after the IDB put, so read (2) sees the row. The expense-key move (§5.1) is a single
transaction, and read (2) is one snapshot. No path moves rows from IDB back to localStorage.

This replaces `queuedClientIds` and the `createClientId` lists (`expense-outbox.ts:232-249,504-518`),
which miss legacy rows that only have an `id`.

### 5.3 Account scoping

- Every intent and release records `owner`: the queue owner at write time, or `null` when signed
  out.
- Reclaiming dead intents (§5.6 rule 4) runs only for the signed-in owner, or for the owner being
  discarded (§5.8).
- A release is a concrete key that one owner's own transaction let go of. Draining it in any session
  finishes that owner's change, and the browser-wide reference check (§5.2) still applies. Example:
  Alice discards a row with `clientId` X while Bob has a raw legacy row `{id: 'X'}`. X is kept.
- Keys written by pre-A builds that are no longer in any row or log (untracked) are never deleted
  automatically. They go only when a discarded or edited row references them.

### 5.4 Row identity: version, claims and settlement

v2 expense rows gain `seq: number`, `photoSet: string | null`, `photoCount: number`, and
`claim?: { id: string; at: number }`. Legacy rows read as `seq: 0`, with photos at
`clientId ?? id`.

- **Version.** Every v2 mutation of a create row bumps `seq` inside its transaction.
- **Edits are compare-and-set.** That covers a photo edit and a plain-field save alike. The commit
  applies only if the stored row still has the `seq` the form loaded, is editable-parked, and has no
  live claim. A different `seq` gives `changed`. So a superseding edit at any point after A's last
  read makes A's commit fail, and A's photos never reach the row.
- **Send claim.** Delivery starts with a transaction that checks the row is pending, sets
  `claim = { id, at }`, and returns the **stored** row. That version is what gets sent, never an
  in-memory or timer snapshot. The sender holds the Web Lock `vroom-attempt:<claim.id>` for the whole
  send. Every write the sender makes (`noteSyncError`, `markExpenseNeedsAttention`, park, progress,
  settle) requires the claim to still be its own.
- **Timed retry** (`expense-delivery.ts:244-248,384-395`) keeps only the id. When it fires, it
  claims the row and sends the stored version, or stops if the row isn't pending.
- **Settle** (`markExpenseAsSynced` → `settleSentCreate`, `expense-outbox.ts:717-747`) runs in the
  claim's transaction: claim still ours, then clear it. Its `editedFields` conversion stays for
  fields that other mutations changed during the send. A live claim blocks edits, so an edit (and
  with it a rekey) can't land between the send and its settlement.
- **Liveness.** A claim is live while its lock is held, checked with `request(name,
{ ifAvailable: true })`. Without Web Locks, it is live until `at + CLAIM_TTL` (10 min). Another
  sender may take over a dead claim.
- **Late settle after a takeover** can happen only without Web Locks. The settle is refused, and the
  response goes to the existing conflict list (`syncConflicts`) with the stored row as the local
  copy, so the user decides. It never settles silently.
- **Retry parked** (`sync-manager.ts:130-143`) un-parks with a compare-and-set (`seq + 1`). It skips
  rows with a live claim and rows parked for a local reason (`PHOTOS_MISSING`, §5.10).

### 5.5 Receipt replacement detection

- In v2 mode a set is written once and never changed. Upload progress goes to the `progress` store
  instead of rewriting the array (today: `expense-delivery.ts:119-120`, `odometer-outbox.ts:291-292`).
  No pre-A code can write after the fence. So the bytes read from a set are its bytes for as long as
  it exists. Readings keep their `photos` key by `clientId`: it is written once, and in v2 mode it
  is never rewritten either.
- The form keeps `loaded = { seq, ref, files }`, where `files` are the `File` objects read from the
  store. On save, the photos count as unchanged only if the form's list holds **the same `File`
  objects in the same order** (`===`). Then the commit reuses `ref` and copies nothing. Otherwise the
  form's files become a new set. Name, size, type and `lastModified` are never compared, and no hash
  sidecar exists that could go stale.
- If the user picks the same bytes again, they get new `File` objects and so a new set. That is
  correct, at the cost of one write.
- A legacy ref (`photos[clientId ?? id]`) follows the same rule in v2 mode. No build overwrites it
  after the fence, and the form reads whatever is actually stored.
- In v1 mode (§5.7), the only shortcut is today's: with unreadable photos and the same key, keep
  the stored photos (`expense-outbox.ts:444`). Otherwise the form's files are always written.

### 5.6 The photo lifecycle log and the single deleter

The log is one object value under the outbox key `photo-log`, so it shares a transaction with any
row change. Pre-A readers skip non-array values (§3).

```ts
interface PhotoLog {
	intents: { attempt: string; ref: PhotoRef; owner: string | null; at: number }[];
	releases: {
		ref: PhotoRef;
		owner: string | null;
		at: number;
		waitFor?: 'fence';
		discard?: string;
	}[];
	discards: DiscardRecord[]; // §5.8
}
```

1. **Intent before write.** An attempt (add, reading, parked edit) takes the Web Lock
   `vroom-attempt:<attempt>`. It records its intent in an outbox transaction, and only then writes
   its photos.
2. **The commit consumes the intent.** The row transaction requires the intent to be present and
   removes it. If the intent is gone, the commit is refused (`failed`).
3. **Release in the same transaction as the drop.** Every transaction that removes a row or changes
   its photo ref also records a release of the old ref. That covers: a parked edit, removing an
   expense (`removeOfflineExpense`), deleting a queued expense (`queueExpenseDelete`),
   discard (§5.8), a create settled into an update row or cleared once synced, the readings'
   `forget`, `dropRefused` and `clear` (`outbox.ts:41-50,133-137`), and `discardUnscoped`. The
   direct deletes in those paths go away (`expense-outbox.ts:228-230,416,486-488,499-501,622`,
   `expense-queue.ts:20-23`, `odometer-outbox.ts:82,279`). **The drain is the only deleter.**
4. **Reclaim dead intents** (owner-scoped). An intent is live while its lock is held. Without Web
   Locks, it is live until `at + INTENT_TTL` (1 h). A transaction turns a dead intent into a release.
   Because of rule 2, an attempt reclaimed by the TTL is refused when it tries to commit. The TTL
   affects only liveness and never makes a delete unsafe.
5. **Drain.**
   1. Take the ready releases. `waitFor: 'fence'` is ready only in v2 mode.
   2. Run `referencedPhotoKeys()`.
   3. For each unreferenced key, delete it (and its `progress` record) in the photo db, then remove
      the release in an outbox transaction.
   4. A referenced key keeps its release for a later drain.
   5. A failed read or a failed delete leaves the release pending.
6. **Why a drained key can't gain a reference again.** This is the safety argument, and it needs no
   grace period:
   - **Sets.** Keys are fresh per attempt. A commit can name a set in two ways: through its own
     intent, which by then is consumed or reclaimed, or by reusing the ref the form loaded, which
     needs `seq` to equal the loaded `seq`. The release happened in a transaction that bumped `seq`
     or removed the row, so the reuse fails the compare-and-set.
   - **Legacy keys in v2 mode.** No pre-A code can write photos. A straddling pre-A commit goes only
     to a row it finds in `<owner>`. A v2 release of a legacy key happens only for a row that is in
     `expenses:<owner>` (moved out of `<owner>`) or was removed, so the straddler finds no row and
     is refused. Stale copies in localStorage are read by the scan and keep the key.
   - **Legacy keys in v1 mode,** while pre-A tabs can still write:
     - A release from a **removal** drains. A pre-A replace of a removed row is refused. Its undo
       can only recreate the key, which leaves a leftover and loses nothing.
     - A release from a **rekey or photo change on a row that still exists** is recorded with
       `waitFor: 'fence'`. A pre-A tab with a stale view can still write that key and commit it back
       to the row (`expense-outbox.ts:440-476`), so it drains only after the flip.
7. **When it runs:** after every transaction that recorded a release, on queue load, on
   `visibilitychange` to visible, every 15 min while visible, and in discard. Reclaim runs on queue
   load and before each drain.

Interrupted writes are covered. Close the tab after an add or reading stores its photos but before
the row write: the intent stays, and the lock is released when the tab closes, so the next run in
any of that owner's tabs reclaims it. A failed delete after a removal leaves its release pending.

### 5.7 The parked edit, and the rollback story

v2 mode. `replaceParkedExpense(id, expense, photos, loaded)`:

| #   | Step                                                                                                                                                                                                                                                       | Refused or failed                                                                                              | State left                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Photos: unchanged by identity (§5.5) → `loaded.ref`. `null` (unreadable) → the stored ref if `clientId` stays, else `photos-unreadable`. Otherwise lock, intent, admission (§5.9), and `put set:<attempt>`                                                 | `photos-full` or `failed`                                                                                      | Row and its photos untouched. Any intent is reclaimed later |
| 2   | `clientId`: new on a vehicle or day change, as today                                                                                                                                                                                                       | n/a                                                                                                            | n/a                                                         |
| 3   | One outbox transaction: the row exists, is editable-parked, `seq === loaded.seq`, has no live claim, and the intent is present. Write fields, `clientId`, `photoSet`, `photoCount`, `seq + 1`; un-park; drop the intent; release the old ref if it changed | `not-parked` (gone, not parked, or claimed), `changed` (`seq` moved), `failed` (store error or missing intent) | Row and its photos untouched. The new set is reclaimed      |
| 4   | Release the lock. Drain in the background                                                                                                                                                                                                                  | Ignored                                                                                                        | Done                                                        |

Properties:

- **G1 holds by construction.** Step 3 is the only write that changes what the row delivers, and it
  changes the fields in the same transaction. There is no undo.
- **A crash** before step 3 changes nothing. A crash after it leaves a finished save. Leftovers are
  always in the log.
- **No "photos still saving" state exists.** `saved` means saved, and delivery may start.
- **No predecessor link is needed.** In v2 the photos aren't keyed by `clientId`, so a rekey moves
  only the server identity, and the old ref is in the release written by the same transaction.

**v1 mode** (release A before the flip, with pre-A tabs possibly open) keeps today's in-place
protocol, because pre-A delivers by `clientId`. Three things change:

1. Unreadable previous photos return `photos-unreadable` and write nothing. Today the overwrite goes
   ahead with nothing to restore.
2. A rekey writes its new key under an intent, so a refusal leaves an orphan that gets reclaimed.
   The old key is released with `waitFor: 'fence'`.
3. Upload progress keeps today's slice rewrite, because pre-A senders read it.

The in-place race with pre-A tabs remains until the flip (R1). This design doesn't claim to close it
earlier.

### 5.8 Device-data removal and sign-out discard

`discardDeviceQueue(owner, { keepUnsynced, requestedAt })` replaces the photo part of
`clearOfflineQueue` (`device-data.ts:40-45`). Every kind's `clear` now removes rows only.

0. **Request first.** Sign-out writes `{ id, owner, keepUnsynced, requestedAt }` to localStorage
   `vroom_discard_requests` synchronously in `auth.svelte.ts`, before the dynamic import
   (`:270-273`). If the import fails, a full request (rows and photos) is still there, and every
   start replays it before any queue loads.
1. **Read** the owner's scoped localStorage queue. The unscoped legacy queue (`discardUnscoped`)
   goes through the same path with owner `null`.
2. **One outbox transaction** over the owner's keys (`expenses:<o>`, `<o>`, `odometer:<o>`,
   `reminders:<o>`, `vehicles:<o>`) and `photo-log`:
   - **Remove rows.** With `keepUnsynced: false`, remove them all. With `true`, remove none, as
     today. A replayed request removes only rows with `timestamp <= requestedAt`.
   - **Capture targets** as releases tagged `discard: id`: `photoKeysOf` of every removed raw row
     (legacy `id` fallback, local-only rows and rows with only an `id`), the refs of the localStorage
     rows from step 1, and the owner's pending releases.
   - **Owner intents.** A dead intent is released. A live intent (another tab is mid-save) is left
     alone when keeping unsynced: that save finishes and its row stays. When removing, a live intent
     is released: that tab's commit is refused by §5.6 rule 2 and it reports "couldn't save". An
     intent newer than `requestedAt` is never touched.
   - Append `DiscardRecord { id, owner, localKeys }` and remove the request.

   This transaction is the boundary. A save that committed before it is captured, or kept on
   "Keep". A save after it either finds its intent gone or is a new save made after the user's
   choice.

3. Remove the localStorage queue keys, then clear `localKeys` in the record. After a crash, this
   step runs again first. Until it does, the scan still sees those rows, so no photo of theirs is
   deleted early.
4. **Drain** (§5.6).

Result: `{ status: 'complete' }` once every release tagged with the discard is gone, or is held only
by another account's row (reported as kept: not ours to delete).
`{ status: 'pending', photosLeft }` when a reference read or a photo delete failed; every start and
every drain retries it. `{ status: 'failed' }` when step 2 failed, in which case nothing was
removed. `clearOfflineQueue` stops hiding failures in `Promise.allSettled`: it returns this result.

### 5.9 Quota at the cap

- Totals count every array in `photos` and `sets` across the device, as today. Orphans count until
  they drain, and the drain is now bounded by §5.6.
- New entries keep today's strict admission.
- Replacing a parked row's photos checks `total − (row's current set) + new ≤ cap`, while holding
  the device-wide lock `vroom-photo-headroom`. That gives one replacement at a time: wait up to 5 s,
  or fall back to strict admission. The peak is the cap plus the replaced set, for one attempt, and
  the release drains right after the commit. Without Web Locks, admission is strict.
- Today the same-key path doesn't check admission at all (`expense-outbox.ts:452`). Under this rule,
  a 1-for-1 swap at the 30-photo cap still saves, and a net addition is refused with `photos-full`.

### 5.10 User-visible states

| Where                                                       | State                                                                  | Copy and behaviour                                                                                                                                                                                                                                         |
| ----------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parked form (`requeue-expense.ts:44-65`)                    | `saved`                                                                | Existing "Entry updated…" toast, then go back. Now true in every case: no pending step                                                                                                                                                                     |
|                                                             | `changed` (new)                                                        | Error: "This entry changed in another tab or while it was syncing. Reopen it to see the latest version." Nothing saved; the form stays open                                                                                                                |
|                                                             | `photos-full` (new)                                                    | Error: "This device is holding as many photos as it can until they upload. Remove a photo, or try again once the waiting photos have uploaded."                                                                                                            |
|                                                             | `not-parked`, `photos-unreadable`, `failed`                            | Existing messages                                                                                                                                                                                                                                          |
| Offline expense card (`OfflineExpenseCards.svelte:170-175`) | Parked with `PHOTOS_MISSING` (delivery found the set missing or short) | Its own message, like `INCOMPLETE_FUEL_REASON`, never wrapped in "The server didn't accept…": "Receipt photos for this entry are no longer on this device. Edit it to attach them again, or save it without them." The existing Edit button opens the form |
| Parked form                                                 | Opened on a `PHOTOS_MISSING` row                                       | The same notice above the photo field                                                                                                                                                                                                                      |
| Sync panel Retry                                            | `PHOTOS_MISSING` rows                                                  | Stay parked (§5.4)                                                                                                                                                                                                                                         |
| Device storage (`DeviceStorageCard.svelte:22-33,125-149`)   | `complete`                                                             | Existing "Removed this device's data." (`role="status"`)                                                                                                                                                                                                   |
|                                                             | `pending`                                                              | "Removed this device's data, but {n} receipt photos couldn't be deleted yet. VROOM tries again the next time it opens." plus a "Try again" button (`role="status"`)                                                                                        |
|                                                             | `failed`                                                               | "Couldn't remove this device's data. Nothing was removed." (`role="alert"`); the button stays enabled                                                                                                                                                      |
| Device storage confirm                                      | n/a                                                                    | Description adds: "…including receipt photos saved here, and copies that no entry uses any more."                                                                                                                                                          |
| `UnsyncedItemsDialog`                                       | Keep or remove                                                         | Description adds: "Keeping them keeps their receipt photos on this device. Removing them also removes their receipt photos."                                                                                                                               |
| Sign-out with nothing unsynced                              | Only orphan copies exist                                               | No dialog, as today. Only copies that no entry uses are removed, and they aren't items the user can see or recover. If any stay pending, the next start finishes the job silently, and nothing is shown to the next account                                |

Delivery detects `PHOTOS_MISSING` in v2 rows only: before the POST, the set must exist with
`photoCount` files. Legacy rows carry no count and deliver as today.

## 6. Contracts and data shapes (all device-local)

| Thing                                              | Change                                                          | Pre-A builds                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `vroom_offline_photos`                             | v2: adds `sets` and `progress`, keeps `photos`                  | `VersionError` on every operation: fenced (§5.1)                                          |
| Outbox key `expenses:<owner>`                      | v2 expense rows, with `seq`, `photoSet`, `photoCount`, `claim?` | Never read                                                                                |
| Outbox key `<owner>`                               | Moved into `expenses:<owner>` in v2 mode                        | Their writes there get merged                                                             |
| Outbox key `photo-log`                             | Object value: `intents`, `releases`, `discards`                 | Skipped (not an array)                                                                    |
| v1-mode rows                                       | May carry `claim` and `seq`                                     | Ignored. A pre-A replace drops them, and the next ≥A compare-and-set then gives `changed` |
| localStorage `vroom_discard_requests`              | New                                                             | Ignored                                                                                   |
| `ReplaceParkedResult`                              | Adds `changed` and `photos-full`                                | n/a                                                                                       |
| Attention reason `PHOTOS_MISSING`                  | New, local                                                      | Shown as text                                                                             |
| Locks `vroom-attempt:<id>`, `vroom-photo-headroom` | New                                                             | n/a                                                                                       |

Backups: the photo store and the outbox are device-local and not in backup/restore, so
`EXCLUDED_BY_DESIGN` is untouched.

## 7. Rollout and rollback

| Release                  | Ships                                                                                                                                                                                                           | Safe if the next never lands | Rollback                                                                                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A** (expand, flip off) | All the code. v1 mode as §5.7, plus §5.2, §5.4 claims and the id-only timer, §5.6 (removal releases drain; rekey releases wait for the fence), §5.8 and §5.10. The v2 paths run only if the db is already at v2 | Yes                          | To pre-A: **two-way**. Pre-A ignores `photo-log`, `claim` and `seq`. Cost: releases still waiting for the fence (at most one per A-build rekey or photo change) stay as leftovers that count against quota until A returns                                      |
| **B** (flip)             | `PHOTO_DB_VERSION = 2`: the first open upgrades, rows move, and v2 mode applies everywhere                                                                                                                      | n/a                          | **One-way.** The rollback target is **A only**, because A runs v2 mode on a v2 db. Below A, the build can't open the photo db or see `expenses:<owner>`: unsynced entries are stranded (still on the device, not delivered) until a build from A onward returns |

Rules for the build and release tickets:

- B ships only after A has been the deployed version for at least one release.
- B's release checklist names A as its rollback build.
- During B, pre-A tabs are fenced (§5.1) and get the existing new-version prompt. Tabs on A switch to
  v2 mode with their next operation.

## 8. Alternatives considered

| Option                                                                                            | Why not                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Revision 1: stage, commit while parked, promote under a lock, un-park, plus a 24 h two-pass sweep | Promotion spans two databases. Pre-A writers and Retry bypass every lock and tag. A grace period can't prove a key won't be referenced later. Rollback was not two-way (review of revision 1) |
| Undo journal replayed on start (vr-1w3 r1-3)                                                      | A replay can overwrite a newer edit, and the journal makes orphans of its own                                                                                                                 |
| Sweep of unreferenced keys (vr-1w3 r4-5)                                                          | Deletes pre-A writes still in flight, with no owner scope                                                                                                                                     |
| Also bump the outbox db version                                                                   | Breaks every pre-A outbox (readings, reminders, vehicles), not just photos. The new expense key fences only what needs it                                                                     |
| Mark staged rows with a sentinel `serverId` to hide them from pre-A                               | Overloads a server identity in stored data. Risky for every reader                                                                                                                            |
| Content hashes in a sidecar                                                                       | Pre-A overwrites leave them stale. With immutable sets they aren't needed                                                                                                                     |
| A new `clientId` on every photo change                                                            | Loses server replay dedup (`routes.ts:1061-1069`). Not needed once photos aren't keyed by `clientId`                                                                                          |

## 9. Decisions

| Decision                                                                                             | Door                                                         | Cost to reverse                                                                 | Closes off                                 |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------- | ------------------------------------------ |
| Fence pre-A builds with photo db v2 (release B)                                                      | **one-way**                                                  | Can't be undone on a device. Rollback only to A                                 | Running pre-A builds on upgraded devices   |
| Move expense rows to `expenses:<owner>` in v2 mode                                                   | **one-way**                                                  | Later builds must read both keys                                                | Pre-A seeing v2 rows                       |
| Immutable per-attempt sets, upload progress outside the set                                          | **one-way** (device format)                                  | Later builds must read `sets` and `progress`                                    | In-place photo writes in v2 mode           |
| `photo-log` in the outbox store; intents, releases, a single deleter                                 | **one-way** (format, and it decides what gets deleted)       | Later builds must keep honouring the log                                        | Delete-by-guess (sweeps and grace periods) |
| Untracked pre-A keys are never deleted automatically                                                 | **one-way** (scopes what may be deleted)                     | Loosening it needs its own safety argument                                      | Silent collection of pre-existing orphans  |
| Discard captures concrete targets in the row-removal transaction; requests replay with `requestedAt` | **one-way** (deletes on the user's request, across sessions) | Removing the replay leaves leftovers                                            | Owner-wide replays                         |
| Row compare-and-set by `seq`; send claims; id-only timer                                             | two-way                                                      | Additive fields that pre-A ignores (§6)                                         | none                                       |
| Web Locks for liveness, TTLs without them (`CLAIM_TTL` 10 min, `INTENT_TTL` 1 h)                     | two-way                                                      | Constants. Safety rests on compare-and-set and intent checks, not on the timers | none                                       |
| Replacement headroom, one at a time                                                                  | two-way                                                      | A constant and a lock name                                                      | none                                       |
| New results `changed` and `photos-full`, `PHOTOS_MISSING`, the removal states and copy               | two-way                                                      | UI copy                                                                         | none                                       |

## 10. Risks and residuals

- **R1.** Until B, the in-place parked edit still races pre-A tabs (§5.7, v1 mode). A narrows it but
  doesn't close it.
- **R2.** A pre-A edit frozen between its photo write and its row commit at the moment of the flip
  leaves its photos at the key, as today's failed undo does. This is bounded to edits in flight at
  the flip. The old code holds the only copy in memory.
- **R3.** Pre-A tabs after the flip can't save receipts or finish a send until they reload. They fail
  closed and lose nothing.
- **R4.** A pre-A tab's sign-out discard after the flip can't see v2 data, so that data stays for the
  owner (kept, not lost) until the next discard on a build from A onward.
- **R5.** Without Web Locks, liveness falls back to TTLs. A send longer than 10 min may end in a
  conflict prompt, and a save longer than 1 h is refused.
- **R6.** Untracked pre-A orphans stay. A Device storage control for them is a follow-up.
- **R7** (pre-existing). A POST replay returns the earlier server copy without the new fields when an
  earlier POST with the same `clientId` landed. Follow-up: treat a replay that differs as a conflict.
- Quota per account is a follow-up.

## 11. Test plan for the build ticket (each fails without its fix)

Unit tests use `fake-indexeddb`, a mocked `navigator.locks`, and a "pre-A" fixture: today's
`outbox-photos.ts` and replace and delivery paths, opening at v1.

1. **Fence.** After a v2 open, the pre-A fixture's save returns `false`, its form load is
   unreadable, its replace with `null` finds no row in `<owner>`, and its delivery ends transient
   with the row still queued. An upgrade started during a pre-A transaction completes after that
   transaction.
2. **Move.** `<owner>` rows move into `expenses:<owner>` in one transaction. A later pre-A write to
   `<owner>` is merged. A pre-A Retry or replace leaves v2 rows untouched.
3. **References.** A raw `{id: 'X'}` row keeps X. Another owner's rows, `odometer:` rows, the
   unscoped localStorage queue and log intents all count. A localStorage→IDB move injected between
   the two reads is still found. A read error deletes nothing.
4. **Edit fencing.** A superseding plain-field save, or a photo edit, after A's last read gives A
   `changed`. B's fields and photos stay byte-identical, and A's set is reclaimed. A refused or
   failed commit leaves the row and its photos byte-identical. A commit whose intent was reclaimed is
   refused.
5. **Retry and settle.** Park, edit the vehicle (rekey), un-park, then fire the old timer: the stored
   version is sent and no update targets the old server copy. An edit during a live claim gives
   `not-parked`. Without locks: takeover after `CLAIM_TTL`, and a late settle goes to the conflicts.
6. **Replacement.** The same `File` objects reuse the ref (no new set). Re-picked identical bytes
   make a new set. v2 delivery never writes a set; progress lives in `progress`.
7. **Release and drain.** Each removal path records its release in the same transaction (inject a
   photo-delete failure and check the log). Only unreferenced keys are deleted, and a delete failure
   is retried. v1 rekey releases wait for the fence and drain after it. An add closed after its
   photo write is reclaimed once its lock is released.
8. **Discard, two tabs.** Tab 2 is mid-save (intent live, photos written, no row yet). "Keep": the
   save commits and its photos survive. "Remove": the save is refused and its photos are deleted. A
   replay after sign-in spares rows newer than `requestedAt`. An import failure still writes the
   request, and the next start completes it. Legacy id-only rows and the localStorage queue rows lose
   their photos. A crash between step 2 and step 3 resumes. All three statuses are reported.
9. **Quota.** At 30 photos, swapping one receipt for another of the same size saves, and adding one
   more is refused (`photos-full`). A second concurrent replacement waits or falls back to strict
   admission.
10. **Missing photos.** A v2 row whose set is missing parks with `PHOTOS_MISSING` and isn't sent.
    Retry leaves it parked.

UI evidence: `frontend/e2e/parked-photo-states.evidence.spec.ts` seeds each state in §5.10 and
captures it at 375 and 1280 px, in light and dark. That covers the card message, the form notice,
`changed`, `photos-full`, the three device-storage states, and the confirm and dialog copy
(UIQuality.md:467).

## 12. Build ticket split

One build ticket per release: A (the code, with the flip off) and B (the flip, the evidence and the
release note). B is blocked on A having shipped.

## 13. Review findings on revision 1, and where they are answered

| Finding (revision 1 line)                                                                                       | Answer                                                                                                      |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Rev check doesn't fence promotion; plain-field save and commit 1 outside the lock; no-locks path (175)          | No promotion. Every save is one compare-and-set commit (§5.4, §5.7). Locks give liveness only (§5.6 rule 4) |
| Mixed-version overwrite loses the older writer's receipt; inverse undo (161)                                    | Fence: pre-A can't write photos (§5.1). v2 never writes in place (§5.5). v1 residual R1                     |
| `needsAttention` isn't a delivery fence; downgrade not two-way (159); Retry sends staged rows (159-160, ui 159) | Pre-A can't see v2 rows or upload (§5.1). No staged state exists (§5.7). B marked one-way (§7, §9)          |
| Timed retry sends a captured snapshot and settles by id (188)                                                   | Id-only timer, send claim, settle by claim (§5.4)                                                           |
| Two passes don't fence old writers; grace authorizes deletes (200, 152-158, ui 151)                             | No grace. §5.6 rule 6, plus `waitFor: 'fence'` for keys pre-A can reattach                                  |
| Save shortcut trusts cached digests; promoted-rev proof (197, 183-185, ui 197)                                  | Immutable sets and `File` identity; no sidecar, no promotion (§5.5)                                         |
| Reference scan isn't a discard boundary; IDB-first scan misses moving rows (232)                                | Intent rule plus the discard transaction as the boundary (§5.6, §5.8); localStorage-first scan (§5.2)       |
| Discard needs a durable handoff and a legacy fallback; existing clears delete first (225, 106-112, 108-112)     | Targets captured in the row-removal transaction; the drain is the only deleter (§5.6 rule 3, §5.8)          |
| Recovery drops the predecessor ref; standalone removal (254, ui 254)                                            | The release is recorded in the same transaction as the drop (§5.6 rule 3)                                   |
| Quota rejects a same-size swap at the cap (253)                                                                 | Replacement headroom (§5.9), test 9                                                                         |
| Keep-unsynced discard deletes in-flight saves; owner-only replay (228-236)                                      | Live intents kept on "Keep"; replay bounded by `requestedAt` (§5.8), test 8                                 |
| Ledger can't finish after a failure or restart (237-241)                                                        | Concrete targets, a request written before the import, statuses (§5.8)                                      |
| Interrupted adds and continuous sessions never collected (210-220, 264-273)                                     | Intents plus reclaim; the drain runs on events and a timer (§5.6 rules 4 and 7)                             |
| Decisions mislabelled two-way (304-306, 324-327)                                                                | §9 corrected                                                                                                |
| Parked edit status: saving, ready, reattach (ui 255)                                                            | No pending state; `PHOTOS_MISSING` with its own copy and action (§5.10)                                     |
| Device removal reports completion on failure; copy doesn't disclose receipts (ui 232)                           | `complete`, `pending` and `failed` states; copy (§5.8, §5.10)                                               |
