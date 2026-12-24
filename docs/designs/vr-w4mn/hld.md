# HLD: durable optimistic expense edits (vr-w4mn)

Status: proposed. Area: frontend only. Found by vr-wut.

## 1. Problem

An online expense edit shows "Expense updated successfully" with Undo and navigates away while its
PUT is still in flight. `scheduleEdit` (`frontend/src/lib/utils/pending-edits.svelte.ts:269`) keeps
the edit only in memory (the `edits` and `inFlight` SvelteMaps). If the tab reloads or closes in that
window (up to `EDIT_TIMEOUT_MS` = 15 s, plus the conflict GET), the edit is lost without a word,
although the user was told it was saved.

vr-wut spent 8 rounds on fixes that didn't work:

- Awaiting the PUT before the toast broke the ordering between Undo and the edit, the location
  interlock (`withoutClearedLocation`), and the offline-at-submit branch.
- An ad hoc fallback to the outbox, added after a failure, left location data behind after
  "Delete all location data", and left rows behind on sign-out.

## 2. Approach (approved)

Journal each pending online edit to the existing durable expense outbox when the user submits, and
remove the journal row when the server confirms the save. The in-tab PUT, the overlay and the
request shapes stay as they are. The journal row lets the edit survive a reload.

The design rests on eight invariants. Every slice keeps all of them, and none is enforced only in UI.

| # | Invariant |
|---|---|
| I1 | **No "Saved" without durability.** The success toast and the navigation happen only once the journal transaction has committed or the server has confirmed the save (2xx). Neither known: the form stays open with the data in it. |
| I2 | **Results never insert, and every mutation names its operation.** A PUT result, a timeout, a conflict, Reload, Retry or Apply changes a journal row only if that row still contains the operation (`opId`) it was sent for. Only user actions (submit, Undo) create rows. |
| I3 | **One lineage per journal row.** A new operation joins an existing journal row only if it is chained on that row's last operation in the same tab. Otherwise it isn't journaled, and I1 makes it wait for the server. |
| I4 | **Undo is pinned.** An Undo is sent only with `expectedUpdatedAt` equal to the stamp returned by *its own parent edit's* 2xx. It is never rebased, never taken from the shared `versions` map, and never re-sent over a newer version, in any send, retry or action path. |
| I5 | **An older release can't apply an Undo.** Rows that carry an Undo have no `serverId`, so the previous release never sends them (§4.2). |
| I6 | **Location removal is a boundary at write time and at dispatch.** Every journal write and every journal-row PUT re-checks the location-cleared mark, and in-flight location-carrying PUTs finish before the server-side delete runs (§5.6). |
| I7 | **Sign-out "Remove" closes admission.** Remove writes a closed marker in the same transaction that empties the queue, and every journal transaction reads it (§5.7). |
| I8 | **Offline rows keep dev's path.** Offline edits never merge into journal rows, and journal-specific policy (hold, already-applied check, undo handling) applies only to rows that have a `journal` object (§5.8). |

```
submit (online, journalable)
  ├─ J: journal transaction (marker + lineage + location checks inside)   ┐ run concurrently
  └─ P: in-tab PUT, expectedUpdatedAt = op.expected (unchanged body)      ┘
  "Saved" + Undo + navigate  ⇐ first of { J committed, P 2xx }
  neither (P failed/conflicted, J rejected or not committed within JOURNAL_WAIT_MS)
        → stay on the form, error shown, J cancelled + guarded discard queued
  P 2xx → settleOp(op, stamp)    P failed/conflict → parkOp(op) / releaseOp(op)
  tab dies → hold expires → wake timer → replay (sync-changes.ts) with journal policy
```

## 3. Context in the code today

| Piece | Where | Behaviour that matters here |
|---|---|---|
| Outbox storage | `frontend/src/lib/utils/offline-outbox-db.ts:17` | IndexedDB `vroom_offline` version 1, store `outbox`. The expense key is the user id (`outboxes.ts:44`); each value is a JSON array. `updateOutbox` is one readwrite transaction over one key, resolves on `oncomplete`, and can't be cancelled. `allOutboxRows` skips non-array values. |
| Write queue | `expense-outbox.ts:365-386` `changeOutbox`, `changeQueue` | Serializes this tab's writes. An IndexedDB failure makes `changeOutbox` return `false`; the localStorage path is used only when the outbox was never opened (`outboxBroken`, or `outboxOwner !== owner`). |
| Row types | `expense-outbox.ts` `OfflineExpenseChange` | `{kind, id, vehicleId, serverId?, baseUpdatedAt?, changes?, timestamp, needsAttention?, attentionReason?, lastError?}`. `queuedChangeFor` (`:524`) returns the first change row for a `serverId`. |
| Offline edit | `queueExpenseEdit` (`:545`), from `expense-form-actions.ts:160-170` | Refuses a payer change or financing unlink offline. Merges into the existing row with `...clearFailure(existing)` (`:558`), so the merged row inherits every other field. |
| Rows without `serverId` | `dropUnsentDeletes` (`:659`), `sendableChanges` (`expense-delivery.ts:133`) | A change row with no `serverId` is never sent, and is removed at the start of the next `syncQueuedChanges` (`sync-changes.ts:220`). |
| Replay | `sync-changes.ts:178` `deliverChange` | Sends `PUT /expenses/:serverId` with `changesToBackend(changes)` (`:87`), `timeZone` and `expectedUpdatedAt = baseUpdatedAt` (via `toOutboxOp`). A 2xx calls `settleSentChange`; `EXPENSE_CHANGED` goes to `conflictFor` (`:160`), whose dialog offers keep mine (rebase, `resolveChangeConflict`) or keep server. `syncQueuedChanges` works from the batch read at the start of the run. |
| Settle | `settleSentChange` (`:635`), `changesSince` (`:626`) | Field-wise: keeps only fields whose value differs from the sent snapshot, so a coordinate pair can be split. |
| In-tab edit | `pending-edits.svelte.ts` `put` (`:200`), `send` (`:252`), `undoEdit` (`:326`), `applyMyChanges` (`:354`) | `put` reads `versions.get(id)` at dispatch. `applyMyChanges` re-sends after a conflict, Undo included; `pending-edits-wire.svelte.test.ts:223-237` asserts that. `PendingSyncNote.svelte:88-117` shows Apply for any writable conflict. |
| Auto-sync | `sync-manager.ts:177-180` `startIfPending`, `:229` `requestAutoSync`, `:250-261` `continueAutoSync` | Startup starts sync only when `sendableChanges` is non-empty. `requestAutoSync` goes through the back-off, which is at least 30 s. |
| Location scrub | `LocationSection.svelte:76-90`, `clearQueuedLocations` (`:757`), `location-cleared.ts` | Mark, then local scrubs, then the server `deleteAll`, then mark again. The server bumps `updatedAt` only on rows that had location (`backend/src/api/location/repository.ts:65-78`). |
| Sign-out | `sign-out.ts`, `auth.svelte.ts:263` `runLogout`, `device-data.ts:66` | Remove: `clearOfflineQueue` empties each outbox key; this runs before `signOut()` and the `onSignOut` hooks. |
| Server versions | `backend/src/api/expenses/repository.ts:869` | `nextUpdatedAt` is strictly increasing per row, so a version is never reused. |

