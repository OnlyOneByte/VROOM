import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { repos } from '../../../app-context';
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
import { seedVehicle } from '../../../test-helpers/seed';

const CAR_CHANGED = 'This car changed owners or was removed while saving. Reload and try again.';
const VEHICLE_LOCK = /select 1 from "vehicles" where "vehicles"\."id" = \$\d+/g;

let ctx: TestApp;
let cars: { from: string; to: string; elsewhere: string };

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    "INSERT INTO users (id, email, display_name) VALUES ('other', 'o@test.invalid', 'O')"
  );
  cars = {
    from: await seedVehicle(ctx, { nickname: 'From' }),
    to: await seedVehicle(ctx, { nickname: 'To' }),
    elsewhere: await seedVehicle(ctx, { nickname: 'Elsewhere' }),
  };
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
    const owns = spyOn(rowLocks, 'ownsCars');
    try {
      const trace = await traceRequest(
        () => ctx.authed('PUT', `/api/v1/expenses/${id}`, { vehicleId: cars.to }),
        false
      );
      expect(trace.status).toBe(200);
      expect(owns.mock.calls.map(([ids, owner]) => [ids, owner])).toEqual([
        [[cars.from, cars.to], ctx.user.id],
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
    try {
      const trace = await traceRequest(
        () => ctx.authed('PUT', `/api/v1/expenses/${id}`, { vehicleId: cars.to, mileage: 1200 }),
        false
      );
      expect(trace.status).toBe(200);
      expect(locks.mock.calls.map(([, ids]) => [...ids].sort())).toEqual([
        [cars.from, cars.to].sort(),
      ]);
      if (ON_POSTGRES) {
        const carLocks = trace.sql.filter((text) => /for no key update/i.test(text));
        expect(carLocks[0]?.match(VEHICLE_LOCK)).toHaveLength(2);
      }
      const update = trace.sql.find((text) => /^update "expenses"/i.test(text));
      expect(update).toContain('"expenses"."vehicle_id" = ');
    } finally {
      locks.mockRestore();
    }
    expect(await carOf(id)).toEqual([{ vehicle_id: cars.to }]);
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
