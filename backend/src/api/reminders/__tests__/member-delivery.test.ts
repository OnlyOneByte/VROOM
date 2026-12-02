import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import { shareRoleId } from '../../../permissions/grants';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import {
  type Members,
  overrideOn,
  seedCar,
  seedMembers,
  shareCar,
} from '../../../test-helpers/members';
import { setPushSenderForTest, settlePushDeliveries } from '../../push/push-service';
import { backupService } from '../../sync/backup';
import { addOdometerReading, seedMileageReminder } from './_helpers';

const CAR = 'md-car';
const CAR_TWO = 'md-car-two';
const PAST = Math.floor(new Date('2024-01-01T12:00:00.000Z').getTime() / 1000);

let ctx: TestApp;
let m: Members;
let pushedTo: string[];
let pushedBodies: string[];

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'md');
  pushedTo = [];
  pushedBodies = [];
  const owners = new Map<string, string>();
  for (const id of [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id, m.stranger.id]) {
    await repos().pushSubscriptions.upsertByEndpoint(id, {
      endpoint: `ep-${id}`,
      p256dh: 'k',
      auth: 'a',
    });
    owners.set(`ep-${id}`, id);
  }
  setPushSenderForTest({
    async send(sub, payload) {
      pushedTo.push(owners.get(sub.endpoint) ?? '?');
      pushedBodies.push(payload.body);
      return { kind: 'ok' };
    },
  });
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await settlePushDeliveries();
  setPushSenderForTest(null);
  ctx.close();
});

async function seedDateReminder(id: string, category: string | null = null, car = CAR) {
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active, expense_category)
     VALUES (?, ?, 'Registration renewal', 'notification', 'automatic', 'yearly', 'time', ?, ?, TRUE, ?)`,
    [id, ctx.user.id, PAST, Math.floor(Date.now() / 1000) - 86_400, category]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    id,
    car,
  ]);
}

async function recipientsOf(reminderId: string): Promise<string[]> {
  const rows = (await ctx.sql.all(
    'SELECT user_id FROM reminder_notifications WHERE reminder_id = ? ORDER BY user_id',
    [reminderId]
  )) as Array<{ user_id: string }>;
  return rows.map((r) => r.user_id);
}

async function seedBehindReminder(id: string): Promise<number> {
  const now = new Date();
  const start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 15, 12) / 1000);
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active)
     VALUES (?, ?, 'Tire rotation', 'notification', 'automatic', 'monthly', 'time', ?, ?, TRUE)`,
    [id, ctx.user.id, start, start]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    id,
    CAR,
  ]);
  return start;
}

async function holdPeriod(reminderId: string, userId: string, dueDate: number) {
  await ctx.sql.run(
    `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read)
     VALUES (?, ?, ?, ?, FALSE)`,
    [`rn-${reminderId}-${userId}`, reminderId, userId, dueDate]
  );
}

function bodyFor(userId: string): string | undefined {
  const bodies = pushedBodies.filter((_, i) => pushedTo[i] === userId);
  expect(bodies).toHaveLength(1);
  return bodies[0];
}

const cameDue = (periods: number) =>
  periods > 1
    ? `This reminder is now due. It came due ${periods} times since it last fired.`
    : 'This reminder is now due';

async function trigger() {
  expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
  await settlePushDeliveries();
}