## 4. Contracts

### 4.1 Persisted row: additive only (AC1)

Same database, same version (1), same store, same account key, same array. **No version bump, no
new store, no rename, no removal, and no existing field takes a new meaning.** A row without the new
field behaves exactly as on dev.

One new optional field on `OfflineExpenseChange`:

```ts
journal?: {
  tab: string;          // TAB_ID of the tab whose pending-edits owns delivery
  until: number;        // epoch ms; hold lease, renewed before every in-tab send
  ops: string[];        // opIds merged into this row, oldest first, all unconfirmed
  gen: number;          // admission generation the row was written under (§5.7)
  locAt?: number;       // earliest time the row's location values were read (§5.6)
  undo?: {
    op: string;         // the Undo's opId
    parent: string;     // the opId of the edit it undoes
    of: string;         // the expense's serverId
    role: 'parent' | 'restore';
    parentBase: string; // the version the parent edit was sent against
  };
}
```

None of these hold user data or location data: ids, times and counters only. User values stay in the
existing `changes` keys, which every release's scrubs already reach.

Two row shapes use it:

| Shape | `kind` | `serverId` | `baseUpdatedAt` | `changes` | Sent by new code as |
|---|---|---|---|---|---|
| Forward journal row | `'update'` | set | the version the first op was sent against | merged forward values | dev's update replay, plus journal policy (§5.4) |
| Undo pair: `role: 'parent'` | `'update'` | **absent** | absent | the parent edit's forward values (kept for the check in §5.5) | never sent |
| Undo pair: `role: 'restore'` | `'update'` | **absent** | the parent's own 2xx stamp once known, else absent | the values the Undo restores | a pinned restore (§5.5) |

A restore row with a known parent stamp has no parent row beside it.

One new key in the same store: `expenses-closed:<userId>`, value `{gen: number}` (§5.7). It is
not an array, so `allOutboxRows` skips it, and no existing code reads it.

`ExpenseChanges` gets **no new keys**. The payer (`paidByDriverId`) and the financing link
(`sourceType`/`sourceId`) are not journaled. An edit that changes either is not journalable, and so
waits for the server under I1 (D8), just as the offline path refuses it. `locPrecision` is never
stored, because the server derives it and `toBackendExpense` never sends it.

### 4.2 What the previous release does with these rows (AC1)

The previous release ignores `journal` and the closed key. Per shape:

- **Forward journal row.** It is a normal queued edit, and `isQueuedChange` is true. The previous
  release replays it: PUT, `expectedUpdatedAt = baseUpdatedAt`, same body. It may send while a new
  tab holds the row. Then one PUT wins and the other gets `EXPENSE_CHANGED`, which opens dev's conflict
  dialog. That dialog's keep mine re-sends the user's own Saved edit, which is dev's policy for a
  queued edit. No PUT goes out without a version check.
- **Undo rows (both roles).** There is no `serverId`, so `sendableChanges` never offers them and no
  request goes out. `dropUnsentDeletes` removes them at the start of the next sync run. **Defined
  outcome: the previous release never applies, rebases or restores an Undo. It discards the Undo
  unsent, and the expense keeps whatever the server already has.** The Undo was never acknowledged
  (§5.5, the toast reads "Undoing…" until the server confirms), so no promise is broken.
- **Scrubs.** Its `clearQueuedLocations` strips location keys from `changes` of every row, and its
  sign-out Remove empties the key. Neither needs to know about `journal`, which holds no user data.
  Its Remove doesn't write the closed marker; §5.7 covers that residual.
- **An offline edit made in an old tab** can merge into a forward journal row through the old
  `queueExpenseEdit`, which keeps `journal` through the spread. The new code then handles a row with
  extra fields under the forward-row policy. The already-applied check in §5.4 compares every key of
  `changes`, so a merged row is settled only when the server holds all of it; otherwise dev's dialog
  opens. Nothing undo-specific can apply, because undo rows have no `serverId` to merge into.

