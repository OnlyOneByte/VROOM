# HLD: durable optimistic expense edits (vr-w4mn)

Status: proposed. Area: frontend only. Found by vr-wut.

## 1. Problem

An online expense edit shows "Expense updated successfully" with Undo and navigates away while its
PUT is still in flight. `scheduleEdit` in `frontend/src/lib/utils/pending-edits.svelte.ts` keeps
the edit only in memory (the `edits` and `inFlight` SvelteMaps). If the tab reloads or closes in
that window (up to `EDIT_TIMEOUT_MS` = 15 s), the edit is lost without a word, even though the user
was told it was saved.

vr-wut spent 8 rounds on fixes that didn't work:

- Awaiting the PUT before the toast broke the ordering between Undo and the edit, the location
  interlock (`withoutClearedLocation`), and the offline-at-submit branch.
- An ad hoc fallback to the outbox, added after a failure, left location data behind after
  "Delete all location data", and left rows behind on sign-out.

## 2. Approach (approved)

Write each pending online edit to the existing durable expense outbox when the user submits, and
remove that journal row when the server confirms the save. The in-memory pending-edits flow stays
as it is: the toast, Undo, the overlay and the in-tab PUT. The journal row is a backup that makes
the edit survive a reload. Nothing about the network path changes.

```
submit (online)
  └─ journalExpenseEdit(row, hold = this tab)    IndexedDB write, awaited, bounded
       ├─ toast "Saved" + Undo, navigate          (unchanged)
       └─ in-tab PUT (unchanged request)
            ├─ 2xx            → settleSentChange(sentSnapshot, stamp)   row removed or rebased
            ├─ failed/forbidden/conflict → park row (needsAttention), in-tab toast as today
            └─ tab dies        → hold expires → sync manager replays row (sync-changes.ts)
```

## 3. Context in the code today

| Piece | Where | Behaviour that matters here |
|---|---|---|
| Outbox storage | `frontend/src/lib/utils/offline-outbox-db.ts` | IndexedDB `vroom_offline`, version 1, a single store `outbox`. Each account's key holds a JSON array of rows. Every write is a read-modify-write `updateOutbox` in one readwrite transaction. |
| Row types | `frontend/src/lib/utils/sync/expense-outbox.ts` `OfflineExpense`, `OfflineExpenseChange` | A queued edit is `{kind:'update', id, serverId, vehicleId, baseUpdatedAt, changes, timestamp, needsAttention?, attentionReason?, lastError?}`. There is one row per `serverId` (`queuedChangeFor`). |
| Kind test | `isQueuedChange` | Only `kind` `'update'` or `'delete'` counts as a change. Any other row is read as a create. |
| Offline edit | `queueExpenseEdit`, called from `expense-form-actions.ts` `submitExpense` when `!onlineStatus.current` | Refuses a payer change or a financing unlink while offline. Merges into the existing row. |
| Replay | `frontend/src/lib/utils/sync/sync-changes.ts` `deliverChange` | Sends `PUT /expenses/:serverId` with `changesToBackend(changes)` (`...rest` spread), `timeZone` and `expectedUpdatedAt = baseUpdatedAt`. On success it calls `settleSentChange`. EXPENSE_CHANGED goes to `conflictFor`, which opens the conflict dialog. |
| Settle | `settleSentChange(sent, updatedAt)` | Removes the row if nothing changed since `sent`. Otherwise it keeps only the later fields (`changesSince`) and rebases `baseUpdatedAt`. |
| Location scrub | `clearQueuedLocations(labels)`, called by `LocationSection.svelte` `deleteAll` after `markLocationsCleared` | Strips `latE6`, `lngE6`, `locPrecision` (and `location` when `labels` is set) from `changes`, and drops a row whose `changes` end up empty. |
| Sign-out scrub | `sign-out.ts` `chooseForUnsynced` → `countUnsyncedItems`, then `removeDeviceData` → `clearOfflineQueue`, and `takeOfflineQueue` | Counts every outbox row. "Remove" drops whole rows for the account. |
| Row UI | `queued-changes.ts` `withQueuedEdit`, `queuedChangeStates`; `ExpensesTable.svelte:93-100` | A queued update row draws a "saving" or "failed" state. `queuedChangeStates` comes after `editFailureStates` in the Map, so it wins. |

