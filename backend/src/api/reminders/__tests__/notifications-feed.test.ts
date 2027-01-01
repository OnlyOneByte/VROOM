import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { QUEUED_FOR_HEADER } from '../../../middleware/auth';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface NotificationRow {
  id: string;
  reminderId: string;
  dueDate: string | null;
  createdAt: string;
  isRead: boolean;
}

async function seedFiredNotificationReminder(vehicleId: string): Promise<void> {
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Rotate tires',
    type: 'notification',
    frequency: 'monthly',
    startDate: '2024-01-15T00:00:00.000Z',
    vehicleIds: [vehicleId],
  });
  expect(res.status).toBe(201);
  const trig = await ctx.authed('POST', '/api/v1/reminders/trigger');
  expect(trig.status).toBe(200);
}

describe('reminder notification feed (GET + mark-read)', () => {
  test('lists fired notifications newest-first', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    await seedFiredNotificationReminder(vehicleId);

    const res = await ctx.authed('GET', '/api/v1/reminders/notifications');
    const body = await json<DataEnvelope<NotificationRow[]>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.length).toBeGreaterThanOrEqual(2);

    for (let i = 1; i < body.data.length; i++) {
      const prev = new Date(body.data[i - 1].createdAt).getTime();
      const cur = new Date(body.data[i].createdAt).getTime();
      expect(prev).toBeGreaterThanOrEqual(cur);
    }
    expect(body.data.every((n) => n.isRead === false)).toBe(true);
  });

  test('marking a notification read flips isRead and unreadOnly hides it', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    await seedFiredNotificationReminder(vehicleId);

    const listed = await json<DataEnvelope<NotificationRow[]>>(
      await ctx.authed('GET', '/api/v1/reminders/notifications')
    );
    const target = listed.data[0];
    const unreadBefore = listed.data.length;

    const marked = await ctx.authed('PUT', `/api/v1/reminders/notifications/${target.id}/read`);
    expect(marked.status, await marked.text()).toBe(200);

    const row = (await ctx.sql.get('SELECT is_read FROM reminder_notifications WHERE id = ?', [
      target.id,
    ])) as { is_read: number };
    expect(row.is_read).toBe(1);

    const unreadAfter = await json<DataEnvelope<NotificationRow[]>>(
      await ctx.authed('GET', '/api/v1/reminders/notifications?unreadOnly=true')
    );
    expect(unreadAfter.data.length).toBe(unreadBefore - 1);
    expect(unreadAfter.data.some((n) => n.id === target.id)).toBe(false);
  });

  test('marking a non-existent notification is rejected (ownership/404)', async () => {
    const res = await ctx.authed('PUT', '/api/v1/reminders/notifications/does-not-exist/read');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  test('a mileage notification with a null dueDate sorts first when created later', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Oil',
      type: 'notification',
      frequency: 'monthly',
      startDate: '2024-01-15T00:00:00.000Z',
      vehicleIds: [vehicleId],
    });
    const reminderId = (
      (await ctx.sql.get('SELECT id FROM reminders WHERE user_id = ? LIMIT 1', [ctx.user.id])) as {
        id: string;
      }
    ).id;
    await ctx.sql.run('DELETE FROM reminder_notifications WHERE user_id = ?', [ctx.user.id]);
    await ctx.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, due_odometer, is_read, created_at)
       VALUES ('ntime', ?, ?, 1700000000, NULL, FALSE, 1000)`,
      [reminderId, ctx.user.id]
    );
    await ctx.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, due_odometer, is_read, created_at)
       VALUES ('nmileage', ?, ?, NULL, 35000, FALSE, 2000)`,
      [reminderId, ctx.user.id]
    );

    const res = await ctx.authed('GET', '/api/v1/reminders/notifications');
    const body = await json<DataEnvelope<Array<{ id: string }>>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data[0]?.id).toBe('nmileage');
    expect(body.data[1]?.id).toBe('ntime');
  });
});

