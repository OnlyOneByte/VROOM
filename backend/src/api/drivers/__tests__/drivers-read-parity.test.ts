import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { expenses, odometerEntries, trips, vehicleDrivers, vehicles } from '../../../db/schema';
import * as grants from '../../../permissions/grants';
import {
  createTestApp,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import type { Invitee } from '../../../test-helpers/invitee';
import {
  type Members,
  overrideOn,
  seedCar,
  seedMembers,
  shareCar,
} from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import {
  type PeriodQuery,
  REFERENCE_COMMIT,
  type ReferenceAnswer,
  referenceBalances,
  referenceRules,
  referenceStats,
} from './reference/routes-dev';

process.env.TZ = 'UTC';

const CAR = 'rp-car';
const SUMS_CAR = 'rp-sums';
const RULES_CAR = 'rp-rules';
const SUMS_REVERSED = 'rp-sums-reversed';
const TIES_CAR = 'rp-ties';
const NOW = new Date('2024-03-20T12:00:00.000Z');
const MARCH = { from: '2024-03-01T00:00:00.000Z', to: '2024-03-31T23:59:59.000Z' };

let ctx: TestApp;
let m: Members;
let noCosts: Invitee;

const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);
const created = (n: number) => new Date(Date.UTC(2024, 0, 1, 0, 0, n));
const db = () => appContext().asyncDb;

interface Persona {
  name: string;
  userId: () => string;
  request: () => RequestFn;
}

const PERSONAS: Persona[] = [
  { name: 'owner', userId: () => ctx.user.id, request: () => ctx.authed },
  { name: 'co-owner', userId: () => m.coOwner.id, request: () => m.coOwner.request },
  { name: 'editor', userId: () => m.editor.id, request: () => m.editor.request },
  { name: 'viewer', userId: () => m.viewer.id, request: () => m.viewer.request },
  { name: 'member without costs', userId: () => noCosts.id, request: () => noCosts.request },
];

const QUERIES: { name: string; query: PeriodQuery }[] = [
  { name: 'default period', query: {} },
  { name: 'March', query: MARCH },
  { name: 'March without estimates', query: { ...MARCH, estimates: 'false' } },
];

function queryString(query: PeriodQuery): string {
  const params = new URLSearchParams(query as Record<string, string>).toString();
  return params ? `?${params}` : '';
}

async function viaHttp(request: RequestFn, path: string): Promise<ReferenceAnswer> {
  const res = await request('GET', path);
  const body = (await res.json()) as { data?: unknown; error?: { message: string } };
  if (res.status === 200) return { status: 200, data: body.data };
  return { status: res.status, message: body.error?.message ?? '' };
}

const plain = (answer: ReferenceAnswer) => JSON.parse(JSON.stringify(answer)) as ReferenceAnswer;

async function seedDrivers(vehicleId: string, rows: [string, string | null, string][]) {
  await db()
    .insert(vehicleDrivers)
    .values(
      rows.map(([id, userId, name], i) => ({
        id,
        vehicleId,
        userId,
        name,
        color: `chart-${(i % 8) + 1}`,
        createdBy: ctx.user.id,
        createdAt: created(i + 1),
      }))
    );
  await db().update(vehicles).set({ carShareEnabled: true }).where(eq(vehicles.id, vehicleId));
}

type ExpenseSeed = [
  string,
  string,
  string,
  number,
  string | null,
  Partial<typeof expenses.$inferInsert>?,
];

async function seedExpenses(vehicleId: string, rows: ExpenseSeed[], firstCreated = 100) {
  await db()
    .insert(expenses)
    .values(
      rows.map(([id, date, category, cents, payer, extra], i) => ({
        id,
        vehicleId,
        userId: ctx.user.id,
        category,
        date: day(date),
        expenseAmount: cents,
        paidByDriverId: payer,
        createdAt: created(firstCreated + i),
        ...extra,
      }))
    );
}

