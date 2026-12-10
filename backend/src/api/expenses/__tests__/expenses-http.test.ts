import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type PaginatedEnvelope,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

interface ExpenseRow {
  id: string;
  description: string;
  category: string;
}

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function createExpense(
  vehicleId: string,
  category: string,
  amount: number,
  description: string,
  date: string
) {
  const fuelFields = category === 'fuel' ? { volume: 10, mileage: 30_000 } : {};
  const res = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category,
    expenseAmount: amount,
    date,
    description,
    ...fuelFields,
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

describe('expenses HTTP search/pagination', () => {
  test('?search= matches description across the whole result set', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(
      vehicleId,
      'maintenance',
      75,
      'Jiffy Lube oil change',
      '2026-01-10T12:00:00.000Z'
    );
    await createExpense(vehicleId, 'fuel', 45, 'Chevron gas', '2026-01-15T12:00:00.000Z');
    await createExpense(vehicleId, 'misc', 8, 'Highway toll', '2026-01-18T12:00:00.000Z');

    const res = await ctx.authed('GET', '/api/v1/expenses?search=jiffy');
    expect(res.status).toBe(200);
    const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
    expect(body.pagination.totalCount).toBe(1);
    expect(body.data[0].description).toBe('Jiffy Lube oil change');
  });

  test('?search= also matches category', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(vehicleId, 'maintenance', 75, 'oil', '2026-01-10T12:00:00.000Z');
    await createExpense(vehicleId, 'fuel', 45, 'gas', '2026-01-15T12:00:00.000Z');

    const res = await ctx.authed('GET', '/api/v1/expenses?search=mainten');
    const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
    expect(body.pagination.totalCount).toBe(1);
    expect(body.data[0].category).toBe('maintenance');
  });

  test('limit/offset paginate the full set', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    for (let i = 0; i < 5; i++) {
      const day = String(10 + i).padStart(2, '0');
      await createExpense(vehicleId, 'misc', 1 + i, `row ${i}`, `2026-02-${day}T12:00:00.000Z`);
    }

    const page1 = await ctx.authed('GET', '/api/v1/expenses?limit=2&offset=0');
    const b1 = await json<PaginatedEnvelope<ExpenseRow>>(page1);
    expect(b1.data).toHaveLength(2);
    expect(b1.pagination.totalCount).toBe(5);

    const page2 = await ctx.authed('GET', '/api/v1/expenses?limit=2&offset=2');
    const b2 = await json<PaginatedEnvelope<ExpenseRow>>(page2);
    expect(b2.data).toHaveLength(2);
    expect(b2.data[0].id).not.toBe(b1.data[0].id);
  });

  test('?startDate=&endDate= cover the user’s day in ?timeZone=, for the list and the export', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(vehicleId, 'misc', 5, 'tonga noon', '2026-03-30T23:00:00.000Z');
    await createExpense(vehicleId, 'misc', 6, 'tonga next day', '2026-03-31T11:30:00.000Z');

    const qs = '?startDate=2026-03-31&endDate=2026-03-31&timeZone=Pacific%2FTongatapu';
    const res = await ctx.authed('GET', `/api/v1/expenses${qs}`);
    const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
    expect(body.data.map((e) => e.description)).toEqual(['tonga noon']);

    const csv = await (await ctx.authed('GET', `/api/v1/expenses/export${qs}`)).text();
    expect(csv).toContain('tonga noon');
    expect(csv).not.toContain('tonga next day');
  });

  test('a full timestamp at UTC midnight is honoured verbatim, not widened to the user day', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(vehicleId, 'misc', 5, 'tonga noon', '2026-03-30T23:00:00.000Z');
    await createExpense(vehicleId, 'misc', 6, 'tonga evening', '2026-03-31T05:00:00.000Z');

    const qs =
      '?startDate=2026-03-30T12:00:00Z&endDate=2026-03-31T00:00:00Z&timeZone=Pacific%2FTongatapu';
    const res = await ctx.authed('GET', `/api/v1/expenses${qs}`);
    const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
    expect(body.data.map((e) => e.description)).toEqual(['tonga noon']);

    const csv = await (await ctx.authed('GET', `/api/v1/expenses/export${qs}`)).text();
    expect(csv).toContain('tonga noon');
    expect(csv).not.toContain('tonga evening');
  });

  test('a full startDate at UTC midnight is honoured verbatim, for the list and the export', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(vehicleId, 'misc', 5, 'tonga noon', '2026-03-30T23:00:00.000Z');
    await createExpense(vehicleId, 'misc', 6, 'tonga evening', '2026-03-31T05:00:00.000Z');

    const qs =
      '?startDate=2026-03-31T00:00:00Z&endDate=2026-03-31T12:00:00Z&timeZone=Pacific%2FTongatapu';
    const res = await ctx.authed('GET', `/api/v1/expenses${qs}`);
    const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
    expect(body.data.map((e) => e.description)).toEqual(['tonga evening']);

    const csv = await (await ctx.authed('GET', `/api/v1/expenses/export${qs}`)).text();
    expect(csv).toContain('tonga evening');
    expect(csv).not.toContain('tonga noon');
  });

  test('an unknown ?timeZone= is rejected', async () => {
    const res = await ctx.authed(
      'GET',
      '/api/v1/expenses?endDate=2026-03-31&timeZone=Mars%2FOlympus'
    );
    expect(res.status).toBe(400);
  });

  test('search is user-scoped (no cross-user leakage via the route)', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await createExpense(vehicleId, 'misc', 5, 'unique-marker-xyz', '2026-01-10T12:00:00.000Z');

    const other = await createTestApp();
    try {
      const res = await other.authed('GET', '/api/v1/expenses?search=unique-marker-xyz');
      const body = await json<PaginatedEnvelope<ExpenseRow>>(res);
      expect(body.pagination.totalCount).toBe(0);
    } finally {
      other.close();
    }
  });
});

