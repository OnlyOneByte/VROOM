import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar, seedMembers } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import { devNotificationFeed } from './reference/dev-reminder-reads';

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

describe('reminder names in the notification feed match dev', () => {
  const SHARED = 'feed-shared-car';
  const PRIVATE = 'feed-private-car';

  async function seedReminder(
    id: string,
    ownerId: string,
    cars: string[],
    category: string | null = null
  ): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, expense_category) VALUES (?, ?, ?, 'notification', 'monthly', 1700000000, ?)",
      [id, ownerId, `Name of ${id}`, category]
    );
    for (const car of cars) {
      await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
        id,
        car,
      ]);
    }
  }

  async function notify(userId: string, reminderIds: string[]): Promise<void> {
    for (const [i, reminderId] of reminderIds.entries()) {
      await ctx.sql.run(
        `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [`n-${userId}-${reminderId}`, reminderId, userId, 1700000000 + i, i % 2 === 1, 5000 + i]
      );
    }
  }

  test('every member sees the same names, nulls and order as the dev feed', async () => {
    await seedCar(ctx, SHARED);
    await seedCar(ctx, PRIVATE);
    const m = await seedMembers(ctx, SHARED, 'feed');
    await seedCar(ctx, 'feed-editor-car', m.editor.id);
    await seedReminder('r-shared', ctx.user.id, [SHARED]);
    await seedReminder('r-financial', ctx.user.id, [SHARED], 'financial');
    await seedReminder('r-both-cars', ctx.user.id, [SHARED, PRIVATE]);
    await seedReminder('r-private', ctx.user.id, [PRIVATE]);
    await seedReminder('r-account', ctx.user.id, []);
    await seedReminder('r-editor-own', m.editor.id, ['feed-editor-car']);
    const all = ['r-shared', 'r-financial', 'r-both-cars', 'r-private', 'r-account'];
    const people = [
      { id: ctx.user.id, cookie: ctx.cookie },
      m.coOwner,
      m.editor,
      m.viewer,
      m.stranger,
    ];
    for (const person of people) await notify(person.id, [...all, 'r-editor-own']);

    const names: Record<string, Array<string | null>> = {};
    for (const person of people) {
      for (const unreadOnly of [false, true]) {
        const res = await ctx.app.request(
          `/api/v1/reminders/notifications${unreadOnly ? '?unreadOnly=true' : ''}`,
          { headers: { Cookie: person.cookie, 'Sec-Fetch-Site': 'same-origin' } }
        );
        const body = await json<DataEnvelope<Array<{ reminderName: string | null }>>>(res);
        expect(res.status, JSON.stringify(body)).toBe(200);
        const dev = JSON.parse(JSON.stringify(await devNotificationFeed(person.id, unreadOnly)));
        const unread = dev.filter((n: { isRead: boolean }) => !n.isRead).length;
        expect(body as unknown).toEqual({ success: true, data: dev, unreadCount: unread });
        if (!unreadOnly) names[person.id] = body.data.map((n) => n.reminderName);
      }
    }
    expect(names[m.viewer.id]).toContain(null);
    expect(names[m.editor.id]).toContain('Name of r-editor-own');
    expect(names[m.stranger.id]?.every((name) => name === null)).toBe(true);
    expect(names[ctx.user.id]?.filter((name) => name === null)).toEqual([null]);
  });

  test('notifications created in the same second come newest id first', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    await seedReminder('r-tied', ctx.user.id, [vehicleId]);
    for (const id of ['tie-b', 'tie-c', 'tie-a']) {
      await ctx.sql.run(
        `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_odometer, is_read, created_at)
         VALUES (?, 'r-tied', ?, ?, FALSE, 3000)`,
        [id, ctx.user.id, id.charCodeAt(4)]
      );
    }
    const body = await json<DataEnvelope<Array<{ id: string }>>>(
      await ctx.authed('GET', '/api/v1/reminders/notifications')
    );
    expect(body.data.map((n) => n.id)).toEqual(['tie-c', 'tie-b', 'tie-a']);
  });
});
