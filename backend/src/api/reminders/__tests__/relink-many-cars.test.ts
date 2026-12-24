import { afterEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';

const CAR_COUNT = 501;
const REMINDER = 'many-cars-reminder';
const CARS = Array.from({ length: CAR_COUNT }, (_, i) => `many-car-${String(i).padStart(3, '0')}`);

let ctx: TestApp | undefined;

afterEach(() => {
  ctx?.close();
  ctx = undefined;
});

async function garage(): Promise<TestApp> {
  ctx = await createTestApp();
  for (const car of CARS) await seedCar(ctx, car);
  return ctx;
}

async function storedCars(app: TestApp, reminderId: string): Promise<string[]> {
  const rows = await app.sql.all<{ vehicle_id: string }>(
    'SELECT vehicle_id FROM reminder_vehicles WHERE reminder_id = ? ORDER BY vehicle_id',
    [reminderId]
  );
  return rows.map((row) => row.vehicle_id);
}

describe('a reminder can link more cars than one multi-row statement holds', () => {
  test(
    `a relink to ${CAR_COUNT} cars saves every link`,
    async () => {
      const app = await garage();
      await app.sql.run(
        "INSERT INTO reminders (id, user_id, name, type, frequency, start_date, time_zone) VALUES (?, ?, 'Wash', 'notification', 'monthly', 1736942400, 'UTC')",
        [REMINDER, app.user.id]
      );
      await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
        REMINDER,
        CARS[0],
      ]);
      const res = await app.authed('PUT', `/api/v1/reminders/${REMINDER}`, { vehicleIds: CARS });
      const body = await json<DataEnvelope<{ vehicleIds: string[] }>>(res);
      expect(res.status, JSON.stringify(body).slice(0, 500)).toBe(200);
      expect([...body.data.vehicleIds].sort()).toEqual(CARS);
      expect(await storedCars(app, REMINDER)).toEqual(CARS);
    },
    SETUP_TIMEOUT_MS * 4
  );

  test(
    `a reminder created on ${CAR_COUNT} cars saves every link`,
    async () => {
      const app = await garage();
      const res = await app.authed('POST', '/api/v1/reminders', {
        name: 'Wash',
        type: 'notification',
        frequency: 'monthly',
        startDate: '2025-01-15T12:00:00.000Z',
        vehicleIds: CARS,
      });
      const body = await json<DataEnvelope<{ reminder: { id: string }; vehicleIds: string[] }>>(
        res
      );
      expect(res.status, JSON.stringify(body).slice(0, 500)).toBe(201);
      expect([...body.data.vehicleIds].sort()).toEqual(CARS);
      expect(await storedCars(app, body.data.reminder.id)).toEqual(CARS);
    },
    SETUP_TIMEOUT_MS * 4
  );
});
