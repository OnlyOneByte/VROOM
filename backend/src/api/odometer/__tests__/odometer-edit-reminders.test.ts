import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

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

const raiseReading = () =>
  ctx.authed('PUT', `/api/v1/odometer/${reading}`, { odometer: 9_600, timeZone: 'UTC' });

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

describe('an odometer edit past a mileage reminder', () => {
  test('fires the reminder before it answers', async () => {
    await seedReminder(true);

    const res = await raiseReading();

    expect(res.status, await res.clone().text()).toBe(200);
    expect(await notified()).toEqual([{ due_odometer: 9_500 }]);
  });

  test('fires a reminder that another request activates while the edit saves', async () => {
    await seedReminder(false);
    const odometer = repos().odometer;
    const activateAfter =
      <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const saved = await write(...args);
        await ctx.sql.run('UPDATE reminders SET is_active = TRUE WHERE id = ?', [reminder]);
        return saved;
      };
    const fast = activateAfter(odometer.updateInOneStatement.bind(odometer));
    const locked = activateAfter(odometer.updateLocked.bind(odometer));
    const spies = [
      spyOn(odometer, 'updateInOneStatement').mockImplementation(fast),
      spyOn(odometer, 'updateLocked').mockImplementation(locked),
    ];
    try {
      const res = await raiseReading();
      expect(res.status, await res.clone().text()).toBe(200);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(await notified()).toEqual([{ due_odometer: 9_500 }]);
  });
});