## 4. Contracts

### 4.1 Persisted row: additive only (AC1)

The journal row is an ordinary `OfflineExpenseChange` with `kind: 'update'`, in the same array under
the same account key and the same IndexedDB database, version 1. **No version bump, no new store,
no new key, no rename, no removal.** No row's meaning changes: a row without the new fields behaves
exactly as it does on dev.

New optional fields on `OfflineExpenseChange`:

| Field | Type | Meaning | Holds user data? |
|---|---|---|---|
| `journaled` | `true` | This row backs an online edit. It turns on the already-applied check on replay (§5.3). | no |
| `heldBy` | `string` | Id of the tab whose pending-edits owns delivery and the row's UI. | no (random UUID) |
| `heldUntil` | `number` (epoch ms) | The time lease. While `Date.now() < heldUntil`, no sync manager in any tab sends the row. It is renewed on every in-tab send. | no |
| `undo` | `true` | The row's `changes` restore an earlier save (an Undo). On a replay conflict it is dropped, not offered as "keep mine" (§5.4). | no |

New optional keys inside `ExpenseChanges`, which are needed because an online edit can change
things the offline path refuses:

| Key | Type | Why |
|---|---|---|
| `paidByDriverId` | `string \| null` | Online edits can change the payer, which `offlineEditNeedsConnection` refuses offline. |
| `sourceType` | `'financing' \| null` | Unlinking a financing payment (`clearsFinancingLink`), and Undo re-linking it (`restorePayload`). |
| `sourceId` | `string \| null` | Sent together with `sourceType`, as `updateExpenseSchema` requires. |

`locPrecision` is **not** journaled. `toBackendExpense` never forwards it, and the backend's
`createExpenseSchemaBase` omits it because the server derives it. Location data stays only in the
existing `changes` keys `location`, `latE6` and `lngE6`, which both today's scrub and the scrub one
release older already strip.

`CHANGE_FIELDS` in `expense-changes.ts` is typed `keyof ExpenseChanges & keyof OfflineExpense`, so it
can't include `paidByDriverId`, `sourceType` or `sourceId`. S1 adds a sibling `EDIT_ONLY_FIELDS` list.
These functions handle it, or the keys won't round-trip:

- `storableChanges`, which iterates `CHANGE_FIELDS` and would drop them;
- `changesToBackend`, which spreads `...rest` and so passes them already;
- `changesSince`, which works on any key;
- `withQueuedEdit` / `applyExpenseChanges`, for showing the payer after a reload.

`editedFields`, which is for creates only, is unchanged.

**A frontend one release older** opening an outbox that has journal rows in it:

- `isQueuedChange` is true and `normalizeEntry` passes the row through unchanged. It is a normal
  queued edit, never misread as a create. This is why a new `kind` was rejected.
- It ignores `journaled`, `heldBy`, `heldUntil` and `undo`. Its `changesToBackend` spreads `...rest`,
  so it sends `paidByDriverId`, `sourceType` and `sourceId` verbatim: the same body the online path
  sends.
- The worst case is a spurious EXPENSE_CHANGED. Say it replays a row whose PUT already landed, or
  sends it while a newer tab holds it. The old frontend then opens its existing conflict dialog,
  and the user picks a side. There is no duplicate (a PUT, not a POST), and nothing is lost or sent
  without a version check.
- An `undo` row is no exception. The old frontend sends it with `expectedUpdatedAt =
  baseUpdatedAt`, so over a newer confirmed save it gets EXPENSE_CHANGED and is not applied. It
  restores over that save only if the user picks "keep mine" in the conflict dialog, which shows
  both versions. That is the same explicit choice dev offers for any conflicting queued edit, so
  nothing is overwritten silently.