S1 proves this against the previous release's real code (§8, S1 "baseline replay"). The proof is a
**stop condition**: if it fails, S2 to S4 don't start, and the row shape comes back for review.

### 4.3 Server API unchanged; replay-body parity (AC2)

No backend change. The in-tab PUT stays `expenseApi.updateExpense` → `PUT /expenses/:id`. Replay
stays `changeHandlers['expense.update']`, with the same route and the same body keys, plus
`timeZone` and `expectedUpdatedAt`.

`journalChanges(payload, clearedFields)` builds `changes` so that
`changesToBackend(changes)` equals `toBackendExpense(payload, {isEdit: true, clearedFields})`,
without `currency` and `locPrecision`. These rules hold **after every write, merge and settle**, not
only at the first write:

- **Absent and null.** A key the payload doesn't carry is absent and isn't sent. A cleared field in
  `CLEARABLE_FIELDS` (`expense-outbox.ts:132`) is stored as `null` and sent as `null`. The journal
  contains only `CHANGE_FIELDS` keys, so `storeField` covers every journaled key. Edits that need a
  `null` outside that set (payer clear, financing unlink) aren't journaled (§4.1).
- **Coordinate pair.** `latE6` and `lngE6` are one unit. The writer stores both (`withWholePoint`),
  a merge replaces both, and `changesSince` keeps both whenever either differs. If a scrub removes
  one, it removes both.
- **Measurement.** `volume` and `charge` are one unit (both go to the backend's `volume`;
  `changesToBackend` prefers `charge`). A merge that sets either deletes the other key from the merged
  changes. `changesSince` keeps the present member, together with `fuelType`, whenever the measurement
  or `fuelType` differs.
- **Amount.** It is rounded to the minor unit with the edit's currency, as `storableChanges` does today.

S1 tests parity table-driven. It covers single writes, a merge of two edits (pin then a second pin;
EV charge then gasoline volume), and a settle-and-rebase with a later edit merged in. For each
resulting row it checks the replayed request for pair completeness, which the backend's
`updateExpenseSchema` enforces (`backend/src/api/expenses/routes.ts:244-282`). S4's e2e runs a reload
replay against the real backend.

## 5. Behaviour

### 5.1 Operations and lineage

Each user action on an expense in a tab creates an **op**: `{opId, kind: 'edit' | 'undo', expected}`.

- An edit that isn't chained: `expected` = `versions.get(id)` after `noteVersion(before.updatedAt)`,
  fixed once **when the op is created**. That is what dev sends today, but it is no longer re-read at
  dispatch.
- A chained edit: the form opened on this tab's own unconfirmed edit (`covers(entry, before)`), and
  the PUT is queued after it in `inFlight`. `expected = {after: prevOpId}`, which resolves only from
  `prevOpId`'s own 2xx stamp.
- An Undo: `expected = {after: parentOpId}`, always. It is resolved only from the parent's own 2xx
  (`entry.savedAt` for that op), never from `versions`.
- `put()` sends `op.expected`. The `versions` map stays for the overlay (`covers`, `shownExpense`).

**Joining a row (I3).** The journal transaction joins the op to an existing journal row for that
expense only when all of these hold: the row has a `journal`, `journal.tab === TAB_ID`, the op is
chained on `journal.ops.at(-1)`, the row isn't parked, and it has no `undo`. A new edit merges its
changes using the §4.3 rules and appends its `opId`. In every other case the op **isn't journaled**:

- another tab's row;
- a row from a different lineage in this tab;
- a parked row;
- an undo pair;
- a fresh form opened at a newer version while an older op is still unconfirmed.

An op that isn't journaled waits for the server (I1). Plain offline rows don't block journaling:
they are a different kind of row (§5.8), and at most one journal row per expense sits beside at most
one plain row.

### 5.2 Submit online: when "Saved" appears (I1, AC1)

An edit is **journalable** when all of these hold:

- the IndexedDB outbox is open for this owner (`outboxOwner === owner`, not `outboxBroken`);
- `navigator.locks` exists;
- the edit changes neither the payer nor the financing link.

When it isn't journalable, nothing is written and the flow below runs with J already "not admitted".

`submitExpense` (`expense-form-actions.ts:172`) awaits `scheduleEdit`, which starts J and P together
and resolves at the first of these:

| Known | Result |
|---|---|
| J committed and admitted | "Saved" toast with Undo, then navigate. P carries on as in §5.3. |
| P 2xx (J pending, rejected or not admitted) | "Saved" toast with Undo, then navigate. J, if it commits later, is settled by `settleOp`, which is queued behind it. |
| J rejected or not admitted, and P failed or conflicted | The form stays open with `state.submitError`, as in the direct-save branch (`expense-form-actions.ts:299`). The form still holds the data. Nothing says Saved. |
| P failed or conflicted, J still pending | Wait for J for up to `JOURNAL_WAIT_MS` (10 s). If it commits in time, see the next row. If not, **give up**: the form stays open with the error, `op.cancelled = true`, and `discardOp(op)` is queued. |
| J committed, P failed | "Saved" (the edit is durable). A transient failure releases the hold (`releaseOp`) for sync to replay, with dev's queued-offline info toast. A terminal failure or a conflict parks the row (§5.3). |

While the outcome is unknown, the form shows its existing submitting state (`state.isSubmitting`).

