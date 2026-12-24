import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { CONFIG } from '../../../config';
import { clearRateLimits } from '../../../middleware/rate-limit';
import { DEFERRED_SESSION_ROUTES } from '../../../permissions/route-guard';
import { createTestApp, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { devMarkServiced } from './reference/dev-mark-serviced';

const NOW = new Date('2025-06-20T12:00:00.000Z');
const ZONE = 'Europe/Berlin';
const CAR = 'serviced-car';
const SECOND_CAR = 'serviced-second-car';
const UNREAD_CAR = 'serviced-unread-car';
const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

interface ReminderSeed {
  id: string;
  type: 'notification' | 'expense';
  triggerMode: 'time' | 'mileage' | 'both';
  intervalMileage: number | null;
  lastServiceOdometer: number | null;
  nextDueDate: string | null;
  endDate: string | null;
  car: string | null;
}

const REMINDERS: ReminderSeed[] = [
  {
    id: 'serviced-time',
    type: 'expense',
    triggerMode: 'time',
    intervalMileage: null,
    lastServiceOdometer: null,
    nextDueDate: '2025-07-15T12:00:00.000Z',
    endDate: null,
    car: CAR,
  },
  {
    id: 'serviced-mileage',
    type: 'notification',
    triggerMode: 'mileage',
    intervalMileage: 5000,
    lastServiceOdometer: 30000,
    nextDueDate: null,
    endDate: null,
    car: CAR,
  },
  {
    id: 'serviced-both',
    type: 'expense',
    triggerMode: 'both',
    intervalMileage: 7500,
    lastServiceOdometer: 30000,
    nextDueDate: '2025-06-15T12:00:00.000Z',
    endDate: null,
    car: CAR,
  },
  {
    id: 'serviced-unread',
    type: 'notification',
    triggerMode: 'mileage',
    intervalMileage: 4000,
    lastServiceOdometer: 12000,
    nextDueDate: null,
    endDate: null,
    car: UNREAD_CAR,
  },
  {
    id: 'serviced-blank',
    type: 'notification',
    triggerMode: 'mileage',
    intervalMileage: null,
    lastServiceOdometer: null,
    nextDueDate: null,
    endDate: null,
    car: UNREAD_CAR,
  },
  {
    id: 'serviced-no-car',
    type: 'notification',
    triggerMode: 'mileage',
    intervalMileage: 3000,
    lastServiceOdometer: 10000,
    nextDueDate: null,
    endDate: null,
    car: null,
  },
  {
    id: 'serviced-ending',
    type: 'expense',
    triggerMode: 'both',
    intervalMileage: 5000,
    lastServiceOdometer: 30000,
    nextDueDate: '2025-07-15T12:00:00.000Z',
    endDate: '2025-07-16T12:00:00.000Z',
    car: CAR,
  },
];

interface Scenario {
  name: string;
  reminder: string;
  as?: 'editor';
}

const SCENARIOS: Scenario[] = [
  { name: 'a time reminder with a three-decimal amount', reminder: 'serviced-time' },
  { name: 'a mileage reminder takes the highest reading', reminder: 'serviced-mileage' },
  { name: 'a time-and-mileage reminder', reminder: 'serviced-both' },
  { name: 'a car with no readings keeps the last service', reminder: 'serviced-unread' },
  { name: 'a car with no readings and no last service', reminder: 'serviced-blank' },
  { name: 'a mileage reminder without a car', reminder: 'serviced-no-car' },
  { name: 'a service past the end date stops the reminder', reminder: 'serviced-ending' },
  { name: 'a shared-car editor', reminder: 'serviced-mileage', as: 'editor' },
  {
    name: 'a shared-car editor on a reminder that ends',
    reminder: 'serviced-ending',
    as: 'editor',
  },
];

let ctx: TestApp | undefined;

afterEach(() => {
  setSystemTime();
  clearRateLimits();
  ctx?.close();
  ctx = undefined;
});

async function seedReadings(app: TestApp, editorId: string): Promise<void> {
  const readings: [string, string, string, number][] = [
    ['serviced-odo-owner', CAR, app.user.id, 36500],
    ['serviced-odo-editor', CAR, editorId, 99999],
    ['serviced-odo-second', SECOND_CAR, app.user.id, 90000],
  ];
  for (const [id, car, userId, odometer] of readings) {
    await app.sql.run(
      'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, ?, ?)',
      [id, car, userId, odometer, at('2025-06-01T12:00:00.000Z')]
    );
  }
  await app.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, mileage)
     VALUES ('serviced-fuel', ?, ?, 'fuel', ?, 4000, 36800)`,
    [CAR, app.user.id, at('2025-06-10T12:00:00.000Z')]
  );
}

async function seedReminder(app: TestApp, seed: ReminderSeed): Promise<void> {
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage,
       last_service_odometer, next_due_odometer, start_date, next_due_date, end_date, time_zone,
       expense_category, expense_amount, created_at, updated_at)
     VALUES (?, ?, 'Service', ?, 'monthly', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      seed.id,
      app.user.id,
      seed.type,
      seed.triggerMode,
      seed.intervalMileage,
      seed.lastServiceOdometer,
      at('2025-01-15T12:00:00.000Z'),
      seed.nextDueDate && at(seed.nextDueDate),
      seed.endDate && at(seed.endDate),
      ZONE,
      seed.type === 'expense' ? 'maintenance' : null,
      seed.type === 'expense' ? 12345 : null,
      at('2025-01-15T12:00:00.000Z'),
      at('2025-06-01T12:00:00.000Z'),
    ]
  );
  if (seed.car) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      seed.id,
      seed.car,
    ]);
  }
}

async function garage(): Promise<{ app: TestApp; editor: { id: string; cookie: string } }> {
  setSystemTime(NOW);
  ctx = await createTestApp({ id: 'serviced-owner' });
  const app = ctx;
  for (const car of [CAR, SECOND_CAR, UNREAD_CAR]) await seedCar(app, car);
  const editor = await createInvitee(app, 'serviced-editor');
  await shareCar(app, CAR, editor, 'editor');
  await app.sql.run(
    "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'BHD') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'BHD'",
    [app.user.id]
  );
  await seedReadings(app, editor.id);
  for (const seed of REMINDERS) await seedReminder(app, seed);
  return { app, editor };
}

const storedRow = async (app: TestApp, id: string) =>
  app.sql.all('SELECT * FROM reminders WHERE id = ?', [id]);

async function routeOutcome(scenario: Scenario) {
  const { app, editor } = await garage();
  const res = await app.app.request(
    `/api/v1/reminders/${scenario.reminder}/mark-serviced?timeZone=${encodeURIComponent(ZONE)}`,
    {
      method: 'POST',
      headers: {
        Cookie: scenario.as ? editor.cookie : app.cookie,
        'Sec-Fetch-Site': 'same-origin',
      },
    }
  );
  return {
    status: res.status,
    body: await res.json(),
    row: await storedRow(app, scenario.reminder),
  };
}

async function referenceOutcome(scenario: Scenario) {
  const { app, editor } = await garage();
  const actorId = scenario.as ? editor.id : app.user.id;
  const body = await devMarkServiced(scenario.reminder, app.user.id, actorId, ZONE);
  return {
    status: 200,
    body: JSON.parse(JSON.stringify(body)),
    row: await storedRow(app, scenario.reminder),
  };
}

describe('mark-serviced matches the dev handler', () => {
  for (const scenario of SCENARIOS) {
    test(scenario.name, async () => {
      const route = await routeOutcome(scenario);
      ctx?.close();
      ctx = undefined;
      const reference = await referenceOutcome(scenario);
      expect(route.status, JSON.stringify(route.body)).toBe(200);
      expect(route).toEqual(reference);
    });
  }

  test('the highest owner reading wins over other people and other cars', async () => {
    const route = await routeOutcome({ name: 'mileage', reminder: 'serviced-mileage' });
    expect(route.row).toMatchObject([{ last_service_odometer: 36800, next_due_odometer: 41800 }]);
  });

  test('the session is checked before the write, as on dev, and the trigger limit still applies', async () => {
    for (const route of [
      'POST /api/v1/reminders/:id/mark-serviced',
      'PUT /api/v1/reminders/:id',
      'DELETE /api/v1/reminders/:id',
    ]) {
      expect(DEFERRED_SESSION_ROUTES.has(route), route).toBe(false);
    }
    const { app } = await garage();
    const serviced = () => app.authed('POST', '/api/v1/reminders/serviced-time/mark-serviced');
    for (let i = 0; i < CONFIG.rateLimit.trigger.limit; i++) {
      expect((await serviced()).status).toBe(200);
    }
    expect((await serviced()).status).toBe(429);
    expect((await app.authed('POST', '/api/v1/reminders/trigger')).status).toBe(429);
  });
});