describe('PUT /api/v1/expenses/:id — vehicle reassignment ownership', () => {
  test('reassigning an expense to a foreign vehicle is rejected with 404', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const expenseId = await createExpense(
      vehicleId,
      'misc',
      12,
      'reassign me',
      '2026-03-01T12:00:00.000Z'
    );

    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u-foreign-61', 'f61@test.invalid', 'Foreign')`
    );
    await ctx.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-foreign-61', 'u-foreign-61', 'Mazda', '3', 2020)`
    );

    const res = await ctx.authed('PUT', `/api/v1/expenses/${expenseId}`, {
      vehicleId: 'veh-foreign-61',
    });
    expect(res.status).toBe(404);

    const getRes = await ctx.authed('GET', `/api/v1/expenses/${expenseId}`);
    const body = await json<DataEnvelope<{ vehicleId: string }>>(getRes);
    expect(body.data.vehicleId).toBe(vehicleId);
  });

  test('reassigning to the user’s own second vehicle still works', async () => {
    const v1 = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const v2 = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const expenseId = await createExpense(v1, 'misc', 9, 'move to v2', '2026-03-02T12:00:00.000Z');

    const res = await ctx.authed('PUT', `/api/v1/expenses/${expenseId}`, { vehicleId: v2 });
    expect(res.status).toBe(200);
    const body = await json<DataEnvelope<{ vehicleId: string }>>(res);
    expect(body.data.vehicleId).toBe(v2);
  });

  test('a PUT that omits vehicleId still updates normally', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const expenseId = await createExpense(
      vehicleId,
      'misc',
      5,
      'before',
      '2026-03-03T12:00:00.000Z'
    );

    const res = await ctx.authed('PUT', `/api/v1/expenses/${expenseId}`, { description: 'after' });
    expect(res.status).toBe(200);
    const body = await json<DataEnvelope<{ description: string; vehicleId: string }>>(res);
    expect(body.data.description).toBe('after');
    expect(body.data.vehicleId).toBe(vehicleId);
  });
});

