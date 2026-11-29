import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import {
  type PushPayload,
  setPushSenderForTest,
  settlePushDeliveries,
} from '../../push/push-service';
import { runReminderSchedule } from '../scheduler';
import { reminderTriggerService } from '../trigger-service';

let ctx: TestApp;
let bId: string;
let pushed: PushPayload[];

const NOON_UTC = new Date('2026-11-28T12:00:00.000Z');
const PAST = Math.floor(new Date('2026-11-20T12:00:00.000Z').getTime() / 1000);

beforeEach(async () => {
  ctx = await createTestApp();
  bId = (await createInvitee(ctx, 'sched-b', 'B')).id;
  pushed = [];
  setPushSenderForTest({
    async send(_sub, payload) {
      pushed.push(payload);
      return { kind: 'ok' };
    },
  });
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
  await settlePushDeliveries();
  setPushSenderForTest(null);
  ctx.close();
});

async function seedDueReminder(userId: string, id: string, timeZone: string | null) {
  const vehicleId = `${id}-car`;
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Honda', 'Civic', 2021)",
    [vehicleId, userId]
  );
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active)
     VALUES (?, ?, 'Registration renewal', 'notification', 'automatic', 'yearly', 'time', ?, ?, TRUE)`,
    [id, userId, PAST, PAST]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    id,
    vehicleId,
  ]);
  await ctx.sql.run('UPDATE users SET time_zone = ? WHERE id = ?', [timeZone, userId]);
  await repos().pushSubscriptions.upsertByEndpoint(userId, {
    endpoint: `ep-${id}`,
    p256dh: 'k',
    auth: 'a',
  });
}

async function notificationsFor(reminderId: string): Promise<number> {
  const rows = (await ctx.sql.all('SELECT id FROM reminder_notifications WHERE reminder_id = ?', [
    reminderId,
  ])) as unknown[];
  return rows.length;
}

describe('the reminder scheduler', () => {
  test('fires a due reminder and its push with no visit from the owner', async () => {
    await seedDueReminder(ctx.user.id, 'sch-due', 'UTC');

    const run = await runReminderSchedule(NOON_UTC);
    await settlePushDeliveries();

    expect(run).toEqual({ processed: 1, waiting: 0, failed: 0 });
    expect(await notificationsFor('sch-due')).toBe(1);
    expect(pushed.map((p) => p.tag)).toEqual(['sch-due']);
  });

  test("waits until the start hour in each account's own time zone", async () => {
    await seedDueReminder(ctx.user.id, 'sch-early', 'Pacific/Auckland');
    await seedDueReminder(bId, 'sch-ready', 'Europe/London');

    const run = await runReminderSchedule(new Date('2026-11-28T14:30:00.000Z'));

    expect(run).toEqual({ processed: 1, waiting: 1, failed: 0 });
    expect(await notificationsFor('sch-early')).toBe(0);
    expect(await notificationsFor('sch-ready')).toBe(1);
  });

  test('a run and a visit at the same time book each period once', async () => {
    await seedDueReminder(ctx.user.id, 'sch-race', 'UTC');

    const [, visit] = await Promise.all([
      runReminderSchedule(NOON_UTC),
      ctx.authed('POST', '/api/v1/reminders/trigger?timeZone=UTC'),
    ]);

    expect(visit.status).toBe(200);
    expect(await notificationsFor('sch-race')).toBe(1);
  });

  test('one account failing does not stop the others', async () => {
    await seedDueReminder(ctx.user.id, 'sch-a', 'UTC');
    await seedDueReminder(bId, 'sch-b', 'UTC');
    const real = reminderTriggerService.processOverdueReminders.bind(reminderTriggerService);
    const spy = spyOn(reminderTriggerService, 'processOverdueReminders').mockImplementation(
      (userId, timeZone) =>
        userId === ctx.user.id ? Promise.reject(new Error('boom')) : real(userId, timeZone)
    );

    try {
      expect(await runReminderSchedule(NOON_UTC)).toEqual({ processed: 1, waiting: 0, failed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await notificationsFor('sch-b')).toBe(1);
  });

  test('skips disabled accounts and accounts with nothing due', async () => {
    await seedDueReminder(ctx.user.id, 'sch-off', 'UTC');
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [PAST, ctx.user.id]);

    expect(await runReminderSchedule(NOON_UTC)).toEqual({ processed: 0, waiting: 0, failed: 0 });
    expect(await notificationsFor('sch-off')).toBe(0);
  });

  test('uses server time when no zone is stored', async () => {
    await seedDueReminder(ctx.user.id, 'sch-nozone', null);

    const atNine = new Date(2026, 10, 28, 9, 0, 0);
    expect((await runReminderSchedule(atNine)).processed).toBe(1);
  });
});

describe('POST /reminders/trigger remembers the time zone', () => {
  const storedZone = async () =>
    (
      (await ctx.sql.all('SELECT time_zone FROM users WHERE id = ?', [ctx.user.id])) as Array<{
        time_zone: string | null;
      }>
    )[0]?.time_zone;

  test('stores a valid zone and ignores an unknown one', async () => {
    await ctx.authed('POST', '/api/v1/reminders/trigger?timeZone=Europe/Berlin');
    expect(await storedZone()).toBe('Europe/Berlin');

    await ctx.authed('POST', '/api/v1/reminders/trigger?timeZone=Mars/Olympus');
    expect(await storedZone()).toBe('Europe/Berlin');
  });
});