- Its `clearQueuedLocations` and `takeOfflineQueue` / `clearOfflineQueue` still scrub every row
  completely, because the new fields hold no location data.

Going the other way, a new frontend reading rows written by an old one finds no new fields and
treats them exactly as dev does.

### 4.2 Server API: unchanged (AC2)

No backend change. The in-tab PUT stays `expenseApi.updateExpense` → `PUT /expenses/:id`, with the
body from `toBackendExpense(payload, {isEdit, clearedFields})` plus `timeZone` and
`expectedUpdatedAt`. A replay uses the existing `changeHandlers['expense.update']` in
`sync-changes.ts`, with the same route and the same body keys.

The journal's `changes` are built so that `changesToBackend(changes)` equals the in-tab body:

- cleared measurements (`clearedFields`) are stored as `null`;
- `currency` is dropped, as both paths do today.

A unit test in S1 pins this equality.

## 5. Behaviour

### 5.1 Submit (online)

`scheduleEdit` becomes `async`. Before the toast it awaits
`journalExpenseEdit(syncedExpenseRef(before), journalChanges(payload, clearedFields), hold)`:

- The function is new, in `expense-outbox.ts`, next to `queueExpenseEdit`. It shares the row-merge
  helper, but not the offline branch's refusals.
- It merges into the existing row for `serverId`, or appends a new one with
  `baseUpdatedAt = before.updatedAt`. It sets `journaled`, `heldBy = TAB_ID` and
  `heldUntil = now + HOLD_MS` (30 s, which covers `EDIT_TIMEOUT_MS` = 15 s plus the conflict GET).
- **Location interlock inside the transaction.** The `change` callback that runs inside the
  `updateOutbox` transaction calls `withoutClearedLocation(changes, openedAt)`, the same
  `clearedSinceFormOpened` check `send()` uses today.
  - In the same tab, `changeQueue` serializes writes, and `markLocationsCleared` runs before
    `clearQueuedLocations` is queued.
  - Across tabs, IndexedDB readwrite transactions on `outbox` are serialized, and the localStorage
    mark is set before the clearing tab opens its transaction.
  - So a journal write either commits before the scrub, which then strips it, or reads the mark
    and strips itself.
- It returns the **sent snapshot**: the row exactly as the PUT will carry it, with `changes` limited
  to this edit's fields. pending-edits keeps it for `settleSentChange`.
- **Failure or a slow write.** If IndexedDB fails, the localStorage fallback (`changeQueue` when
  `outboxBroken`) is used, as for offline rows. If that fails too, or the write takes more than 2 s,
  `scheduleEdit` carries on exactly as dev does, in memory only. No new UI appears.

### 5.2 In-tab delivery

`put()` is unchanged except for what happens when it settles. Every send renews `heldUntil`.

| In-tab outcome | Journal row | UI |
|---|---|---|
| 2xx (`landed`) | `settleSentChange(sentSnapshot, stamp)`. Removed, or rebased to `stamp` if later changes (an Undo, or an offline edit) were merged in. | unchanged |
| Already applied after a timeout (`ownTimedOutSave`) | settled as 2xx | unchanged |
| Failed or forbidden | parked: `needsAttention`, `attentionReason`; the hold is kept | today's toast with Retry |
| Conflict | parked, as above | today's toast |
| `retryEdit` / `applyMyChanges` | park cleared, hold renewed | unchanged |
| `reloadLatest` | the row is removed, like the conflict dialog's keep-server | unchanged |
| Account changed (`account() !== at`) | **no write**; the row stays for its owner and replays later (§5.3) | unchanged |

Parking stops the sync manager and Retry from both sending. After a reload the parked row shows up
in the existing needs-attention UI (`queuedChangeStates` with a `changeId`), so the failure lasts
past the reload too.

pending-edits only updates or removes the row by `id` (`updateEntry` / `settleSentChange`), and
never re-inserts it. So a late PUT can't bring back a row that a scrub or a sign-out removed (§5.5).

