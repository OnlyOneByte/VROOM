import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import * as rowLocks from '../../../db/row-locks';
import { expenses } from '../../../db/schema';
import { ConflictError } from '../../../errors';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { stillOwnedOnRoute } from '../move-guards';
import * as odometerOrder from '../odometer-order';

const CAR_CHANGED = 'This car changed owners or was removed while saving. Reload and try again.';
const VEHICLE_LOCK = /select 1 from "vehicles" where "vehicles"\."id" = \$\d+/g;
const cars = { from: 'move-car-z-from', to: 'move-car-a-to', elsewhere: 'move-car-m-elsewhere' };

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    "INSERT INTO users (id, email, display_name) VALUES ('other', 'o@test.invalid', 'O')"
  );
  for (const id of Object.values(cars)) {
    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'M', 'X', 2020)",
      [id, ctx.user.id]
    );
  }
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function expenseOn(vehicleId: string, mileage?: number): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'maintenance',
    expenseAmount: 50,
    date: '2024-06-01T00:00:00.000Z',
    ...(mileage === undefined ? {} : { mileage }),
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function stored(id: string) {
  const row = await repos().expenses.findById(id);
  if (!row) throw new Error(`expense ${id} is missing`);
  return row;
}

const carOf = async (id: string) =>
  ctx.sql.all('SELECT vehicle_id FROM expenses WHERE id = ?', [id]);

const moveBehindTheRoute = (id: string, vehicleId: string) =>
  ctx.sql.run('UPDATE expenses SET vehicle_id = ? WHERE id = ?', [vehicleId, id]);

describe('moving an expense to another car in one statement', () => {
  test('checks the old and the new car, sorted, inside the update itself', async () => {
    const id = await expenseOn(cars.from);
    const owns = spyOn(rowLocks, 'ownsCar');
    try {
      const trace = await traceRequest(
        () => ctx.authed('PUT', `/api/v1/expenses/${id}`, { vehicleId: cars.to }),
        false
      );
      expect(trace.status).toBe(200);
      expect(owns.mock.calls.map(([car, owner]) => [car, owner])).toEqual([
        [cars.to, ctx.user.id],
        [cars.from, ctx.user.id],
      ]);
      const updates = trace.sql.filter((text) => /^update "expenses"/i.test(text));
      expect(updates).toHaveLength(1);
      expect(trace.sql.filter((text) => /for no key update/i.test(text))).toEqual([]);
      expect(updates[0]?.match(/exists \(select 1 from "vehicles"/g)).toHaveLength(2);
      expect(updates[0]).toContain('"expenses"."vehicle_id" = ');
    } finally {
      owns.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.to }]);
  });

  test('binds the source predicate, then the cars in sorted order', () => {
    const { params } = appContext()
      .asyncDb.update(expenses)
      .set({ description: 'moved' })
      .where(stillOwnedOnRoute(ctx.user.id, cars.from, cars.to))
      .toSQL();
    expect(params.filter((param) => param === cars.from || param === cars.to)).toEqual([
      cars.from,
      cars.to,
      cars.from,
    ]);
  });

  test('keeps the source predicate when the submitted car is the one the route read', () => {
    const { sql: text, params } = appContext()
      .asyncDb.update(expenses)
      .set({ description: 'kept' })
      .where(stillOwnedOnRoute(ctx.user.id, cars.from, cars.from))
      .toSQL();
    expect(text).toContain('"expenses"."vehicle_id" = ');
    expect(params.filter((param) => param === cars.from)).toEqual([cars.from, cars.from]);
  });

  test('changes nothing when the expense is no longer on the car the route read', async () => {
    const id = await expenseOn(cars.from);
    const read = await stored(id);
    await moveBehindTheRoute(id, cars.elsewhere);
    const updated = await repos().expenses.updateIfUnchanged(
      id,
      { vehicleId: cars.to },
      {
        updatedAt: read.updatedAt,
        ownerId: ctx.user.id,
        vehicleId: cars.from,
        currency: 'USD',
        fallbackCurrency: 'USD',
      }
    );
    expect(updated).toBeNull();
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.elsewhere }]);
  });

  test('changes nothing when the old car changed hands', async () => {
    const id = await expenseOn(cars.from);
    const read = await stored(id);
    await ctx.sql.run("UPDATE vehicles SET user_id = 'other' WHERE id = ?", [cars.from]);
    const updated = await repos().expenses.updateIfUnchanged(
      id,
      { vehicleId: cars.to },
      {
        updatedAt: read.updatedAt,
        ownerId: ctx.user.id,
        vehicleId: cars.from,
        currency: 'USD',
        fallbackCurrency: 'USD',
      }
    );
    expect(updated).toBeNull();
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.from }]);
  });
});

