# vr-xm7z: "Mark all read" on /reminders as one request

## Problem
`/reminders` "Mark all read" sends one `PUT /api/v1/reminders/notifications/:id/read` per
unread notification. The feed holds up to 100 (`notificationsHistoryLimit`), so one click can
make 100 requests and 100 or more DB round trips.

## Proposal
1. **Backend route**: `PUT /api/v1/reminders/notifications/read` in
   `backend/src/api/reminders/routes.ts`. It is registered before `/notifications/:id/read` so
   Hono matches the literal path first. Middleware is `authorize(ownAccount)`, the same as the
   single-id route. Response: `{ success: true, data: { count } }`. The path mirrors the existing
   `PUT /api/v1/shares/notifications/read` (route-map.ts:234), so there is one naming scheme for
   "mark all read" in the API. The ticket gives `/read-all` only as an example.
2. **Repository**: `ReminderRepository.markAllNotificationsRead(userId)` runs a single
   `UPDATE reminder_notifications SET is_read = true, updated_at = now WHERE user_id = ? AND
   is_read = false RETURNING id` and returns the row count. It is scoped by `user_id` only.
   Notifications are per recipient rows, so on a shared car the owner's and each member's rows
   are separate, and nobody can touch another user's rows. The single-id route is unchanged.
3. **Permission map (`backend/src/permissions/route-map.ts`, the path that needs this design)**:
   add one entry, `'PUT /api/v1/reminders/notifications/read': 'vehicle.reminder.write'`.
   - It is required: `authorize()` looks up `routeRuleOf(c)` and throws `ForbiddenError` when a
     route has no rule (authorize.ts:93-94). `route-map.test.ts` and the route sweep also fail
     on a mounted route that has no entry.
   - It uses the same permission as `PUT /api/v1/reminders/notifications/:id/read`
     (route-map.ts:208), which is what AC1 asks for ("same auth and permission checks"). It
     adds no new permission id and doesn't change any other entry, role, or grant.
4. **Budget**: add `"PUT /api/v1/reminders/notifications/read"` to `query-budgets.json` at the
   measured count (sqlite 2, postgres 2, detached 3, the same as the single-id route; ≤ 3).
   `query-budgets.test.ts` is not edited.
5. **Frontend**: `reminderApi.markAllNotificationsRead()` calls the new route once.
   `+page.svelte` marks every shown notification read optimistically. On error it sets them all
   back to unread, shows the same message as dev ("Couldn't mark the notifications as read. …"),
   and reloads the feed, as dev does.
6. **Bound to the shown inbox**: the page remembers which account its feed was loaded for and
   sends it as `X-Queued-For`. The existing session check (`backend/src/middleware/auth.ts`)
   refuses the write with 412 when the cookie now belongs to another account, so neither inbox
   changes, and the page rolls back with the same message.
7. **Overlapping refresh**: if a feed refresh was in flight at the click or started before the
   write answered, the page fetches the feed once more after the write succeeds, so rows that
   refresh brought in show as read. With no overlap the click makes exactly one request.

## Tests
- `backend/src/api/reminders/__tests__/notifications-feed.test.ts` runs on SQLite and, through
  `postgres-suites.txt`, on PGlite. It covers: only the caller's unread rows change and the
  count is returned; on a shared car an editor member marks only their own rows, never the
  owner's, and a stranger's rows are never touched; a second call returns 0.
- `frontend/src/routes/reminders/__tests__/reminders-page-mark-all-read.test.ts`: 100 unread
  and one click make exactly 1 PUT to `/reminders/notifications/read`. The error-path tests
  check that the rows stay unread and the message text is the same.

## Decisions
| Decision | Door | Cost to reverse | Closes off |
|---|---|---|---|
| Route-map entry `vehicle.reminder.write` for the new route, the same as the single-id route | two-way | One line in route-map.ts before release. Once released, changing it would change who may call the endpoint | Nothing. No new permission id, and no role or grant changes |
| Path `/notifications/read` rather than `/notifications/read-all`, to match the shares API | one-way once released (public API path the PWA calls) | A rename plus an alias while cached PWA clients still call the old path | Nothing; `/read-all` stays free |
| Scope by `user_id` only, with no per-vehicle visibility check | two-way | Add a join later | Nothing. The rows are per recipient already, the same as the single-id route's `id AND user_id` scope |
| Response `{ count }` | one-way once released (response shape) | Adding fields later is compatible | Nothing |