**Row UI while this tab holds the row.** `queuedChangeStates` and `withQueuedEdit` skip rows whose
`heldBy === TAB_ID`, because the in-memory overlay (`shownExpense`, `editFailureStates`) already
draws them. Without that skip, `queuedChangeStates` would win in `ExpensesTable.svelte:93-100` and
double-draw the row. Other tabs, and this tab after a reload (a new `TAB_ID`), draw it as an
ordinary queued edit.

### 5.3 Replay after a reload or a closed tab

- `sendableChanges` (in `expense-delivery.ts`) skips rows where `heldUntil > Date.now()`, and a
  held row's own tab never sends it there. When it skips a held row, the sync manager arms one
  `requestAutoSync` at the earliest `heldUntil`, so a row left by a dead tab replays within
  `HOLD_MS` after the next start or online event.
- **Already-applied check, `journaled` rows only.** On EXPENSE_CHANGED, `deliverChange` GETs the
  expense first. If the server copy already matches the row's changes, the row is settled as sent:
  `rememberDeliveredChange` and `settleSentChange` with the server's `updatedAt`, and no dialog
  opens. The comparator moves out of `pending-edits.svelte.ts` into
  `frontend/src/lib/utils/sync/already-applied.ts`, so the in-tab and replay paths share it. This
  covers a PUT that landed just before the tab died, before it could settle.
- When the server copy doesn't match, the path is dev's: `conflictFor` and the conflict dialog.
  Undo rows are the exception (§5.4).

### 5.4 Undo version check (AC5)

The invariant: **no Undo PUT is ever sent without `expectedUpdatedAt` equal to the version it was
meant to restore over. When the server has moved past that version, the restore is not applied.**

- `undoEdit` rewrites the same journal row. Its `changes` are merged with
  `journalChanges(restorePayload(entry))`, and it sets `undo: true` and renews the hold. The undo is
  still chained after the edit's PUT in `inFlight`, so the ordering is unchanged.
- **The edit has already landed.** Its settle has rebased `baseUpdatedAt` to our own saved stamp
  (`savedAt`), and `put()` for the undo sends that stamp: `versions.get(id)` is that stamp. A
  confirmed save made after ours, from anywhere, produces EXPENSE_CHANGED.
- **The edit hasn't landed yet when Undo is clicked.** In the tab, the undo waits for the edit to
  land, and then it is the case above. If the tab dies first, the row replays the restore with
  `baseUpdatedAt = before.updatedAt`:
  - if the edit never reached the server, the restore applies, and the result equals `before`;
  - if it did reach the server, the replay conflicts.
- **On conflict:**
  - The already-applied check runs first. If the server already holds the restored values, the
    row is settled.
  - Otherwise, in the tab, the conflict toast for an `undo` entry offers **Reload only**, not
    "Apply my changes". That action, through `expected: null` or `currentUpdatedAt`, would restore
    over the newer save. The row is removed.
  - On replay, a conflicting `undo` row is dropped (`dropChange`), with an info notice that the undo
    wasn't applied because the expense changed since. It is not offered as "keep mine".
- `applyMyChanges` stays as it is for edits that aren't undos.

### 5.5 Sign-out and location removal (AC3)

- **Sign-out.** `countUnsyncedItems` already counts every outbox row, held journal rows included.
  A sign-out while a PUT is in flight therefore gets the existing unsynced-items dialog, which tells
  the truth: the edit isn't confirmed yet.
  - "Remove" drops the whole row with all its new fields (`clearOfflineQueue` / `takeOfflineQueue`).
  - "Keep" leaves it for that account to replay once the hold expires, through §5.3's
    already-applied check if the PUT did land after all.
  - The in-flight PUT's settle is skipped after `onSignOut` (`account()` epoch), so nothing is
    written after the scrub.
  - Sign-out does **not** wait for in-flight edits. That would make `signOut` async, which this
    ticket doesn't need.
