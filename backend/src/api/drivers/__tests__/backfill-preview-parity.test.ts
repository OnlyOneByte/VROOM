import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import {
  expenses,
  odometerEntries,
  syncState,
  trips,
  users,
  vehicleDrivers,
  vehicles,
} from '../../../db/schema';
import { errorHandler, optionalAuth } from '../../../middleware';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import { loadBackfillPreview } from '../backfill';
import {
  DEV_BACKFILL_PREVIEW_SHA,
  devBackfillPreviewRoutes,
} from './reference/dev-backfill-preview';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const OWNER = 'bp-owner';
const EMPTY = 'bp-empty';
const FOUR = 'bp-four';
const EDGES = 'bp-edges';
const FOREIGN = 'bp-foreign';
const STRANGER = 'bp-stranger';
const CARS = [EMPTY, FOUR, EDGES, FOREIGN] as const;

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/vehicles/:vehicleId/drivers', devBackfillPreviewRoutes);

interface Caller {
  name: string;
  cookie: string;
}

let ctx: TestApp;
let callers: Caller[];

const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);
const driverOf = (car: string, who: string) => `${car}-d-${who}`;

async function member(id: string, name: string, cars: readonly string[]): Promise<Caller> {
  const db = appContext().asyncDb;
  const email = `${id}@test.invalid`;
  await db.insert(users).values({ id, email, displayName: name });
  await assignServerRole(db, id, 'member');
  for (const car of cars) {
    await shareCar(ctx, car, { id, email } as Parameters<typeof shareCar>[2], 'viewer');
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
      [`ra-co-${car}-${id}`, id, builtInRoleId('co_owner'), car, ctx.user.id]
    );
  }
  return { name: id, cookie: (await requestAs(ctx, id)).cookie };
}

async function seedCar(id: string, ownerId: string, rules: Record<string, unknown> | null = null) {
  await appContext().asyncDb.insert(vehicles).values({
    id,
    userId: ownerId,
    make: 'Toyota',
    model: 'Prius',
    year: 2022,
    carShareEnabled: true,
    carShareRules: rules,
  });
}

type DriverSeed = [who: string, userId: string | null, name: string, archived: string | null];

async function seedDrivers(car: string, drivers: DriverSeed[]) {
  for (const [i, [who, userId, name, archived]] of drivers.entries()) {
    await appContext()
      .asyncDb.insert(vehicleDrivers)
      .values({
        id: driverOf(car, who),
        vehicleId: car,
        userId,
        name,
        color: `chart-${i + 1}`,
        archivedAt: archived ? day(archived) : null,
        createdAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
      });
  }
}

interface EntrySeed {
  id: string;
  createdBy: string | null;
  at: string;
  driverId?: string | null;
}

async function seedTrip(car: string, ownerId: string, e: EntrySeed, start: number) {
  await appContext()
    .asyncDb.insert(trips)
    .values({
      id: e.id,
      vehicleId: car,
      userId: ownerId,
      createdBy: e.createdBy,
      startOdometer: start,
      endOdometer: start + 40,
      purpose: 'personal',
      tripDate: day(e.at),
      driverId: e.driverId ?? null,
    });
}

async function seedReading(car: string, ownerId: string, e: EntrySeed, odometer: number) {
  await appContext()
    .asyncDb.insert(odometerEntries)
    .values({
      id: e.id,
      vehicleId: car,
      userId: ownerId,
      createdBy: e.createdBy,
      odometer,
      recordedAt: day(e.at),
      driverId: e.driverId ?? null,
    });
}

interface ExpenseSeed extends EntrySeed {
  category?: string;
  sourceType?: string;
  formerMember?: boolean;
}

async function seedExpense(car: string, ownerId: string, e: ExpenseSeed) {
  await appContext()
    .asyncDb.insert(expenses)
    .values({
      id: e.id,
      vehicleId: car,
      userId: ownerId,
      createdBy: e.createdBy,
      createdByDeletedAt: e.formerMember ? day('2024-03-15') : null,
      category: e.category ?? 'maintenance',
      sourceType: e.sourceType,
      date: day(e.at),
      expenseAmount: 2_500,
      paidByDriverId: e.driverId ?? null,
    });
}

async function seedEmptyCar() {
  await seedDrivers(EMPTY, [
    ['owner', OWNER, 'Owner', null],
    ['co', 'bp-co', 'Cora', null],
  ]);
  const owner = driverOf(EMPTY, 'owner');
  await seedTrip(
    EMPTY,
    OWNER,
    { id: 'bp-e-t1', createdBy: OWNER, at: '2024-03-01', driverId: owner },
    100
  );
  await seedReading(
    EMPTY,
    OWNER,
    { id: 'bp-e-o1', createdBy: 'bp-co', at: '2024-03-02', driverId: owner },
    140
  );
  await seedExpense(EMPTY, OWNER, {
    id: 'bp-e-x1',
    createdBy: null,
    at: '2024-03-03',
    driverId: owner,
  });
}