describe('moving an expense to another car in a transaction', () => {
  test('locks the old and the new car, sorted, before any other car lock', async () => {
    const id = await expenseOn(cars.from, 1000);
    const locks = spyOn(rowLocks, 'lockVehicles');
    const rows = spyOn(rowLocks, 'vehicleRow');
    try {
      const trace = await traceRequest(
        () => ctx.authed('PUT', `/api/v1/expenses/${id}`, { vehicleId: cars.to, mileage: 1200 }),
        false
      );
      expect(trace.status).toBe(200);
      expect(locks).toHaveBeenCalledTimes(1);
      expect(rows.mock.calls.slice(0, 2).map(([car]) => car)).toEqual([cars.to, cars.from]);
      if (ON_POSTGRES) {
        const carLocks = trace.sql.filter((text) => /for no key update/i.test(text));
        expect(carLocks[0]?.match(VEHICLE_LOCK)).toHaveLength(2);
      }
      const update = trace.sql.find((text) => /^update "expenses"/i.test(text));
      expect(update).toContain('"expenses"."vehicle_id" = ');
    } finally {
      locks.mockRestore();
      rows.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.to }]);
  });

  test('refuses to bring an expense back to the car the route read without locking its new car', async () => {
    const id = await expenseOn(cars.from, 1000);
    await moveBehindTheRoute(id, cars.elsewhere);
    const locks = spyOn(rowLocks, 'lockVehicles');
    try {
      const editing = repos().expenses.update(
        id,
        { vehicleId: cars.from, mileage: 1200 },
        null,
        undefined,
        ctx.user.id,
        cars.from
      );
      await expect(editing).rejects.toBeInstanceOf(ConflictError);
      await expect(editing).rejects.toThrow(CAR_CHANGED);
      expect(locks).not.toHaveBeenCalled();
    } finally {
      locks.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.elsewhere }]);
  });

  test('an edit that keeps its car refuses when the expense leaves it before the update', async () => {
    const id = await expenseOn(cars.from, 1000);
    const check = spyOn(odometerOrder, 'assertOdometerInOrder').mockImplementationOnce(
      async (tx) => {
        await tx.update(expenses).set({ vehicleId: cars.elsewhere }).where(eq(expenses.id, id));
      }
    );
    try {
      const editing = repos().expenses.update(
        id,
        { vehicleId: cars.from, mileage: 1200 },
        null,
        undefined,
        ctx.user.id,
        cars.from
      );
      await expect(editing).rejects.toThrow(CAR_CHANGED);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.from }]);
  });

  test('refuses with the existing 409 when the expense left the car the route read', async () => {
    const id = await expenseOn(cars.from, 1000);
    await moveBehindTheRoute(id, cars.elsewhere);
    const moving = repos().expenses.update(
      id,
      { vehicleId: cars.to },
      null,
      undefined,
      ctx.user.id,
      cars.from
    );
    await expect(moving).rejects.toBeInstanceOf(ConflictError);
    await expect(moving).rejects.toThrow(CAR_CHANGED);
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.elsewhere }]);
  });

  test('refuses when the expense leaves its car between the read and the update', async () => {
    const id = await expenseOn(cars.from, 1000);
    const locks = spyOn(rowLocks, 'lockVehicles').mockImplementationOnce(async (tx) => {
      await tx.update(expenses).set({ vehicleId: cars.elsewhere }).where(eq(expenses.id, id));
    });
    try {
      const moving = repos().expenses.update(
        id,
        { vehicleId: cars.to },
        null,
        undefined,
        ctx.user.id,
        cars.from
      );
      await expect(moving).rejects.toThrow(CAR_CHANGED);
    } finally {
      locks.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.from }]);
  });
});

describe('an edit in a transaction that does not submit a car', () => {
  const description = async (id: string) =>
    ctx.sql.all('SELECT vehicle_id, description FROM expenses WHERE id = ?', [id]);

  test('refuses when the expense left the car the route read', async () => {
    const id = await expenseOn(cars.from, 1000);
    await moveBehindTheRoute(id, cars.elsewhere);
    const editing = repos().expenses.update(
      id,
      { description: 'stale edit' },
      null,
      undefined,
      ctx.user.id,
      cars.from
    );
    await expect(editing).rejects.toBeInstanceOf(ConflictError);
    await expect(editing).rejects.toThrow(CAR_CHANGED);
    expect(await description(id)).toEqual([{ vehicle_id: cars.elsewhere, description: null }]);
  });

  test('refuses when the expense leaves its car between the read and the update', async () => {
    const id = await expenseOn(cars.from, 1000);
    const check = spyOn(odometerOrder, 'assertOdometerInOrder').mockImplementationOnce(
      async (tx) => {
        await tx.update(expenses).set({ vehicleId: cars.elsewhere }).where(eq(expenses.id, id));
      }
    );
    try {
      const editing = repos().expenses.update(
        id,
        { description: 'stale edit' },
        null,
        undefined,
        ctx.user.id,
        cars.from
      );
      await expect(editing).rejects.toThrow(CAR_CHANGED);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      check.mockRestore();
    }
    expect(await description(id)).toEqual([{ vehicle_id: cars.from, description: null }]);
  });

  test('binds the car the route read in the update', async () => {
    const id = await expenseOn(cars.from, 1000);
    const trace = await traceRequest(
      () => ctx.authed('PUT', `/api/v1/expenses/${id}`, { description: 'kept', mileage: 1200 }),
      false
    );
    expect(trace.status).toBe(200);
    const update = trace.sql.find((text) => /^update "expenses"/i.test(text));
    expect(update).toContain('"expenses"."vehicle_id" = ');
    expect(await description(id)).toEqual([{ vehicle_id: cars.from, description: 'kept' }]);
  });
});
