import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Hono } from 'hono';
import { CONFIG } from '../../../config';
import * as routeGuard from '../../../permissions/route-guard';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { memberDriverId, overrideOn } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { referenceApp } from './reference/app';

type Budget = { sqlite: number; postgres: number; detached: number };
const ROOT = `${import.meta.dir}/../../../..`;
const budgets: { routes: Record<string, Budget> } = await Bun.file(
  `${ROOT}/query-budgets.json`
).json();
const debt: { overBudget: Record<string, { issue: string; postgres: number }> } = await Bun.file(
  `${ROOT}/query-budget-debt.json`
).json();
const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const POSTGRES_LIMIT = 3;

const NY = 'America/New_York';
const day = (date: string) => `${date}T12:00:00.000Z`;
const zone = `timeZone=${encodeURIComponent(NY)}`;

const ROUTE = {
  editReading: 'PUT /api/v1/odometer/:id',
  editTrip: 'PUT /api/v1/trips/:id',
  deleteTrip: 'DELETE /api/v1/trips/:id',
  deleteReading: 'DELETE /api/v1/odometer/:id',
} as const;

type Ids = Record<string, string>;

interface Step {
  name: string;
  route: string;
  method: 'PUT' | 'DELETE';
  path: (ids: Ids) => string;
  body?: (ids: Ids) => object;
  actor?: 'editor';
  before?: (car: string, ids: Ids) => Promise<void>;
  after?: (car: string, ids: Ids) => Promise<void>;
}

const reading = (label: string) => (ids: Ids) => `/api/v1/odometer/${ids[label]}`;
const trip =
  (label: string, query = '') =>
  (ids: Ids) =>
    `/api/v1/trips/${ids[label]}${query}`;

let ctx: TestApp;
let storage: FakeStorageProvider;
const devApp = referenceApp();

async function created(path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

async function storedPhoto(label: string, entryId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, 'odometer_entry', ?, 'dash.jpg', 'image/jpeg', 4)`,
    [label, ctx.user.id, entryId]
  );
  const file = await storage.upload({
    fileName: `${label}.jpg`,
    buffer: Buffer.from(label),
    mimeType: 'image/jpeg',
    entityType: 'odometer_entry',
    entityId: entryId,
    pathHint: 'photos',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, 'round-trip-store', ?, 'active')`,
    [`${label}-ref`, label, file.externalId]
  );
}

async function linkedReading(tripId: string): Promise<string> {
  const row = (await ctx.sql.get('SELECT id FROM odometer_entries WHERE source_trip_id = ?', [
    tripId,
  ])) as { id: string };
  return row.id;
}

interface SeededCar {
  car: string;
  ids: Ids;
  editorCookie: string;
}

async function seedCar(nickname: string): Promise<SeededCar> {
  const car = await seedVehicle(ctx, { nickname, extra: { initialMileage: 1_000 } });
  const editor = await createInvitee(ctx, `${nickname}-editor`);
  await editor.acceptShare(car, 'editor');
  await overrideOn(ctx, car, editor, 'vehicle.driver.record', 'deny');
  const sharing = await ctx.authed('PUT', `/api/v1/vehicles/${car}/car-share`, { enabled: true });
  expect(sharing.status).toBe(200);
  const editorDriver = await memberDriverId(ctx, car, editor.id);
  if (!editorDriver) throw new Error('the editor has no driver on the car');
  const odometer = `/api/v1/odometer/${car}`;
  const at = (odometer: number, date: string) => ({
    odometer,
    recordedAt: day(date),
    timeZone: NY,
  });
  const span = (startOdometer: number, endOdometer: number, date: string) => ({
    vehicleId: car,
    startOdometer,
    endOdometer,
    purpose: 'business',
    tripDate: day(date),
    timeZone: NY,
  });
  const ids: Ids = {
    driver: await created(`/api/v1/vehicles/${car}/drivers`, { name: `${nickname} guest` }),
    relief: await created(`/api/v1/vehicles/${car}/drivers`, { name: `${nickname} relief` }),
    A: await created(odometer, at(5_000, '2025-01-10')),
    B: await created(odometer, at(6_000, '2025-02-01')),
    C: await created(odometer, at(4_000, '2025-01-05')),
    T1: await created('/api/v1/trips', span(5_000, 5_200, '2025-01-12')),
    T2: await created('/api/v1/trips', span(5_200, 5_300, '2025-01-14')),
    T3: await created('/api/v1/trips', span(5_300, 5_400, '2025-01-16')),
    T4: await created('/api/v1/trips', span(5_400, 5_500, '2025-01-18')),
    D: await created(odometer, at(5_550, '2025-01-18')),
  };
  ids.editorDriver = editorDriver;
  ids.T2reading = await linkedReading(ids.T2 as string);
  await storedPhoto(`${nickname}-t4-photo`, await linkedReading(ids.T4 as string));
  await storedPhoto(`${nickname}-a-photo`, ids.A as string);
  await storedPhoto(`${nickname}-t2-photo`, ids.T2reading);
  return { car, ids, editorCookie: editor.cookie };
}

