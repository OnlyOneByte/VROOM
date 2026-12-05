import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { CONFIG, parseSchedulerInterval, parseSchedulerStartHour } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { jobStatuses, resetJobStatusesForTest } from '../../../utils/job-status';
import { logger } from '../../../utils/logger';
import {
  type PushPayload,
  setPushSenderForTest,
  settlePushDeliveries,
} from '../../push/push-service';
import {
  runReminderSchedule,
  runReminderTick,
  startReminderScheduler,
  stopReminderScheduler,
} from '../scheduler';
import { reminderTriggerService } from '../trigger-service';

let ctx: TestApp;
let bId: string;
let pushed: PushPayload[];

const DAY_MS = 86_400_000;
const NOON_UTC = new Date('2026-11-28T12:00:00.000Z');
const todayNoonUtc = () => new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`);
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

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

async function seedReminder(userId: string, id: string, timeZone: string | null, dueAt: Date) {
  const vehicleId = `${id}-car`;
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Honda', 'Civic', 2021)",
    [vehicleId, userId]
  );
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       start_date, next_due_date, is_active)
     VALUES (?, ?, 'Registration renewal', 'notification', 'automatic', 'yearly', 'time', ?, ?, TRUE)`,
    [id, userId, seconds(dueAt), seconds(dueAt)]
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

const weekBefore = (now: Date) => new Date(now.getTime() - 8 * DAY_MS);

async function notificationsFor(reminderId: string): Promise<number> {
  const rows = (await ctx.sql.all('SELECT id FROM reminder_notifications WHERE reminder_id = ?', [
    reminderId,
  ])) as unknown[];
  return rows.length;
}

