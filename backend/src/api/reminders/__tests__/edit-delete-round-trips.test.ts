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

const isWrite = (text: string) => /^(insert|update|delete)\b/i.test(text);
const isCarLock = (text: string) => /^with "locked_0" as /i.test(text);
const isLockedRead = (text: string) => / as vehicle_ids, .+ as currency/i.test(text);
const isGrantRead = (text: string) => /'veh' as k/i.test(text);
const readsReminderById = (text: string) =>
  /^select .* from "reminders" where "reminders"\."id" = /i.test(text);

function expectLocksFirst(inside: string[], shown: string): string[] {
  if (!ON_POSTGRES) return inside;
  const [lock, read, ...rest] = inside;
  expect(isCarLock(lock ?? ''), shown).toBe(true);
  expect(lock, shown).toMatch(/ for no key update\)/i);
  expect(lock, shown).toMatch(/from "reminders" where .* for update\)/i);
  expect(read, shown).toMatch(/\blocked_links\b.* for update\)/i);
  return [read ?? '', ...rest];
}

function expectLockedWrite(trace: QueryTrace, devRoundTrips: number): void {
  const shown = trace.sql.join('\n');
  expect(trace.status, shown).toBe(200);
  const begin = trace.sql.findIndex((text) => /^begin\b/i.test(text));
  const commit = trace.sql.findIndex((text) => /^commit\b/i.test(text));
  expect(begin, shown).toBeGreaterThan(0);
  expect(commit, shown).toBeGreaterThan(begin);
  const before = trace.sql.slice(0, begin);
  const inside = trace.sql.slice(begin + 1, commit);
  expect(before.filter(isWrite), shown).toEqual([]);
  expect(before.filter(readsReminderById), shown).toHaveLength(1);
  const [read, grants, ...writes] = expectLocksFirst(inside, shown);
  expect(isLockedRead(read ?? ''), shown).toBe(true);
  expect(isGrantRead(grants ?? ''), shown).toBe(true);
  expect(writes.filter(isWrite).length, shown).toBeGreaterThan(0);
  expect(inside.filter(isWrite).length, shown).toBe(writes.filter(isWrite).length);
  expect(writes.filter((text) => isCarLock(text) || isLockedRead(text)), shown).toEqual([]);
  const rereads = inside.filter((text) => readsReminderById(text) && !isLockedRead(text));
  expect(rereads, shown).toEqual([]);
  const readsPreferences = (text: string) => /"user_preferences"/.test(text);
  const preferenceReads = inside.filter(
    (text) => readsPreferences(text) && !isLockedRead(text) && !isGrantRead(text)
  );
  expect(preferenceReads, shown).toEqual([]);
  expect(trace.sql.filter((text) => /^savepoint\b/i.test(text)), shown).toEqual([]);
  expect(trace.sql.slice(commit + 1), shown).toEqual([]);
  expect(trace.roundTrips, shown).toBeLessThan(devRoundTrips);
}

const DEV_ROUND_TRIPS = { put: 16, delete: 11, serviced: 9, notifications: 5 };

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

describe('reminder edits, deletes and services lock the reminder, its links and cars, then authorize', () => {
  for (const edit of EDITS) {
    test(
      edit.name,
      async () => {
        const { app, editor } = await garage();
        const cookie = edit.who === 'owner' ? app.cookie : editor.cookie;
        const trace = await traced(app, cookie, 'PUT', `/api/v1/reminders/${REMINDER}`, edit.body);
        expectLockedWrite(trace, DEV_ROUND_TRIPS.put);
        if ('vehicleIds' in edit.body) {
          const [lock] = trace.sql.filter(isCarLock);
          if (ON_POSTGRES) expect(lock?.match(/ for no key update\)/gi)).toHaveLength(2);
        }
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
        expectLockedWrite(await traced(app, cookie, 'POST', path), DEV_ROUND_TRIPS.serviced);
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
      expectLockedWrite(await traced(app, app.cookie, 'DELETE', path), DEV_ROUND_TRIPS.delete);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'a delete by a co-owner',
    async () => {
      const { app, coOwner } = await garage();
      expectLockedWrite(
        await traced(app, coOwner.cookie, 'DELETE', `/api/v1/reminders/${REMINDER}`),
        DEV_ROUND_TRIPS.delete
      );
    },
    SETUP_TIMEOUT_MS
  );

  test(
    "the notification feed with the owner's and a shared reminder reads the feed in one statement",
    async () => {
      const { app, editor } = await garage();
      for (const cookie of [app.cookie, editor.cookie]) {
        const trace = await traced(app, cookie, 'GET', '/api/v1/reminders/notifications');
        expect(trace.status).toBe(200);
        expect(trace.roundTrips).toBeLessThanOrEqual(MAX_ROUND_TRIPS);
        expect(trace.roundTrips).toBeLessThan(DEV_ROUND_TRIPS.notifications);
        const feedStatements = trace.sql.filter((text) =>
          /from "reminder_notifications"/i.test(text)
        );
        expect(feedStatements, trace.sql.join('\n')).toHaveLength(1);
        const res = await sendSweepCall(
          app.app,
          cookie,
          'GET',
          '/api/v1/reminders/notifications',
          {}
        );
        const body = (await res.json()) as Record<string, unknown>;
        expect(Object.keys(body).sort()).toEqual(['data', 'success']);
        expect(body.data).toHaveLength(1);
      }
    },
    SETUP_TIMEOUT_MS
  );
});