async function seedFourEntries() {
  await seedDrivers(FOUR, [
    ['owner', OWNER, 'Owner', null],
    ['co', 'bp-co', 'Cora', null],
    ['guest', null, 'Gus', null],
  ]);
  await seedTrip(FOUR, OWNER, { id: 'bp-f-t1', createdBy: OWNER, at: '2024-03-01' }, 1_000);
  await seedReading(FOUR, OWNER, { id: 'bp-f-o1', createdBy: 'bp-co', at: '2024-03-05' }, 1_040);
  await seedExpense(FOUR, OWNER, { id: 'bp-f-x1', createdBy: 'bp-co', at: '2024-03-08' });
  await seedExpense(FOUR, OWNER, { id: 'bp-f-x2', createdBy: null, at: '2024-03-10' });
}

async function seedEdges() {
  await seedDrivers(EDGES, [
    ['owner', OWNER, 'Owner', null],
    ['co', 'bp-co', 'Cora', null],
    ['nofin', 'bp-nofin', 'Nora', null],
    ['guest', null, 'Gus', null],
    ['retired', null, 'Retired', '2024-03-12'],
    ['gone', 'bp-gone', 'Gone', '2024-02-01'],
  ]);
  await seedTrip(EDGES, OWNER, { id: 'bp-g-t1', createdBy: 'bp-nofin', at: '2024-02-10' }, 2_000);
  await seedTrip(EDGES, OWNER, { id: 'bp-g-t2', createdBy: 'bp-nofin', at: '2024-02-20' }, 2_040);
  await seedTrip(
    EDGES,
    OWNER,
    { id: 'bp-g-t3', createdBy: 'bp-outsider', at: '2024-03-01' },
    2_080
  );
  await seedTrip(
    EDGES,
    OWNER,
    {
      id: 'bp-g-t4',
      createdBy: OWNER,
      at: '2024-03-02',
      driverId: driverOf(EDGES, 'guest'),
    },
    2_120
  );
  await seedReading(EDGES, OWNER, { id: 'bp-g-o1', createdBy: 'bp-gone', at: '2024-03-05' }, 2_160);
  await seedReading(
    EDGES,
    OWNER,
    { id: 'bp-g-o2', createdBy: 'bp-nofin', at: '2024-03-06' },
    2_200
  );
  await seedExpense(EDGES, OWNER, {
    id: 'bp-g-x1',
    createdBy: OWNER,
    at: '2024-03-05',
    category: 'financial',
    sourceType: 'insurance_term',
  });
  await seedExpense(EDGES, OWNER, {
    id: 'bp-g-x2',
    createdBy: 'bp-co',
    at: '2024-03-07',
    formerMember: true,
  });
  await seedExpense(EDGES, OWNER, {
    id: 'bp-g-x3',
    createdBy: 'bp-nofin',
    at: '2024-03-09',
    category: 'fuel',
  });
  await seedExpense(EDGES, OWNER, {
    id: 'bp-g-x4',
    createdBy: 'bp-co',
    at: '2024-03-11',
    driverId: driverOf(EDGES, 'co'),
  });
  await seedExpense(EDGES, OWNER, { id: 'bp-g-x5', createdBy: null, at: '2024-03-13' });
}

async function seedForeignCar() {
  const db = appContext().asyncDb;
  await db
    .insert(users)
    .values({ id: STRANGER, email: `${STRANGER}@test.invalid`, displayName: 'Stan' });
  await seedCar(FOREIGN, STRANGER);
  await seedDrivers(FOREIGN, [['owner', STRANGER, 'Stan', null]]);
  await seedTrip(FOREIGN, STRANGER, { id: 'bp-s-t1', createdBy: STRANGER, at: '2024-03-01' }, 500);
}