- **Location removal.**
  - `clearQueuedLocations` already strips `location`, `latE6` and `lngE6` from the journal row's
    `changes`, and the new fields hold no location data.
  - The race between a submit and a clear is closed by §5.1's check inside the transaction.
  - A row scrubbed to empty `changes` is dropped. The in-tab settle then finds no row and does
    nothing.
  - The in-flight PUT keeps dev's `send()`-time `withoutClearedLocation`.

### 5.6 Offline at submit (AC4)

Unchanged: `!onlineStatus.current` → `queueExpenseEdit`, with the payer and unlink refusals, the
`offlineEditQueued` toast, and no `journaled`/`heldBy`/`heldUntil` fields. An offline row is never
held. It is replayed and checked for conflicts exactly as on dev, because the already-applied check
and the undo handling are gated on `journaled` and `undo`.

## 6. Failure modes

| Failure | Result |
|---|---|
| Reload or close while the PUT is in flight | Row held up to 30 s, then replayed. If the PUT had landed, it is settled through the already-applied check. |
| Reload after an in-tab failure | Parked row in the needs-attention UI, with Retry. |
| Two new-version tabs | The holder sends. The other tab skips the row until the hold expires. |
| Old-version tab sends a held row | One PUT wins. The loser gets EXPENSE_CHANGED: in a new tab the already-applied check settles it; an old tab shows the conflict dialog. Nothing is lost. |
| IndexedDB and localStorage both unavailable | Dev behaviour (in memory only). |
| Scrub after submit | Location stripped, or the row removed. A late settle does nothing. |
| Sign-out with a held row | Unsynced dialog: keep or remove, as for any queued row. |

## 7. Rollout

Frontend only, behind no flag. Nothing to migrate, because every new field is optional and IndexedDB
stays at version 1. A rollback to the previous release replays journal rows as ordinary queued
edits (§4.1).

## 8. Slice plan (AC6)

Build in order, one PR each. Every slice passes `npm run validate` on its own.

**S1: row contract and journal writer.** Files: `expense-outbox.ts`, `expense-changes.ts`,
`sync-changes.ts`, `expense-delivery.ts`, `queued-changes.ts`.
- Add the optional fields (§4.1), `EDIT_ONLY_FIELDS`, and `journalExpenseEdit` with the
  location check inside the transaction.
- `sendableChanges` skips held rows and arms the re-run. The row UI skips rows this tab holds.
- Tests, in `src/lib/utils/__tests__/offline-outbox.test.ts` and
  `src/lib/utils/sync/__tests__/offline-changes.test.ts` (fake-indexeddb):
  - "journals an online edit as a kind:update row with optional fields only";
  - "changesToBackend of a journaled row equals the online PUT body" (table-driven: payer, unlink,
    cleared mileage and volume, location);
  - "an old-shape reader replays a journal row as a normal update". The fixture is the row run
    through dev's `isQueuedChange`, `normalizeEntry` and `changesToBackend`, copied verbatim into
    the test;
  - "a held row is not sent until heldUntil, then is" (fake timers);
  - "journal write strips location when cleared after the form opened";
  - "queuedChangeStates skips rows held by this tab".

**S2: pending-edits journals, settles and parks.** Files: `pending-edits.svelte.ts`,
`already-applied.ts`, `sync-changes.ts`, `expense-form-actions.ts`.
- `scheduleEdit` awaits the journal write. The outcomes in §5.2 apply. The already-applied
  comparator is shared, and `deliverChange` uses it for `journaled` rows.
- Tests, in `src/lib/utils/__tests__/pending-edits.svelte.test.ts`,
  `pending-edits-wire.svelte.test.ts` and `sync/__tests__/conflict-and-retry.test.ts`:
  - "a landed edit removes its journal row";
  - "a failed edit parks its row and Retry clears the park";
  - "a row survives a simulated reload": reset the module state, then replay through
    `syncQueuedChanges`;
  - "replay of an already-applied journaled row settles without a conflict";
  - "an offline row with EXPENSE_CHANGED still opens the conflict dialog" (the dev path);
  - "no outbox write after the account changes";
  - "journal write failure falls back to the in-memory edit".