**Late commit after a give-up.** J's `change` callback runs inside the transaction. It checks
`op.cancelled` first and writes nothing if it is set. If the callback had already run, the commit can
still land after the give-up. Then the queued `discardOp(op)` runs next, because `changeQueue`
serializes this tab's writes and IndexedDB orders readwrite transactions on the store. It removes
exactly that op's contribution, and so the edit the user was told failed is never replayed. J can't
stay pending for ever, because the database version never changes and so `open` can't be blocked.
`JOURNAL_WAIT_MS` decides only when the error appears, not whether data survives.

**Inside J.** All of these are checked in the same readwrite transaction (two keys: the rows and the
closed marker, through a new `updateOutboxKeys` in `offline-outbox-db.ts`):

1. the closed marker: reject if `marker.gen > tabAdmittedGen` (§5.7);
2. joining (§5.1): append a new forward row, or merge into this lineage's row, or reject;
3. location: strip `location`/`latE6`/`lngE6` if `clearedSinceFormOpened(account, openedAt)` (§5.6);
4. hold: `journal.tab = TAB_ID`, `journal.until = now + HOLD_MS`.

### 5.3 In-tab delivery (I2)

Every outcome names its op, and changes the row only if `journal.ops` still contains it.

| Outcome for op X | Journal write | UI |
|---|---|---|
| 2xx with stamp s | `settleOp(X, sentSnapshot, s)`: drop the ops up to and including X. If later ops remain, keep their changes (pair-aware `changesSince`) and rebase `baseUpdatedAt` to s. They are all chained on X (I3), so that is their own parent's stamp. A restore row whose `undo.parent === X` gets `baseUpdatedAt = s`, and its parent row is removed, in the same transaction. | unchanged |
| Already applied after a timeout (`ownTimedOutSave`, an edit only) | as for a 2xx, with the GET's stamp | unchanged |
| Transient failure | `releaseOp(X)`: `journal.until = 0`, so sync replays it | dev's toast with Retry |
| Terminal or forbidden failure | `parkOp(X, reason)`: `needsAttention`; the hold is kept while the tab lives | dev's toast with Retry (none when forbidden) |
| Conflict (an edit) | `parkOp(X)` | dev's toast with Apply and Reload |
| Conflict (an Undo) | `discardOp(X)` | "Couldn't undo: the expense changed after your edit", with Reload only (§5.5) |
| Retry / Apply (an edit) | `unparkOp(X, expected')`. Apply rebases to `currentUpdatedAt`, like dev, and only for edits. | unchanged |
| Reload | `discardOp(X)`: removes the row only if `journal.ops` is exactly `[X]`; otherwise it removes X's changes the way a settle does | unchanged |
| Account changed (`account() !== at`) | **no write** | unchanged |

**Drawing the row.** `queuedChangeStates` and `withQueuedEdit` skip rows where
`journal.tab === TAB_ID`, because the in-memory overlay draws those. Other tabs, and this tab after a
reload (it has a new `TAB_ID`), draw a forward journal row as a queued edit, and an undo pair as
"saving" with the server's values.

### 5.4 Replay after a reload or a closed tab

- **Hold.** `sendableChanges` skips journal rows with `journal.until > now`, and rows held by this
  tab. `dropUnsentDeletes` keeps rows that have `journal.undo`.
- **Wake.** After every queue load and every sync run, the sync manager arms `holdWakeTimer` at the
  earliest `journal.until` among held rows from other tabs. When it fires it calls `syncSoon()`
  directly, not `requestAutoSync()`, which would add the 30 s back-off (`sync-manager.ts:250-261`).
  `startIfPending` arms it as well, so a cold start with only a held row delivers that row within
  `HOLD_MS` (35 s = 2 × `EDIT_TIMEOUT_MS` + 5 s), without any online or visibility event.
- **Forward journal row, `EXPENSE_CHANGED`.** GET the expense. If the server already holds every key
  in `changes` (the comparator moves from `pending-edits.svelte.ts:169-183` (`sameValue`, `sameEdit`) into
  `sync/already-applied.ts`), settle with the server's `updatedAt`, and no dialog opens. Otherwise
  the path is dev's: `conflictFor` and the dialog. This is safe because nothing is sent on a match.
- **Undo rows** follow §5.5, and never reach `conflictFor`.
- **Dispatch.** `deliverChange` re-reads a journal row from the queue right before sending, rather
  than trusting the run's batch, and applies §5.6.

### 5.5 Undo lifecycle (AC5, I4, I5)

Undo is acknowledged only when the server confirms it. Until then the toast reads "Undoing…", and
the row shows its saving state. Then it reads "Changes undone". A durable restore row exists so that a
reload can finish the Undo, not so that the Undo can be acknowledged early. That way, an older release
dropping the row (§4.2) never breaks a promise.

**A. Undo after the edit's own 2xx** (the edit's row is already settled):

- Op U has `expected = savedAt`, the parent's own stamp. Its own transaction appends a restore row:
  `undo.role = 'restore'`, no `serverId`, `baseUpdatedAt = savedAt`, and `changes` =
  `journalChanges(restorePayload(entry))`, with location stripped against the parent's `openedAt`
  (§5.6). Admission and joining rules are the same as for an edit. When it isn't admitted, U runs in
  memory only, and the toast still waits for the server.
- PUT with `expectedUpdatedAt = savedAt`. A 2xx settles it, and the toast reads "Changes undone". On a
  conflict, the restore isn't applied, whoever made the newer save. The row is discarded, and the
  toast and the expense row offer Reload only.
