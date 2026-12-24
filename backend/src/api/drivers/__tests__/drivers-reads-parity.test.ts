import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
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
import * as moneyScale from '../../settings/money-scale';
import { DEV_REFERENCE_SHA, devDriverRoutes } from './reference/dev-routes';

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
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

describe(`drivers reads answer exactly as dev ${DEV_REFERENCE_SHA.slice(0, 7)} did`, () => {
  test('stats, rules and balances match the reference byte for byte, for every caller and rule', async () => {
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

  test('same-day fill-ups add up to the same fuel figures as dev', async () => {
    const db = appContext().asyncDb;
    for (const [i, volume] of [12.5, 7.25, 30.1, 0.4, 19.75].entries()) {
      await db.insert(expenses).values({
        id: `rp-same-${i}`,
        vehicleId: CAR,
        userId: ctx.user.id,
        category: 'fuel',
        date: day('2024-03-09'),
        expenseAmount: 1000 + i,
        volume,
        paidByDriverId: i % 2 ? D.editor : D.guest,
        createdAt: new Date(Date.UTC(2024, 3, 2, 0, 5 - i)),
      });
    }
    for (const caller of callers) {
      const path = `${BASE}/stats?${PERIOD}`;
      const actual = await answer(ctx.app, path, caller.cookie);
      expect(actual).toEqual(await answer(referenceApp, path, caller.cookie));
    }
    const { body } = await answer(ctx.app, `${BASE}/stats?${PERIOD}`, ctx.cookie);
    const { data } = JSON.parse(body) as DataEnvelope<{
      drivers: { driverId: string; fuelBought: number }[];
    }>;
    expect(data.drivers.find((d) => d.driverId === D.editor)?.fuelBought).toBe(45.9);
  });

  test('same-date costs in one category are read by created time, then id: the only order that may differ from dev', async () => {
    const db = appContext().asyncDb;
    await db.delete(expenses).where(eq(expenses.vehicleId, CAR));
    for (const [id, payer, minute] of [
      ['rp-tie-z', D.guest, 1],
      ['rp-tie-b', D.editor, 3],
      ['rp-tie-a', D.coOwner, 3],
      ['rp-tie-y', D.owner, 2],
    ] as const) {
      await db.insert(expenses).values({
        id,
        vehicleId: CAR,
        userId: ctx.user.id,
        category: 'maintenance',
        date: day('2024-03-05'),
        expenseAmount: 2500,
        paidByDriverId: payer,
        createdAt: new Date(Date.UTC(2024, 3, 1, 0, minute)),
      });
    }
    await setRules(RULES[3]);
    const path = `${BASE}/balances?${PERIOD}`;
    const actual = await answer(ctx.app, path, ctx.cookie);
    const expected = await answer(referenceApp, path, ctx.cookie);
    type Body = DataEnvelope<{ drivers: { driverId: string }[] }>;
    const mine = JSON.parse(actual.body) as Body;
    const dev = JSON.parse(expected.body) as Body;
    expect(mine.data.drivers.map((d) => d.driverId)).toEqual([
      D.guest,
      D.owner,
      D.coOwner,
      D.editor,
    ]);
    const byId = (body: Body) => ({
      ...body,
      data: {
        ...body.data,
        drivers: [...body.data.drivers].sort((a, b) => a.driverId.localeCompare(b.driverId)),
      },
    });
    expect(actual.status).toBe(expected.status);
    expect(byId(mine)).toEqual(byId(dev));
  });

  test('each read takes three round trips or fewer, and fewer than dev', async () => {
    await setRules(RULES[4]);
    for (const caller of callers) {
      for (const path of PATHS) {
        const send = (app: Hono) => async () =>
          app.request(path, { headers: headers(caller.cookie) });
        const mine = await traceRequest(send(ctx.app));
        const dev = await traceRequest(send(referenceApp));
        expect({ path, status: mine.status }).toEqual({ path, status: dev.status });
        expect(mine.roundTrips).toBeLessThanOrEqual(3);
        if (!path.includes('/rules')) expect(mine.roundTrips).toBeLessThan(dev.roundTrips);
      }
    }
  });

  const FALLBACKS: [string, () => (() => void)[]][] = [
    [
      'without the car or preferences in the permission snapshot',
      () =>
        [
          spyOn(auth, 'preferencesAtCheck').mockReturnValue(undefined),
          spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
        ].map((spy) => () => spy.mockRestore()),
    ],
    [
      'with a stale currency in the permission snapshot',
      () =>
        [spyOn(moneyScale, 'currencyAtCheck').mockReturnValue('JPY')].map(
          (spy) => () => spy.mockRestore()
        ),
    ],
    [
      'without the car in the snapshot and a stale currency',
      () =>
        [
          spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
          spyOn(moneyScale, 'currencyAtCheck').mockReturnValue('JPY'),
        ].map((spy) => () => spy.mockRestore()),
    ],
  ];

  for (const [name, install] of FALLBACKS) {
    test(`${name}, each read still takes three round trips or fewer and answers as dev`, async () => {
      await setRules(RULES[4]);
      for (const caller of callers) {
        for (const path of PATHS) {
          const expected = await answer(referenceApp, path, caller.cookie);
          const restore = install();
          try {
            const send = async () => ctx.app.request(path, { headers: headers(caller.cookie) });
            const trace = await traceRequest(send);
            expect({ path, status: trace.status }).toEqual({ path, status: expected.status });
            expect(trace.roundTrips).toBeLessThanOrEqual(3);
            expect(await answer(ctx.app, path, caller.cookie)).toEqual(expected);
          } finally {
            for (const undo of restore) undo();
          }
        }
      }
    });
  }
});
