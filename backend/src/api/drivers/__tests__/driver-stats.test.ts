import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { countStatements } from '../../../db/statement-count';
import * as auth from '../../../middleware/auth';
import * as grants from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  type TestApp,
} from '../../../test-helpers/http-client';
import {
  type Members,
  memberDriverId,
  overrideOn,
  seedCar,
  seedMembers,
} from '../../../test-helpers/members';
import { driverStats, loadBalancesInSeparateReads, loadCarShareData } from '../stats';
import { driverStats as devDriverStats } from './reference/dev-stats';

let ctx: TestApp;
let m: Members;
const CAR = 'ds-car';
const PERIOD = 'from=2024-02-28T00:00:00.000Z&to=2024-03-10T00:00:00.000Z';
const stats = `/api/v1/vehicles/${CAR}/drivers/stats?${PERIOD}`;
const PERIOD_MS = {
  from: Date.parse('2024-02-28T00:00:00.000Z'),
  to: Date.parse('2024-03-10T00:00:00.000Z'),
};

interface Figures {
  driverId: string;
  you: boolean;
  distance: { trips: number; estimated: number; total: number };
  share: number | null;
  fuelBought: number;
  fuelUsed: number | null;
  runningCostsPaid: number;
}

interface Stats {
  scope: 'everyone' | 'own';
  distance: { total: number; attributed: number; unattributed: number } | null;
  runningCosts: number | null;
  costPerDistance: number | null;
  drivers: Figures[];
}

async function read(request: RequestFn, path = stats): Promise<Stats> {
  const res = await request('GET', path);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Stats>>(res)).data;
}

const at = (day: string) => Math.floor(Date.parse(day) / 1000);

async function driverOf(userId: string): Promise<string> {
  return (await memberDriverId(ctx, CAR, userId)) ?? '';
}

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'ds');
  await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: true });
  await ctx.authed('POST', `/api/v1/odometer/${CAR}`, { odometer: 1000, recordedAt: '2024-03-01' });
  await m.editor.request('POST', '/api/v1/trips', {
    vehicleId: CAR,
    startOdometer: 1000,
    endOdometer: 1100,
    purpose: 'personal',
    tripDate: '2024-03-02',
  });
  await ctx.authed('POST', `/api/v1/odometer/${CAR}`, { odometer: 1300, recordedAt: '2024-03-03' });
  const fillUp = await m.editor.request('POST', '/api/v1/expenses', {
    vehicleId: CAR,
    category: 'fuel',
    date: '2024-03-04',
    expenseAmount: 40,
    volume: 10,
    mileage: 1350,
  });
  expect(fillUp.status).toBe(201);
  await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId: CAR,
    category: 'maintenance',
    date: '2024-03-04',
    expenseAmount: 60,
  });
}, 20_000);
afterEach(() => ctx.close());

