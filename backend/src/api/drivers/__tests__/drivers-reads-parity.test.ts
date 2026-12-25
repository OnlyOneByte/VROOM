import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import {
  expenses,
  odometerEntries,
  trips,
  userPreferences,
  users,
  vehicleDrivers,
  vehicles,
} from '../../../db/schema';
import { errorHandler, optionalAuth } from '../../../middleware';
import * as auth from '../../../middleware/auth';
import * as grants from '../../../permissions/grants';
import { assignServerRole } from '../../../permissions/grants';
import { routeGuard } from '../../../permissions/route-guard';
import {
  createTestApp,
  type DataEnvelope,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { overrideOn, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { pinProcessTimeZone } from '../../../utils/__tests__/pin-process-time-zone';
import * as vehicleAccessModule from '../../../utils/vehicle-access';
import { PreferencesRepository } from '../../settings/repository';
import { VehicleRepository } from '../../vehicles/repository';
import * as driversRepository from '../repository';
import * as statsModule from '../stats';
import * as devDriversRepository from './reference/dev-drivers-repository';
import { DEV_REFERENCE_SHA, devDriverRoutes } from './reference/dev-routes';
import { appliedTieOrder } from './reference/dev-split';

pinProcessTimeZone('America/New_York');

const NOW = new Date('2024-03-20T15:30:00.000Z');
const CAR = 'rp-car';
const BASE = `/api/v1/vehicles/${CAR}/drivers`;
const PERIOD = 'from=2024-02-25T00:00:00.000Z&to=2024-03-15T23:59:59.000Z';

const referenceApp = new Hono();
referenceApp.onError(errorHandler);
referenceApp.use('/api/*', optionalAuth);
referenceApp.use('/api/*', routeGuard);
referenceApp.route('/api/v1/vehicles/:vehicleId/drivers', devDriverRoutes);

interface Caller {
  name: string;
  cookie: string;
}

let ctx: TestApp;
let callers: Caller[];

const D = {
  owner: 'rp-d-owner',
  coOwner: 'rp-d-co',
  editor: 'rp-d-editor',
  viewer: 'rp-d-viewer',
  noFinancials: 'rp-d-nofin',
  guest: 'rp-d-guest',
  retired: 'rp-d-retired',
} as const;

const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

async function member(id: string, name: string, level: 'viewer' | 'editor'): Promise<Caller> {
  const db = appContext().asyncDb;
  const email = `${id}@test.invalid`;
  await db.insert(users).values({ id, email, displayName: name });
  await assignServerRole(db, id, 'member');
  await shareCar(ctx, CAR, { id, email } as Parameters<typeof shareCar>[2], level);
  return { name: id, cookie: (await requestAs(ctx, id)).cookie };
}

async function seed() {
  const db = appContext().asyncDb;
  await db.insert(vehicles).values({
    id: CAR,
    userId: ctx.user.id,
    make: 'Toyota',
    model: 'Prius',
    year: 2022,
    carShareEnabled: true,
  });
  callers = [
    { name: 'owner', cookie: ctx.cookie },
    await member('rp-co', 'Cora', 'viewer'),
    await member('rp-editor', 'Edie', 'editor'),
    await member('rp-viewer', 'Vic', 'viewer'),
    await member('rp-nofin', 'Nora', 'editor'),
  ];
  await overrideOn(
    ctx,
    CAR,
    { id: 'rp-nofin' } as Parameters<typeof overrideOn>[2],
    'vehicle.insurance.read',
    'deny'
  );
  await overrideOn(
    ctx,
    CAR,
    { id: 'rp-viewer' } as Parameters<typeof overrideOn>[2],
    'vehicle.driver_stats.read',
    'allow'
  );
  const drivers: [string, string | null, string, string | null, string | null][] = [
    [D.owner, ctx.user.id, 'Owner', 'chart-1', null],
    [D.coOwner, 'rp-co', 'Cora', 'chart-2', null],
    [D.editor, 'rp-editor', 'Edie', 'chart-3', null],
    [D.viewer, 'rp-viewer', 'Vic', 'chart-4', null],
    [D.noFinancials, 'rp-nofin', 'Nora', null, null],
    [D.guest, null, 'Gus', 'chart-6', null],
    [D.retired, null, 'Retired', 'chart-7', '2024-03-12'],
  ];
  for (const [i, [id, userId, name, color, archived]] of drivers.entries()) {
    await db.insert(vehicleDrivers).values({
      id,
      vehicleId: CAR,
      userId,
      name,
      color,
      archivedAt: archived ? day(archived) : null,
      createdAt: new Date(Date.UTC(2024, 0, 1, 0, i)),
    });
  }
  for (const [id, odometer, at, driverId] of [
    ['rp-o1', 10_000, '2024-02-20', D.owner],
    ['rp-o2', 10_180, '2024-02-27', D.editor],
    ['rp-o3', 10_420, '2024-03-06', null],
    ['rp-o4', 10_700, '2024-03-14', D.guest],
  ] as const) {
    await db.insert(odometerEntries).values({
      id,
      vehicleId: CAR,
      userId: ctx.user.id,
      odometer,
      recordedAt: day(at),
      driverId,
    });
  }
  for (const [id, start, end, at, driverId] of [
    ['rp-t1', 10_180, 10_260, '2024-02-28', D.editor],
    ['rp-t2', 10_260, 10_300, '2024-03-01', D.coOwner],
    ['rp-t3', 10_420, 10_515, '2024-03-08', D.viewer],
    ['rp-t4', 10_515, 10_600, '2024-03-10', D.retired],
    ['rp-t5', 10_600, 10_640, '2024-03-11', null],
  ] as const) {
    await db.insert(trips).values({
      id,
      vehicleId: CAR,
      userId: ctx.user.id,
      startOdometer: start,
      endOdometer: end,
      purpose: 'personal',
      tripDate: day(at),
      driverId,
    });
  }
  const costs: [
    string,
    string,
    string,
    number,
    string | null,
    { volume?: number; fuelType?: string; mileage?: number; sourceType?: string },
  ][] = [
    ['rp-e01', 'financial', '2024-02-26', 31_250, D.owner, { sourceType: 'financing' }],
    ['rp-e02', 'financial', '2024-03-03', 12_000, D.editor, { sourceType: 'insurance_term' }],
    ['rp-e03', 'financial', '2024-03-09', 4_999, null, { sourceType: 'insurance_term' }],
    ['rp-e04', 'fuel', '2024-02-27', 5_412, D.editor, { volume: 38.25, mileage: 10_181 }],
    ['rp-e05', 'fuel', '2024-03-02', 4_890, D.coOwner, { volume: 33.1, mileage: 10_301 }],
    ['rp-e06', 'fuel', '2024-03-05', 1_733, D.viewer, { volume: 22.4, fuelType: 'electric' }],
    ['rp-e07', 'fuel', '2024-03-07', 6_001, D.viewer, { volume: 41.07, mileage: 10_430 }],
    ['rp-e08', 'fuel', '2024-03-11', 2_950, D.retired, { volume: 20.2, mileage: 10_601 }],
    ['rp-e09', 'fuel', '2024-03-13', 3_333, null, { volume: 25.5 }],
    ['rp-e10', 'maintenance', '2024-03-04', 18_999, D.owner, {}],
    ['rp-e11', 'maintenance', '2024-03-12', 7_501, D.noFinancials, {}],
    ['rp-e12', 'misc', '2024-03-06', 1_234, D.guest, {}],
    ['rp-e13', 'misc', '2024-03-10', 999, null, {}],
    ['rp-e14', 'regulatory', '2024-03-01', 8_800, D.coOwner, {}],
    ['rp-e15', 'regulatory', '2024-03-14', 2_500, D.noFinancials, {}],
    ['rp-e16', 'fuel', '2024-01-10', 9_999, D.owner, { volume: 50, mileage: 9_800 }],
  ];
  for (const [i, [id, category, at, cents, payer, extra]] of costs.entries()) {
    await db.insert(expenses).values({
      id,
      vehicleId: CAR,
      userId: ctx.user.id,
      category,
      date: day(at),
      expenseAmount: cents,
      paidByDriverId: payer,
      createdAt: new Date(Date.UTC(2024, 3, 1, 0, i)),
      ...extra,
    });
  }
}

const RULES = [
  null,
  { running: { kind: 'distance' }, ownership: { kind: 'payer' } },
  { running: { kind: 'equal' }, ownership: { kind: 'payer' } },
  { running: { kind: 'payer' }, ownership: { kind: 'payer' } },
  {
    running: { kind: 'fixed', shares: { [D.owner]: 40, [D.editor]: 35, [D.guest]: 25 } },
    ownership: { kind: 'fixed', shares: { [D.owner]: 70, [D.coOwner]: 30 } },
  },
] as const;

const PATHS = [
  `${BASE}/stats?${PERIOD}`,
  `${BASE}/stats?${PERIOD}&estimates=false`,
  `${BASE}/stats`,
  `${BASE}/rules`,
  `${BASE}/balances?${PERIOD}`,
  `${BASE}/balances?${PERIOD}&estimates=false`,
  `${BASE}/balances`,
];

const headers = (cookie: string) => ({ Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' });

async function answer(app: Hono, path: string, cookie: string) {
  const res = await app.request(path, { headers: headers(cookie) });
  return { status: res.status, body: await res.text() };
}

type Answer = { status: number; body: string };
type BalanceDrivers = DataEnvelope<{ drivers: { driverId: string; paid: number }[] }>;

const RULED_TIE_ORDER = [
  sql`${expenses.date}`,
  sql`${expenses.createdAt} asc nulls first`,
  sql`${expenses.id}`,
];

function balancesDriversInIdOrder(path: string, answered: Answer): Answer {
  if (!path.includes('/balances') || answered.status !== 200) return answered;
  const parsed = JSON.parse(answered.body) as BalanceDrivers;
  const drivers = [...parsed.data.drivers].sort((a, b) =>
    a.driverId < b.driverId ? -1 : a.driverId > b.driverId ? 1 : 0
  );
  return { ...answered, body: JSON.stringify({ ...parsed, data: { ...parsed.data, drivers } }) };
}

async function setRules(rules: (typeof RULES)[number]) {
  await appContext()
    .asyncDb.update(vehicles)
    .set({ carShareRules: rules as Record<string, unknown> | null })
    .where(eq(vehicles.id, CAR));
}

beforeEach(async () => {
  ctx = await createTestApp({
    id: 'rp-owner',
    email: 'rp-owner@test.invalid',
    displayName: 'Olive',
  });
  setSystemTime(NOW);
  await seed();
  appliedTieOrder.splice(0, appliedTieOrder.length, ...RULED_TIE_ORDER);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  appliedTieOrder.length = 0;
  ctx.close();
});

describe(`drivers reads answer exactly as dev ${DEV_REFERENCE_SHA.slice(0, 7)} did`, () => {
  test("stats, rules and balances match the reference byte for byte for every caller and rule, with the reference's spending read ordered by (date, created_at, id)", async () => {
    let compared = 0;
    for (const rules of RULES) {
      await setRules(rules);
      for (const caller of callers) {
        for (const path of PATHS) {
          const expected = await answer(referenceApp, path, caller.cookie);
          const actual = await answer(ctx.app, path, caller.cookie);
          expect({ caller: caller.name, path, ...actual }).toEqual({
            caller: caller.name,
            path,
            ...expected,
          });
          if (actual.status === 200) compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(RULES.length * callers.length * 4);
  });

  test("under the payer rule, the seeded costs' payers come in (date, created_at, id) order from the aggregate and dev's separate reads alike", async () => {
    await setRules(RULES[3]);
    const payers = await payersInRuledOrder();
    expect(payers.length).toBeGreaterThan(5);
    for (const path of BALANCES) expect(await payersFromBothReads(path)).toEqual(payers);
  });

  test('a currency with another minor unit is scaled the same way', async () => {
    await appContext()
      .asyncDb.insert(userPreferences)
      .values({ userId: ctx.user.id, currencyUnit: 'BHD' })
      .onConflictDoUpdate({ target: userPreferences.userId, set: { currencyUnit: 'BHD' } });
    for (const caller of callers) {
      for (const path of PATHS) {
        expect(await answer(ctx.app, path, caller.cookie)).toEqual(
          await answer(referenceApp, path, caller.cookie)
        );
      }
    }
  });

  test('refusals match too: sharing off, no cost permission, a stranger, a backwards period', async () => {
    await overrideOn(
      ctx,
      CAR,
      { id: 'rp-editor' } as Parameters<typeof overrideOn>[2],
      'vehicle.expense.read',
      'deny'
    );
    await appContext()
      .asyncDb.insert(users)
      .values({ id: 'rp-stranger', email: 'rp-stranger@test.invalid', displayName: 'Stan' });
    await assignServerRole(appContext().asyncDb, 'rp-stranger', 'member');
    const stranger = await requestAs(ctx, 'rp-stranger');
    const editor = callers[2]?.cookie ?? '';
    const cases: [string, string][] = [
      [`${BASE}/balances?${PERIOD}`, editor],
      [`${BASE}/stats?from=2024-03-10T00:00:00.000Z&to=2024-03-01T00:00:00.000Z`, ctx.cookie],
      ...PATHS.map((p): [string, string] => [p, stranger.cookie]),
    ];
    for (const [path, cookie] of cases) {
      expect(await answer(ctx.app, path, cookie)).toEqual(await answer(referenceApp, path, cookie));
    }
    await appContext()
      .asyncDb.update(vehicles)
      .set({ carShareEnabled: false })
      .where(eq(vehicles.id, CAR));
    for (const caller of callers) {
      for (const path of PATHS) {
        const actual = await answer(ctx.app, path, caller.cookie);
        expect(actual.status).toBe(404);
        expect(actual).toEqual(await answer(referenceApp, path, caller.cookie));
      }
    }
  });

  async function compareAll(paths: readonly string[]) {
    let compared = 0;
    for (const caller of callers) {
      for (const path of paths) {
        const expected = await answer(referenceApp, path, caller.cookie);
        const actual = await answer(ctx.app, path, caller.cookie);
        expect({ caller: caller.name, path, ...actual }).toEqual({
          caller: caller.name,
          path,
          ...expected,
        });
        if (actual.status === 200) compared++;
      }
    }
    return compared;
  }

  async function fillUp(id: string, payer: string, volume: number, minute: number) {
    await appContext()
      .asyncDb.insert(expenses)
      .values({
        id,
        vehicleId: CAR,
        userId: ctx.user.id,
        category: 'fuel',
        date: day('2024-03-09'),
        expenseAmount: 1500,
        volume,
        paidByDriverId: payer,
        createdAt: new Date(Date.UTC(2024, 3, 2, 0, minute)),
      });
  }

  const PERMUTATIONS = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const ORDER_SENSITIVE: [string, number[]][] = [
    ['tenths', [0.1, 0.2, 0.3]],
    ['ordinary fill-ups', [15.005, 12.029, 10.001]],
  ];
  const roundedTotal = (volumes: number[]) =>
    Math.round(volumes.reduce((sum, volume) => sum + volume, 0) * 100) / 100;
  const roundedTotalsInAnyOrder = (volumes: number[]) => [
    ...new Set(PERMUTATIONS.map((order) => roundedTotal(order.map((i) => volumes[i] ?? 0)))),
  ];

  for (const [name, volumes] of ORDER_SENSITIVE) {
    test(`three same-day ${name} add up to dev's figures in every order they are saved in`, async () => {
      const saved = PERMUTATIONS.map((order) => order.map((i) => volumes[i] ?? 0));
      expect(new Set(saved.map((order) => order.reduce((a, b) => a + b, 0))).size).toBeGreaterThan(
        1
      );
      for (const order of saved) {
        await appContext().asyncDb.delete(expenses).where(eq(expenses.category, 'fuel'));
        for (const [i, volume] of order.entries()) {
          await fillUp(`rp-day-${i}`, D.editor, volume, i);
        }
        const path = `${BASE}/stats?${PERIOD}`;
        expect(await compareAll([path, `${BASE}/balances?${PERIOD}`])).toBeGreaterThan(0);
        const { body } = await answer(ctx.app, path, ctx.cookie);
        const { data } = JSON.parse(body) as DataEnvelope<{
          drivers: { driverId: string; fuelBought: number }[];
        }>;
        const bought = data.drivers.find((d) => d.driverId === D.editor)?.fuelBought ?? Number.NaN;
        expect(roundedTotalsInAnyOrder(volumes)).toContain(bought);
      }
    });
  }

  async function saveCosts(saved: [string, string, string, string | null, number, number][]) {
    const db = appContext().asyncDb;
    await db.delete(expenses).where(eq(expenses.vehicleId, CAR));
    for (const [id, category, at, payer, cents, minute] of saved) {
      await db.insert(expenses).values({
        id,
        vehicleId: CAR,
        userId: ctx.user.id,
        category,
        date: day(at),
        expenseAmount: cents,
        paidByDriverId: payer,
        createdAt: new Date(Date.UTC(2024, 3, 1, 0, minute)),
        ...(category === 'financial' && { sourceType: 'insurance_term' }),
      });
    }
    await ctx.sql.run('ANALYZE');
  }

  const saveOnDistinctDatesOutOfOrder = () =>
    saveCosts([
      ['rp-late', 'fuel', '2024-03-14', D.owner, 500, 0],
      ['rp-early', 'fuel', '2024-02-27', D.guest, 500, 1],
      ['rp-mid', 'maintenance', '2024-03-05', D.editor, 800, 0],
      ['rp-misc-z', 'misc', '2024-03-08', D.coOwner, 250, 1],
      ['rp-misc-a', 'misc', '2024-03-03', D.viewer, 250, 0],
      ['rp-own-b', 'regulatory', '2024-03-12', D.noFinancials, 700, 1],
      ['rp-own-a', 'financial', '2024-03-01', D.coOwner, 900, 0],
    ]);

  const BALANCES = [`${BASE}/balances?${PERIOD}`, `${BASE}/balances?${PERIOD}&estimates=false`];
  const PERIOD_MS = {
    from: Date.parse('2024-02-25T00:00:00.000Z'),
    to: Date.parse('2024-03-15T23:59:59.000Z'),
  };
  const OWNERSHIP = new Set(['financial', 'regulatory']);

  type SavedCost = {
    category: string;
    payer: string | null;
    at: number;
    created: number;
    id: string;
  };

  const inRuledOrder = (a: SavedCost, b: SavedCost) =>
    a.at - b.at ||
    (a.created === b.created ? 0 : a.created < b.created ? -1 : 1) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  async function payersInRuledOrder(): Promise<string[]> {
    const rows = await appContext()
      .asyncDb.select({
        category: expenses.category,
        payer: expenses.paidByDriverId,
        date: expenses.date,
        createdAt: expenses.createdAt,
        id: expenses.id,
      })
      .from(expenses)
      .where(eq(expenses.vehicleId, CAR));
    const saved = rows
      .map((r) => ({
        ...r,
        at: r.date.getTime(),
        created: r.createdAt?.getTime() ?? Number.NEGATIVE_INFINITY,
      }))
      .filter((r) => r.at >= PERIOD_MS.from && r.at <= PERIOD_MS.to)
      .sort(inRuledOrder);
    const running = saved.filter((r) => !OWNERSHIP.has(r.category));
    const ownership = saved.filter((r) => OWNERSHIP.has(r.category));
    return [...new Set([...running, ...ownership].flatMap((r) => (r.payer ? [r.payer] : [])))];
  }

  const payersOf = (answered: Answer) =>
    (JSON.parse(answered.body) as BalanceDrivers).data.drivers.map((d) => d.driverId);

  async function payersFromBothReads(path: string): Promise<string[]> {
    const usual = await callsWhile(() => answer(ctx.app, path, ctx.cookie));
    expect({ path, calls: usual.calls }).toEqual({ path, calls: { aggregate: 1, separate: 0 } });
    const stale = staleCurrency('JPY');
    try {
      const fallback = await callsWhile(() => answer(ctx.app, path, ctx.cookie));
      expect({ path, calls: fallback.calls }).toEqual({
        path,
        calls: ONE_AGGREGATE_THEN_DEV_READS,
      });
      expect({ path, ...fallback.result }).toEqual({ path, ...usual.result });
    } finally {
      stale.mockRestore();
    }
    expect(usual.result.status).toBe(200);
    return payersOf(usual.result);
  }

  async function compareWithUnorderedDev(paths: readonly string[]) {
    let compared = 0;
    for (const caller of callers) {
      for (const path of paths) {
        const expected = await answer(referenceApp, path, caller.cookie);
        const actual = await answer(ctx.app, path, caller.cookie);
        expect({ caller: caller.name, path, ...balancesDriversInIdOrder(path, actual) }).toEqual({
          caller: caller.name,
          path,
          ...balancesDriversInIdOrder(path, expected),
        });
        if (actual.status === 200) compared++;
      }
    }
    return compared;
  }

  const SEEDS: [string, () => Promise<void>][] = [
    ['the shared seed', async () => {}],
    ['costs on distinct dates saved out of date order', () => saveOnDistinctDatesOutOfOrder()],
  ];

  for (const [name, saved] of SEEDS) {
    test(`against dev's unordered spending read, ${name} answers byte for byte apart from the order of the balances drivers`, async () => {
      await saved();
      appliedTieOrder.length = 0;
      for (const rules of RULES) {
        await setRules(rules);
        expect(await compareWithUnorderedDev(PATHS)).toBeGreaterThan(callers.length * 4);
      }
    });
  }

  test('costs on distinct dates saved out of date order answer as dev, with payers in date order rather than in the order they were saved', async () => {
    await saveOnDistinctDatesOutOfOrder();
    for (const rules of RULES) {
      await setRules(rules);
      expect(await compareAll(BALANCES)).toBeGreaterThan(0);
    }
    await setRules(RULES[3]);
    const dated = [D.guest, D.viewer, D.editor, D.coOwner, D.owner, D.noFinancials];
    expect(await payersInRuledOrder()).toEqual(dated);
    for (const path of BALANCES) expect(await payersFromBothReads(path)).toEqual(dated);
  });

  test('running costs on distinct dates come back in date order when one shares its date with an ownership cost', async () => {
    await saveCosts([
      ['rp-mix-a', 'maintenance', '2024-03-05', D.editor, 400, 5],
      ['rp-mix-b', 'maintenance', '2024-03-06', D.guest, 300, 3],
      ['rp-mix-c', 'regulatory', '2024-03-05', D.coOwner, 200, 1],
    ]);
    await setRules(RULES[3]);
    expect(await compareAll(BALANCES)).toBeGreaterThan(0);
  });

  const PAYER_ORDER: [string, Parameters<typeof saveCosts>[0], string[]][] = [
    [
      'two costs tied on their date, saved apart by a cost on another date, come back in (created_at, id) order',
      [
        ['rp-run-a', 'maintenance', '2024-03-05', D.editor, 400, 5],
        ['rp-run-b', 'maintenance', '2024-03-06', D.guest, 300, 3],
        ['rp-run-c', 'maintenance', '2024-03-05', D.coOwner, 200, 1],
      ],
      [D.coOwner, D.editor, D.guest],
    ],
    [
      'a repeated payer whose earlier-created cost shares a later date stays first, by its first date',
      [
        ['rp-rep-a', 'maintenance', '2024-03-04', D.owner, 100, 2],
        ['rp-rep-b', 'maintenance', '2024-03-05', D.editor, 200, 9],
        ['rp-rep-c', 'maintenance', '2024-03-06', D.guest, 300, 4],
        ['rp-rep-d', 'maintenance', '2024-03-05', D.owner, 400, 1],
      ],
      [D.owner, D.editor, D.guest],
    ],
    [
      'costs that share a date come back in created_at order, then by id',
      [
        ['rp-tie-b', 'maintenance', '2024-03-05', D.owner, 400, 5],
        ['rp-tie-y', 'maintenance', '2024-03-05', D.guest, 300, 1],
        ['rp-tie-z', 'maintenance', '2024-03-05', D.editor, 200, 0],
        ['rp-tie-a', 'maintenance', '2024-03-05', D.coOwner, 100, 0],
      ],
      [D.coOwner, D.editor, D.guest, D.owner],
    ],
  ];

  for (const [name, saved, payers] of PAYER_ORDER) {
    test(`under the payer rule, ${name}, from the aggregate and dev's separate reads alike, the only change from dev`, async () => {
      await saveCosts(saved);
      await setRules(RULES[3]);
      expect(await payersInRuledOrder()).toEqual(payers);
      for (const path of BALANCES) expect(await payersFromBothReads(path)).toEqual(payers);
      expect(await compareAll(BALANCES)).toBeGreaterThan(0);
    });
  }

  const MINUTE = 60;
  const DAY_SECONDS = 24 * 60 * MINUTE;
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const SESSIONS: [string, () => [lastSeen: number, expires: number]][] = [
    [
      'last seen six minutes ago',
      () => [nowSeconds() - 6 * MINUTE, nowSeconds() + 29 * DAY_SECONDS],
    ],
    [
      'last seen sixteen days ago, with fourteen days left',
      () => [nowSeconds() - 16 * DAY_SECONDS, nowSeconds() + 14 * DAY_SECONDS],
    ],
  ];

  async function ageSessions(state: () => [number, number]) {
    const [lastSeen, expires] = state();
    await ctx.sql.run('UPDATE sessions SET last_seen_at = ?, expires_at = ?', [lastSeen, expires]);
  }

  const sessionWrites = (sql: readonly string[]) =>
    sql.filter((text) => /^update "sessions"/i.test(text)).length;

  async function coldTrace(app: Hono, path: string, cookie: string, state: () => [number, number]) {
    await ageSessions(state);
    return traceRequest(async () => app.request(path, { headers: headers(cookie) }), false);
  }

  for (const [name, state] of SESSIONS) {
    test(`a first request from a session ${name} takes three round trips or fewer, and fewer than dev`, async () => {
      await setRules(RULES[4]);
      for (const caller of callers) {
        for (const path of PATHS) {
          const mine = await coldTrace(ctx.app, path, caller.cookie, state);
          const dev = await coldTrace(referenceApp, path, caller.cookie, state);
          expect({ path, status: mine.status }).toEqual({ path, status: dev.status });
          expect(sessionWrites(mine.sql)).toBe(1);
          expect({ path, trips: mine.roundTrips }).toEqual({
            path,
            trips: Math.min(mine.roundTrips, 3),
          });
          if (!path.includes('/rules')) expect(mine.roundTrips).toBeLessThan(dev.roundTrips);
        }
      }
    });
  }

  test('a renewed session keeps its new expiry and is marked seen in the same write', async () => {
    const [, state] = SESSIONS[1] ?? ['', () => [0, 0] as [number, number]];
    const trace = await coldTrace(ctx.app, `${BASE}/stats?${PERIOD}`, ctx.cookie, state);
    expect(trace.status).toBe(200);
    expect(sessionWrites(trace.sql)).toBe(1);
    const rows = await ctx.sql.all<{ last_seen_at: number; expires_at: number }>(
      'SELECT last_seen_at, expires_at FROM sessions'
    );
    const renewed = rows.filter((row) => Number(row.last_seen_at) === nowSeconds());
    expect(renewed).toHaveLength(1);
    expect(Number(renewed[0]?.expires_at)).toBe(nowSeconds() + 30 * DAY_SECONDS);
  });

  const withoutSnapshot = () =>
    [
      spyOn(auth, 'preferencesAtCheck').mockReturnValue(undefined),
      spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
    ].map((spy) => () => spy.mockRestore());

  for (const [name, state] of SESSIONS) {
    test(`without the car or preferences in the permission snapshot, a first request from a session ${name} still takes three round trips or fewer and answers as dev`, async () => {
      await setRules(RULES[4]);
      for (const caller of callers) {
        for (const path of PATHS) {
          const expected = await answer(referenceApp, path, caller.cookie);
          const restore = withoutSnapshot();
          try {
            const trace = await coldTrace(ctx.app, path, caller.cookie, state);
            expect({ path, status: trace.status }).toEqual({ path, status: expected.status });
            expect({ path, trips: trace.roundTrips }).toEqual({
              path,
              trips: Math.min(trace.roundTrips, 3),
            });
            expect(await answer(ctx.app, path, caller.cookie)).toEqual(expected);
          } finally {
            for (const undo of restore) undo();
          }
        }
      }
    });
  }

  async function answerWithoutSnapshot(path: string, cookie: string) {
    const restore = withoutSnapshot();
    try {
      return await answer(ctx.app, path, cookie);
    } finally {
      for (const undo of restore) undo();
    }
  }

  function atHandler(change: (read: 'aggregate' | 'separate') => Promise<void>) {
    const aggregate = statsModule.loadCarShareData;
    const separate = statsModule.loadCarShareDataInSeparateReads;
    const separateBalances = statsModule.loadBalancesInSeparateReads;
    const calls = { aggregate: 0, separate: 0 };
    const spies = [
      spyOn(statsModule, 'loadCarShareData').mockImplementation(async (...args) => {
        calls.aggregate++;
        await change('aggregate');
        return aggregate(...args);
      }),
      spyOn(statsModule, 'loadCarShareDataInSeparateReads').mockImplementation(async (...args) => {
        calls.separate++;
        await change('separate');
        return separate(...args);
      }),
      spyOn(statsModule, 'loadBalancesInSeparateReads').mockImplementation(async (...args) => {
        calls.separate++;
        await change('separate');
        return separateBalances(...args);
      }),
    ];
    return {
      calls: () => ({ ...calls }),
      restore: () => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }

  async function switchCurrency(currency: string, raced: string) {
    const res = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: currency });
    expect(res.status).toBe(200);
    await appContext()
      .asyncDb.insert(expenses)
      .values({
        id: raced,
        vehicleId: CAR,
        userId: ctx.user.id,
        category: 'maintenance',
        date: day('2024-03-08'),
        expenseAmount: 7_000,
        paidByDriverId: D.editor,
      });
  }

  const ONE_AGGREGATE_THEN_DEV_READS = { aggregate: 1, separate: 1 };

  test("a currency change committed after the permission check is answered wholly in the new currency, from dev's separate reads", async () => {
    await setRules(RULES[1]);
    const currencies = ['BHD', 'JPY', 'USD', 'BHD', 'USD', 'JPY'];
    let changed = 0;
    for (const caller of callers.slice(0, 3)) {
      for (const path of [`${BASE}/stats?${PERIOD}`, `${BASE}/balances?${PERIOD}`]) {
        const currency = currencies[changed % currencies.length] ?? 'USD';
        changed++;
        const before = await answer(ctx.app, path, caller.cookie);
        let first = true;
        const hook = atHandler(async () => {
          if (first) await switchCurrency(currency, `rp-raced-${changed}`);
          first = false;
        });
        let raced: { status: number; body: string };
        try {
          raced = await answer(ctx.app, path, caller.cookie);
        } finally {
          hook.restore();
        }
        expect({ path, calls: hook.calls() }).toEqual({
          path,
          calls: ONE_AGGREGATE_THEN_DEV_READS,
        });
        expect({ currency, caller: caller.name, path, ...raced }).toEqual({
          currency,
          caller: caller.name,
          path,
          ...(await answer(referenceApp, path, caller.cookie)),
        });
        expect(raced.status).toBe(200);
        expect(raced.body).not.toBe(before.body);
      }
    }
  });

  test("a second currency change landing between the aggregate and dev's separate reads is answered wholly from the separate reads", async () => {
    await setRules(RULES[1]);
    for (const path of [`${BASE}/stats?${PERIOD}`, `${BASE}/balances?${PERIOD}`]) {
      const tag = path.includes('stats') ? 's' : 'b';
      const hook = atHandler(async (read) => {
        await switchCurrency(read === 'aggregate' ? 'JPY' : 'BHD', `rp-raced-${tag}-${read}`);
      });
      let raced: { status: number; body: string };
      try {
        raced = await answer(ctx.app, path, ctx.cookie);
      } finally {
        hook.restore();
      }
      expect({ path, calls: hook.calls() }).toEqual({ path, calls: ONE_AGGREGATE_THEN_DEV_READS });
      expect({ path, ...raced }).toEqual({
        path,
        ...(await answer(referenceApp, path, ctx.cookie)),
      });
      await switchCurrency('USD', `rp-reset-${tag}`);
    }
  });

  function staleCurrency(currency: string) {
    const original = grants.carAtCheck;
    return spyOn(grants, 'carAtCheck').mockImplementation((c, vehicleId) => {
      const car = original(c, vehicleId);
      return car && { ...car, ownerCurrency: currency };
    });
  }

  async function callsWhile<T>(send: () => Promise<T>) {
    const hook = atHandler(async () => {});
    try {
      return { result: await send(), calls: hook.calls() };
    } finally {
      hook.restore();
    }
  }

  async function mismatchAnswersAsDev(caller: Caller, path: string): Promise<boolean> {
    const expected = await answer(referenceApp, path, caller.cookie);
    const usual = await callsWhile(() => answer(ctx.app, path, caller.cookie));
    expect({ caller: caller.name, path, ...usual.result }).toEqual({
      caller: caller.name,
      path,
      ...expected,
    });
    if (expected.status !== 200) return false;
    expect({ path, calls: usual.calls }).toEqual({ path, calls: { aggregate: 1, separate: 0 } });
    const stale = staleCurrency('JPY');
    try {
      const mismatched = await callsWhile(() => answer(ctx.app, path, caller.cookie));
      expect({ caller: caller.name, path, calls: mismatched.calls, ...mismatched.result }).toEqual({
        caller: caller.name,
        path,
        calls: ONE_AGGREGATE_THEN_DEV_READS,
        ...usual.result,
      });
    } finally {
      stale.mockRestore();
    }
    return true;
  }

  async function mismatchesAnsweredAsDev(): Promise<number> {
    let compared = 0;
    for (const caller of callers) {
      for (const path of PATHS.filter((p) => !p.includes('/rules'))) {
        if (await mismatchAnswersAsDev(caller, path)) compared++;
      }
    }
    return compared;
  }

  async function setCurrency(currency: string) {
    const res = await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: currency });
    expect(res.status).toBe(200);
  }

  function atFirstScaleRead(change: () => Promise<void>) {
    const original = PreferencesRepository.prototype.moneyScale;
    let fired = false;
    return spyOn(PreferencesRepository.prototype, 'moneyScale').mockImplementation(async function (
      this: PreferencesRepository,
      userId: string
    ) {
      if (!fired) {
        fired = true;
        await change();
      }
      return original.call(this, userId);
    });
  }

  async function switchedAtScaleRead(app: Hono, path: string) {
    await setCurrency('JPY');
    await saveCosts([['rp-scale-run', 'maintenance', '2024-03-05', D.editor, 40, 0]]);
    const hook = atFirstScaleRead(() => setCurrency('USD'));
    try {
      return await answer(app, path, ctx.cookie);
    } finally {
      hook.mockRestore();
    }
  }

  test("a currency change landing at dev's scale read is answered as dev: stats read the scale before costs, balances after", async () => {
    await setRules(RULES[3]);
    const answers: Record<string, unknown> = {};
    for (const path of [`${BASE}/stats?${PERIOD}`, `${BASE}/balances?${PERIOD}`]) {
      const stale = staleCurrency('USD');
      let mine: { status: number; body: string };
      try {
        const run = await callsWhile(() => switchedAtScaleRead(ctx.app, path));
        expect({ path, calls: run.calls }).toEqual({ path, calls: ONE_AGGREGATE_THEN_DEV_READS });
        mine = run.result;
      } finally {
        stale.mockRestore();
      }
      const dev = await switchedAtScaleRead(referenceApp, path);
      expect({ path, ...mine }).toEqual({ path, ...dev });
      answers[path] = JSON.parse(mine.body);
    }
    expect(answers[`${BASE}/stats?${PERIOD}`]).toMatchObject({ data: { runningCosts: 40 } });
    expect(answers[`${BASE}/balances?${PERIOD}`]).toMatchObject({ data: { total: 0.4 } });
  });

  function afterFirstSharingLookup(change: () => Promise<void>) {
    const original = VehicleRepository.prototype.findById;
    let fired = false;
    return spyOn(VehicleRepository.prototype, 'findById').mockImplementation(async function (
      this: VehicleRepository,
      id: string
    ) {
      const car = await original.call(this, id);
      if (!fired) {
        fired = true;
        await change();
      }
      return car;
    });
  }

  async function rulesChangedAfterSharingLookup(app: Hono, path: string) {
    await setRules(RULES[3]);
    const hook = afterFirstSharingLookup(() => setRules(RULES[2]));
    try {
      return await answer(app, path, ctx.cookie);
    } finally {
      hook.mockRestore();
    }
  }

  test('a rule change landing right after the sharing lookup is answered as dev, which reads the rules after it', async () => {
    await saveCosts([['rp-rule-run', 'maintenance', '2024-03-05', D.editor, 900, 0]]);
    for (const path of [
      `${BASE}/balances?${PERIOD}`,
      `${BASE}/balances?${PERIOD}&estimates=false`,
    ]) {
      const stale = staleCurrency('JPY');
      let mine: { status: number; body: string };
      try {
        const run = await callsWhile(() => rulesChangedAfterSharingLookup(ctx.app, path));
        expect({ path, calls: run.calls }).toEqual({ path, calls: ONE_AGGREGATE_THEN_DEV_READS });
        mine = run.result;
      } finally {
        stale.mockRestore();
      }
      const dev = await rulesChangedAfterSharingLookup(referenceApp, path);
      expect({ path, ...mine }).toEqual({ path, ...dev });
      expect(JSON.parse(mine.body)).toMatchObject({
        data: { rules: { running: { kind: 'equal' } } },
      });
    }
  });

  const MISMATCH_CASES = [
    [async () => {}, RULES[1]],
    [async () => {}, RULES[4]],
    [saveOnDistinctDatesOutOfOrder, RULES[3]],
  ] as const;

  test("a snapshot currency whose scale differs from the aggregate's is answered from dev's separate reads, exactly as dev", async () => {
    let compared = 0;
    for (const [fixture, rules] of MISMATCH_CASES) {
      await fixture();
      await setRules(rules);
      compared += await mismatchesAnsweredAsDev();
    }
    expect(compared).toBeGreaterThan(20);
  });

  test('the balances fallback reads the scale for the owner the permission check resolved, as dev does', async () => {
    const db = appContext().asyncDb;
    await db
      .insert(users)
      .values({ id: 'rp-resolved', email: 'rp-resolved@test.invalid', displayName: 'Res' });
    await db.insert(userPreferences).values({ userId: 'rp-resolved', currencyUnit: 'BHD' });
    await saveCosts([['rp-res-run', 'maintenance', '2024-03-05', D.editor, 1234, 0]]);
    await setRules(RULES[3]);
    const original = vehicleAccessModule.vehicleAccess;
    const resolved = spyOn(vehicleAccessModule, 'vehicleAccess').mockImplementation(
      async (c, vehicleId) => ({ ...(await original(c, vehicleId)), ownerId: 'rp-resolved' })
    );
    const scales = spyOn(PreferencesRepository.prototype, 'moneyScale');
    try {
      for (const path of BALANCES) {
        const dev = await answer(referenceApp, path, ctx.cookie);
        scales.mockClear();
        const stale = staleCurrency('JPY');
        let run: Awaited<ReturnType<typeof callsWhile<Answer>>>;
        try {
          run = await callsWhile(() => answer(ctx.app, path, ctx.cookie));
        } finally {
          stale.mockRestore();
        }
        expect({ path, calls: run.calls }).toEqual({ path, calls: ONE_AGGREGATE_THEN_DEV_READS });
        expect(scales.mock.calls).toEqual([['rp-resolved']]);
        expect({ path, ...run.result }).toEqual({ path, ...dev });
        expect(JSON.parse(run.result.body)).toMatchObject({ data: { total: 1.234 } });
      }
    } finally {
      resolved.mockRestore();
      scales.mockRestore();
    }
  });

  const LATE_DRIVER = 'rp-d-late';
  const LATE_TRIP = 'rp-t3';

  async function lateDriverTakesTrip() {
    const db = appContext().asyncDb;
    await db.insert(vehicleDrivers).values({
      id: LATE_DRIVER,
      vehicleId: CAR,
      userId: null,
      name: 'Late',
      color: null,
      createdAt: new Date(Date.UTC(2024, 0, 2)),
    });
    await db.update(trips).set({ driverId: LATE_DRIVER }).where(eq(trips.id, LATE_TRIP));
  }

  async function lateDriverLeaves() {
    const db = appContext().asyncDb;
    await db.update(trips).set({ driverId: D.viewer }).where(eq(trips.id, LATE_TRIP));
    await db.delete(vehicleDrivers).where(eq(vehicleDrivers.id, LATE_DRIVER));
  }

  function afterFirstDriverList(module: typeof driversRepository | typeof devDriversRepository) {
    const original = module.listDrivers;
    let fired = false;
    return spyOn(module, 'listDrivers').mockImplementation(async (db, vehicleId) => {
      const listed = await original(db, vehicleId);
      if (!fired) {
        fired = true;
        await lateDriverTakesTrip();
      }
      return listed;
    });
  }

  test("the balances fallback splits by dev's second driver read, not its first driver list", async () => {
    await setRules(RULES[1]);
    for (const path of BALANCES) {
      const before = await answer(ctx.app, path, ctx.cookie);
      const devHook = afterFirstDriverList(devDriversRepository);
      let dev: Answer;
      try {
        dev = await answer(referenceApp, path, ctx.cookie);
      } finally {
        devHook.mockRestore();
      }
      await lateDriverLeaves();
      const hook = afterFirstDriverList(driversRepository);
      const stale = staleCurrency('JPY');
      let run: Awaited<ReturnType<typeof callsWhile<Answer>>>;
      try {
        run = await callsWhile(() => answer(ctx.app, path, ctx.cookie));
      } finally {
        stale.mockRestore();
        hook.mockRestore();
      }
      await lateDriverLeaves();
      expect({ path, calls: run.calls }).toEqual({ path, calls: ONE_AGGREGATE_THEN_DEV_READS });
      expect(payersOf(dev)).toContain(LATE_DRIVER);
      expect(dev.body).not.toBe(before.body);
      expect({ path, ...run.result }).toEqual({ path, ...dev });
    }
  });

  test("dev's separate reads take more than three round trips, which only the scale mismatch pays", async () => {
    const [, state] = SESSIONS[0] ?? ['', () => [0, 0] as [number, number]];
    await setRules(RULES[4]);
    for (const path of PATHS.filter((p) => !p.includes('/rules'))) {
      const usual = await coldTrace(ctx.app, path, ctx.cookie, state);
      const stale = staleCurrency('JPY');
      try {
        const mismatched = await coldTrace(ctx.app, path, ctx.cookie, state);
        expect({ path, status: mismatched.status }).toEqual({ path, status: 200 });
        expect(usual.roundTrips).toBeLessThanOrEqual(3);
        expect(mismatched.roundTrips).toBeGreaterThan(usual.roundTrips);
      } finally {
        stale.mockRestore();
      }
    }
  });

  test('sharing turned off after the permission check is a 404 on stats and balances, as on dev', async () => {
    for (const caller of callers) {
      for (const path of PATHS.filter((p) => !p.includes('/rules'))) {
        const hook = atHandler(async () => {
          await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: false });
        });
        let raced: { status: number; body: string };
        try {
          raced = await answer(ctx.app, path, caller.cookie);
        } finally {
          hook.restore();
        }
        expect({ path, status: raced.status }).toEqual({ path, status: 404 });
        expect(raced).toEqual(await answer(referenceApp, path, caller.cookie));
        await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: true });
      }
    }
  });

  const setSharing = (enabled: boolean) =>
    appContext()
      .asyncDb.update(vehicles)
      .set({ carShareEnabled: enabled })
      .where(eq(vehicles.id, CAR));

  function afterPermissionCheck(enabled: boolean) {
    const original = grants.loadResolver;
    const seen: (boolean | undefined)[] = [];
    const spy = spyOn(grants, 'loadResolver').mockImplementation(async (c, resources) => {
      const resolver = await original(c, resources);
      if (seen.length === 0) {
        seen.push(grants.carAtCheck(c, CAR)?.vehicle.carShareEnabled);
        await setSharing(enabled);
      }
      return resolver;
    });
    return { seen, restore: () => spy.mockRestore() };
  }

  for (const enabled of [false, true]) {
    test(`sharing turned ${enabled ? 'on' : 'off'} between the permission check and the handler answers stats and balances as dev, refusals included`, async () => {
      await overrideOn(
        ctx,
        CAR,
        { id: 'rp-editor' } as Parameters<typeof overrideOn>[2],
        'vehicle.expense.read',
        'deny'
      );
      let statuses = new Set<number>();
      for (const caller of callers) {
        for (const path of PATHS.filter((p) => !p.includes('/rules'))) {
          await setSharing(!enabled);
          const hook = afterPermissionCheck(enabled);
          let raced: { status: number; body: string };
          try {
            raced = await answer(ctx.app, path, caller.cookie);
          } finally {
            hook.restore();
          }
          expect({ path, seen: hook.seen }).toEqual({ path, seen: [!enabled] });
          expect({ caller: caller.name, path, ...raced }).toEqual({
            caller: caller.name,
            path,
            ...(await answer(referenceApp, path, caller.cookie)),
          });
          statuses = new Set([...statuses, raced.status]);
        }
      }
      expect([...statuses].sort()).toEqual(enabled ? [200, 403] : [404]);
    });
  }

  test('with sharing off but on in a stale permission snapshot, reading rules is a 404 as on dev, and adding a driver or rules writes nothing', async () => {
    const original = grants.carAtCheck;
    const stale = spyOn(grants, 'carAtCheck').mockImplementation((c, vehicleId) => {
      const car = original(c, vehicleId);
      return car && { ...car, vehicle: { ...car.vehicle, carShareEnabled: true } };
    });
    try {
      await appContext()
        .asyncDb.update(vehicles)
        .set({ carShareEnabled: false })
        .where(eq(vehicles.id, CAR));
      const send = (method: string, path: string, body: unknown) =>
        ctx.app.request(path, {
          method,
          headers: { ...headers(ctx.cookie), 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      for (const caller of callers) {
        const rules = await answer(ctx.app, `${BASE}/rules`, caller.cookie);
        expect({ caller: caller.name, ...rules }).toEqual({
          caller: caller.name,
          ...(await answer(referenceApp, `${BASE}/rules`, caller.cookie)),
        });
        expect(rules.status).toBe(404);
      }
      const added = await send('POST', BASE, { name: 'Late guest' });
      const ruled = await send('PUT', `${BASE}/rules`, RULES[2]);
      expect([added.status, ruled.status]).toEqual([404, 404]);
      const drivers = await appContext()
        .asyncDb.select({ id: vehicleDrivers.id })
        .from(vehicleDrivers)
        .where(eq(vehicleDrivers.vehicleId, CAR));
      expect(drivers).toHaveLength(7);
      const [car] = await appContext()
        .asyncDb.select({ rules: vehicles.carShareRules })
        .from(vehicles)
        .where(eq(vehicles.id, CAR));
      expect(car?.rules ?? null).toBeNull();
    } finally {
      stale.mockRestore();
    }
  });

  test('a refused balances read loads no costs, and refuses as dev does', async () => {
    const editor = { id: 'rp-editor' } as Parameters<typeof overrideOn>[2];
    const cookie = callers[2]?.cookie ?? '';
    const path = `${BASE}/balances?${PERIOD}`;
    const reads = spyOn(statsModule, 'loadCarShareData');
    try {
      for (const permission of ['vehicle.read', 'vehicle.expense.read']) {
        await ctx.sql.run('DELETE FROM permission_overrides WHERE user_id = ?', ['rp-editor']);
        await overrideOn(ctx, CAR, editor, permission, 'deny');
        for (const [enabled, snapshot] of [
          [true, true],
          [false, true],
          [true, false],
          [false, false],
        ]) {
          await appContext()
            .asyncDb.update(vehicles)
            .set({ carShareEnabled: enabled })
            .where(eq(vehicles.id, CAR));
          const expected = await answer(referenceApp, path, cookie);
          reads.mockClear();
          const actual = snapshot
            ? await answer(ctx.app, path, cookie)
            : await answerWithoutSnapshot(path, cookie);
          expect(reads).not.toHaveBeenCalled();
          expect({ permission, enabled, snapshot, ...actual }).toEqual({
            permission,
            enabled,
            snapshot,
            ...expected,
          });
          expect(actual.status).toBeGreaterThanOrEqual(403);
        }
      }
    } finally {
      reads.mockRestore();
    }
  });
});