async function seedParityCar(): Promise<void> {
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'rp');
  noCosts = m.stranger;
  await shareCar(ctx, CAR, noCosts, 'editor');
  await overrideOn(ctx, CAR, noCosts, 'vehicle.expense.read', 'deny');
  await seedDrivers(CAR, [
    ['rp-d1-owner', ctx.user.id, 'Owner'],
    ['rp-d2-co', m.coOwner.id, 'Co'],
    ['rp-d3-editor', m.editor.id, 'Editor'],
    ['rp-d4-viewer', m.viewer.id, 'Viewer'],
    ['rp-d5-nocost', noCosts.id, 'No costs'],
    ['rp-d6-guest', null, 'Guest'],
    ['rp-d7-gone', null, 'Gone'],
  ]);
  await db()
    .update(vehicleDrivers)
    .set({ archivedAt: day('2024-03-01') })
    .where(eq(vehicleDrivers.id, 'rp-d7-gone'));
  await db()
    .update(vehicles)
    .set({
      carShareRules: {
        running: { kind: 'distance' },
        ownership: { kind: 'fixed', shares: { 'rp-d1-owner': 60, 'rp-d2-co': 40 } },
      },
    })
    .where(eq(vehicles.id, CAR));
  await db()
    .insert(odometerEntries)
    .values(
      (
        [
          ['rp-o1', '2024-02-25', 900, null],
          ['rp-o2', '2024-03-01', 1000, 'rp-d1-owner'],
          ['rp-o3', '2024-03-03', 1300, 'rp-d3-editor'],
          ['rp-o4', '2024-03-12', 1800, 'rp-d6-guest'],
          ['rp-o5', '2024-03-25', 2100, 'rp-d4-viewer'],
        ] as const
      ).map(([id, date, odometer, driverId], i) => ({
        id,
        vehicleId: CAR,
        userId: ctx.user.id,
        odometer,
        recordedAt: day(date),
        driverId,
        createdAt: created(50 + i),
      }))
    );
  await db()
    .insert(trips)
    .values(
      (
        [
          ['rp-t1', '2024-03-02', 1000, 1100, 'rp-d3-editor'],
          ['rp-t2', '2024-03-05', 1300, 1350, 'rp-d6-guest'],
          ['rp-t3', '2024-03-11', 1500, 1600, 'rp-d4-viewer'],
          ['rp-t4', '2024-03-13', 1800, 1850, null],
        ] as const
      ).map(([id, date, startOdometer, endOdometer, driverId], i) => ({
        id,
        vehicleId: CAR,
        userId: ctx.user.id,
        startOdometer,
        endOdometer,
        purpose: 'personal' as const,
        tripDate: day(date),
        driverId,
        createdAt: created(70 + i),
      }))
    );
  await seedExpenses(CAR, [
    ['rp-e01', '2024-02-20', 'misc', 1500, 'rp-d1-owner', { mileage: 950 }],
    [
      'rp-e02',
      '2024-03-04',
      'fuel',
      40_123,
      'rp-d3-editor',
      { volume: 30.5, fuelType: 'Regular', mileage: 1350 },
    ],
    [
      'rp-e03',
      '2024-03-06',
      'fuel',
      20_000,
      'rp-d3-editor',
      { volume: 12.25, fuelType: 'Regular', mileage: 1400 },
    ],
    ['rp-e04', '2024-03-07', 'fuel', 5_000, 'rp-d4-viewer', { volume: 22.5, fuelType: 'Electric' }],
    ['rp-e05', '2024-03-08', 'fuel', 15_000, 'rp-d1-owner', { volume: 10.75, fuelType: 'Regular' }],
    ['rp-e06', '2024-03-09', 'maintenance', 60_000, null],
    ['rp-e07', '2024-03-10', 'misc', 3_333, 'rp-d6-guest'],
    ['rp-e08', '2024-03-10', 'financial', 100_000, 'rp-d1-owner'],
    ['rp-e09', '2024-03-11', 'financial', 45_000, 'rp-d2-co', { sourceType: 'financing' }],
    ['rp-e10', '2024-03-14', 'fuel', 7_000, 'rp-d7-gone', { volume: 5, fuelType: 'Regular' }],
    ['rp-e11', '2024-03-15', 'regulatory', 25_000, 'rp-d2-co'],
    ['rp-e12', '2024-03-16', 'insurance', 90_000, 'rp-d1-owner'],
    ['rp-e13', '2024-03-17', 'maintenance', 12_500, 'rp-d5-nocost', { sourceType: 'reminder' }],
    [
      'rp-e14',
      '2024-04-02',
      'fuel',
      9_999,
      'rp-d3-editor',
      { volume: 8, fuelType: 'Regular', mileage: 2300 },
    ],
  ]);
}

