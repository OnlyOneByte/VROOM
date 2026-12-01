import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { expenses, userPreferences, vehicleShares } from '../../../db/schema';
import * as auth from '../../../middleware/auth';
import * as grants from '../../../permissions/grants';
import {
  createTestApp,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import * as moneyScale from '../../settings/money-scale';

let ctx: TestApp;
let car: string;
let otherCar: string;
let strangerCar: string;
let editor: Invitee;
let viewer: Invitee;
let hidden: Invitee;
let stranger: Invitee;
let serial = 0;

const DAY = new Date('2025-03-01T12:00:00Z');

async function seedExpense(overrides: Partial<typeof expenses.$inferInsert> = {}): Promise<string> {
  const id = `edit-${++serial}`;
  await appContext()
    .asyncDb.insert(expenses)
    .values({
      id,
      vehicleId: car,
      userId: ctx.user.id,
      category: 'maintenance',
      date: DAY,
      expenseAmount: 12_000,
      description: 'oil',
      updatedAt: new Date('2025-03-01T12:00:00Z'),
      ...overrides,
    });
  return id;
}

async function hideFinancials(invitee: Invitee): Promise<void> {
  const [share] = await appContext()
    .asyncDb.select({ id: vehicleShares.id })
    .from(vehicleShares)
    .where(eq(vehicleShares.sharedWithId, invitee.id));
  const res = await ctx.authed('PUT', `/api/v1/shares/${share?.id}/financials`, { show: false });
  expect(res.status).toBe(200);
}

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'main' });
  otherCar = await seedVehicle(ctx, { nickname: 'second' });
  await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
  editor = await createInvitee(ctx, 'edit-editor');
  viewer = await createInvitee(ctx, 'edit-viewer');
  hidden = await createInvitee(ctx, 'edit-hidden');
  stranger = await createInvitee(ctx, 'edit-stranger');
  await editor.acceptShare(car, 'editor');
  await editor.acceptShare(otherCar, 'editor');
  await viewer.acceptShare(car, 'viewer');
  await hidden.acceptShare(car, 'editor');
  await hideFinancials(hidden);
  const res = await stranger.request('POST', '/api/v1/vehicles', {
    make: 'Other',
    model: 'Owner',
    year: 2020,
  });
  strangerCar = ((await res.json()) as { data: { id: string } }).data.id;
  await stranger.acceptShare(car, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function slowPath<T>(run: () => Promise<T>): Promise<T> {
  const spies = [
    spyOn(auth, 'expenseAtCheck').mockReturnValue(undefined),
    spyOn(auth, 'preferencesAtCheck').mockReturnValue(undefined),
    spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
  ];
  try {
    return await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

function comparable(id: string, status: number, body: unknown) {
  const text = JSON.stringify(body).replaceAll(id, '<id>');
  const parsed = JSON.parse(text) as { data?: Record<string, unknown> };
  if (parsed.data) {
    delete parsed.data.updatedAt;
    delete parsed.data.createdAt;
  }
  return { status, body: parsed };
}

async function edit(request: RequestFn, id: string, body: object) {
  const res = await request('PUT', `/api/v1/expenses/${id}`, body);
  return comparable(id, res.status, await res.json());
}

async function storedRow(id: string) {
  const row = await repos().expenses.findById(id);
  if (!row) return null;
  const { id: _id, updatedAt: _updatedAt, createdAt: _createdAt, ...rest } = row;
  return rest;
}

type Scenario = {
  name: string;
  seed?: Partial<typeof expenses.$inferInsert>;
  body: () => object;
};

const scenarios: Scenario[] = [
  { name: 'amount and note', body: () => ({ expenseAmount: 150, description: 'filter' }) },
  {
    name: 'matching expectedUpdatedAt',
    body: () => ({ expenseAmount: 151, expectedUpdatedAt: '2025-03-01T12:00:00.000Z' }),
  },
  {
    name: 'stale expectedUpdatedAt',
    body: () => ({ expenseAmount: 152, expectedUpdatedAt: '2025-02-01T12:00:00.000Z' }),
  },
  { name: 'move to another own car', body: () => ({ vehicleId: otherCar }) },
  { name: "move to another owner's car", body: () => ({ vehicleId: strangerCar }) },
  { name: 'mileage edit', body: () => ({ mileage: 12_345 }) },
  { name: 'fuel fields cleared off fuel', body: () => ({ category: 'maintenance', volume: 10 }) },
  {
    name: 'financial expense',
    seed: { category: 'financial' },
    body: () => ({ expenseAmount: 300 }),
  },
  {
    name: 'split child',
    seed: { groupId: 'group-1', groupTotal: 24_000, splitMethod: 'even' },
    body: () => ({ description: 'split note' }),
  },
  { name: 'empty body', body: () => ({}) },
];

describe('expense edit', () => {
  test('answers and stores exactly as the old path, for every caller and case', async () => {
    const callers: [string, () => RequestFn][] = [
      ['owner', () => ctx.authed],
      ['editor', () => editor.request],
      ['viewer', () => viewer.request],
      ['editor without financials', () => hidden.request],
      ['editor who owns another garage', () => stranger.request],
    ];
    for (const [who, request] of callers) {
      for (const scenario of scenarios) {
        const fastId = await seedExpense(scenario.seed);
        const slowId = await seedExpense(scenario.seed);
        const fast = await edit(request(), fastId, scenario.body());
        const slow = await slowPath(() => edit(request(), slowId, scenario.body()));
        const label = { who, case: scenario.name };
        expect({ ...label, ...fast }).toEqual({ ...label, ...slow });
        expect({ ...label, row: await storedRow(fastId) }).toEqual({
          ...label,
          row: await storedRow(slowId),
        });
      }
    }
  });

  test('a missing expense is a 404 on both paths', async () => {
    const fast = await edit(ctx.authed, 'no-such-expense', { expenseAmount: 1 });
    const slow = await slowPath(() => edit(ctx.authed, 'no-such-expense', { expenseAmount: 1 }));
    expect(fast).toEqual(slow);
    expect(fast.status).toBe(404);
  });

  test('a currency change after the check is refused, as before', async () => {
    const id = await seedExpense();
    const stale = spyOn(moneyScale, 'currencyAtCheck').mockReturnValue('USD');
    try {
      const res = await ctx.authed('PUT', `/api/v1/expenses/${id}`, { expenseAmount: 99 });
      expect(res.status).toBe(409);
    } finally {
      stale.mockRestore();
    }
    const [prefs] = await appContext()
      .asyncDb.select({ currency: userPreferences.currencyUnit })
      .from(userPreferences)
      .where(eq(userPreferences.userId, ctx.user.id));
    expect(prefs?.currency).toBe('JPY');
    expect((await repos().expenses.findById(id))?.expenseAmount).toBe(12_000);
  });

  test('a plain edit reads in the session statement and writes in one update', async () => {
    const id = await seedExpense();
    const trace = await traceRequest(() =>
      ctx.authed('PUT', `/api/v1/expenses/${id}`, { expenseAmount: 160, description: 'two' })
    );
    expect(trace.status).toBe(200);
    const [first, second] = trace.sql;
    expect(first).toContain('as s0');
    expect(second).toStartWith('update "expenses"');
    expect(trace.sql.slice(1).filter((q) => q.includes('"expenses"'))).toHaveLength(1);
    expect(trace.sql.some((q) => /^(begin|savepoint)/i.test(q))).toBe(false);
  });
});