const MAINTENANCE_EXPENSE =
  "UPDATE reminders SET type = 'expense', expense_amount = 8000, expense_category = 'maintenance' WHERE id = ?";

const mileageReminderDueAt =
  (dueOdometer: number, books: 'notification' | 'expense' = 'notification') =>
  async (car: string) => {
    await ctx.sql.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
       interval_mileage, next_due_odometer, start_date, next_due_date, is_active)
     VALUES (?, ?, 'Oil change', 'notification', 'automatic', 'mileage', 'mileage', 5000, ?, 0, NULL, TRUE)`,
      [`${car}-oil`, ctx.user.id, dueOdometer]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      `${car}-oil`,
      car,
    ]);
    if (books === 'expense') await ctx.sql.run(MAINTENANCE_EXPENSE, [`${car}-oil`]);
  };

const APRIL_FIRST_NOON = Date.UTC(2025, 3, 1, 12) / 1_000;

const timeOrMileageExpenseDueAt = (dueOdometer: number) => async (car: string) => {
  await ctx.sql.run(
    `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, interval_value, interval_unit,
       trigger_mode, interval_mileage, next_due_odometer, start_date, next_due_date, is_active)
     VALUES (?, ?, 'Oil change', 'notification', 'automatic', 'monthly', 1, 'month', 'both', 5000, ?, 0, ?, TRUE)`,
    [`${car}-oil`, ctx.user.id, dueOdometer, APRIL_FIRST_NOON]
  );
  await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
    `${car}-oil`,
    car,
  ]);
  await ctx.sql.run(MAINTENANCE_EXPENSE, [`${car}-oil`]);
};

async function unassigned(table: 'odometer_entries' | 'trips', id: string): Promise<void> {
  await ctx.sql.run(`UPDATE ${table} SET driver_id = NULL WHERE id = ?`, [id]);
}

async function unassignedReadingWithTimeOrMileageExpense(car: string, ids: Ids): Promise<void> {
  ids.E = await created(`/api/v1/odometer/${car}`, {
    odometer: 6_600,
    recordedAt: day('2025-02-25'),
    timeZone: NY,
  });
  await unassigned('odometer_entries', ids.E);
  await timeOrMileageExpenseDueAt(6_650)(car);
}

async function unassignedLatestTripWithActiveExpenseReminder(car: string, ids: Ids): Promise<void> {
  ids.T6 = await created('/api/v1/trips', {
    vehicleId: car,
    startOdometer: 6_600,
    endOdometer: 6_700,
    purpose: 'business',
    tripDate: day('2025-02-12'),
    timeZone: NY,
  });
  await unassigned('trips', ids.T6);
  await unassigned('odometer_entries', await linkedReading(ids.T6));
  await mileageReminderDueAt(6_750, 'expense')(car);
}

async function remindersDueAt(car: string): Promise<unknown[]> {
  return ctx.sql.all(
    'SELECT due_odometer FROM reminder_notifications WHERE reminder_id = ? AND user_id = ?',
    [`${car}-oil`, ctx.user.id]
  );
}

const bookedThenNoReminder = (dueOdometer: number) => async (car: string) => {
  expect(await remindersDueAt(car)).toEqual([{ due_odometer: dueOdometer }]);
  const booked = await ctx.sql.all(
    "SELECT category FROM expenses WHERE source_type = 'reminder' AND source_id = ?",
    [`${car}-oil`]
  );
  expect(booked).toEqual([{ category: 'maintenance' }]);
  await ctx.sql.run("DELETE FROM expenses WHERE source_type = 'reminder' AND source_id = ?", [
    `${car}-oil`,
  ]);
  await noMileageReminder(car);
};

async function untriggeredThenNoReminder(car: string): Promise<void> {
  expect(await remindersDueAt(car)).toEqual([]);
  await noMileageReminder(car);
}

async function latestTripWithActiveExpenseReminder(car: string, ids: Ids): Promise<void> {
  ids.T5 = await created('/api/v1/trips', {
    vehicleId: car,
    startOdometer: 6_300,
    endOdometer: 6_400,
    purpose: 'business',
    tripDate: day('2025-02-10'),
    timeZone: NY,
  });
  await mileageReminderDueAt(6_450, 'expense')(car);
}

async function noMileageReminder(car: string): Promise<void> {
  await ctx.sql.run('DELETE FROM reminders WHERE id = ?', [`${car}-oil`]);
}

async function replacedReadingPhotoRemoved(car: string): Promise<void> {
  expect(
    await ctx.sql.all('SELECT id FROM photos WHERE id = ?', [`${await nicknameOf(car)}-t4-photo`])
  ).toEqual([]);
}

async function replacedReadingPhotoRemovedUntriggered(car: string): Promise<void> {
  await replacedReadingPhotoRemoved(car);
  await untriggeredThenNoReminder(car);
}

async function nicknameOf(car: string): Promise<string> {
  const row = (await ctx.sql.get('SELECT nickname FROM vehicles WHERE id = ?', [car])) as {
    nickname: string;
  };
  return row.nickname;
}

async function readVersion(ids: Ids, label: string): Promise<void> {
  const res = await ctx.authed('GET', `/api/v1/odometer/entry/${ids[label]}`);
  const entry = await json<DataEnvelope<{ updatedAt: string }>>(res);
  expect(res.status, JSON.stringify(entry)).toBe(200);
  ids[`${label}version`] = entry.data.updatedAt;
}

const readingForm =
  (label: string, change: { odometer: number; date: string; driver: string }) => (ids: Ids) => ({
    odometer: change.odometer,
    recordedAt: day(change.date),
    note: 'form save',
    driverId: ids[change.driver],
    expectedUpdatedAt: ids[`${label}version`],
    timeZone: NY,
  });

const tripForm =
  (change: { start: number; end: number; date: string; driver: string }) => (ids: Ids) => ({
    startOdometer: change.start,
    endOdometer: change.end,
    purpose: 'business',
    tripDate: day(change.date),
    startLocation: null,
    endLocation: null,
    note: null,
    driverId: ids[change.driver],
    timeZone: NY,
  });

const notifiedThenNoReminder = (dueOdometer: number) => async (car: string) => {
  expect(await remindersDueAt(car)).toEqual([{ due_odometer: dueOdometer }]);
  await noMileageReminder(car);
};

const photoOnTripReading = (label: string) => async (car: string, ids: Ids) => {
  const photo = `${await nicknameOf(car)}-${label}-photo`;
  await storedPhoto(photo, await linkedReading(ids[label] as string));
};

const expenseReminderOnPhotographedTrip =
  (label: string, dueOdometer: number, existingReading?: { odometer: number; date: string }) =>
  async (car: string, ids: Ids) => {
    await photoOnTripReading(label)(car, ids);
    if (existingReading) {
      ids.G = await created(`/api/v1/odometer/${car}`, {
        odometer: existingReading.odometer,
        recordedAt: day(existingReading.date),
        timeZone: NY,
      });
    }
    await timeOrMileageExpenseDueAt(dueOdometer)(car);
  };

const tripPhotoRemovedThenBooked = (label: string, dueOdometer: number) => async (car: string) => {
  const photo = `${await nicknameOf(car)}-${label}-photo`;
  expect(await ctx.sql.all('SELECT id FROM photos WHERE id = ?', [photo])).toEqual([]);
  await bookedThenNoReminder(dueOdometer)(car);
};

const steps: Step[] = [
  {
    name: 'note edit',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('A'),
    body: () => ({ note: 'checked' }),
  },
  {
    name: 'odometer move',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('A'),
    body: () => ({ odometer: 5_050, timeZone: NY }),
  },
  {
    name: 'date move',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('A'),
    body: () => ({ recordedAt: day('2025-01-11'), timeZone: NY }),
  },
  {
    name: 'explicit driver change, car sharing on',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('A'),
    body: (ids) => ({ driverId: ids.driver }),
  },
  {
    name: 'odometer move with an active mileage reminder',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('B'),
    body: () => ({ odometer: 6_100, timeZone: NY }),
    before: mileageReminderDueAt(50_000),
    after: noMileageReminder,
  },
  {
    name: "odometer move past an active time-or-mileage expense reminder's due mileage with a driver change",
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('B'),
    body: (ids) => ({ odometer: 6_200, driverId: ids.driver, timeZone: NY }),
    before: timeOrMileageExpenseDueAt(6_150),
    after: bookedThenNoReminder(6_150),
  },
  {
    name: "an editor who can't record others assigns themselves while moving past an active time-or-mileage expense reminder's due mileage",
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('E'),
    body: (ids) => ({ odometer: 6_700, driverId: ids.editorDriver, timeZone: NY }),
    actor: 'editor',
    before: unassignedReadingWithTimeOrMileageExpense,
    after: async (car, ids) => {
      await bookedThenNoReminder(6_650)(car);
      await ctx.sql.run('DELETE FROM odometer_entries WHERE id = ?', [ids.E]);
    },
  },
  {
    name: 'form save moving the odometer and date with a driver change',
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('A'),
    body: readingForm('A', { odometer: 5_060, date: '2025-01-11', driver: 'relief' }),
    before: (_car, ids) => readVersion(ids, 'A'),
  },
  {
    name: "form save moving past an active mileage reminder's due mileage, which creates its notification, with a date move and a driver change",
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('B'),
    body: readingForm('B', { odometer: 6_260, date: '2025-02-02', driver: 'relief' }),
    before: async (car, ids) => {
      await readVersion(ids, 'B');
      await mileageReminderDueAt(6_250)(car);
    },
    after: notifiedThenNoReminder(6_250),
  },
  {
    name: "form save moving past an active time-or-mileage expense reminder's due mileage, which books and re-arms it, with a date move and a driver change",
    route: ROUTE.editReading,
    method: 'PUT',
    path: reading('B'),
    body: readingForm('B', { odometer: 6_320, date: '2025-02-03', driver: 'driver' }),
    before: async (car, ids) => {
      await readVersion(ids, 'B');
      await timeOrMileageExpenseDueAt(6_300)(car);
    },
    after: bookedThenNoReminder(6_300),
  },
  {
    name: 'note edit',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: () => ({ note: 'Shop' }),
  },
  {
    name: 'start move',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: () => ({ startOdometer: 5_250 }),
  },
  {
    name: 'end move',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: () => ({ endOdometer: 5_290, timeZone: NY }),
  },
  {
    name: 'date move',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: () => ({ tripDate: day('2025-01-15'), timeZone: NY }),
  },
  {
    name: 'date and end edit with a driver change',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: (ids) => ({
      endOdometer: 5_280,
      tripDate: day('2025-01-14'),
      driverId: ids.relief,
      timeZone: NY,
    }),
  },
  {
    name: 'end move onto an existing reading with a driver change, photo on the replaced reading, an active mileage reminder',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T4'),
    body: (ids) => ({ endOdometer: 5_550, driverId: ids.driver, timeZone: NY }),
    before: mileageReminderDueAt(50_000),
    after: replacedReadingPhotoRemovedUntriggered,
  },
  {
    name: "latest trip's end moved past an active expense reminder's due mileage with a driver change",
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T5'),
    body: (ids) => ({ endOdometer: 6_500, driverId: ids.relief, timeZone: NY }),
    before: latestTripWithActiveExpenseReminder,
    after: bookedThenNoReminder(6_450),
  },
  {
    name: "an editor who can't record others assigns themselves while moving the latest trip's end past an active expense reminder's due mileage",
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T6'),
    body: (ids) => ({ endOdometer: 6_800, driverId: ids.editorDriver, timeZone: NY }),
    actor: 'editor',
    before: unassignedLatestTripWithActiveExpenseReminder,
    after: bookedThenNoReminder(6_750),
  },
  {
    name: 'explicit driver change, car sharing on',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: (ids) => ({ driverId: ids.driver }),
  },
  {
    name: 'form save moving the start, end and date with a driver change',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T2'),
    body: tripForm({ start: 5_240, end: 5_285, date: '2025-01-15', driver: 'relief' }),
  },
  {
    name: 'form save moving the end onto an existing reading with a driver change, photo on the replaced reading, an active time-or-mileage expense reminder that books and re-arms',
    route: ROUTE.editTrip,
    method: 'PUT',
    path: trip('T5'),
    body: tripForm({ start: 6_300, end: 6_550, date: '2025-02-10', driver: 'driver' }),
    before: expenseReminderOnPhotographedTrip('T5', 6_550, { odometer: 6_550, date: '2025-02-10' }),
    after: tripPhotoRemovedThenBooked('T5', 6_550),
  },
  {
    name: 'keeping its reading',
    route: ROUTE.deleteTrip,
    method: 'DELETE',
    path: trip('T1', `?${zone}`),
  },
  {
    name: 'removing its reading',
    route: ROUTE.deleteTrip,
    method: 'DELETE',
    path: trip('T3', `?keepOdometer=false&${zone}`),
  },
  {
    name: 'removing its reading with photo refs, an active mileage reminder',
    route: ROUTE.deleteTrip,
    method: 'DELETE',
    path: trip('T2', `?keepOdometer=false&${zone}`),
    before: mileageReminderDueAt(50_000),
    after: untriggeredThenNoReminder,
  },
  {
    name: 'removing its reading with photo refs, an active time-or-mileage expense reminder that books and re-arms',
    route: ROUTE.deleteTrip,
    method: 'DELETE',
    path: trip('T6', `?keepOdometer=false&${zone}`),
    before: expenseReminderOnPhotographedTrip('T6', 6_450),
    after: tripPhotoRemovedThenBooked('T6', 6_450),
  },
  {
    name: 'without photos',
    route: ROUTE.deleteReading,
    method: 'DELETE',
    path: reading('C'),
  },
  {
    name: 'with photo refs',
    route: ROUTE.deleteReading,
    method: 'DELETE',
    path: reading('A'),
  },
];

interface Counted {
  route: string;
  name: string;
  status: number;
  roundTrips: number;
  sql: string[];
}

async function traceSteps(app: Hono, nickname: string): Promise<Counted[]> {
  const { car, ids, editorCookie } = await seedCar(nickname);
  const counted: Counted[] = [];
  for (const step of steps) {
    await step.before?.(car, ids);
    const call = step.body ? { body: step.body(ids) } : {};
    const cookie = step.actor === 'editor' ? editorCookie : ctx.cookie;
    await traceRequest(() => sendSweepCall(app, cookie, 'GET', '/api/v1/auth/me', {}), false);
    const trace = await traceRequest(
      () => sendSweepCall(app, cookie, step.method, step.path(ids), call),
      false
    );
    await step.after?.(car, ids);
    counted.push({
      route: step.route,
      name: step.name,
      status: trace.status,
      roundTrips: trace.roundTrips,
      sql: trace.sql,
    });
  }
  return counted;
}

function worstPerRoute(counted: Counted[]): Record<string, number> {
  const worst: Record<string, number> = {};
  for (const { route, roundTrips } of counted) {
    worst[route] = Math.max(worst[route] ?? 0, roundTrips);
  }
  return worst;
}

let current: Counted[] = [];
let dev: Counted[] = [];
let restoreRegistry: () => void = () => undefined;
const limits = CONFIG as { disableRateLimit: boolean };
const limited = limits.disableRateLimit;

beforeAll(async () => {
  limits.disableRateLimit = true;
  setSystemTime(new Date('2025-03-01T15:00:00.000Z'));
  ctx = await createTestApp();
  storage = new FakeStorageProvider();
  const registry = getStorageProviderRegistry();
  registry.createProviderInstance = async () => storage;
  restoreRegistry = () => Reflect.deleteProperty(registry, 'createProviderInstance');
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES ('round-trip-store', ?, 'storage', 's3', 'Test storage', 'unused', 'active')`,
    [ctx.user.id]
  );
  current = await traceSteps(ctx.app, 'current');
  const eagerSession = spyOn(routeGuard, 'defersSession').mockReturnValue(false);
  try {
    dev = await traceSteps(devApp, 'dev');
  } finally {
    eagerSession.mockRestore();
  }
}, SETUP_TIMEOUT_MS * 4);

