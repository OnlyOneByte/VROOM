// createTestApp() must run before any DB-bound import: import only the harness and bun:test.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface VehicleResponse {
  id: string;
}
interface SplitCreateResponse {
  groupId: string;
}

async function createVehicle(nickname: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/vehicles', {
    make: 'Honda',
    model: 'Civic',
    year: 2020,
    nickname,
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<VehicleResponse>>(res)).data.id;
}

async function createEvenSplit(vehicleIds: string[], totalAmount: number): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/expenses/split', {
    splitConfig: { method: 'even', vehicleIds },
    totalAmount,
    category: 'maintenance',
    date: '2026-03-01',
    description: 'Four new tyres',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<SplitCreateResponse>>(res)).data.groupId;
}

async function legs(
  groupId: string
): Promise<Array<{ vehicle_id: string; expense_amount: number; group_total: number }>> {
  return (await ctx.sql.all(
    `SELECT vehicle_id, expense_amount, group_total FROM expenses
       WHERE group_id = ? ORDER BY vehicle_id`,
    [groupId]
  )) as Array<{ vehicle_id: string; expense_amount: number; group_total: number }>;
}

describe('vehicle delete and materialized split groups', () => {
  test('the surviving leg of a two-way split keeps a group total that matches it', async () => {
    const [v1, v2] = [await createVehicle('Keeper'), await createVehicle('Doomed')];
    const groupId = await createEvenSplit([v1, v2], 100);

    expect(await legs(groupId)).toEqual(
      [
        { vehicle_id: v1, expense_amount: 5000, group_total: 10000 },
        { vehicle_id: v2, expense_amount: 5000, group_total: 10000 },
      ].sort((a, b) => a.vehicle_id.localeCompare(b.vehicle_id))
    );

    const del = await ctx.authed('DELETE', `/api/v1/vehicles/${v2}`);
    expect(del.status).toBe(200);

    const surviving = await legs(groupId);
    expect(surviving).toHaveLength(1);
    expect(surviving[0]).toEqual({ vehicle_id: v1, expense_amount: 5000, group_total: 5000 });
  });

  test('the surviving leg is stamped after the newest leg it had', async () => {
    const [v1, v2] = [await createVehicle('Keeper'), await createVehicle('Doomed')];
    const groupId = await createEvenSplit([v1, v2], 100);
    const { and, eq } = await import('drizzle-orm');
    const { appContext } = await import('../../../app-context');
    const { expenses } = await import('../../../db/schema');
    const db = appContext().asyncDb;
    const ahead = new Date(Date.now() + 86_400_000);
    await db
      .update(expenses)
      .set({ updatedAt: ahead })
      .where(and(eq(expenses.groupId, groupId), eq(expenses.vehicleId, v1)));

    const del = await ctx.authed('DELETE', `/api/v1/vehicles/${v2}`);
    expect(del.status).toBe(200);

    const [leg] = await db.select().from(expenses).where(eq(expenses.groupId, groupId));
    const storedAhead = Math.floor(ahead.getTime() / 1000) * 1000;
    expect(leg?.updatedAt?.getTime()).toBeGreaterThanOrEqual(storedAhead + 1000);
  });

  test('a later even edit re-divides the surviving total, not the pre-delete one', async () => {
    const [v1, v2] = [await createVehicle('Keeper'), await createVehicle('Doomed')];
    const groupId = await createEvenSplit([v1, v2], 100);

    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${v2}`)).status).toBe(200);

    const edit = await ctx.authed('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [v1] },
    });
    expect(edit.status).toBe(200);

    expect(await legs(groupId)).toEqual([
      { vehicle_id: v1, expense_amount: 5000, group_total: 5000 },
    ]);
  });

  test('a three-way split keeps the two survivors summing to the new total', async () => {
    const v1 = await createVehicle('A');
    const v2 = await createVehicle('B');
    const v3 = await createVehicle('C');
    const groupId = await createEvenSplit([v1, v2, v3], 90);

    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${v3}`)).status).toBe(200);

    const surviving = await legs(groupId);
    expect(surviving).toHaveLength(2);
    const sum = surviving.reduce((acc, row) => acc + row.expense_amount, 0);
    expect(sum).toBe(6000);
    for (const row of surviving) {
      expect(row.group_total).toBe(sum);
    }
  });

  test('a split group untouched by the delete keeps its original total', async () => {
    const v1 = await createVehicle('A');
    const v2 = await createVehicle('B');
    const v3 = await createVehicle('C');
    const untouched = await createEvenSplit([v1, v2], 100);
    const affected = await createEvenSplit([v1, v3], 60);

    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${v3}`)).status).toBe(200);

    for (const row of await legs(untouched)) {
      expect(row.expense_amount).toBe(5000);
      expect(row.group_total).toBe(10000);
    }
    expect(await legs(affected)).toEqual([
      { vehicle_id: v1, expense_amount: 3000, group_total: 3000 },
    ]);
  });
});
