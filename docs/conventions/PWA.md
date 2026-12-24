# PWA (Progressive Web App)

## Architecture

`@vite-pwa/sveltekit` owns the PWA build. There is no `static/sw.js` and no
`static/manifest.json` — both are generated.

| File | Purpose |
|---|---|
| `frontend/vite.config.ts` | `withPwa(kitOptions, pwaOptions)` — wraps `sveltekit()` and configures the `buildSW` strategy, `registerType: 'autoUpdate'`, and the web app manifest (name, icons, `display: standalone`, theme color) as inline config |
| `frontend/src/service-worker/index.ts` | Service worker source — precaches the injected manifest, caches pages for offline navigation, handles Web Push. Type-checked by `frontend/src/service-worker/tsconfig.json` (extends `$app/tsconfig/service-worker`) |
| `frontend/src/lib/utils/pwa.ts` | `getPlatformInfo()`, `pwaInstallState`, `initializePWA()`, `promptInstall()` |
| `frontend/src/lib/utils/push.ts` | Web Push browser lifecycle (permission, subscribe, persist server-side) plus the pure `derivePushStatus()` state machine |
| `frontend/src/lib/utils/sync/outboxes.ts` | The registry of offline outboxes (expenses, odometer readings, reminders, vehicles) that `syncAll`, the pending counts and device-data clearing walk |
| `frontend/src/lib/utils/sync/expense-outbox.ts` | The offline expense outbox: one IndexedDB record per account (`offline-outbox-db.ts`), with localStorage (`offline-storage.ts`) as the fallback |
| `frontend/src/lib/utils/sync/expense-delivery.ts` | Sends queued expenses, their edits and deletes, and their photos (`outbox-photos.ts`) to the server |
| `frontend/src/lib/components/layout/PWAInstallPrompt.svelte` | Install banner |
| `frontend/src/lib/components/settings/cards/PwaInstallCard.svelte` | Settings install card, including the iOS Share → Add to Home Screen branch |
| `frontend/src/app.html` | Theme color, apple-mobile-web-app meta tags, favicon and apple-touch-icon links |

## Registration

`vite.config.ts` sets `serviceWorker: { register: false }` on `sveltekit()` — SvelteKit must
not register the worker, because the plugin does. `+layout.svelte`'s `onMount` dynamically
imports `virtual:pwa-register` and calls `registerSW({ immediate: true })`, gated on
`pwaInfo`.

`buildBase: '/'` and `scope: '/'` are set in the PWA options on purpose. Kit's default
`paths.relative` makes Vite's `base` `./`, and the plugin would then register
`./service-worker.js` with scope `./`, which 404s from any nested route and scopes the
worker to that directory. Keep both pinned to the root.

The manifest `<link>` is injected from the same file's `<svelte:head>` via
`{@html webManifestLink}` (from `virtual:pwa-info`). Do NOT add a `<link rel="manifest">`
to `app.html`.

## Service worker

`src/service-worker/index.ts` is the `swSrc` of the plugin's `buildSW` step, which bundles it
and substitutes `self.__WB_MANIFEST` in the built output. `npm run type-check` compiles it
against `src/service-worker/tsconfig.json`, which the root tsconfig excludes. Three jobs:

1. **Precache** — `precacheAndRoute(self.__WB_MANIFEST)`, plus `skipWaiting()` and
   `clientsClaim()`. This covers the build assets (JS, CSS, icons), not pages.
2. **Page cache** — a `fetch` listener handles `GET` navigations network-first:
   after 3 seconds (`NETWORK_TIMEOUT_MS`) without a response it serves the copy in the
   `vroom-pages` cache if there is one, and otherwise keeps waiting for the network. Every
   successful navigation response is stored there, keyed by URL without query or hash, and the
   cache keeps the newest 50 pages (`MAX_CACHED_PAGES`). When the network request fails, the
   worker serves the cached copy, or, for a page with none, a built-in "You're offline" page
   (HTTP 503) with Try Again and Go to Dashboard. On `activate`, a new worker clears
   `vroom-pages` and warms it with `WARM_PAGES` (`/dashboard`, `/expenses`, `/expenses/new`),
   so the main pages open offline even if this worker version never served them. A warm-up
   response that redirects (for example to sign-in) is not cached.
