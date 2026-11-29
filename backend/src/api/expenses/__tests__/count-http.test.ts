import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

type Counted = DataEnvelope<{ expenseCount: number }>;

let ctx: TestApp;
let asB: RequestFn;
let bEmail: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const b = await createInvitee(ctx, 'count-invitee', 'Reader B');
  bEmail = b.email;
  asB = b.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function addExpense(request: RequestFn, vehicleId: string, category = 'misc') {
  const res = await request('POST', '/api/v1/expenses', {
    vehicleId,
    category,
    expenseAmount: 10,
    date: '2026-02-01T12:00:00.000Z',
  });
  expect(res.status).toBe(201);
}

async function countOf(request: RequestFn, query = '') {
  const res = await request('GET', `/api/v1/expenses/count${query}`);
  expect(res.status).toBe(200);
  return (await json<Counted>(res)).data.expenseCount;
}

async function summaryCountOf(request: RequestFn, query = '') {
  const res = await request('GET', `/api/v1/expenses/summary${query}`);
  return (await json<Counted>(res)).data.expenseCount;
}

async function shareWith(vehicleId: string, level: 'viewer' | 'editor') {
  const invite = await ctx.authed('POST', '/api/v1/shares', {
    vehicleId,
    email: bEmail,
    level,
  });
  const inviteId = (await json<DataEnvelope<{ id: string }>>(invite)).data.id;
  expect((await asB('POST', `/api/v1/shares/${inviteId}/accept`)).status).toBe(200);
}

describe('GET /expenses/count', () => {
  test('counts all of the caller own expenses and only the named vehicle when scoped', async () => {
    const v1 = await seedVehicle(ctx, {
      make: 'Toyota',
      model: 'Camry',
      year: 2021,
    });
    const v2 = await seedVehicle(ctx, {
      make: 'Honda',
      model: 'Civic',
      year: 2022,
    });
    await addExpense(ctx.authed, v1);
    await addExpense(ctx.authed, v1, 'maintenance');
    await addExpense(ctx.authed, v2);

    expect(await countOf(ctx.authed)).toBe(3);
    expect(await countOf(ctx.authed, `?vehicleId=${v1}`)).toBe(2);
    expect(await countOf(ctx.authed)).toBe(await summaryCountOf(ctx.authed, '?period=all'));
  });

  test('is zero for a new account', async () => {
    expect(await countOf(ctx.authed)).toBe(0);
  });

  test('another account all-vehicles count leaves out a car shared with it', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Shared',
      model: 'Car',
      year: 2021,
    });
    await addExpense(ctx.authed, vehicleId);
    await shareWith(vehicleId, 'editor');

    expect(await countOf(asB)).toBe(0);
    expect(await countOf(ctx.authed)).toBe(1);
  });

  test('a member scoped to a shared car gets the same count as its summary', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Shared',
      model: 'Car',
      year: 2021,
    });
    await addExpense(ctx.authed, vehicleId);
    await addExpense(ctx.authed, vehicleId, 'financial');
    await shareWith(vehicleId, 'viewer');

    const query = `?vehicleId=${vehicleId}`;
    expect(await countOf(asB, query)).toBe(await summaryCountOf(asB, query));
    expect(await countOf(asB, query)).toBeGreaterThan(0);
  });

  test('a vehicle the caller cannot read is 404', async () => {
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('u2cnt', 'cnt@x.com', 'Other')`
    );
    await ctx.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v2cnt', 'u2cnt', 'Honda', 'Civic', 2020)`
    );
    const res = await ctx.authed('GET', '/api/v1/expenses/count?vehicleId=v2cnt');
    expect(res.status).toBe(404);
  });
});