const SUM_VOLUMES = [30.006, 20.014, 12.345];

async function seedSumsCar(vehicleId: string, order: readonly number[]): Promise<void> {
  await seedCar(ctx, vehicleId);
  await seedDrivers(vehicleId, [[`${vehicleId}-owner`, ctx.user.id, 'Owner']]);
  await seedExpenses(
    vehicleId,
    order.map((i) => [
      `${vehicleId}-e${i}`,
      '2024-03-05',
      'fuel',
      [3_333, 3_334, 3_333][i] ?? 0,
      `${vehicleId}-owner`,
      { volume: SUM_VOLUMES[i], fuelType: 'Regular' },
    ]),
    200
  );
}

beforeAll(async () => {
  ctx = await createTestApp();
  const currency = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'BHD' });
  expect(currency.status).toBe(200);
  await seedParityCar();
  await seedSumsCar(SUMS_CAR, [0, 1, 2]);
  await seedSumsCar(SUMS_REVERSED, [2, 1, 0]);
  await seedCar(ctx, RULES_CAR);
  await seedDrivers(RULES_CAR, [
    ['rp-rules-owner', ctx.user.id, 'Owner'],
    ['rp-rules-guest', null, 'Guest'],
  ]);
  await seedExpenses(RULES_CAR, [
    ['rp-rules-e1', '2024-03-05', 'maintenance', 9_001, 'rp-rules-guest'],
    ['rp-rules-e2', '2024-03-06', 'regulatory', 4_000, null],
  ]);
  setSystemTime(NOW);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  setSystemTime();
  await ctx.close();
});