3. **Web Push** — a `push` listener renders the backend's `{ title, body, tag, url }`
   payload (a bodyless or non-JSON push still surfaces a generic notification rather than
   being dropped); `notificationclick` focuses an existing tab and navigates it, else opens
   a window. Default URL `/reminders`.

When editing it:

- `self.__WB_MANIFEST` must appear **verbatim**. Workbox string-matches the built output,
  so routing it through an alias breaks the precache silently.
- There is **no `sync` listener**, and nothing registers Background Sync. Offline expenses
  sync from the page via `sync/sync-manager.ts`, which sends each outbox in `sync/outboxes.ts`.
- The page cache holds rendered page shells only. Pages fetch their data through
  `api-client.ts` after load, so `vroom-pages` stores no user data.
- `src/lib/utils/__tests__/sw-push-handlers.test.ts` scans this source and `vite.config.ts`
  to pin the push handlers, the precache call, the `buildSW` wiring, and that
  `static/sw.js` stays deleted (two registered workers would collide).
  `src/service-worker/__tests__/index.test.ts` runs the worker's listeners: the page cache,
  the warm-up, push and notification clicks, and that no `sync` listener exists. Both
  run in the unit suite. The real worker is exercised by the preview-target E2E tests
  (`pwa.spec.ts`, `offline.spec.ts`), which CI's Frontend Tests job runs.

## Offline writes

Offline expense creates are deduped by a `clientId` UUID in the request body — not by the
`Idempotency-Key` middleware, which backs restore. `addOfflineExpense()` mints the
`clientId`, the outbox backfills one for pre-v3 entries, and the
backend's `expenseRepository.createIdempotent` resolves a collision against the partial
unique index on `(user_id, client_id)`.

The outbox lives in the `vroom_offline` IndexedDB database, in an `outbox` store keyed by
the account id, so each account on a browser has its own queue. Reads come from the in-memory
copy (`offlineExpenseQueue`); every change is a read-modify-write inside one IndexedDB
transaction, run one at a time, so concurrent changes and other tabs don't overwrite each
other. On sign-in, `setOfflineQueueOwner()` copies the account's localStorage queue into the
account's record, merging by entry id, and removes the localStorage key only after that
transaction commits, and only if it still holds what was copied. A queue left under the old key
that names no account is cleared rather than copied, along with any of its photos that no other
queue still lists. A tab closed in between
repeats the
merge on the next start without duplicating anything; a corrupt localStorage queue is kept
aside under `.corrupt`. Code that reads the queue at startup awaits `offlineQueueReady()`.
Because other tabs write the same record, `syncAll`, the retry path and the parked-entry form
re-read it first with `refreshOfflineQueue()`, and every write posts on the
`vroom_offline_outbox` `BroadcastChannel` so other tabs on the account refresh their list.
Each write stores a plain JSON copy, because IndexedDB can't clone Svelte's reactive proxies. When
IndexedDB is missing or won't open, the queue stays in localStorage as before.

The odometer, reminder and vehicle outboxes share that database through `defineOutbox()`
(`sync/outbox.ts`), each under its own `kind:account` key. `sync/outboxes.ts` lists all four
kinds with a lazy loader for each. `syncAll` sends them in that order, the pending counts sum
them, and clearing device data empties each one with its `clear()`. A new kind of offline
write registers there rather than in `sync-manager.ts`. The expense entry
(`sync/expense-queue.ts`) does not import `expense-delivery.ts`: it loads and clears the queue
itself, and `sync-manager.ts` hands it the sender when `sync-manager.ts` loads.