describe('per-driver figures', () => {
  test('a manager sees every driver: trips, estimated gaps (a fill-up closes one for its payer), fuel and costs', async () => {
    const data = await read(ctx.authed);
    const byId = new Map(data.drivers.map((d) => [d.driverId, d]));
    const mine = byId.get(await driverOf(ctx.user.id));
    const editor = byId.get(await driverOf(m.editor.id));

    expect(data.scope).toBe('everyone');
    expect(data.distance).toEqual({ total: 350, attributed: 350, unattributed: 0 });
    expect(mine).toMatchObject({
      you: true,
      distance: { trips: 0, estimated: 200, total: 200 },
      share: 0.5714,
      fuelBought: 0,
      fuelUsed: 5.71,
      runningCostsPaid: 60,
    });
    expect(editor).toMatchObject({
      you: false,
      distance: { trips: 100, estimated: 50, total: 150 },
      share: 0.4286,
      fuelBought: 10,
      fuelUsed: 4.29,
      runningCostsPaid: 40,
    });
    expect(data.runningCosts).toBe(100);
    expect(data.costPerDistance).toBe(0.2857);
  });

  test('charging is reported apart from liquid fuel, never added to it', async () => {
    const charge = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'fuel',
      fuelType: 'Level 2 (AC)',
      date: '2024-03-05',
      expenseAmount: 9,
      volume: 20,
      mileage: 1400,
    });
    expect(charge.status).toBe(201);
    const data = await read(ctx.authed);
    const mine = data.drivers.find((d) => d.you) as Figures & {
      chargeBought: number;
      chargeUsed: number;
    };
    expect(mine).toMatchObject({ fuelBought: 0, chargeBought: 20 });
    expect(data.drivers.reduce((n, d) => n + d.fuelBought, 0)).toBe(10);
    expect(mine.chargeUsed).toBe(Math.round((20 / 400) * mine.distance.total * 100) / 100);
  });

  test('a reading before the period opens the first gap, which counts in full', async () => {
    const late = `/api/v1/vehicles/${CAR}/drivers/stats?from=2024-03-02T12:00:00.000Z&to=2024-03-10T00:00:00.000Z`;
    const data = await read(ctx.authed, late);
    const byId = new Map(data.drivers.map((d) => [d.driverId, d.distance]));
    expect(byId.get(await driverOf(ctx.user.id))).toEqual({ trips: 0, estimated: 200, total: 200 });
    expect(byId.get(await driverOf(m.editor.id))).toEqual({ trips: 0, estimated: 50, total: 50 });
    expect(data.distance?.total).toBe(250);
  });

  test('without estimates only trips count', async () => {
    const data = await read(ctx.authed, `${stats}&estimates=false`);
    expect(data.distance?.total).toBe(100);
    expect(data.drivers.every((d) => d.distance.estimated === 0)).toBe(true);
  });

  test('editors and viewers see only their own figures, with nothing that adds up to anyone else', async () => {
    for (const member of [m.editor, m.viewer]) {
      const data = await read(member.request);
      expect(data.scope).toBe('own');
      expect(data.distance).toBeNull();
      expect(data.drivers.map((d) => d.driverId)).toEqual([await driverOf(member.id)]);
      expect(data.drivers[0]?.share).toBeNull();
    }
    expect((await read(m.editor.request)).drivers[0]?.distance.total).toBe(150);
  });

  test('without expense.read there are no car-wide costs or fuel used', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.expense.read', 'deny');
    const data = await read(m.editor.request);
    expect(data.runningCosts).toBeNull();
    expect(data.costPerDistance).toBeNull();
    expect(data.drivers[0]).toMatchObject({ fuelUsed: null, fuelBought: 10 });
  });

  test('a read_own deny refuses the figures', async () => {
    await overrideOn(ctx, CAR, m.viewer, 'vehicle.driver_stats.read_own', 'deny');
    expect((await m.viewer.request('GET', stats)).status).toBe(403);
  });

  test('with five drivers the whole response is exactly the figures, in driver order', async () => {
    const listed = await json<DataEnvelope<{ id: string; name: string; color: string }[]>>(
      await ctx.authed('GET', `/api/v1/vehicles/${CAR}/drivers`)
    );
    expect(listed.data.length).toBeGreaterThanOrEqual(5);
    const mine = await driverOf(ctx.user.id);
    const editor = await driverOf(m.editor.id);
    const idle = {
      distance: { trips: 0, estimated: 0, total: 0 },
      share: 0,
      fuelBought: 0,
      fuelUsed: 0,
      chargeBought: 0,
      chargeUsed: 0,
      runningCostsPaid: 0,
    };
    const active: Record<string, typeof idle> = {
      [mine]: {
        ...idle,
        distance: { trips: 0, estimated: 200, total: 200 },
        share: 0.5714,
        fuelUsed: 5.71,
        runningCostsPaid: 60,
      },
      [editor]: {
        ...idle,
        distance: { trips: 100, estimated: 50, total: 150 },
        share: 0.4286,
        fuelBought: 10,
        fuelUsed: 4.29,
        runningCostsPaid: 40,
      },
    };
    const expected = {
      success: true,
      data: {
        period: { from: '2024-02-28T00:00:00.000Z', to: '2024-03-10T00:00:00.000Z' },
        estimates: true,
        scope: 'everyone',
        distance: { total: 350, attributed: 350, unattributed: 0 },
        runningCosts: 100,
        costPerDistance: 0.2857,
        drivers: listed.data.map((d) => {
          const {
            distance,
            share,
            fuelBought,
            fuelUsed,
            chargeBought,
            chargeUsed,
            runningCostsPaid,
          } = active[d.id] ?? idle;
          return {
            driverId: d.id,
            name: d.name,
            color: d.color,
            archived: false,
            you: d.id === mine,
            distance,
            share,
            fuelBought,
            fuelUsed,
            chargeBought,
            chargeUsed,
            runningCostsPaid,
          };
        }),
      },
    };
    expect(await (await ctx.authed('GET', stats)).text()).toBe(JSON.stringify(expected));
  });

  test("fractional fill-ups add up in the order dev read them, to dev's figure", async () => {
    await ctx.sql.run(
      "UPDATE expenses SET volume = 10.001 WHERE vehicle_id = ? AND category = 'fuel'",
      [CAR]
    );
    for (const [day, volume, mileage] of [
      ['05', 12.029, 1360],
      ['06', 15.005, 1370],
    ] as const) {
      const res = await m.editor.request('POST', '/api/v1/expenses', {
        vehicleId: CAR,
        category: 'fuel',
        date: `2024-03-${day}`,
        expenseAmount: 5,
        volume,
        mileage,
      });
      expect(res.status).toBe(201);
    }
    const options = { withEstimates: true, viewerUserId: ctx.user.id, everyone: true };
    const data = await loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS);
    const mine = driverStats(data, { ...options, includeCarCosts: true });
    const dev = await devDriverStats(appContext().asyncDb, CAR, {
      ...options,
      period: PERIOD_MS,
      includeCarCosts: true,
      scale: data.scale,
    });
    expect(JSON.stringify(mine)).toBe(JSON.stringify(dev));
    const editor = await driverOf(m.editor.id);
    const bought = mine.drivers.find((d) => d.driverId === editor)?.fuelBought;
    expect(bought).toBe(Math.round((10.001 + 12.029 + 15.005) * 100) / 100);
  });

  test('same-day fill-ups add up in the order they were saved, as dev added them', async () => {
    const mine = await driverOf(ctx.user.id);
    const editor = await driverOf(m.editor.id);
    await ctx.sql.run('DELETE FROM expenses WHERE vehicle_id = ?', [CAR]);
    for (const [id, volume, payer, createdAt] of [
      ['ds-tie-m', 15.005, editor, 200],
      ['ds-tie-a', 12.029, editor, 200],
      ['ds-tie-o', 4, mine, 150],
      ['ds-tie-z', 10.001, editor, 100],
    ] as const) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, volume, paid_by_driver_id, created_at) VALUES (?, ?, ?, 'fuel', ?, 500, ?, ?, ?)",
        [id, CAR, ctx.user.id, at('2024-03-04'), volume, payer, createdAt]
      );
    }
    const listed = await json<DataEnvelope<{ id: string; name: string; color: string }[]>>(
      await ctx.authed('GET', `/api/v1/vehicles/${CAR}/drivers`)
    );
    const idle = {
      distance: { trips: 0, estimated: 0, total: 0 },
      share: 0,
      fuelBought: 0,
      fuelUsed: 0,
      runningCostsPaid: 0,
    };
    const active: Record<string, typeof idle> = {
      [mine]: {
        distance: { trips: 0, estimated: 200, total: 200 },
        share: 0.6667,
        fuelBought: 4,
        fuelUsed: 27.36,
        runningCostsPaid: 5,
      },
      [editor]: {
        distance: { trips: 100, estimated: 0, total: 100 },
        share: 0.3333,
        fuelBought: 37.03,
        fuelUsed: 13.68,
        runningCostsPaid: 15,
      },
    };
    const expected = {
      success: true,
      data: {
        period: { from: '2024-02-28T00:00:00.000Z', to: '2024-03-10T00:00:00.000Z' },
        estimates: true,
        scope: 'everyone',
        distance: { total: 300, attributed: 300, unattributed: 0 },
        runningCosts: 20,
        costPerDistance: 0.0667,
        drivers: listed.data.map((d) => {
          const { distance, share, fuelBought, fuelUsed, runningCostsPaid } = active[d.id] ?? idle;
          return {
            driverId: d.id,
            name: d.name,
            color: d.color,
            archived: false,
            you: d.id === mine,
            distance,
            share,
            fuelBought,
            fuelUsed,
            chargeBought: 0,
            chargeUsed: 0,
            runningCostsPaid,
          };
        }),
      },
    };
    expect(await (await ctx.authed('GET', stats)).text()).toBe(JSON.stringify(expected));
  });

  test('the fuel rate adds every fill-up, whoever paid for it', async () => {
    const mine = await driverOf(ctx.user.id);
    const editor = await driverOf(m.editor.id);
    for (const table of ['odometer_entries', 'trips', 'expenses']) {
      await ctx.sql.run(`DELETE FROM ${table} WHERE vehicle_id = ?`, [CAR]);
    }
    const insertTrip =
      "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, driver_id) VALUES (?, ?, ?, ?, ?, 'personal', ?, ?)";
    await ctx.sql.run(insertTrip, ['ds-t1', CAR, ctx.user.id, 0, 100, at('2024-03-02'), mine]);
    await ctx.sql.run(insertTrip, ['ds-t2', CAR, ctx.user.id, 100, 200, at('2024-03-03'), editor]);
    for (const [id, day, volume, payer] of [
      ['ds-f1', '2024-03-04', 20.1, editor],
      ['ds-f2', '2024-03-05', 20.1, mine],
      ['ds-f3', '2024-03-06', 20.2, editor],
    ] as const) {
      await ctx.sql.run(
        "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, volume, paid_by_driver_id) VALUES (?, ?, ?, 'fuel', ?, 1000, ?, ?)",
        [id, CAR, ctx.user.id, at(day), volume, payer]
      );
    }
    const data = await read(ctx.authed);
    const of = (id: string) => data.drivers.find((d) => d.driverId === id);
    expect(of(mine)).toMatchObject({ fuelBought: 20.1, fuelUsed: 30.2 });
    expect(of(editor)).toMatchObject({ fuelBought: 40.3, fuelUsed: 30.2 });
  });

  test('a shared car with no drivers still reports its costs, with nobody in the figures', async () => {
    await seedCar(ctx, 'ds-empty');
    await ctx.sql.run('UPDATE vehicles SET car_share_enabled = TRUE WHERE id = ?', ['ds-empty']);
    await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: 'ds-empty',
      category: 'fuel',
      date: '2024-03-04',
      expenseAmount: 40,
      volume: 10,
      mileage: 1350,
    });
    const res = await ctx.authed('GET', `/api/v1/vehicles/ds-empty/drivers/stats?${PERIOD}`);
    const expected = {
      success: true,
      data: {
        period: { from: '2024-02-28T00:00:00.000Z', to: '2024-03-10T00:00:00.000Z' },
        estimates: true,
        scope: 'everyone',
        distance: { total: 0, attributed: 0, unattributed: 0 },
        runningCosts: 40,
        costPerDistance: null,
        drivers: [],
      },
    };
    expect(await res.text()).toBe(JSON.stringify(expected));
  });

  test('a driver with no created date keeps the place the driver list gives it', async () => {
    const undated = await driverOf(m.editor.id);
    await ctx.sql.run('UPDATE vehicle_drivers SET created_at = NULL WHERE id = ?', [undated]);
    const listed = await json<DataEnvelope<{ id: string }[]>>(
      await ctx.authed('GET', `/api/v1/vehicles/${CAR}/drivers`)
    );
    const data = await read(ctx.authed);
    expect(data.drivers.map((d) => d.driverId)).toEqual(listed.data.map((d) => d.id));
  });

  const SPLIT_SCOPE = { hideFinancials: false };

  const separateReads = (ownerId: string, scale: (ownerId: string) => Promise<number>) =>
    loadBalancesInSeparateReads(
      appContext().asyncDb,
      CAR,
      { period: PERIOD_MS, split: SPLIT_SCOPE, viewerUserId: ctx.user.id, ownerId },
      {
        car: async () => ({ userId: ctx.user.id, carShareEnabled: true, carShareRules: null }),
        scale,
      }
    );

  test('split costs come in (date, created_at, id) order, a missing created_at first, from the aggregate and the separate reads alike', async () => {
    await ctx.sql.run('DELETE FROM expenses WHERE vehicle_id = ?', [CAR]);
    for (const [id, category, day, cents, createdAt] of [
      ['ds-o-c', 'fuel', '06', 4, 500],
      ['ds-o-e', 'misc', '07', 6, 100],
      ['ds-o-b', 'maintenance', '06', 3, 400],
      ['ds-o-a', 'regulatory', '05', 1, 900],
      ['ds-o-n', 'fuel', '06', 2, null],
      ['ds-o-d', 'fuel', '06', 5, 500],
    ] as const) {
      await ctx.sql.run(
        'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, CAR, ctx.user.id, category, at(`2024-03-${day}T12:00:00Z`), cents, createdAt]
      );
    }
    const aggregate = await loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS, SPLIT_SCOPE);
    const separate = await separateReads(ctx.user.id, async () => 100);
    for (const costs of [aggregate.costs, separate.data.costs]) {
      expect(costs.map((cost) => cost.cents)).toEqual([1, 2, 3, 4, 5, 6]);
    }
  });

  test("the separate balance reads take the scale for the owner they are given, not the car row's", async () => {
    const scaledFor: string[] = [];
    const read = await separateReads('ds-resolved-owner', async (ownerId) => {
      scaledFor.push(ownerId);
      return 1000;
    });
    expect(scaledFor).toEqual(['ds-resolved-owner']);
    expect(read.data.scale).toBe(1000);
    expect(read.data.car?.userId).toBe(ctx.user.id);
  });

  test("the period's costs are read in one statement, with the owner's currency read alongside", async () => {
    for (const [i, day] of ['05', '06', '07'].entries()) {
      const res = await m.editor.request('POST', '/api/v1/expenses', {
        vehicleId: CAR,
        category: 'fuel',
        date: `2024-03-${day}`,
        expenseAmount: 5,
        volume: 2,
        mileage: 1360 + i * 10,
      });
      expect(res.status).toBe(201);
    }
    const { result, statements } = await countStatements(() =>
      loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS)
    );
    expect(statements).toBe(1);
    expect(result.scale).toBe(100);
    expect(result.car).toMatchObject({ userId: ctx.user.id, carShareEnabled: true });
    const mine = await driverOf(ctx.user.id);
    const editor = await driverOf(m.editor.id);
    const fuel = (volume: number, cents: number) => ({
      category: 'fuel',
      cents,
      volume,
      fuelType: null,
      payer: editor,
    });
    const rows = (list: object[]) => list.map((row) => JSON.stringify(row)).sort();
    expect(rows(result.spending)).toEqual(
      rows([
        fuel(10, 4000),
        { category: 'maintenance', cents: 6000, volume: null, fuelType: null, payer: mine },
        fuel(2, 500),
        fuel(2, 500),
        fuel(2, 500),
      ])
    );
    expect(result.costs).toEqual([]);
    const split = await countStatements(() =>
      loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS, { hideFinancials: false })
    );
    expect(split.statements).toBe(1);
    expect(split.result.costs.map((cost) => cost.cents).sort((a, b) => a - b)).toEqual([
      500, 500, 500, 4000, 6000,
    ]);
    await ctx.sql.run("UPDATE user_preferences SET currency_unit = 'JPY' WHERE user_id = ?", [
      ctx.user.id,
    ]);
    const yen = await loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS);
    expect(yen.scale).toBe(1);
  });

  test("money is scaled by the owner's currency, read with the costs, for owner and member alike", async () => {
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET currency_unit = excluded.currency_unit',
      [ctx.user.id, 'JPY']
    );
    await ctx.sql.run(
      'UPDATE expenses SET expense_amount = expense_amount / 100 WHERE vehicle_id = ?',
      [CAR]
    );
    expect((await read(ctx.authed)).runningCosts).toBe(100);
    const editor = await driverOf(m.editor.id);
    const own = (await read(m.editor.request)).drivers.find((d) => d.driverId === editor);
    expect(own?.runningCostsPaid).toBe(40);
  });

  test('strangers, cars without sharing and backwards periods are refused', async () => {
    expect((await m.stranger.request('GET', stats)).status).toBe(404);
    const backwards = `/api/v1/vehicles/${CAR}/drivers/stats?from=2024-03-10T00:00:00.000Z&to=2024-03-01T00:00:00.000Z`;
    expect((await ctx.authed('GET', backwards)).status).toBe(400);
    await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: false });
    expect((await ctx.authed('GET', stats)).status).toBe(404);
  });
});