async function seed() {
  await seedCar(EMPTY, OWNER);
  await seedCar(FOUR, OWNER, { running: { kind: 'distance' }, ownership: { kind: 'payer' } });
  await seedCar(EDGES, OWNER);
  await seedForeignCar();
  const mine = [EMPTY, FOUR, EDGES];
  await appContext()
    .asyncDb.insert(users)
    .values({ id: 'bp-gone', email: 'bp-gone@test.invalid', displayName: 'Gale' });
  callers = [
    { name: 'owner', cookie: ctx.cookie },
    await member('bp-co', 'Cora', mine),
    await member('bp-nofin', 'Nora', mine),
    await member('bp-editor', 'Edie', []),
  ];
  await shareCar(
    ctx,
    EDGES,
    { id: 'bp-editor', email: 'bp-editor@test.invalid' } as Parameters<typeof shareCar>[2],
    'editor'
  );
  for (const car of mine) {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, 'bp-nofin', 'vehicle', ?, 'vehicle.insurance.read', 'deny')",
      [`po-bp-nofin-${car}`, car]
    );
  }
  await seedEmptyCar();
  await seedFourEntries();
  await seedEdges();
}

const range = (driverId: string, from: string, to: string) => ({
  mode: 'range',
  driverId,
  from,
  to,
});
const WHOLE_YEAR = ['2024-01-01T00:00:00.000Z', '2024-12-31T23:59:59.000Z'] as const;

function bodiesFor(car: string): object[] {
  return [
    { mode: 'logged' },
    range(driverOf(car, 'co'), ...WHOLE_YEAR),
    range(driverOf(car, 'guest'), '2024-03-05T12:00:00.000Z', '2024-03-08T12:00:00.000Z'),
    range(driverOf(car, 'owner'), '2024-03-05T12:00:00.001Z', '2024-03-05T12:00:00.001Z'),
    range(driverOf(car, 'retired'), ...WHOLE_YEAR),
    range(driverOf(car, 'nobody'), ...WHOLE_YEAR),
    range(driverOf(FOREIGN, 'owner'), ...WHOLE_YEAR),
  ];
}

const headers = (cookie: string) => ({
  Cookie: cookie,
  'Sec-Fetch-Site': 'same-origin',
  'Content-Type': 'application/json',
});

const previewPath = (car: string) => `/api/v1/vehicles/${car}/drivers/backfill/preview`;

async function send(app: Hono, car: string, cookie: string, body: object): Promise<Response> {
  return app.request(previewPath(car), {
    method: 'POST',
    headers: headers(cookie),
    body: JSON.stringify(body),
  });
}

async function answer(app: Hono, car: string, cookie: string, body: object) {
  const res = await send(app, car, cookie, body);
  return { status: res.status, text: await res.text() };
}

async function expectParity(car: string, caller: Caller, body: object) {
  const expected = await answer(referenceApp, car, caller.cookie, body);
  const actual = await answer(ctx.app, car, caller.cookie, body);
  expect({ car, caller: caller.name, request: body, ...actual }).toEqual({
    car,
    caller: caller.name,
    request: body,
    ...expected,
  });
  return { status: actual.status, body: JSON.parse(actual.text) as unknown };
}