afterAll(() => {
  restoreRegistry();
  setSystemTime();
  limits.disableRateLimit = limited;
  ctx.close();
});

describe(`odometer and trip edit and delete round trips on ${DB}`, () => {
  test('every traced path succeeds on both implementations', () => {
    const failed = [...current, ...dev].filter((row) => row.status !== 200);
    expect(failed).toEqual([]);
  });

  test('each route budget equals the worst ordinary successful path', () => {
    const worst = worstPerRoute(current);
    const budgeted = Object.fromEntries(
      Object.keys(worst).map((route) => [route, budgets.routes[route]?.[DB]])
    );
    console.info(
      `round trips on ${DB}, dev vs now:\n${steps
        .map(
          (step, i) =>
            `  ${step.route} (${step.name}): ${dev[i]?.roundTrips} -> ${current[i]?.roundTrips}`
        )
        .join('\n')}\n  worst: ${JSON.stringify(worstPerRoute(dev))} -> ${JSON.stringify(worst)}`
    );
    expect(budgeted).toEqual(worst);
  });

  test.if(ON_POSTGRES)(
    'a trip delete changes the trip, its check-ins and its reading in one statement',
    () => {
      const CASCADE_WRITE =
        /(delete from|update|insert into) "(trips|trip_checkins|odometer_entries)"/;
      const deletes = current.filter((row) => row.route === ROUTE.deleteTrip);
      const shapes = deletes.map((row) => {
        const writes = row.sql.filter((text) => CASCADE_WRITE.test(text));
        const [only] = writes;
        return {
          name: row.name,
          writes: writes.length,
          trip: only?.includes('delete from "trips"'),
          checkins: only?.includes('delete from "trip_checkins"'),
          relink: only?.includes('update "odometer_entries"'),
          reading: only?.includes('delete from "odometer_entries"'),
        };
      });
      expect(shapes).toEqual(
        deletes.map((row) => ({
          name: row.name,
          writes: 1,
          trip: true,
          checkins: true,
          relink: true,
          reading: row.name !== 'keeping its reading',
        }))
      );
    }
  );

  test.if(ON_POSTGRES)('a route over the limit carries its worst count in the debt file', () => {
    const worst = worstPerRoute(current);
    const owed: Record<string, number | null> = Object.fromEntries(
      Object.keys(worst).map((route) => [route, debt.overBudget[route]?.postgres ?? null])
    );
    const expected = Object.fromEntries(
      Object.entries(worst).map(([route, n]) => [route, n > POSTGRES_LIMIT ? n : null])
    );
    expect(owed).toEqual(expected);
  });
});
