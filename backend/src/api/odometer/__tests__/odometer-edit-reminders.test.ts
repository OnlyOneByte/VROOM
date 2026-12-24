import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';
import { reminderTriggerService } from '../../reminders/trigger-service';
import { referenceApp } from './reference/app';
import { OdometerRepository as DevOdometerRepository } from './reference/odometer-repository';

let ctx: TestApp;
let car: string;
let reading: string;
const reminder = 'oil-at-9500';

async function seedReminder(active: boolean): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       interval_mileage, next_due_odometer, start_date, next_due_date, is_active)
     VALUES (?, ?, 'Oil change', 'notification', 'automatic', 'mileage', 'mileage', 5000, 9500, 0, NULL, ?)`,
    [reminder, ctx.user.id, active]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    reminder,
    car,
  ]);
}

async function notified(): Promise<unknown[]> {
  return ctx.sql.all('SELECT due_odometer FROM reminder_notifications WHERE reminder_id = ?', [
    reminder,
  ]);
}

const devApp = referenceApp();

const apps = {
  current: () => ctx.app,
  dev: () => devApp,
};

type AppName = keyof typeof apps;

type Event = { event: 'reminder written'; notified: unknown[] } | { event: 'answered' };

function holdRecheck(events: Event[]) {
  const real = reminderTriggerService.recheckMileageReminders.bind(reminderTriggerService);
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = spyOn(reminderTriggerService, 'recheckMileageReminders').mockImplementation(
    async (...args) => {
      reached();
      await gate;
      const result = await real(...args);
      events.push({ event: 'reminder written', notified: await notified() });
      return result;
    }
  );
  return { entered, release, restore: () => spy.mockRestore() };
}

type Activate = () => Promise<void>;

function after<A extends unknown[], R>(write: (...args: A) => Promise<R>, activate: Activate) {
  return async (...args: A): Promise<R> => {
    const saved = await write(...args);
    await activate();
    return saved;
  };
}

function activateAfterCurrentWrites(activate: Activate) {
  const odometer = repos().odometer;
  const fast = after(odometer.updateInOneStatement.bind(odometer), activate);
  const locked = after(odometer.updateLocked.bind(odometer), activate);
  return [
    spyOn(odometer, 'updateInOneStatement').mockImplementation(fast),
    spyOn(odometer, 'updateLocked').mockImplementation(locked),
  ];
}

function activateAfterDevWrite(activate: Activate) {
  const real = DevOdometerRepository.prototype.updateChecked;
  return [
    spyOn(DevOdometerRepository.prototype, 'updateChecked').mockImplementation(function (
      this: DevOdometerRepository,
      ...args: Parameters<typeof real>
    ) {
      return after(real.bind(this), activate)(...args);
    }),
  ];
}

const TURNS_FOR_A_DETACHED_ANSWER = 50;

async function answeredOrTurnsPassed(response: Promise<Response>): Promise<void> {
  let settled = false;
  void response.finally(() => {
    settled = true;
  });
  for (let turn = 0; turn < TURNS_FOR_A_DETACHED_ANSWER && !settled; turn++) await Bun.sleep(1);
}

async function raiseReadingThroughHeldRecheck(app: AppName): Promise<Event[]> {
  const events: Event[] = [];
  const held = holdRecheck(events);
  try {
    const response = sendSweepCall(apps[app](), ctx.cookie, 'PUT', `/api/v1/odometer/${reading}`, {
      body: { odometer: 9_600, timeZone: 'UTC' },
    }).then((res) => {
      events.push({ event: 'answered' });
      return res;
    });
    await held.entered;
    await answeredOrTurnsPassed(response);
    held.release();
    const res = await response;
    expect(res.status, await res.text()).toBe(200);
    return events;
  } finally {
    held.release();
    held.restore();
  }
}

const ANSWERED_AFTER_THE_REMINDER: Event[] = [
  { event: 'reminder written', notified: [{ due_odometer: 9_500 }] },
  { event: 'answered' },
];

beforeEach(async () => {
  ctx = await createTestApp();
  setSystemTime(new Date('2025-06-01T15:00:00.000Z'));
  car = await seedVehicle(ctx, { nickname: 'reminded', extra: { initialMileage: 1_000 } });
  const res = await ctx.authed('POST', `/api/v1/odometer/${car}`, {
    odometer: 9_000,
    recordedAt: '2025-05-01T12:00:00.000Z',
  });
  expect(res.status).toBe(201);
  reading = ((await res.json()) as { data: { id: string } }).data.id;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

describe('an odometer edit past a mileage reminder answers only once the reminder fired', () => {
  for (const app of ['current', 'dev'] as const) {
    test(`an already active reminder (${app})`, async () => {
      await seedReminder(true);

      expect(await raiseReadingThroughHeldRecheck(app)).toEqual(ANSWERED_AFTER_THE_REMINDER);
    });

    test(`a reminder another request activates while the edit saves (${app})`, async () => {
      await seedReminder(false);
      const activate = async () => {
        await ctx.sql.run('UPDATE reminders SET is_active = TRUE WHERE id = ?', [reminder]);
      };
      const writes =
        app === 'current' ? activateAfterCurrentWrites(activate) : activateAfterDevWrite(activate);
      try {
        expect(await raiseReadingThroughHeldRecheck(app)).toEqual(ANSWERED_AFTER_THE_REMINDER);
      } finally {
        for (const spy of writes) spy.mockRestore();
      }
    });
  }
});
