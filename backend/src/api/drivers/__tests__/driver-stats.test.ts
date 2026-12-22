import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { countStatements } from '../../../db/statement-count';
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
import { loadCarShareData } from '../stats';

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

  test('costs are summed per payer in the one statement that also reads the currency', async () => {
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
    const mine = await driverOf(ctx.user.id);
    const editor = await driverOf(m.editor.id);
    expect(result.spending.map((s) => s.payer)).toEqual(
      result.drivers.map((d) => d.id).filter((id) => id === mine || id === editor)
    );
    expect(result.spending.find((s) => s.payer === editor)).toEqual({
      payer: editor,
      fuel: 16,
      charge: 0,
      groups: {
        running: { all: { cents: 5500, rows: 4 }, visible: { cents: 5500, rows: 4 } },
        ownership: { all: { cents: 0, rows: 0 }, visible: { cents: 0, rows: 0 } },
      },
    });
    expect(result.spending.find((s) => s.payer === mine)?.groups.running.all).toEqual({
      cents: 6000,
      rows: 1,
    });
  });

  test('money is scaled by the currency the amounts were read with', async () => {
    await ctx.sql.run(
      'INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET currency_unit = excluded.currency_unit',
      [ctx.user.id, 'JPY']
    );
    await ctx.sql.run(
      'UPDATE expenses SET expense_amount = expense_amount / 100 WHERE vehicle_id = ?',
      [CAR]
    );
    const data = await loadCarShareData(appContext().asyncDb, CAR, PERIOD_MS);
    expect(data.scale).toBe(1);
    expect((await read(ctx.authed)).runningCosts).toBe(100);
  });

  test('strangers, cars without sharing and backwards periods are refused', async () => {
    expect((await m.stranger.request('GET', stats)).status).toBe(404);
    const backwards = `/api/v1/vehicles/${CAR}/drivers/stats?from=2024-03-10T00:00:00.000Z&to=2024-03-01T00:00:00.000Z`;
    expect((await ctx.authed('GET', backwards)).status).toBe(400);
    await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: false });
    expect((await ctx.authed('GET', stats)).status).toBe(404);
  });
});