describe('POST /api/v1/expenses — the retired forceOverwrite path', () => {
  async function postExpense(body: Record<string, unknown>) {
    const res = await ctx.authed('POST', '/api/v1/expenses', body);
    return { res, body: await json<DataEnvelope<{ id: string; expenseAmount: number }>>(res) };
  }

  test('forceOverwrite is rejected with a 400 and leaves the stored row untouched', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const clientId = 'c51-overwrite';
    const first = await postExpense({
      vehicleId,
      category: 'misc',
      expenseAmount: 10,
      date: '2026-04-01T12:00:00.000Z',
      description: 'orig',
      clientId,
    });
    expect(first.res.status, JSON.stringify(first.body)).toBe(201);

    const stale = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'misc',
      expenseAmount: 88,
      date: '2026-04-01T12:00:00.000Z',
      description: 'resolved',
      clientId,
      forceOverwrite: true,
    });
    expect(stale.status).toBe(400);
    const error = await json<{ error: { message: string } }>(stale);
    expect(error.error.message).toContain('PUT /api/v1/expenses/:id');

    const list = await ctx.authed('GET', `/api/v1/expenses?vehicleId=${vehicleId}`);
    const listBody = await json<PaginatedEnvelope<ExpenseRow & { expenseAmount: number }>>(list);
    expect(listBody.data.map((e) => e.expenseAmount)).toEqual([10]);
  });

  test('forceOverwrite: false is the plain idempotent create', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const body = {
      vehicleId,
      category: 'misc',
      expenseAmount: 10,
      date: '2026-04-03T12:00:00.000Z',
      clientId: 'c51-false',
      forceOverwrite: false,
    };
    const first = await postExpense(body);
    expect(first.res.status, JSON.stringify(first.body)).toBe(201);

    const repeat = await postExpense({ ...body, expenseAmount: 77 });
    expect(repeat.res.status).toBe(201);
    expect(repeat.body.data.id).toBe(first.body.data.id);
    expect(repeat.body.data.expenseAmount, 'the stored row is unchanged').toBe(10);
  });

  test('a collision WITHOUT forceOverwrite is the idempotent no-op (original amount kept)', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const clientId = 'c51-noop';
    const first = await postExpense({
      vehicleId,
      category: 'misc',
      expenseAmount: 10,
      date: '2026-04-02T12:00:00.000Z',
      clientId,
    });
    expect(first.res.status).toBe(201);

    const retry = await postExpense({
      vehicleId,
      category: 'misc',
      expenseAmount: 999,
      date: '2026-04-02T12:00:00.000Z',
      clientId,
    });
    expect(retry.body.data.id).toBe(first.body.data.id);
    expect(retry.body.data.expenseAmount, 'blind retry must NOT overwrite').toBe(10);
  });
});

describe('a keep-local overwrite that switches fuel→non-fuel clears the stale fuel fields', () => {
  test('overwriting a fuel row with a maintenance edit over PUT nulls volume/fuelType and keeps the mileage', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });

    const first = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'fuel',
      expenseAmount: 40,
      date: '2026-05-03T12:00:00.000Z',
      volume: 12,
      mileage: 41000,
      fuelType: '87 (Regular)',
      clientId: 'c52-fuel-switch',
    });
    const firstBody = await json<DataEnvelope<{ id: string; mileage: number | null }>>(first);
    expect(first.status, JSON.stringify(firstBody)).toBe(201);
    expect(firstBody.data.mileage).toBe(41000);

    const resolved = await ctx.authed('PUT', `/api/v1/expenses/${firstBody.data.id}`, {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 40,
      date: '2026-05-03T12:00:00.000Z',
    });
    const resolvedBody =
      await json<
        DataEnvelope<{
          id: string;
          category: string;
          volume: number | null;
          mileage: number | null;
          fuelType: string | null;
        }>
      >(resolved);
    expect(resolved.status, JSON.stringify(resolvedBody)).toBe(200);

    expect(resolvedBody.data.id).toBe(firstBody.data.id);
    expect(resolvedBody.data.category).toBe('maintenance');
    expect(resolvedBody.data.volume, 'stale volume nulled').toBeNull();
    expect(resolvedBody.data.mileage, 'mileage kept').toBe(41000);
    expect(resolvedBody.data.fuelType, 'stale fuelType nulled').toBeNull();
  });
});
