import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { odometerEntries, reminderNotifications, trips } from '../../../db/schema';
import { activityChecksSettled } from '../../../middleware/activity';
import { QUEUED_FOR_HEADER } from '../../../middleware/auth';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { referenceApp } from './reference/app';

type Ids = Record<string, string>;
type Queued = { method: 'PUT' | 'DELETE'; path: string; body?: object };
type Send = (call: Queued) => Promise<{ status: number; body: unknown }>;

const NY = 'America/New_York';
const day = (date: string) => `${date}T12:00:00.000Z`;

let ctx: TestApp;
let limited: boolean;
const limits = CONFIG as { disableRateLimit: boolean };

beforeEach(async () => {
  ctx = await createTestApp();
  limited = limits.disableRateLimit;
  limits.disableRateLimit = true;
  setSystemTime(new Date('2025-06-01T15:00:00.000Z'));
}, SETUP_TIMEOUT_MS);
afterEach(() => {
  setSystemTime();
  limits.disableRateLimit = limited;
  ctx.close();
});

function sender(app: Hono): Send {
  return async ({ method, path, body }) => {
    const res = await app.request(path, {
      method,
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        Cookie: ctx.cookie,
        [QUEUED_FOR_HEADER]: ctx.user.id,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    await activityChecksSettled();
    return { status: res.status, body: await res.json() };
  };
}

async function created(path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = (await res.json()) as { data: { id: string } };
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

async function seedCar(nickname: string): Promise<{ car: string; ids: Ids }> {
  const car = await seedVehicle(ctx, { nickname, extra: { initialMileage: 1_000 } });
  const reminder = `${car}-oil`;
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       interval_mileage, next_due_odometer, start_date, next_due_date, is_active)
     VALUES (?, ?, 'Oil change', 'notification', 'automatic', 'mileage', 'mileage', 5000, 9500, 0, NULL, TRUE)`,
    [reminder, ctx.user.id]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    reminder,
    car,
  ]);
  const odometer = `/api/v1/odometer/${car}`;
  const reading = (value: number, date: string) => ({
    odometer: value,
    recordedAt: day(date),
    timeZone: NY,
  });
  const trip = (startOdometer: number, endOdometer: number, date: string) => ({
    vehicleId: car,
    startOdometer,
    endOdometer,
    purpose: 'business',
    tripDate: day(date),
    timeZone: NY,
  });
  const ids: Ids = {
    reminder,
    R1: await created(odometer, reading(5_000, '2025-01-10')),
    R2: await created(odometer, reading(6_000, '2025-02-01')),
    R3: await created(odometer, reading(7_000, '2025-03-01')),
    R4: await created(odometer, reading(8_000, '2025-04-01')),
    R5: await created(odometer, reading(9_000, '2025-05-01')),
    T1: await created('/api/v1/trips', trip(5_000, 5_200, '2025-01-12')),
    T2: await created('/api/v1/trips', trip(7_100, 7_300, '2025-03-05')),
    T3: await created('/api/v1/trips', trip(8_100, 8_300, '2025-04-05')),
  };
  return { car, ids };
}

async function version(id: string): Promise<string> {
  const res = await ctx.authed('GET', `/api/v1/odometer/entry/${id}`);
  return ((await res.json()) as { data: { updatedAt: string } }).data.updatedAt;
}

async function queuedBurst(ids: Ids): Promise<Queued[]> {
  const at = async (id: string) => ({ expectedUpdatedAt: await version(id), timeZone: NY });
  const odometer = (id: string) => `/api/v1/odometer/${id}`;
  const r5 = await at(ids.R5 as string);
  return [
    {
      method: 'PUT',
      path: odometer(ids.R1 as string),
      body: { note: 'tyres', ...(await at(ids.R1 as string)) },
    },
    {
      method: 'PUT',
      path: odometer(ids.R2 as string),
      body: { odometer: 6_100, ...(await at(ids.R2 as string)) },
    },
    {
      method: 'PUT',
      path: odometer(ids.R3 as string),
      body: { note: 'wash', ...(await at(ids.R3 as string)) },
    },
    {
      method: 'DELETE',
      path: `${odometer(ids.R4 as string)}?expectedUpdatedAt=${encodeURIComponent(await version(ids.R4 as string))}`,
    },
    { method: 'PUT', path: odometer(ids.R5 as string), body: { odometer: 9_600, ...r5 } },
    {
      method: 'PUT',
      path: `/api/v1/trips/${ids.T1}`,
      body: { note: 'Client visit', timeZone: NY },
    },
    { method: 'PUT', path: `/api/v1/trips/${ids.T2}`, body: { purpose: 'personal', timeZone: NY } },
    {
      method: 'DELETE',
      path: `/api/v1/trips/${ids.T3}?keepOdometer=false&timeZone=${encodeURIComponent(NY)}`,
    },
  ];
}

function labelled(car: string, ids: Ids, value: unknown): unknown {
  let text = JSON.stringify(value).replaceAll(car, '<car>');
  for (const [label, id] of Object.entries(ids)) text = text.replaceAll(id, `<${label}>`);
  return JSON.parse(text);
}

async function stored(car: string, ids: Ids) {
  const db = appContext().asyncDb;
  const known = new Set(Object.values(ids));
  const named = <T extends { id: string }>(row: T) => ({
    ...row,
    id: known.has(row.id) ? row.id : 'new',
  });
  const entries = await db
    .select()
    .from(odometerEntries)
    .where(eq(odometerEntries.vehicleId, car))
    .orderBy(asc(odometerEntries.recordedAt), asc(odometerEntries.odometer));
  const tripRows = await db
    .select()
    .from(trips)
    .where(eq(trips.vehicleId, car))
    .orderBy(asc(trips.startOdometer));
  const notified = await db
    .select({ dueOdometer: reminderNotifications.dueOdometer })
    .from(reminderNotifications)
    .where(eq(reminderNotifications.reminderId, ids.reminder as string));
  return labelled(car, ids, { entries: entries.map(named), trips: tripRows, notified });
}

async function replayTwice(send: Send, burst: Queued[], car: string, ids: Ids) {
  const answers = [];
  for (const call of [...burst, ...burst]) answers.push(labelled(car, ids, await send(call)));
  return { answers, state: await stored(car, ids) };
}

describe('an offline outbox burst of odometer and trip edits and deletes', () => {
  test(
    'answers and stores exactly as dev, replayed in order and again after a lost response',
    async () => {
      const fresh = await seedCar('fresh');
      const dev = await seedCar('dev');
      const now = await replayTwice(
        sender(ctx.app),
        await queuedBurst(fresh.ids),
        fresh.car,
        fresh.ids
      );
      const before = await replayTwice(
        sender(referenceApp()),
        await queuedBurst(dev.ids),
        dev.car,
        dev.ids
      );
      expect(now).toEqual(before);
      expect(
        now.answers.slice(0, 8).map((answer) => (answer as { status: number }).status)
      ).toEqual([200, 200, 200, 200, 200, 200, 200, 200]);
      expect((now.state as { notified: unknown[] }).notified).toHaveLength(1);
    },
    SETUP_TIMEOUT_MS
  );

  test(
    'sent all at once, applies every queued change once and ends where the ordered replay ends',
    async () => {
      const ordered = await seedCar('ordered');
      const burst = await seedCar('burst');
      const send = sender(ctx.app);
      const inOrder = [];
      for (const call of await queuedBurst(ordered.ids)) {
        inOrder.push(labelled(ordered.car, ordered.ids, await send(call)));
      }
      const queued = await queuedBurst(burst.ids);
      const together = await Promise.all(queued.map(send));
      expect(together.map((answer) => labelled(burst.car, burst.ids, answer))).toEqual(inOrder);
      expect(await stored(burst.car, burst.ids)).toEqual(await stored(ordered.car, ordered.ids));
    },
    SETUP_TIMEOUT_MS
  );
});