async function slowPath<T>(run: () => Promise<T>): Promise<T> {
  const spy = spyOn(grants, 'carAtCheck').mockReturnValue(undefined);
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

const base = (vehicleId: string) => `/api/v1/vehicles/${vehicleId}/drivers`;

async function expectSameAsDev(persona: Persona, vehicleId = CAR): Promise<void> {
  const request = persona.request();
  const userId = persona.userId();
  for (const { name, query } of QUERIES) {
    const qs = queryString(query);
    expect(await viaHttp(request, `${base(vehicleId)}/stats${qs}`), `stats, ${name}`).toEqual(
      plain(await referenceStats(vehicleId, userId, query))
    );
    expect(await viaHttp(request, `${base(vehicleId)}/balances${qs}`), `balances, ${name}`).toEqual(
      plain(await referenceBalances(vehicleId, userId, query))
    );
  }
  expect(await viaHttp(request, `${base(vehicleId)}/rules`), 'rules').toEqual(
    plain(await referenceRules(vehicleId, userId))
  );
}

describe(`drivers reads answer exactly what ${REFERENCE_COMMIT.slice(0, 7)} answered`, () => {
  for (const persona of PERSONAS) {
    test(`as the ${persona.name}`, async () => {
      await expectSameAsDev(persona);
    });
    test(`as the ${persona.name}, without the permission snapshot`, async () => {
      await slowPath(() => expectSameAsDev(persona));
    });
  }

  test('the parity seed reaches every branch the reads take', async () => {
    const owner = await referenceBalances(CAR, ctx.user.id, MARCH);
    const editor = await referenceBalances(CAR, m.editor.id, MARCH);
    const noCostStats = await referenceStats(CAR, noCosts.id, MARCH);
    expect(owner).toMatchObject({ status: 200, data: { scope: 'everyone', unpaid: 60 } });
    expect(editor).toMatchObject({ status: 200, data: { scope: 'own', total: null } });
    expect(await referenceBalances(CAR, noCosts.id, MARCH)).toMatchObject({ status: 403 });
    expect(noCostStats).toMatchObject({ status: 200, data: { runningCosts: null } });
  });

  test('rules the stored value does not parse as fall back to the defaults, as before', async () => {
    await db()
      .update(vehicles)
      .set({ carShareRules: { running: { kind: 'bogus' } } })
      .where(eq(vehicles.id, RULES_CAR));
    const owner = PERSONAS[0] as Persona;
    await expectSameAsDev(owner, RULES_CAR);
    expect(await viaHttp(ctx.authed, `${base(RULES_CAR)}/rules`)).toEqual({
      status: 200,
      data: { running: { kind: 'distance' }, ownership: { kind: 'payer' } },
    });
  });

  test('a car without car sharing is not found, as before', async () => {
    await db()
      .update(vehicles)
      .set({ carShareEnabled: false })
      .where(eq(vehicles.id, SUMS_REVERSED));
    const owner = PERSONAS[0] as Persona;
    await expectSameAsDev(owner, SUMS_REVERSED);
    await slowPath(() => expectSameAsDev(owner, SUMS_REVERSED));
    expect(await viaHttp(ctx.authed, `${base(SUMS_REVERSED)}/rules`)).toEqual({
      status: 404,
      message: 'Car sharing not found',
    });
    await db()
      .update(vehicles)
      .set({ carShareEnabled: true })
      .where(eq(vehicles.id, SUMS_REVERSED));
  });
});

interface StatsBody {
  runningCosts: number | null;
  drivers: { driverId: string; fuelBought: number; runningCostsPaid: number }[];
}

describe('sums are exact', () => {
  test('fuel bought is the decimal sum rounded once, whatever order the rows come in', async () => {
    for (const vehicleId of [SUMS_CAR, SUMS_REVERSED]) {
      const res = await ctx.authed('GET', `${base(vehicleId)}/stats${queryString(MARCH)}`);
      const { data } = (await res.json()) as { data: StatsBody };
      expect(
        data.drivers.map((d) => d.fuelBought),
        vehicleId
      ).toEqual([62.37]);
      expect(data.runningCosts, vehicleId).toBe(10);
      expect(data.drivers[0]?.runningCostsPaid, vehicleId).toBe(10);
    }
  });

  test('money is scaled by the car owner’s currency on every route', async () => {
    const stats = await viaHttp(ctx.authed, `${base(CAR)}/stats${queryString(MARCH)}`);
    const balances = await viaHttp(ctx.authed, `${base(CAR)}/balances${queryString(MARCH)}`);
    expect(stats).toMatchObject({ data: { runningCosts: 162.956 } });
    expect(balances).toMatchObject({ data: { total: 332.956, unpaid: 60 } });
  });
});

describe('ties break by creation time, then id', () => {
  beforeAll(async () => {
    await seedCar(ctx, TIES_CAR);
    const tie = created(900);
    await db()
      .insert(vehicleDrivers)
      .values(
        ['tie-b', 'tie-a', 'tie-c'].map((id) => ({
          id,
          vehicleId: TIES_CAR,
          name: id,
          createdBy: ctx.user.id,
          createdAt: tie,
        }))
      );
    await db().update(vehicles).set({ carShareEnabled: true }).where(eq(vehicles.id, TIES_CAR));
    await db()
      .insert(odometerEntries)
      .values(
        (
          [
            ['tie-o1', '2024-03-01', 1000, null],
            ['tie-o3', '2024-03-04', 1200, 'tie-c'],
            ['tie-o2', '2024-03-04', 1200, 'tie-b'],
          ] as const
        ).map(([id, date, odometer, driverId]) => ({
          id,
          vehicleId: TIES_CAR,
          userId: ctx.user.id,
          odometer,
          recordedAt: day(date),
          driverId,
          createdAt: tie,
        }))
      );
  });

  test('drivers with the same creation time list by id, and the first tied reading takes the gap', async () => {
    const res = await ctx.authed('GET', `${base(TIES_CAR)}/stats${queryString(MARCH)}`);
    const { data } = (await res.json()) as {
      data: { drivers: { driverId: string; distance: { estimated: number } }[] };
    };
    expect(data.drivers.map((d) => [d.driverId, d.distance.estimated])).toEqual([
      ['tie-a', 0],
      ['tie-b', 200],
      ['tie-c', 0],
    ]);
  });
});

describe('round trips', () => {
  const EXPECTED = { rules: 1, stats: 2, balances: 2 } as const;
  for (const who of ['owner', 'editor'] as const) {
    for (const [route, count] of Object.entries(EXPECTED)) {
      test(`${route} as the ${who} takes ${count}`, async () => {
        const request = who === 'owner' ? ctx.authed : m.editor.request;
        const trace = await traceRequest(() => request('GET', `${base(CAR)}/${route}`));
        expect(trace.status).toBe(200);
        expect(trace.roundTrips).toBe(count);
      });
    }
  }
});