describe('the reminder scheduler', () => {
  test('fires a due reminder and its push with no visit from the owner', async () => {
    await seedReminder(ctx.user.id, 'sch-due', 'UTC', weekBefore(NOON_UTC));

    const run = await runReminderSchedule(NOON_UTC);
    await settlePushDeliveries();

    expect(run).toEqual({ processed: 1, waiting: 0, failed: 0 });
    expect(await notificationsFor('sch-due')).toBe(1);
    expect(pushed.map((p) => p.tag)).toEqual(['sch-due']);
  });

  test('leaves a reminder that is due later alone', async () => {
    await seedReminder(ctx.user.id, 'sch-later', 'UTC', new Date(NOON_UTC.getTime() + 3 * DAY_MS));

    expect(await runReminderSchedule(NOON_UTC)).toEqual({ processed: 0, waiting: 0, failed: 0 });
    expect(await notificationsFor('sch-later')).toBe(0);
  });

  test("waits until the start hour in each account's own time zone", async () => {
    const now = new Date('2026-11-28T14:30:00.000Z');
    await seedReminder(ctx.user.id, 'sch-early', 'Pacific/Auckland', weekBefore(now));
    await seedReminder(bId, 'sch-ready', 'Europe/London', weekBefore(now));

    expect(await runReminderSchedule(now)).toEqual({ processed: 1, waiting: 1, failed: 0 });
    expect(await notificationsFor('sch-early')).toBe(0);
    expect(await notificationsFor('sch-ready')).toBe(1);
  });

  test('a half-hour zone starts at its own 08:00', async () => {
    const eightInKolkata = new Date('2026-11-28T02:30:00.000Z');
    await seedReminder(ctx.user.id, 'sch-ist', 'Asia/Kolkata', weekBefore(eightInKolkata));

    const justBefore = new Date(eightInKolkata.getTime() - 60_000);
    expect((await runReminderSchedule(justBefore)).waiting).toBe(1);
    expect((await runReminderSchedule(eightInKolkata)).processed).toBe(1);
  });

  test('on a daylight-saving change the start hour follows the local clock', async () => {
    const eightInNewYork = new Date('2026-03-08T12:00:00.000Z');
    await seedReminder(ctx.user.id, 'sch-dst', 'America/New_York', weekBefore(eightInNewYork));

    expect((await runReminderSchedule(new Date('2026-03-08T11:30:00.000Z'))).waiting).toBe(1);
    expect((await runReminderSchedule(eightInNewYork)).processed).toBe(1);
  });

  test('a run and a visit at the same time book each period once', async () => {
    const now = todayNoonUtc();
    await seedReminder(ctx.user.id, 'sch-race', 'UTC', weekBefore(now));

    const [, visit] = await Promise.all([
      runReminderSchedule(now),
      ctx.authed('POST', '/api/v1/reminders/trigger?timeZone=UTC'),
    ]);

    expect(visit.status).toBe(200);
    expect(await notificationsFor('sch-race')).toBe(1);
  });

  test('one account failing does not stop the others', async () => {
    await seedReminder(ctx.user.id, 'sch-a', 'UTC', weekBefore(NOON_UTC));
    await seedReminder(bId, 'sch-b', 'UTC', weekBefore(NOON_UTC));
    const real = reminderTriggerService.processOverdueReminders.bind(reminderTriggerService);
    const spy = spyOn(reminderTriggerService, 'processOverdueReminders').mockImplementation(
      (userId, timeZone, now) =>
        userId === ctx.user.id ? Promise.reject(new Error('boom')) : real(userId, timeZone, now)
    );

    try {
      expect(await runReminderSchedule(NOON_UTC)).toEqual({ processed: 1, waiting: 0, failed: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(await notificationsFor('sch-b')).toBe(1);
  });

  test('skips disabled accounts', async () => {
    await seedReminder(ctx.user.id, 'sch-off', 'UTC', weekBefore(NOON_UTC));
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [
      seconds(NOON_UTC),
      ctx.user.id,
    ]);

    expect(await runReminderSchedule(NOON_UTC)).toEqual({ processed: 0, waiting: 0, failed: 0 });
    expect(await notificationsFor('sch-off')).toBe(0);
  });

  test('uses server time when no zone is stored', async () => {
    const atNine = new Date(2026, 10, 28, 9, 0, 0);
    await seedReminder(ctx.user.id, 'sch-nozone', null, weekBefore(atNine));

    expect((await runReminderSchedule(atNine)).processed).toBe(1);
    expect(await notificationsFor('sch-nozone')).toBe(1);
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

describe('scheduler settings', () => {
  test('blank or unset means the default', () => {
    for (const raw of [undefined, '', '  ']) {
      expect(parseSchedulerInterval(raw)).toBe(60);
      expect(parseSchedulerStartHour(raw)).toBe(8);
    }
  });

  test('0 turns the scheduler off and values out of range are refused', () => {
    expect(parseSchedulerInterval('0')).toBe(0);
    expect(parseSchedulerInterval('15')).toBe(15);
    expect(parseSchedulerStartHour('0')).toBe(0);
    for (const raw of ['61', '-1', '1.5', 'hourly']) {
      expect(() => parseSchedulerInterval(raw)).toThrow();
    }
    for (const raw of ['24', '-1', '7.5']) expect(() => parseSchedulerStartHour(raw)).toThrow();
  });
});

describe('the reminders job on the Health page', () => {
  const settings = CONFIG.reminderScheduler as { enabled: boolean; startHour: number };
  const was = { enabled: settings.enabled, startHour: settings.startHour };
  const reminders = () => jobStatuses().find((job) => job.name === 'reminders');

  beforeEach(() => resetJobStatusesForTest());
  afterEach(() => {
    stopReminderScheduler();
    settings.enabled = was.enabled;
    settings.startHour = was.startHour;
    resetJobStatusesForTest();
  });

  test('starting and stopping the scheduler marks the job on and off', () => {
    settings.enabled = true;
    startReminderScheduler();
    expect(reminders()).toMatchObject({ running: true, lastRunAt: null });
    stopReminderScheduler();
    expect(reminders()).toMatchObject({ running: false });
  });

  test('a run marks the job as worked, and an account failing marks it as failed', async () => {
    settings.startHour = 0;
    await runReminderTick();
    expect(reminders()).toMatchObject({ lastOk: true });
    expect(reminders()?.lastRunAt).not.toBeNull();

    const owners = spyOn(repos().reminders, 'findDueOwners').mockResolvedValue([
      { userId: ctx.user.id, timeZone: 'UTC' },
    ] as never);
    const spy = spyOn(reminderTriggerService, 'processOverdueReminders').mockRejectedValue(
      new Error('boom')
    );
    const quiet = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await runReminderTick();
    } finally {
      owners.mockRestore();
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(reminders()).toMatchObject({ lastOk: false });
  });

  test('a run that fails outright marks the job as failed', async () => {
    const owners = spyOn(repos().reminders, 'findDueOwners').mockRejectedValue(new Error('locked'));
    const quiet = spyOn(logger, 'error').mockImplementation(() => {});
    try {
      await runReminderTick();
    } finally {
      owners.mockRestore();
      quiet.mockRestore();
    }
    expect(reminders()).toMatchObject({ lastOk: false });
  });
});
