import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { type QueryTrace, traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';

const CAR = 'trips-car';
const SECOND_CAR = 'trips-second-car';
const REMINDER = 'trips-reminder';
const MILEAGE_REMINDER = 'trips-mileage-reminder';
const ENDING_REMINDER = 'trips-ending-reminder';
const VERSION = '2025-06-01T12:00:00.000Z';
const MAX_ROUND_TRIPS = 3;
const NOW = new Date('2025-07-01T12:00:00.000Z');

let ctx: TestApp | undefined;

beforeEach(() => {
  setSystemTime(NOW);
});

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

interface Garage {
  app: TestApp;
  editor: Invitee;
  coOwner: Invitee;
}

async function garage(): Promise<Garage> {
  ctx = await createTestApp();
  const app = ctx;
  await seedCar(app, CAR);
  await seedCar(app, SECOND_CAR);
  const editor = await createInvitee(app, 'trips-editor');
  const coOwner = await createInvitee(app, 'trips-co-owner');
  await shareCar(app, CAR, editor, 'editor');
  await shareCar(app, CAR, coOwner, 'co_owner');
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, time_zone, updated_at)
     VALUES (?, ?, 'Service', 'notification', 'monthly', 1736942400, 1752580800, 'UTC', ?)`,
    [REMINDER, app.user.id, Math.floor(new Date(VERSION).getTime() / 1000)]
  );
  await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    REMINDER,
    CAR,
  ]);
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, trigger_mode, interval_mileage,
       last_service_odometer, next_due_odometer, start_date, next_due_date, time_zone)
     VALUES (?, ?, 'Oil', 'notification', 'monthly', 'both', 5000, 30000, 35000, 1736942400, 1752580800, 'UTC')`,
    [MILEAGE_REMINDER, app.user.id]
  );
  await app.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, frequency, start_date, next_due_date, end_date, time_zone)
     VALUES (?, ?, 'Last service', 'notification', 'monthly', 1736942400, 1752580800, 1752667200, 'UTC')`,
    [ENDING_REMINDER, app.user.id]
  );
  for (const reminderId of [MILEAGE_REMINDER, ENDING_REMINDER]) {
    await app.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      reminderId,
      CAR,
    ]);
  }
  await app.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 36500, 1750000000)',
    ['trips-odometer', CAR, app.user.id]
  );
  for (const person of [app.user.id, editor.id]) {
    await app.sql.run(
      `INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read, created_at)
       VALUES (?, ?, ?, 1752580800, FALSE, 4000)`,
      [`trips-n-${person}`, REMINDER, person]
    );
  }
  return { app, editor, coOwner };
}

async function traced(
  app: TestApp,
  cookie: string,
  method: string,
  path: string,
  body?: object
): Promise<QueryTrace> {
  await traceRequest(() => sendSweepCall(app.app, cookie, 'GET', '/api/v1/auth/me', {}), false);
  return traceRequest(
    () => sendSweepCall(app.app, cookie, method, path, body ? { body } : {}),
    method === 'GET'
  );
}

const reminderReads = (trace: QueryTrace) =>
  trace.sql.filter((text) => /^select .* from "reminders" where "reminders"\."id" = /i.test(text))
    .length;

const savepoints = (trace: QueryTrace) =>
  trace.sql.filter((text) => /^savepoint\b/i.test(text)).length;

function expectWithinBudget(trace: QueryTrace, status = 200): void {
  expect(trace.status, trace.sql.join('\n')).toBe(status);
  expect(reminderReads(trace), trace.sql.join('\n')).toBeLessThanOrEqual(ON_POSTGRES ? 1 : 2);
  expect(savepoints(trace), trace.sql.join('\n')).toBe(0);
  if (ON_POSTGRES) {
    expect(trace.roundTrips, trace.sql.join('\n')).toBeLessThanOrEqual(MAX_ROUND_TRIPS);
  }
}

const EDITS: Array<{ name: string; who: 'owner' | 'editor'; body: object }> = [
  { name: 'a plain edit by the owner', who: 'owner', body: { name: 'Renamed' } },
  {
    name: 'an edit at the expected version',
    who: 'owner',
    body: { name: 'Renamed', expectedUpdatedAt: VERSION },
  },
  { name: 'an edit that adds a car', who: 'owner', body: { vehicleIds: [CAR, SECOND_CAR] } },
  { name: 'an edit by a shared-car editor', who: 'editor', body: { name: 'By editor' } },
  {
    name: 'an edit that switches a time reminder to mileage',
    who: 'owner',
    body: { triggerMode: 'mileage', intervalMileage: 5000 },
  },
];

describe(`reminder edits, deletes, services and notifications take at most ${MAX_ROUND_TRIPS} round trips`, () => {
  for (const edit of EDITS) {
    test(
      edit.name,
      async () => {
        const { app, editor } = await garage();
        const cookie = edit.who === 'owner' ? app.cookie : editor.cookie;
        expectWithinBudget(
          await traced(app, cookie, 'PUT', `/api/v1/reminders/${REMINDER}`, edit.body)
        );
        if ('triggerMode' in edit.body) {
          expect(
            await app.sql.all(
              'SELECT trigger_mode, last_service_odometer, next_due_odometer, next_due_date FROM reminders WHERE id = ?',
              [REMINDER]
            )
          ).toEqual([
            {
              trigger_mode: 'mileage',
              last_service_odometer: 36500,
              next_due_odometer: 41500,
              next_due_date: null,
            },
          ]);
        }
      },
      SETUP_TIMEOUT_MS
    );
  }

  const SERVICED: Array<{ name: string; who: 'owner' | 'editor'; reminder: string }> = [
    { name: 'a time reminder marked serviced by the owner', who: 'owner', reminder: REMINDER },
    {
      name: 'a mileage reminder marked serviced by the owner',
      who: 'owner',
      reminder: MILEAGE_REMINDER,
    },
    {
      name: 'a mileage reminder marked serviced by an editor',
      who: 'editor',
      reminder: MILEAGE_REMINDER,
    },
    { name: 'a reminder whose last service ends it', who: 'owner', reminder: ENDING_REMINDER },
  ];

  for (const serviced of SERVICED) {
    test(
      serviced.name,
      async () => {
        const { app, editor } = await garage();
        const cookie = serviced.who === 'owner' ? app.cookie : editor.cookie;
        const path = `/api/v1/reminders/${serviced.reminder}/mark-serviced?timeZone=UTC`;
        expectWithinBudget(await traced(app, cookie, 'POST', path));
        const [stored] = await app.sql.all<{ is_active: unknown }>(
          'SELECT is_active FROM reminders WHERE id = ?',
          [serviced.reminder]
        );
        expect(Boolean(stored?.is_active)).toBe(serviced.reminder !== ENDING_REMINDER);
      },
      SETUP_TIMEOUT_MS
    );
  }

  test(
    'a delete by the owner at the expected version',
    async () => {
      const { app } = await garage();
      const path = `/api/v1/reminders/${REMINDER}?expectedUpdatedAt=${VERSION}`;
      expectWithinBudget(await traced(app, app.cookie, 'DELETE', path));
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a delete by a co-owner',
    async () => {
      const { app, coOwner } = await garage();
      expectWithinBudget(
        await traced(app, coOwner.cookie, 'DELETE', `/api/v1/reminders/${REMINDER}`)
      );
    },
    SETUP_TIMEOUT_MS
  );

  test(
    "the notification feed with the owner's and a shared reminder",
    async () => {
      const { app, editor } = await garage();
      for (const cookie of [app.cookie, editor.cookie]) {
        const trace = await traced(app, cookie, 'GET', '/api/v1/reminders/notifications');
        expect(trace.status).toBe(200);
        expect(trace.roundTrips).toBeLessThanOrEqual(MAX_ROUND_TRIPS);
        const feedStatements = trace.sql.filter((text) =>
          /from "reminder_notifications"/i.test(text)
        );
        expect(feedStatements, trace.sql.join('\n')).toHaveLength(1);
        expect(feedStatements[0]).toMatch(/not unread\.is_read/);
        const res = await sendSweepCall(
          app.app,
          cookie,
          'GET',
          '/api/v1/reminders/notifications',
          {}
        );
        const body = (await res.json()) as { unreadCount: number; data: unknown[] };
        expect(body.unreadCount).toBe(1);
        expect(body.data).toHaveLength(1);
      }
    },
    SETUP_TIMEOUT_MS
  );
});