**S3: Undo version check.** Files: `pending-edits.svelte.ts`, `sync-changes.ts`, `expense-outbox.ts`.
- Undo rewrites the row with `undo: true`. An undo conflict offers Reload only. A conflicting undo
  row is dropped on replay, with a notice.
- Tests, in `pending-edits.svelte.test.ts` and `conflict-and-retry.test.ts`:
  - "undo sends expectedUpdatedAt equal to the landed stamp";
  - "undo after a newer save elsewhere is not applied and offers Reload only";
  - "undo clicked before the edit lands is chained and checked";
  - "replayed undo row over a newer save is dropped with a notice";
  - "replayed undo row already applied settles".

**S4: scrub interlocks and end-to-end proof.** Files: `src/lib/utils/__tests__/sign-out.test.ts`,
`offline-clear-locations.test.ts`, `frontend/e2e/optimistic-edit.spec.ts`, and a new
`frontend/e2e/durable-edit.evidence.spec.ts`.
- Unit tests:
  - "sign-out with a held journal row asks, and Remove leaves no row";
  - "clearQueuedLocations strips a journal row and a late settle does not restore it";
  - "a cross-tab journal write after markLocationsCleared stores no location".
- E2E, which routes the PUT so it hangs: edit, see "Saved", reload, then the row shows as a queued
  edit and is delivered after the hold. There is also an undo-conflict case.
- The evidence spec captures the queued-after-reload row, the parked row with Retry, and the undo
  conflict toast at 375 px and 1280 px, in light and dark.

## 9. Decisions (AC7)

| # | Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|---|
| D1 | Journal online edits as additive `kind:'update'` rows in the existing outbox, with no IndexedDB version bump | two-way | The ticket specifies this approach ("journal pending online edits to the existing durable outbox", optional fields only, no version bump). Reversing it after S1 ships is code only: every new field is optional, so a later release can stop writing them and strip them in `normalizeEntry`, and the rows left behind are still plain queued edits that any release replays. No migration, no data loss. | nothing: a separate store could still be added later, with rows moved over on read |
| D2 | Old-frontend semantics: an older release replays journal rows as plain queued edits, with a possible spurious conflict dialog | two-way | Not a separate choice: it follows from D1 and from code already on dev, and it is the "replay safely" branch the ticket requires. Every replay is version-checked, and an overwrite needs the user's explicit "keep mine" (§4.1). It lasts only while a rollback to the previous release is in use. | nothing |
| D3 | The new fields hold no location or user-entered data, and `locPrecision` is not journaled | two-way | It is how AC3 is met by construction. `locPrecision` is derived by the server and never sent, so not storing it loses nothing. A later release can add a field as code only, provided it also extends `clearQueuedLocations` and the sign-out scrub in the same change. | nothing |
| D4 | A time lease (`heldUntil`, 30 s) instead of Web Locks or tab-liveness pings | two-way | It is a code change only, and the field could be ignored later | none |
| D5 | Park the row on an in-tab failure or conflict, instead of leaving it for auto-sync | two-way | code only | none |
| D6 | An Undo conflict offers Reload only, and a conflicting replayed undo row is dropped with a notice | two-way | code and copy only | none |
| D7 | Sign-out does not wait for in-flight edits. The existing unsynced dialog covers held rows. | two-way | code only | none |
| D8 | The already-applied check on replay is gated on `journaled`, so offline rows keep dev's path | two-way | code only | none |
| D9 | A 2 s bound on the journal write, falling back to memory only | two-way | a constant | none |
| D10 | Slice order S1 to S4 | two-way | planning only | none |

All ten are two-way. D1 to D3 are what the ticket already specifies and approved, and none reshapes
or drops stored data. D4 to D10 are FYI.
