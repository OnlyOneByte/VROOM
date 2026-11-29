import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, overrideOn, seedCar, seedMembers } from '../../../test-helpers/members';
import { setPushSenderForTest, settlePushDeliveries } from '../../push/push-service';
import { backupService } from '../../sync/backup';
import { addOdometerReading, seedMileageReminder } from './_helpers';

const CAR = 'md-car';
const PAST = Math.floor(new Date('2024-01-01T12:00:00.000Z').getTime() / 1000);

let ctx: TestApp;
let m: Members;
let pushedTo: string[];

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'md');
  pushedTo = [];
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
    async send(sub) {
      pushedTo.push(owners.get(sub.endpoint) ?? '?');
      return { kind: 'ok' };
    },
  });
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await settlePushDeliveries();
  setPushSenderForTest(null);
  ctx.close();
});

async function seedDateReminder(id: string, category: string | null = null) {
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active, expense_category)
     VALUES (?, ?, 'Registration renewal', 'notification', 'automatic', 'yearly', 'time', ?, ?, TRUE, ?)`,
    [id, ctx.user.id, PAST, Math.floor(Date.now() / 1000) - 86_400, category]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    id,
    CAR,
  ]);
}

async function recipientsOf(reminderId: string): Promise<string[]> {
  const rows = (await ctx.sql.all(
    'SELECT user_id FROM reminder_notifications WHERE reminder_id = ? ORDER BY user_id',
    [reminderId]
  )) as Array<{ user_id: string }>;
  return rows.map((r) => r.user_id);
}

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

  test('a mileage notification reaches the same members, once each', async () => {
    await seedMileageReminder(ctx, 'md-mi', CAR, 60000);
    await addOdometerReading(ctx, CAR, 60200);
    await settlePushDeliveries();
    await trigger();

    const expected = [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id].sort();
    expect(await recipientsOf('md-mi')).toEqual(expected);
    expect([...pushedTo].sort()).toEqual(expected);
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

  test("backups keep only the account's own notifications for its own reminders", async () => {
    await seedDateReminder('md-backup');
    await trigger();

    const owner = await backupService.createBackup(ctx.user.id);
    expect((owner.reminderNotifications ?? []).map((n) => n.userId)).toEqual([ctx.user.id]);
    const member = await backupService.createBackup(m.viewer.id);
    expect(member.reminderNotifications ?? []).toEqual([]);
  });
});