describe('mark all reminder notifications read', () => {
  const CAR = 'rf-car';
  const UNREAD = false;
  const READ = true;

  async function seedSharedNotifications(): Promise<Invitee> {
    await seedCar(ctx, CAR);
    const member = await createInvitee(ctx, 'rf-member');
    const stranger = await createInvitee(ctx, 'rf-stranger');
    await shareCar(ctx, CAR, member, 'editor');
    await ctx.sql.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
         start_date, next_due_date, is_active)
       VALUES ('rf-rem', ?, 'Rotate tires', 'notification', 'automatic', 'monthly', 'time', 0, 0, TRUE)`,
      [ctx.user.id]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      'rf-rem',
      CAR,
    ]);
    const rows: [string, string, boolean][] = [
      ['owner-1', ctx.user.id, UNREAD],
      ['owner-2', ctx.user.id, UNREAD],
      ['owner-read', ctx.user.id, READ],
      ['member-1', member.id, UNREAD],
      ['member-2', member.id, UNREAD],
      ['stranger-1', stranger.id, UNREAD],
    ];
    for (const [index, [id, userId, isRead]] of rows.entries()) {
      await ctx.sql.run(
        `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read)
         VALUES (?, 'rf-rem', ?, ?, ${isRead ? 'TRUE' : 'FALSE'})`,
        [id, userId, 1_700_000_000 + index]
      );
    }
    return member;
  }

  async function unreadIds(): Promise<string[]> {
    const rows = await ctx.sql.all<{ id: string }>(
      'SELECT id FROM reminder_notifications WHERE is_read = FALSE ORDER BY id'
    );
    return rows.map((row) => row.id);
  }

  async function markAll(request = ctx.authed): Promise<number> {
    const res = await request('PUT', '/api/v1/reminders/notifications/read');
    const body = await json<DataEnvelope<{ count: number }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.data.count;
  }

  test("marks only the caller's unread notifications and returns the count", async () => {
    await seedSharedNotifications();

    expect(await markAll()).toBe(2);
    expect(await unreadIds()).toEqual(['member-1', 'member-2', 'stranger-1']);
  });

  test("a member of a shared car marks only their own, never the owner's", async () => {
    const member = await seedSharedNotifications();

    expect(await markAll(member.request)).toBe(2);
    expect(await unreadIds()).toEqual(['owner-1', 'owner-2', 'stranger-1']);
  });

  async function boundRequest(
    method: 'GET' | 'PUT',
    path: string,
    cookie: string,
    queuedFor: string
  ): Promise<Response> {
    return ctx.app.request(path, {
      method,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Cookie: cookie,
        [QUEUED_FOR_HEADER]: queuedFor,
      },
    });
  }

  const FEED = '/api/v1/reminders/notifications';
  const MARK_ALL = '/api/v1/reminders/notifications/read';
  const markAllFor = (cookie: string, queuedFor: string) =>
    boundRequest('PUT', MARK_ALL, cookie, queuedFor);

  test('a request bound to another account leaves both inboxes unread', async () => {
    const member = await seedSharedNotifications();
    const everyUnread = await unreadIds();

    const res = await markAllFor(member.cookie, ctx.user.id);
    const body = await json<{ error?: { code?: string } }>(res);

    expect(res.status, JSON.stringify(body)).toBe(412);
    expect(body).toMatchObject({ error: { code: 'QUEUED_FOR_OTHER_ACCOUNT' } });
    expect(await unreadIds()).toEqual(everyUnread);
  });

  test('a feed read bound to another account is refused, so no inbox is shown under its name', async () => {
    const member = await seedSharedNotifications();
    const everyUnread = await unreadIds();

    const res = await boundRequest('GET', FEED, member.cookie, ctx.user.id);
    const body = await json<{ data?: unknown; error?: { code?: string } }>(res);

    expect(res.status, JSON.stringify(body)).toBe(412);
    expect(body).toMatchObject({ error: { code: 'QUEUED_FOR_OTHER_ACCOUNT' } });
    expect(body.data).toBeUndefined();
    expect(await unreadIds()).toEqual(everyUnread);
  });

  test('a feed read bound to the signed-in account returns only its notifications', async () => {
    const member = await seedSharedNotifications();

    const res = await boundRequest('GET', FEED, member.cookie, member.id);
    const body = await json<DataEnvelope<{ id: string }[]>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.map((row) => row.id).sort()).toEqual(['member-1', 'member-2']);
  });

  test('a request bound to the signed-in account marks its own', async () => {
    const member = await seedSharedNotifications();

    const res = await markAllFor(member.cookie, member.id);
    const body = await json<DataEnvelope<{ count: number }>>(res);

    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.count).toBe(2);
    expect(await unreadIds()).toEqual(['owner-1', 'owner-2', 'stranger-1']);
  });

  test('a second call updates nothing', async () => {
    await seedSharedNotifications();
    await markAll();

    expect(await markAll()).toBe(0);
    expect(await unreadIds()).toEqual(['member-1', 'member-2', 'stranger-1']);
  });
});