Every save path builds its outbox entry with `toOfflineExpense()`
(`components/expenses/form/offline-expense.ts`). There are three: the offline-first save and
the error-fallback save in `expense-form/expense-form-actions.ts`, which call
`addOfflineExpense()`, and the requeue below. Any new field on `OfflineExpense` must be
carried through `toOfflineExpense()` AND `offlineExpenseToBackend()`, or it vanishes on sync.
`offline-save-carries-fuel-fields.test.ts` pins that for the fuel fields.

### Parked entries: edit and requeue

`expense-delivery.ts` parks an entry with `markExpenseNeedsAttention()` when the server refuses
it for good, or when a fuel entry is missing its volume/charge or mileage. A parked entry
stays in the outbox with its reason, and auto-sync skips it. The sync panel's retry
(`syncManager.retryParked()`) clears the mark on every parked entry and sends them again,
for when the cause was fixed elsewhere. To change an entry instead,
`OfflineExpenseCards.svelte` lists parked entries, and one the server never created (no
`serverId`) gets an **Edit** link to `/expenses/new?queued=<id>`, which opens the expense
form on that entry.
`saveQueuedExpense()` (`expense-form/requeue-expense.ts`) validates the form and calls
`replaceParkedExpense()`, which:

- replaces the entry in place, keeping its `id` and `timestamp`, clears the needs-attention
  mark and returns `saved`;
- keeps its `clientId` when the edit leaves the vehicle and the day (the date's first ten
  characters) as they were and leaves the photos as they are (`null`, or the same list of
  files), so the server's `clientId` dedupe still applies: a send of the original that did
  reach the server gets back the expense it stored, not a second one;
- replaces its `clientId` with a new one (`crypto.randomUUID()`) when the entry has a
  `clientId` and the edit moves it to another vehicle or day, or changes its photos, so the
  server treats it as a new expense and does not dedupe it against an earlier send of the
  original. An entry without a `clientId` stays without one, whatever the edit changes. The
  photos are saved under the new `clientId` before the entry is written: the form's list when
  it passes one, even an empty list, which leaves the entry with no photos; only when a move
  passes `null` are the stored photos read and copied;
- returns `photos-unreadable` if a move passes `null` and the stored photos can't be read from
  the photo store, leaving the entry and its photos as they were;
- returns `not-parked` if the entry is gone or no longer parked, including when that happens
  during the edit (a sync-panel retry or a sync started, or it was removed), so the edit never
  overwrites an entry that may already be on its way to the server;
- returns `failed` if photos are added to an entry that has no `clientId`, if the photo store
  can't save them, or if the queue write fails (to the IndexedDB record, or to localStorage
  when IndexedDB isn't available).

The photo store (`outbox-photos.ts`) keeps a queued entry's photos under its `clientId`, and an
edit never overwrites them there. The photos change when the form's list differs from the
stored one by count or by a file's name, size, type or modified time, or when the stored ones
can't be read to compare. Because the new photos go under a fresh `clientId` and only the
queue write points the entry at it, a refused write (`failed` or a late `not-parked`) leaves
the entry with its `clientId` and its original photos, and the fresh copy is deleted. After
`saved`, the old photos are deleted once no queued row still names them. Either delete can
fail, for example when the photo store or the outbox can't be used, and leave an orphaned copy
behind.

Orphans are removed by `sweepUnqueuedPhotos()`, which runs each time an account's queue loads
(`setOfflineQueueOwner()`, after `offlineQueueReady()`) and after each successful sync. In one
photo-store transaction it deletes every photo key that no queued row names: it reads every
localStorage queue (any account, the unscoped one, and `.corrupt` copies) and every row of
every kind and account in the `vroom_offline` outbox, so a key that appears in any of them is
kept. The photo store is shared by every account in the browser, so the sweep checks all
of them. If any of that can't be read or the transaction fails, nothing is deleted, and the
next start tries again. Writes that store photos before their row (`addOfflineExpense()`,
`replaceParkedExpense()`, `queueReading()`) hold the `vroom-offline-photos` Web Lock in shared
mode until the row is written, and the sweep takes it exclusively, so it never deletes photos
whose row is still on its way. A browser without Web Locks skips the sweep.