describe('reminder notifications for members of a shared car', () => {
  test('every active member who can see the reminders gets the notification and the push', async () => {
    await seedDateReminder('md-date');

    await trigger();

    const expected = [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id].sort();
    expect(await recipientsOf('md-date')).toEqual(expected);
    expect([...pushedTo].sort()).toEqual(expected);
    expect(new Set(pushedBodies)).toEqual(new Set(['This reminder is now due']));
  });

  test('a member whose reminder access is turned off gets nothing', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    await seedDateReminder('md-denied');

    await trigger();

    expect(await recipientsOf('md-denied')).not.toContain(m.editor.id);
    expect(pushedTo).not.toContain(m.editor.id);
  });

  test('a financial reminder only reaches members who can see the money', async () => {
    await seedDateReminder('md-fin', 'financial');

    await trigger();

    expect(await recipientsOf('md-fin')).toEqual([ctx.user.id, m.coOwner.id].sort());
  });

  test('a member who left the car gets nothing', async () => {
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [m.viewer.id]);
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ?', [m.viewer.id]);
    await seedDateReminder('md-left');

    await trigger();

    expect(await recipientsOf('md-left')).not.toContain(m.viewer.id);
  });

  test('a member whose invite is still pending gets nothing', async () => {
    await ctx.sql.run("UPDATE vehicle_shares SET status = 'pending' WHERE shared_with_id = ?", [
      m.viewer.id,
    ]);
    await seedDateReminder('md-pending-share');

    await trigger();

    expect(await recipientsOf('md-pending-share')).not.toContain(m.viewer.id);
    expect(pushedTo).not.toContain(m.viewer.id);
  });

  test('a member whose account is waiting for approval gets nothing', async () => {
    await ctx.sql.run('UPDATE users SET pending_approval_at = 1 WHERE id = ?', [m.viewer.id]);
    await seedDateReminder('md-pending-user');

    await trigger();

    expect(await recipientsOf('md-pending-user')).not.toContain(m.viewer.id);
    expect(pushedTo).not.toContain(m.viewer.id);
  });

  test('a role left behind without an active share reaches nobody', async () => {
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [m.editor.id]);
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
      ['ra-md-leftover', m.stranger.id, shareRoleId('editor'), CAR, ctx.user.id]
    );
    await seedDateReminder('md-leftover');

    await trigger();

    const recipients = await recipientsOf('md-leftover');
    expect(recipients).not.toContain(m.editor.id);
    expect(recipients).not.toContain(m.stranger.id);
    expect(pushedTo).not.toContain(m.editor.id);
    expect(pushedTo).not.toContain(m.stranger.id);
  });

  test('with two cars, each reminder reaches only the members of its own car', async () => {
    await seedCar(ctx, CAR_TWO);
    await shareCar(ctx, CAR_TWO, m.stranger, 'viewer');
    await seedDateReminder('md-car-one');
    await seedDateReminder('md-car-two', null, CAR_TWO);

    await trigger();

    expect(await recipientsOf('md-car-one')).not.toContain(m.stranger.id);
    expect(await recipientsOf('md-car-two')).toEqual([ctx.user.id, m.stranger.id].sort());
    expect(pushedTo.filter((id) => id === m.stranger.id)).toHaveLength(1);
    expect(pushedTo.filter((id) => id === m.viewer.id)).toHaveLength(1);
  });

  test('a member who already holds this period gets no second push', async () => {
    await seedDateReminder('md-held');
    await ctx.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read)
       SELECT 'rn-md-held', id, ?, next_due_date, FALSE FROM reminders WHERE id = 'md-held'`,
      [m.viewer.id]
    );

    await trigger();

    expect(pushedTo).not.toContain(m.viewer.id);
    expect(pushedTo).toContain(m.editor.id);
  });

  test('a reminder several periods behind keeps one row per period and sends one push per member', async () => {
    const now = new Date();
    const start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 15, 12) / 1000);
    await ctx.sql.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
         start_date, next_due_date, is_active)
       VALUES ('md-behind', ?, 'Tire rotation', 'notification', 'automatic', 'monthly', 'time', ?, ?, TRUE)`,
      [ctx.user.id, start, start]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      'md-behind',
      CAR,
    ]);

    await trigger();

    const rows = await recipientsOf('md-behind');
    const periods = rows.filter((id) => id === ctx.user.id).length;
    expect(periods).toBeGreaterThanOrEqual(3);
    for (const id of [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id]) {
      expect(rows.filter((r) => r === id)).toHaveLength(periods);
      expect(pushedTo.filter((p) => p === id)).toHaveLength(1);
    }
    expect(rows).not.toContain(m.stranger.id);
    expect(new Set(pushedBodies)).toEqual(
      new Set([`This reminder is now due. It came due ${periods} times since it last fired.`])
    );
  });

  test('an owner who already holds one missed period still gets the rest, and the reminder moves on', async () => {
    const start = await seedBehindReminder('md-owner-held');
    await holdPeriod('md-owner-held', ctx.user.id, start);

    const res = await ctx.authed('POST', '/api/v1/reminders/trigger');
    const body = await json<DataEnvelope<{ skipped: Array<{ reminderId: string }> }>>(res);
    await settlePushDeliveries();

    expect(body.data.skipped.map((s) => s.reminderId)).not.toContain('md-owner-held');
    const rows = await recipientsOf('md-owner-held');
    const periods = rows.filter((id) => id === m.viewer.id).length;
    expect(periods).toBeGreaterThanOrEqual(3);
    expect(rows.filter((id) => id === ctx.user.id)).toHaveLength(periods);
    const due = (await ctx.sql.get(
      "SELECT next_due_date AS due FROM reminders WHERE id = 'md-owner-held'"
    )) as { due: number | string };
    expect(Number(due.due)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(bodyFor(ctx.user.id)).toBe(cameDue(periods - 1));
    expect(bodyFor(m.viewer.id)).toBe(cameDue(periods));
  });

  test('a member who already holds some missed periods is told only about the new ones', async () => {
    const start = await seedBehindReminder('md-member-held');
    await holdPeriod('md-member-held', m.viewer.id, start);

    await trigger();

    const rows = await recipientsOf('md-member-held');
    const periods = rows.filter((id) => id === ctx.user.id).length;
    expect(periods).toBeGreaterThanOrEqual(3);
    expect(rows.filter((id) => id === m.viewer.id)).toHaveLength(periods);
    expect(bodyFor(m.viewer.id)).toBe(cameDue(periods - 1));
    expect(bodyFor(m.editor.id)).toBe(cameDue(periods));
  });

  test('a catch-up that fails on a later period books nothing, and the retry books every period exactly once', async () => {
    const now = new Date();
    const start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 15, 12) / 1000);
    await ctx.sql.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
         start_date, next_due_date, is_active)
       VALUES ('md-retry', ?, 'Tire rotation', 'notification', 'automatic', 'monthly', 'time', ?, ?, TRUE)`,
      [ctx.user.id, start, start]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      'md-retry',
      CAR,
    ]);
    const restore = await failWrites(ctx.sql, {
      name: 'md_retry_fail',
      table: 'reminder_notifications',
      event: 'INSERT',
      message: 'a later period refused',
      when: `NEW.user_id = '${m.viewer.id}' AND NEW.due_date > ${start}`,
    });

    const failed = await ctx.authed('POST', '/api/v1/reminders/trigger');
    const body =
      await json<DataEnvelope<{ skipped: Array<{ reminderId: string; reason: string }> }>>(failed);
    await settlePushDeliveries();
    expect(body.data.skipped).toContainEqual(
      expect.objectContaining({ reminderId: 'md-retry', reason: 'error' })
    );
    expect(await recipientsOf('md-retry')).toEqual([]);
    expect(pushedTo).toEqual([]);
    const due = (await ctx.sql.get(
      "SELECT next_due_date AS due FROM reminders WHERE id = 'md-retry'"
    )) as { due: number | string };
    expect(Number(due.due)).toBe(start);

    await restore();
    await trigger();

    const rows = (await ctx.sql.all(
      `SELECT user_id, due_date FROM reminder_notifications WHERE reminder_id = 'md-retry'`
    )) as Array<{ user_id: string; due_date: number | string }>;
    const periods = rows.filter((r) => r.user_id === ctx.user.id).length;
    expect(periods).toBeGreaterThanOrEqual(3);
    const pairs = rows.map((r) => `${r.user_id}@${r.due_date}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    for (const id of [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id]) {
      expect(rows.filter((r) => r.user_id === id)).toHaveLength(periods);
    }
  });

  test('a mileage notification reaches the same members, once each', async () => {
    await seedMileageReminder(ctx, 'md-mi', CAR, 60000);
    await addOdometerReading(ctx, CAR, 60200);
    await settlePushDeliveries();
    await trigger();

    const expected = [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id].sort();
    expect(await recipientsOf('md-mi')).toEqual(expected);
    expect([...pushedTo].sort()).toEqual(expected);
  });

  test('a disabled member gets no row and no push', async () => {
    await repos().pushSubscriptions.upsertByEndpoint(m.disabled.id, {
      endpoint: 'ep-disabled',
      p256dh: 'k',
      auth: 'a',
    });
    await seedDateReminder('md-disabled');

    await trigger();

    const expected = [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id].sort();
    expect(await recipientsOf('md-disabled')).toEqual(expected);
    expect([...pushedTo].sort()).toEqual(expected);
  });

  test('a mileage push skips a member who already holds that reading', async () => {
    await seedMileageReminder(ctx, 'md-mi-held', CAR, 60000);
    await ctx.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_odometer, is_read)
       VALUES ('rn-md-mi-held', 'md-mi-held', ?, 60000, FALSE)`,
      [m.viewer.id]
    );
    await addOdometerReading(ctx, CAR, 60200);
    await settlePushDeliveries();
    await trigger();

    expect(pushedTo).not.toContain(m.viewer.id);
    expect([...pushedTo].sort()).toEqual([ctx.user.id, m.coOwner.id, m.editor.id].sort());
  });

  test('a second trigger books nothing twice', async () => {
    await seedDateReminder('md-twice');

    await trigger();
    await trigger();

    expect(await recipientsOf('md-twice')).toHaveLength(4);
  });

  test("members see and mark their own copy; the owner's list holds only the owner's", async () => {
    await seedDateReminder('md-own');
    await trigger();

    type Row = { id: string; userId: string; reminderId: string };
    const viewerList = await json<DataEnvelope<Row[]>>(
      await m.viewer.request('GET', '/api/v1/reminders/notifications')
    );
    expect(viewerList.data.map((n) => n.userId)).toEqual([m.viewer.id]);
    const mine = viewerList.data[0]?.id ?? '';
    expect(
      (await m.viewer.request('PUT', `/api/v1/reminders/notifications/${mine}/read`)).status
    ).toBe(200);

    const ownerList = await json<DataEnvelope<Row[]>>(
      await ctx.authed('GET', '/api/v1/reminders/notifications')
    );
    expect(ownerList.data.map((n) => n.userId)).toEqual([ctx.user.id]);
    expect((await ctx.authed('PUT', `/api/v1/reminders/notifications/${mine}/read`)).status).toBe(
      404
    );
  });

  test("a member's notification names the reminder only while they can still see it", async () => {
    await seedDateReminder('md-named');
    await seedDateReminder('md-named-fin', 'financial');
    await trigger();

    type Row = { reminderId: string; reminderName: string | null };
    const namesFor = async (who: Members['viewer'] | null) => {
      const res = who
        ? await who.request('GET', '/api/v1/reminders/notifications')
        : await ctx.authed('GET', '/api/v1/reminders/notifications');
      const rows = (await json<DataEnvelope<Row[]>>(res)).data;
      return Object.fromEntries(rows.map((r) => [r.reminderId, r.reminderName]));
    };

    expect(await namesFor(null)).toEqual({
      'md-named': 'Registration renewal',
      'md-named-fin': 'Registration renewal',
    });
    expect(await namesFor(m.viewer)).toEqual({ 'md-named': 'Registration renewal' });
    expect(await namesFor(m.coOwner)).toEqual({
      'md-named': 'Registration renewal',
      'md-named-fin': 'Registration renewal',
    });

    await overrideOn(ctx, CAR, m.editor, 'vehicle.reminder.read', 'deny');
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [m.viewer.id]);

    expect(await namesFor(m.viewer)).toEqual({ 'md-named': null });
    expect(await namesFor(m.editor)).toEqual({ 'md-named': null });
  });

  test("backups keep only the account's own notifications for its own reminders", async () => {
    await seedDateReminder('md-backup');
    await trigger();

    const owner = await backupService.createBackup(ctx.user.id);
    expect((owner.reminderNotifications ?? []).map((n) => n.userId)).toEqual([ctx.user.id]);
    const member = await backupService.createBackup(m.viewer.id);
    expect(member.reminderNotifications ?? []).toEqual([]);
  });
});