beforeEach(async () => {
  ctx = await createTestApp({ id: OWNER, email: `${OWNER}@test.invalid`, displayName: 'Olive' });
  setSystemTime(NOW);
  await seed();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

describe(`the backfill preview answers exactly as dev ${DEV_BACKFILL_PREVIEW_SHA.slice(0, 7)} did`, () => {
  test('a car with no unattributed entries previews nothing, as on dev', async () => {
    for (const caller of callers.slice(0, 3)) {
      const { status, body } = await expectParity(EMPTY, caller, { mode: 'logged' });
      expect(status).toBe(200);
      expect(body).toEqual({
        success: true,
        data: { total: 0, trips: 0, readings: 0, expenses: 0, byDriver: [] },
      });
    }
  });

  test('four entries logged by two drivers under one split rule preview as on dev', async () => {
    const { status, body } = await expectParity(FOUR, callers[0] as Caller, { mode: 'logged' });
    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: {
        total: 4,
        trips: 1,
        readings: 1,
        expenses: 2,
        byDriver: [
          { driverId: driverOf(FOUR, 'owner'), name: 'Olive', count: 2 },
          { driverId: driverOf(FOUR, 'co'), name: 'Cora', count: 2 },
        ],
      },
    });
  });

  test('drivers list in the order dev first credits them: trips, then readings, then expenses', async () => {
    const [owner, , nofin] = callers as [Caller, Caller, Caller];
    const credited = (n: [number, number, number], expenseCount: number) => ({
      success: true,
      data: {
        total: n[0] + n[1] + n[2],
        trips: 2,
        readings: 2,
        expenses: expenseCount,
        byDriver: [
          { driverId: driverOf(EDGES, 'nofin'), name: 'Nora', count: n[0] },
          { driverId: driverOf(EDGES, 'gone'), name: 'Gale', count: n[1] },
          { driverId: driverOf(EDGES, 'owner'), name: 'Olive', count: n[2] },
        ],
      },
    });
    expect((await expectParity(EDGES, owner, { mode: 'logged' })).body).toEqual(
      credited([4, 1, 2], 3)
    );
    expect((await expectParity(EDGES, nofin, { mode: 'logged' })).body).toEqual(
      credited([4, 1, 1], 2)
    );
  });

  test('every car, caller and request answers as dev, refusals included', async () => {
    let previewed = 0;
    for (const car of CARS) {
      for (const caller of callers) {
        for (const body of bodiesFor(car)) {
          const { status } = await expectParity(car, caller, body);
          if (status === 200) previewed++;
        }
      }
    }
    expect(previewed).toBeGreaterThan(20);
  });

  test("a car the caller doesn't own is refused as on dev", async () => {
    for (const body of bodiesFor(FOREIGN)) {
      const { status } = await expectParity(FOREIGN, callers[0] as Caller, body);
      expect(status).toBe(404);
    }
  });

  test('a car with sharing turned off is a 404 as on dev', async () => {
    await ctx.sql.run('UPDATE vehicles SET car_share_enabled = FALSE WHERE id = ?', [FOUR]);
    for (const caller of callers) {
      for (const body of bodiesFor(FOUR)) {
        const { status } = await expectParity(FOUR, caller, body);
        expect([403, 404]).toContain(status);
      }
    }
  });

  test('a preview takes three round trips or fewer, and fewer than dev', async () => {
    for (const body of bodiesFor(FOUR).slice(0, 2)) {
      const owner = callers[0] as Caller;
      const mine = await traceRequest(() => send(ctx.app, FOUR, owner.cookie, body));
      const dev = await traceRequest(() => send(referenceApp, FOUR, owner.cookie, body));
      expect(mine.status).toBe(200);
      expect(mine.roundTrips).toBeLessThanOrEqual(3);
      expect(mine.roundTrips).toBeLessThan(dev.roundTrips);
    }
  });
});

describe('a preview the route will refuse reads no entries', () => {
  const load = (rangeDriverId: string | null) =>
    loadBackfillPreview(appContext().asyncDb, EDGES, false, rangeDriverId);

  test('an active range driver and logged mode load the unattributed entries', async () => {
    expect((await load(null)).candidates).toHaveLength(9);
    expect((await load(driverOf(EDGES, 'co'))).candidates).toHaveLength(9);
  });

  test('an archived, missing or foreign range driver loads none', async () => {
    for (const who of [
      driverOf(EDGES, 'retired'),
      driverOf(EDGES, 'nobody'),
      driverOf(FOREIGN, 'owner'),
    ]) {
      const preview = await load(who);
      expect(preview.candidates).toEqual([]);
      expect(preview.carShareEnabled).toBe(true);
    }
  });

  test('a car with sharing turned off loads none', async () => {
    await ctx.sql.run('UPDATE vehicles SET car_share_enabled = FALSE WHERE id = ?', [EDGES]);
    for (const who of [null, driverOf(EDGES, 'co')]) {
      const preview = await load(who);
      expect(preview.candidates).toEqual([]);
      expect(preview.carShareEnabled).toBe(false);
    }
  });
});

describe('a preview changes no sync state', () => {
  const EARLIER = new Date('2024-01-02T03:04:05.000Z');

  async function lastDataChange(): Promise<Date | null> {
    const [row] = await appContext()
      .asyncDb.select({ at: syncState.lastDataChangeDate })
      .from(syncState)
      .where(eq(syncState.userId, OWNER));
    return row?.at ?? null;
  }

  async function previewSettled(app: Hono, body: object) {
    const owner = callers[0] as Caller;
    return (await traceRequest(() => send(app, FOUR, owner.cookie, body), false)).status;
  }

  beforeEach(async () => {
    await appContext()
      .asyncDb.insert(syncState)
      .values({ userId: OWNER, lastDataChangeDate: EARLIER })
      .onConflictDoUpdate({ target: syncState.userId, set: { lastDataChangeDate: EARLIER } });
  });

  test('a successful preview leaves last_data_change_date unchanged', async () => {
    for (const body of bodiesFor(FOUR).slice(0, 2)) {
      expect(await previewSettled(ctx.app, body)).toBe(200);
      expect(await lastDataChange()).toEqual(EARLIER);
    }
  });

  test('dev bumped last_data_change_date on a successful preview', async () => {
    expect(await previewSettled(referenceApp, { mode: 'logged' })).toBe(200);
    expect(await lastDataChange()).toEqual(NOW);
  });
});