So a refused edit always leaves the entry with its original photos, and delivery reads those.
Its leftover copy, and a saved edit's old photos, are gone after the next start or successful
sync where the photo store and the outbox both work, in a browser with Web Locks. Until
then, they count toward the queued-photo limit. Older builds read the same layout (photos under the entry's `clientId`)
and ignore leftover copies.

After a successful requeue, the form starts a sync when online, or leaves the entry for the
next auto-sync. An entry the server did create (it has a `serverId`, for example when only
its photo upload failed) can't be edited from the outbox. Edit the saved expense instead.

### Queued edits and deletes

The same record also holds edits and deletes of expenses that already synced, as
`OfflineExpenseChange` entries (`kind: 'update' | 'delete'`). They are kept apart from the
creates in memory (`offlineChangeQueue`), so lists and counts that read
`offlineExpenseQueue` only see creates. `queueExpenseEdit()` and `queueExpenseDelete()` take
either a synced expense (`serverId`, `vehicleId`, `updatedAt`) or a queued create
(`entryId`), and collapse per expense in one transaction:

| Queued | Then | Result |
|---|---|---|
| nothing | edit | one update with only the changed fields and the `updatedAt` the user saw |
| update | edit | the same update, fields merged, the first `updatedAt` kept |
| update | delete | one delete, the first `updatedAt` kept |
| delete | edit | refused |
| unsynced create | edit | the create changes in place |
| unsynced create | delete | the create is replaced by a local delete, so it is never sent |

`syncAll` sends creates, then updates, then deletes, each with `expectedUpdatedAt`. A create
edited or deleted while its POST was in flight is not lost: `markExpenseAsSynced()` turns it
into an update with the fields that changed since it was sent, or gives the local delete the
new server id. The same holds for an edit or delete queued while its own update was in flight:
`settleSentChange()` removes the entry only if nothing changed since it was sent, and otherwise
keeps the later fields on the version the server just returned. A 409 `EXPENSE_CHANGED`
fetches the server copy and goes to the conflict resolver (`SyncConflict.change`): keeping the
server copy drops what was sent, keeping the local change re-sends the latest entry against
the newer `updatedAt`. Either way, an edit queued after the conflict appeared stays queued on
the server copy's version. A 404, or a 403 `ForbiddenError` (no access to the expense), drops the entry with
a message and is never retried. Any other 4xx, such as an account waiting for approval, parks
the entry; network and server errors retry like creates.

## Install prompt

`initializePWA()` attaches the `beforeinstallprompt` and `appinstalled` listeners and
populates `pwaInstallState` — a plain object, NOT a rune store, with `canInstall`,
`isInstalled`, `isStandalone`. `promptInstall()` replays the deferred event. Because the
object is not reactive, each component calls `initializePWA()` itself and then **polls**
`pwaInstallState` on an interval.

Chrome fires `beforeinstallprompt` only over HTTPS (or localhost), after a user
interaction, with a valid manifest and a registered worker that has a `fetch` handler
(`precacheAndRoute` provides one). iOS Safari never fires it — hence the `isIOS` branch in
`PwaInstallCard.svelte`.

## Icons

`npm run generate-pwa-assets` regenerates the PNG set in two passes.
`pwa-assets.config.ts` (`minimal2023Preset`) builds `pwa-64x64.png`, `pwa-192x192.png`,
`pwa-512x512.png` and `favicon.ico` from `static/app-icon.svg`, the rounded tile.
`pwa-assets.full-bleed.config.ts` builds `maskable-icon-512x512.png` and
`apple-touch-icon-180x180.png` from `static/app-icon-full-bleed.svg`, the same art edge to edge,
so the Android and iOS masks crop the art rather than a tile inside it. `static/favicon.svg` is
the browser-tab icon, drawn by hand in a simpler form for 16px; no PNG comes from it, so keep it
in step with the other two by hand. Edit the SVGs and rerun rather than hand-replacing PNGs —
the manifest icon list in `vite.config.ts` and the links in `app.html` reference these exact
names.