- Crash before the response: on replay the restore row is sent with its pinned `baseUpdatedAt`. A
  2xx settles it, with an info notice "Your undo was finished". On `EXPENSE_CHANGED`, GET the expense.
  If the server already holds every restore value, the row is settled. Otherwise it is removed, with a
  notice "Your undo wasn't applied because the expense changed after your edit" and an Open expense
  action. **Never keep mine, never a rebase.**

**B. Undo before the edit's 2xx** (the parent edit F is in flight, failed or parked):

- In one transaction, if the forward row's `journal.ops` is exactly `[F]` and it is this tab's
  lineage:
  - the forward row becomes `undo.role = 'parent'` (`serverId` removed, `undo.of` = the expense id,
    `undo.parentBase` = F's base, `changes` kept);
  - a restore row is appended, with no `baseUpdatedAt` yet.

  Any other shape (F chained after an earlier unconfirmed edit, or F not journaled) leaves U in
  memory only. It is still unacknowledged until confirmed.
- In the tab:
  - F's 2xx with stamp s: in one transaction (§5.3, the first row), remove the parent row and pin the
    restore row to s. Then send U with `expectedUpdatedAt = s`. This is case A from there.
  - F definitively not applied (a terminal failure, forbidden, or a 409, because a 409 means F wasn't
    written): remove both rows; nothing is sent. The toast reads "Changes undone", since the server
    still has the values from before.
  - F timed out: `ownTimedOutSave` can't tell F's stamp from a later one, so it is handled as an
    unknown outcome, like a crash (next item).
- **Crash windows**:

| Window | What survives | Replay |
|---|---|---|
| Undo clicked, F's 2xx not yet persisted | parent row and restore row, no pin | GET the expense. **`updatedAt === parentBase`**: F never landed, so remove both and send nothing; the server already has the values from before. **Otherwise F's outcome is unknown.** The client can't learn F's stamp without an API change (AC2). It **does not restore**: it removes both rows and shows a notice with Open expense. The copy depends on the content: "Your undo didn't finish. Your edit was saved." when the server holds every value in the parent row, otherwise "Your undo didn't finish, and the expense has changed since." The user can edit the expense with a normal, version-checked save. |
| F's 2xx persisted (restore pinned), U not yet confirmed | restore row pinned to F's own stamp | case A's crash path: pinned PUT; a conflict isn't applied |
| U confirmed, settle not yet persisted | pinned restore row | the replay conflicts on U's own stamp. The already-applied check finds the restore values, so the row is settled with no request and no notice. |

  The window that can't be resolved is a single IndexedDB transaction after F's response, or an F
  timeout. Its outcome is "not restored, user told", never a restore over a version the Undo didn't
  pin.

**Action handlers.** `applyMyChanges(id)` returns at once for an Undo entry. `editFailureStates`
tags Undo conflicts with `undo: true`, and `PendingSyncNote.svelte:88-117` then renders Reload only.
`reportConflict` gives an Undo entry no Apply action. `pending-edits-wire.svelte.test.ts:223-237`,
which asserts the old override, is replaced by its opposite (S3).

### 5.6 Location removal (AC3, I6)

What each piece holds:

- `changes.location`, `changes.latE6` and `changes.lngE6` are the only location data, in every row
  shape, undo rows included.
- `journal.*` holds no location. The scrub leaves it alone, so `journal.locAt` survives and still
  makes the dispatch check strip later.
- A row emptied by the scrub is removed (dev's rule). An undo pair is removed whole when either of its
  rows is emptied.

The three boundaries:

1. **Every journal write.** That covers an edit, a merge, an Undo restore and the pin on a settle.
   Each re-checks `clearedSinceFormOpened(account, op.openedAt)` inside the transaction and strips
   whatever was read before the clear. An Undo uses the parent's `openedAt`, because the values it
   restores were read when the parent's form opened. `journal.locAt` keeps the earliest such time
   for the row.
2. **Every journal-row PUT, at dispatch** (in-tab `put()` and replay `deliverChange`). It takes the
   shared Web Lock `vroom-location-send:<userId>` and re-reads the row (replay) or the payload (in
   the tab). It strips location keys if `locationsClearedSince(account, journal.locAt)`, persists the
   strip for the op, and then sends. An empty body isn't sent; the op is settled as nothing to send.
   The lock is held until the response.
3. **Already-started sends.** `deleteAll` (`LocationSection.svelte:76`) keeps its order: mark, then
   local scrubs. Then it runs `locationApi.deleteAll` **inside the exclusive** request for the same
   lock. Every location-carrying journal PUT that had already started in any tab finishes first, and
   the server-side delete then clears what it wrote, because that row now has location, so the server
   bumps it. Every send after that reads the mark and strips. A late settle of such a send can't
   bring coordinates back: settle never inserts, and `changesSince` only keeps keys present in the
   scrubbed row. The confirm dialog's existing working state (`ConfirmDialog.svelte` `isWorking`) covers the wait, which is at most one
   `EDIT_TIMEOUT_MS`.

Without `navigator.locks`, nothing is journaled (§5.2), so dev's in-tab `send()` check is all that
applies. Plain offline rows keep dev's snapshot replay (a follow-up, §8).

### 5.7 Sign-out admission (AC3, I7)

- When a tab becomes the queue owner for an account (`followOwner` → `loadOutbox`), it reads
  `expenses-closed:<userId>` and stores `tabAdmittedGen = marker?.gen ?? 0`.
- **Remove** (`clearOfflineQueue` for the expense key) runs one two-key readwrite transaction. It
  writes `{gen: n + 1}` and empties the rows. It is the first thing `removeDeviceData` does for the
  expense outbox, so it comes before `signOut()` and the `onSignOut` hooks in `runLogout`.
- Every journal transaction reads the marker (§5.2, step 1), and rejects when `marker.gen >
  tabAdmittedGen`. IndexedDB serializes readwrite transactions on the store, so a journal write that
  is in progress either commits before Remove, which then empties it, or runs after it and is
  rejected. That holds for any tab, including the signing-out tab between Remove and its sign-out
  hooks.
- Results after Remove (a late 2xx, a park) find no op, and results never insert (I2).
- **Keep** writes no marker. Rows stay for that account, and the hold expires within `HOLD_MS`, so
  they replay at its next sign-in, through §5.4's already-applied check if the PUT landed after all.
- A later sign-in of the same account re-reads the marker, so journaling resumes. The marker holds
  only a counter, and the account key it sits beside already exists after Remove (`takeOfflineQueue`
  writes `[]`).
- `countUnsyncedItems` counts journal rows of both shapes, so a sign-out while an edit is unconfirmed
  gets the existing unsynced-items dialog.
- Residual: while the previous release is running, its Remove writes no marker, so a new tab's
  in-progress journal write could survive it under the same account. The baseline test in S1 records
  that, and D6 lists it.

### 5.8 Offline at submit and mixed rows (AC4, I8)

- Offline at submit stays dev's path: `!onlineStatus.current` → `queueExpenseEdit`, with the payer
  and unlink refusals, the `offlineEditQueued` toast and no `journal`.
- `queuedChangeFor` (`expense-outbox.ts:524`) skips rows that have a `journal`. An offline edit on an
  expense that has a forward journal row or an undo pair therefore merges into (or creates) the
  **plain** row for that `serverId`. It never inherits `journal`, `needsAttention`, the hold or
  `undo`.
- The plain row replays and conflicts exactly as on dev: `sendableChanges`, `conflictFor`, and the
  dialog with keep mine or keep server. Journal policy is gated on `journal` being present.
- When a forward journal row and a plain row coexist, each is version-checked against its own
  `baseUpdatedAt`. Whichever lands second gets `EXPENSE_CHANGED`: the plain row goes to dev's dialog,
  and the journal row goes through §5.4. When a plain row coexists with an undo pair, the undo pair
  follows §5.5, and the plain row is untouched.

## 6. Failure modes

| Failure | Result |
|---|---|
| Reload or close while the PUT is in flight, journal committed | The row is held for up to 35 s, then the wake timer replays it. If the PUT had landed, the already-applied check settles it. |
| Journal slow or failing, PUT in flight | No "Saved" until the PUT confirms. If it fails, the form keeps the data and shows the error. |
| Journal commits after the give-up | The callback is cancelled, or a queued `discardOp` removes it. Never replayed. |
| Two edits from two tabs on one expense | The second isn't journaled and waits for the server. Its PUT conflicts if the first landed. |
| Reload on a conflict while a newer op exists | `discardOp` removes only its own op (I2). |
| Undo, then the tab dies | §5.5 crash windows. Never a restore over an unpinned version. |
| Older-release tab | Forward rows are replayed with a version check. Undo rows are dropped unsent. |
| Delete all location data during a send | The send finishes first, then the server delete clears it. Later sends strip. |
| Remove while another tab is journaling | The write commits before Remove (and is cleared) or after it (and is rejected). |
| No IndexedDB outbox, or no Web Locks | Nothing is journaled. Every online edit waits for the server before "Saved". |

## 7. Rollout and activation

Frontend only. Nothing to migrate, since there is one optional field, one new key, and IndexedDB stays
at version 1. **Journaling stays inactive in production until S4.** S1 to S3 ship the storage
contract, the replay side, the scrub and sign-out boundaries, and the in-tab Undo pinning, but no
production code path writes a journal row before S4. So no slice leaves an edit durable while its
Undo, scrub or sign-out handling is missing. A rollback to the previous release behaves as in §4.2.

## 8. Slice plan (AC6)

One PR per slice, in order. Each passes `npm run validate`, and each carries the UI evidence for the
states it exposes (`docs/conventions/UIQuality.md:464-471`).

**S1: storage contract and the downgrade proof (no writer, no UI change).**
Files: `expense-outbox.ts`, `offline-outbox-db.ts`, `expense-changes.ts`, `sync/journal.ts` (new),
`src/lib/utils/sync/__tests__/baseline/` (new).
- `journal` type; the `expenses-closed` key; `updateOutboxKeys`; the op-conditional
  `journalEdit`/`settleOp`/`parkOp`/`unparkOp`/`releaseOp`/`discardOp`/`journalUndo`;
  pair-aware merge and `changesSince`; and `queuedChangeFor` skipping journal rows. None is called
  from production paths yet.
- **Baseline replay.** `scripts/freeze-baseline-replay.mjs <release-tag>` copies the previous
  release's replay path into `__tests__/baseline/` and records each file's SHA-256 at the tag in
  `manifest.json`. That path is `offline-outbox-db.ts`, `expense-outbox.ts`, `outbox-ops.ts`,
  `sync-changes.ts`, `expense-delivery.ts`, `expense-changes.ts`, `queued-changes.ts` and
  `sync-manager.ts`. The script rewrites imports among those files to the frozen copies, and strips
  comments for `no-code-comments.test.ts`. Imports outside that set resolve to the live modules,
  which this design doesn't change. A guard test re-hashes against `git show <tag>:<path>` when the
  tag is present, and fails when a frozen file was edited by hand.
- **Fixture.** `__tests__/fixtures/journal-rows.json` holds a forward row, a forward row with
  coordinates, a parked forward row, a restore row, an undo pair, and the closed marker. The new
  writer must produce it exactly ("journal writer output matches the committed fixture").
- Tests in a new `describe('baseline replay')` block of
  `src/lib/utils/sync/__tests__/offline-changes.test.ts`. It reuses that file's harness (`:161-225`:
  fake-indexeddb, `mockFetch`, `writes()`), loads the fixture into the account key, and drives the
  **frozen** `syncManager.syncAll`:
  - "baseline replays a forward journal row as one versioned PUT with the online body";
  - "baseline hands a forward row's 409 to its conflict dialog and keep_server removes it";
  - "baseline sends no request for undo rows and drops them unsent";
  - "baseline sends a held forward row with expectedUpdatedAt (never unchecked)";
  - "baseline clearQueuedLocations leaves no fixture coordinate or label anywhere in the stored JSON"
    (a deep scan of the stored value);
  - "baseline takeOfflineQueue leaves no journal row";
  - "baseline loadOutbox, allOutboxRows and countUnsyncedItems ignore the closed marker";
  - "baseline queueExpenseEdit merged into a forward journal row replays under forward policy in
    new code".
- **Stop condition.** If any baseline test fails, S2 to S4 don't start, and §4 is redesigned and
  reviewed again.
- More tests, in `offline-outbox.test.ts` (a new `describe('journal rows')` block):
  - "changesToBackend of a journaled row equals the online PUT body" (table-driven, §4.3);
  - "merge then settle keeps the coordinate pair whole: pin (100,200) sent, pin (100,300) queued,
    replay sends both";
  - "charge then gasoline volume merges to one measurement key";
  - "settleOp, parkOp and discardOp do nothing when the row no longer holds the op";
  - "discardOp keeps a newer op merged into the same row";
  - "journalEdit rejects a foreign-tab row, a parked row and an undo pair";
  - "journalEdit is rejected after a Remove that bumped the closed generation";
  - "journalEdit strips location when cleared after the form opened";
  - "journalUndo strips the restored location and label after a scrub";
  - "queueExpenseEdit offline creates a plain row beside a journal row and never inherits journal".

**S2: replay side, scrub and sign-out boundaries (still no writer).**
Files: `expense-delivery.ts`, `sync-changes.ts`, `sync-manager.ts`, `sync/already-applied.ts`,
`queued-changes.ts`, `device-data.ts`, `expense-outbox.ts`, `LocationSection.svelte`,
`location/location-send-lock.ts` (new).
- The hold filter; `holdWakeTimer`; the forward-row already-applied check; undo-row delivery
  (§5.5: the pinned restore, and pair resolution); the dispatch re-read and strip under the shared
  lock; `deleteAll` inside the exclusive lock; Remove writing the marker in the clearing transaction;
  and drawing rows from other tabs.
- Tests in `sync/__tests__/conflict-and-retry.test.ts`, `offline-changes.test.ts`,
  `sync-manager.test.ts`, `sign-out.test.ts` and `offline-clear-locations.test.ts`:
  - "cold start with only a held journal row sends it at journal.until without online or
    visibility events" (fake timers; asserts the PUT time);
  - "a held row from another live tab is not sent before journal.until";
  - "replay of an already-applied forward row settles without a dialog";
  - "replay of a forward row that conflicts opens dev's dialog";
  - "replayed restore pinned to the parent stamp applies on 2xx";
  - "replayed restore over a newer save is removed with a notice and no second PUT";
  - "undo pair with server at parentBase is removed with no request";
  - "undo pair with server moved is removed with the matching notice and no PUT";
  - "a sync run that read a pin before Delete all strips it at dispatch";
  - "deleteAll waits for an in-flight location PUT before calling the server";
  - "Remove bumps the closed generation and a journal write queued behind it stores nothing";
  - "an offline row with EXPENSE_CHANGED still opens the conflict dialog";
  - "an offline memo edit beside a held undo pair is delivered and conflict-checked as on dev".
- UI evidence: `frontend/e2e/journal-replay.evidence.spec.ts`. It seeds rows into IndexedDB with
  `page.evaluate` before load, and captures, at 375 px and 1280 px, light and dark:
  - a queued journal row from another tab;
  - a parked journal row with Retry;
  - "Your undo wasn't applied…";
  - both "Your undo didn't finish…" notices.

  Before: dev has no journal rows, so none of these states exist.

**S3: in-tab Undo pinning and op identity (in memory, still no writer).**
Files: `pending-edits.svelte.ts`, `PendingSyncNote.svelte`, `expense-form-actions.ts`.
- `op.expected` is fixed at creation; Undo is pinned to the parent's own stamp; `applyMyChanges`
  refuses Undo entries; Reload only in the toast and the row; "Undoing…" until confirmed, then
  "Changes undone".
- Tests in `pending-edits.svelte.test.ts` and `pending-edits-wire.svelte.test.ts`:
  - "undo sends expectedUpdatedAt equal to the parent's own 2xx stamp";
  - "undo chained on a delayed parent ignores a newer version noted by a later form";
  - "an Undo that conflicts is not applied over the newer save" (replaces the test at `:223-237`);
  - "applyMyChanges on an undo conflict sends nothing";
  - "PendingSyncNote shows Reload and no Apply for an undo conflict";
  - "undo before the parent lands, parent 409: nothing is sent and Changes undone shows";
  - "undo toast reads Undoing until the restore is confirmed".
- UI evidence: `frontend/e2e/undo-pinned.evidence.spec.ts`. It covers "Undoing…", "Changes undone",
  the undo-conflict toast with Reload only, and the row's conflict note without Apply, at 375/1280,
  light and dark. Before: dev's Apply on undo conflicts, from the wire test.

**S4: activate the writer, with the end-to-end proof.**
Files: `pending-edits.svelte.ts`, `expense-form-actions.ts`, `frontend/e2e/optimistic-edit.spec.ts`,
`frontend/e2e/durable-edit.evidence.spec.ts`, and a re-freeze of the S1 baseline from the latest
release tag (the baseline tests must pass again).
- J and P run together, with §5.2's table; the cancel and the guarded discard; §5.3's op-conditional
  results; Undo journaling (§5.5 A and B); and in-tab dispatch under the location lock.
- Tests in `pending-edits.svelte.test.ts` and `pending-edits-wire.svelte.test.ts`:
  - "no Saved toast or navigation while neither the journal nor the server has confirmed";
  - "journal committed first shows Saved with the PUT still held";
  - "journal rejected and PUT failed keeps the form open with the error";
  - "a journal commit after the give-up is discarded and never replayed";
  - "a landed edit removes its own op only";
  - "a payer change is not journaled and waits for the server";
  - "a second tab's edit on a held row is not journaled";
  - "undo after settle writes a pinned restore row that survives a reload";
  - "undo before the parent lands: kill after F's 2xx but before the pin, then replay shows the notice
    and sends no restore";
  - "no journal write after the account changes".
- E2E (new cases in `optimistic-edit.spec.ts`, real backend, the PUT routed to hang): edit, see Saved, reload; the row
  shows as queued and is delivered after the hold. Also: Undo, then reload, and the restore is
  delivered; and Delete all location data during a held pin PUT leaves no coordinates on the server.
- UI evidence: `durable-edit.evidence.spec.ts`, at 375/1280, light and dark:
  - the form in its submitting state, with the IndexedDB write held by a long-running readwrite
    transaction opened from `page.evaluate` and the PUT hung;
  - Saved once the journal commits;
  - the queued row after a reload;
  - a payer edit waiting for the server.

  Before: dev's immediate Saved, and the edit lost on reload.

Follow-up outside these slices: plain offline rows still replay from the run's snapshot, so they
share dev's stale-dispatch location race. Extending §5.6's dispatch re-read and lock to them is a
separate ticket.

## 9. Decisions (AC7)

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Journal rows: one optional `journal` object on `kind:'update'` rows, in the existing store at version 1. Forward rows keep `serverId`; undo rows have none. | **one-way** | Once released, devices hold these rows. Every later release must keep reading them, or clean them up, until no device holds one. A different format later needs a read-time migration. | reusing a change row without `serverId` for another meaning |
| D2 | Defined outcome for the previous release: forward rows replay with dev's version-checked conflict policy; undo rows are dropped unsent. | **one-way** | This is what released code does with persisted data. A wrong call overwrites or loses an edit, and can't be patched in the old release. The S1 baseline test is the gate. | none beyond D1 |
| D3 | "Saved" only after the journal commits or the server returns 2xx. Give-up keeps the form, and a late commit is discarded by op. | **one-way** | Its failure loses an edit the user was told was saved. Loosening it later would bring that loss back. | showing Saved before durability |
| D4 | Undo pinned to its parent's own stamp. When that stamp is unknown, never restore: remove the rows and tell the user. | **one-way** | A looser rule (rebase, or inferring the version from content) would restore over saves nobody reviewed. | auto-finishing an Undo whose parent stamp was lost |
| D5 | The location boundary: checks inside each journal transaction and at dispatch, plus the Web Lock between journal PUTs and the server delete | **one-way** | Its failure re-exposes deleted coordinates on the server. | journaling without Web Locks |
| D6 | The `expenses-closed:<userId>` generation key, written by Remove in the clearing transaction and read by every journal transaction | **one-way** | A persisted key, which later releases must keep honoring or clearing. Its failure leaves rows after Remove. Residual: the previous release's Remove doesn't write it (§5.7). | none |
| D7 | Journal only with an open IndexedDB outbox and `navigator.locks`; otherwise wait for the server | two-way | Code only. The fallback is the conservative path. | nothing |
| D8 | Payer and financing-link edits aren't journaled; they wait for the server | two-way | Code only. They can be journaled later, once their nulls are in the §4.3 parity and the baseline dialog question is reviewed. | nothing |
| D9 | One lineage per journal row; ops that aren't chained aren't journaled; offline edits never merge into journal rows | two-way | Code only. Rows stay compatible. | nothing |
| D10 | `HOLD_MS` 35 s, with a dedicated wake timer | two-way | A constant and a timer. No data depends on it, and a late replay is still version-checked. | nothing |
| D11 | `JOURNAL_WAIT_MS` 10 s after a server failure | two-way | A constant. It decides only when the form shows the error. Durability is D3's job. | nothing |
| D12 | Undo acknowledged only on server confirmation ("Undoing…", then "Changes undone") | two-way | Copy and UI | nothing |
| D13 | Slice order, and activation only in S4 | two-way | Planning only | nothing |
| D14 | A frozen baseline copy, with a SHA-256 manifest, for the downgrade test | two-way | Test infrastructure | nothing |

D1 to D6 are one-way, because each one's failure would lose, overwrite or expose data, or because it
fixes a persisted format that other releases read. They go to the TPM for approval. D7 to D14 are
two-way, for information.