describe('reads under the permission snapshot', () => {
  const balances = `/api/v1/vehicles/${CAR}/drivers/balances?${PERIOD}`;

  async function counted(request: RequestFn, path: string) {
    const { result, statements } = await countStatements(async () => {
      const res = await request('GET', path);
      return { status: res.status, body: await res.text() };
    });
    return { ...result, statements };
  }

  const rules = `/api/v1/vehicles/${CAR}/drivers/rules`;

  function withoutSnapshot() {
    const spies = [
      spyOn(auth, 'preferencesAtCheck').mockReturnValue(undefined),
      spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
    ];
    return () => {
      for (const spy of spies) spy.mockRestore();
    };
  }

  test('without the car in the permission snapshot the answers are the same, in three statements or fewer', async () => {
    for (const request of [ctx.authed, m.viewer.request]) {
      const paths = [stats, balances, rules];
      const before = await Promise.all(paths.map((path) => counted(request, path)));
      const restore = withoutSnapshot();
      try {
        for (const [i, path] of paths.entries()) {
          const after = await counted(request, path);
          expect(after.status).toBe(200);
          expect(after.body).toBe(before[i]?.body ?? '');
          expect(after.statements).toBeLessThanOrEqual(3);
          if (path !== rules) {
            expect(after.statements).toBeLessThanOrEqual(before[i]?.statements ?? 0);
          }
        }
      } finally {
        restore();
      }
    }
  });

  test('without the car in the permission snapshot, sharing off is still a 404 before a cost permission is a 403', async () => {
    await overrideOn(ctx, CAR, m.editor, 'vehicle.expense.read', 'deny');
    const restore = withoutSnapshot();
    try {
      expect((await m.editor.request('GET', balances)).status).toBe(403);
      await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: false });
      for (const path of [stats, balances, rules]) {
        expect((await m.editor.request('GET', path)).status).toBe(404);
      }
    } finally {
      restore();
    }
  });
});
