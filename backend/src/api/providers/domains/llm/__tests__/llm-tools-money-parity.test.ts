import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../../../test-helpers/http-client';
import { createInvitee } from '../../../../../test-helpers/invitee';
import { seedVehicle } from '../../../../../test-helpers/seed';
import { termBillingMonths } from '../../../../../utils/calculations';

let ctx: TestApp;
let asB: RequestFn;

type ToolsModule = typeof import('../tools');
let tools: ToolsModule;

const PURCHASE_PRICE = 20_000;
const FUEL_ONE = 50.25;
const FUEL_TWO = 60.5;
const MAINTENANCE = 250;
const LOAN_ORIGINAL = 18_000;
const LOAN_PAYMENT = 350.75;
const INSURANCE_TOTAL = 1200.5;
const INSURANCE_MONTHLY = 100.25;
const INSURANCE_DEDUCTIBLE = 500;
const REMINDER_AMOUNT = 75.5;

const WINDOW_EXPENSES = FUEL_ONE + FUEL_TWO + MAINTENANCE;
const ALL_TIME_EXPENSES = WINDOW_EXPENSES + INSURANCE_TOTAL;
const ALL_TIME_EXPENSE_COUNT = 4;

const nowMs = Date.now();
const ago = (days: number): string => new Date(nowMs - days * 86_400_000).toISOString();
const ahead = (days: number): string => new Date(nowMs + days * 86_400_000).toISOString();
const yearStartMs = Date.UTC(new Date(nowMs).getUTCFullYear(), 0, 1);
const inThisYear = (days: number): boolean => nowMs - days * 86_400_000 >= yearStartMs;
const yearToDateExpenses = (): number =>
  (inThisYear(6) ? FUEL_ONE : 0) +
  (inThisYear(2) ? FUEL_TWO : 0) +
  (inThisYear(4) ? MAINTENANCE : 0);

function analyticsRange(): string {
  const { start, end } = tools.resolveRange('30d', nowMs);
  return `startDate=${start}&endDate=${end}`;
}

function overTheWire<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

let bEmail: string;
let bUserId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  tools = await import('../tools');
  const b = await createInvitee(ctx, 'llm-money-invitee', 'Invitee B');
  bUserId = b.id;
  bEmail = b.email;
  asB = b.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function expectCreated(res: Response, label: string): Promise<void> {
  const body = await json<unknown>(res);
  expect(res.status, `${label}: ${JSON.stringify(body)}`).toBeLessThan(300);
}

async function seedFullFixture(): Promise<string> {
  const vehicleId = await seedVehicle(ctx, {
    extra: { purchasePrice: PURCHASE_PRICE, initialMileage: 30_000, purchaseDate: ago(400) },
  });

  await expectCreated(
    await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'fuel',
      expenseAmount: FUEL_ONE,
      volume: 10,
      mileage: 30_500,
      fuelType: 'Regular',
      date: ago(6),
    }),
    'fuel 1'
  );
  await expectCreated(
    await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'fuel',
      expenseAmount: FUEL_TWO,
      volume: 12,
      mileage: 31_000,
      fuelType: 'Regular',
      date: ago(2),
    }),
    'fuel 2'
  );
  await expectCreated(
    await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: MAINTENANCE,
      mileage: 30_800,
      date: ago(4),
    }),
    'maintenance'
  );
  await expectCreated(
    await ctx.authed('POST', `/api/v1/financing/vehicles/${vehicleId}/financing`, {
      financingType: 'loan',
      provider: 'Test Bank',
      originalAmount: LOAN_ORIGINAL,
      termMonths: 60,
      startDate: ago(365),
      paymentAmount: LOAN_PAYMENT,
      paymentFrequency: 'monthly',
      apr: 4.5,
    }),
    'financing'
  );
  await expectCreated(
    await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Test Mutual',
      terms: [
        {
          startDate: ago(180),
          endDate: ahead(180),
          totalCost: INSURANCE_TOTAL,
          monthlyCost: INSURANCE_MONTHLY,
          deductibleAmount: INSURANCE_DEDUCTIBLE,
          vehicleCoverage: { vehicleIds: [vehicleId] },
        },
      ],
    }),
    'insurance'
  );
  await expectCreated(
    await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Oil change',
      type: 'expense',
      frequency: 'monthly',
      startDate: ahead(14),
      vehicleIds: [vehicleId],
      expenseCategory: 'maintenance',
      expenseAmount: REMINDER_AMOUNT,
    }),
    'reminder'
  );

  return vehicleId;
}

async function runTool<T>(name: string, args: unknown, userId = ctx.user.id): Promise<T> {
  const tool = tools.ASSISTANT_TOOLS[name];
  expect(tool, `tool ${name} must be in the allowlist`).toBeDefined();
  return overTheWire<T>(await tool.run(args, userId, nowMs));
}

async function routeData<T>(path: string): Promise<T> {
  const res = await ctx.authed('GET', path);
  const body = await json<DataEnvelope<T>>(res);
  expect(res.status, `GET ${path}: ${JSON.stringify(body)}`).toBe(200);
  if (body.data && typeof body.data === 'object' && 'coverage' in body.data) {
    const { coverage: _coverage, ...money } = body.data as Record<string, unknown>;
    return money as T;
  }
  return body.data;
}

interface ApiVehicle {
  id: string;
  purchasePrice: number | null;
  financing?: { originalAmount: number; paymentAmount: number } | null;
}

interface ApiExpenseSummary {
  totalAmount: number;
  expenseCount: number;
  monthlyAverage: number;
  recentAmount: number;
  categoryBreakdown: Array<{ category: string; amount: number }>;
  monthlyTrend: Array<{ period: string; amount: number }>;
  currency?: string;
}

interface ApiReminder {
  reminder: { id: string; expenseAmount: number | null };
}

describe('assistant tools report the SAME money as the HTTP routes (dollars, not cents)', () => {
  test('listVehicles: purchase price + embedded financing match GET /vehicles', async () => {
    await seedFullFixture();

    const toolRows = await runTool<ApiVehicle[]>('listVehicles', {});
    const routeRows = await routeData<ApiVehicle[]>('/api/v1/vehicles');

    expect(toolRows).toHaveLength(1);
    const toolRow = toolRows[0];
    const routeRow = routeRows.find((v) => v.id === toolRow.id);
    if (!routeRow) throw new Error('GET /vehicles must return the same vehicle the tool listed');

    expect(toolRow.purchasePrice).toBe(PURCHASE_PRICE);
    expect(toolRow.purchasePrice).toBe(routeRow.purchasePrice);
    expect(toolRow.financing?.originalAmount).toBe(LOAN_ORIGINAL);
    expect(toolRow.financing?.originalAmount).toBe(routeRow.financing?.originalAmount);
    expect(toolRow.financing?.paymentAmount).toBe(LOAN_PAYMENT);
    expect(toolRow.financing?.paymentAmount).toBe(routeRow.financing?.paymentAmount);
  });

  test('getExpenseSummary: every money field matches GET /expenses/summary', async () => {
    await seedFullFixture();

    const tool = await runTool<ApiExpenseSummary>('getExpenseSummary', { range: 'all' });
    const route = await routeData<ApiExpenseSummary>('/api/v1/expenses/summary?period=all');

    expect(tool.totalAmount).toBe(ALL_TIME_EXPENSES);
    expect(tool.expenseCount).toBe(ALL_TIME_EXPENSE_COUNT);
    expect(tool.categoryBreakdown.find((r) => r.category === 'fuel')?.amount).toBe(
      FUEL_ONE + FUEL_TWO
    );
    const { currency, ...routeMoney } = route;
    expect(currency).toBe('USD');
    expect(tool).toEqual(routeMoney);
  });

  test('getFuelStats: cost fields match GET /analytics/fuel-stats', async () => {
    await seedFullFixture();

    const tool = await runTool<{ averageCost: { perFillup: number | null } }>('getFuelStats', {
      range: '30d',
    });
    const route = await routeData<{ averageCost: { perFillup: number | null } }>(
      `/api/v1/analytics/fuel-stats?${analyticsRange()}`
    );

    expect(tool.averageCost.perFillup).toBeCloseTo((FUEL_ONE + FUEL_TWO) / 2, 2);
    expect(tool).toEqual(route);
  });

  test('getAnalyticsSummary: quick-stats + fuel-stats money match GET /analytics/summary', async () => {
    await seedFullFixture();

    const tool = await runTool<{ quickStats: { ytdSpending: number } }>('getAnalyticsSummary', {
      range: '30d',
    });
    const route = await routeData<{ quickStats: { ytdSpending: number } }>(
      `/api/v1/analytics/summary?${analyticsRange()}`
    );

    expect(tool.quickStats.ytdSpending).toBeCloseTo(yearToDateExpenses(), 2);
    expect(tool).toEqual(route);
  });

  test('getCrossVehicle: per-vehicle totals match GET /analytics/cross-vehicle', async () => {
    await seedFullFixture();

    const tool = await runTool<{ vehicleCostComparison: Array<{ totalCost: number }> }>(
      'getCrossVehicle',
      { range: '30d' }
    );
    const route = await routeData<{ vehicleCostComparison: Array<{ totalCost: number }> }>(
      `/api/v1/analytics/cross-vehicle?${analyticsRange()}`
    );

    expect(tool.vehicleCostComparison[0]?.totalCost).toBeCloseTo(WINDOW_EXPENSES, 2);
    expect(tool).toEqual(route);
  });

  test('getFinancingState: balances + payments match GET /analytics/financing', async () => {
    await seedFullFixture();

    const tool = await runTool<{ summary: { totalMonthlyPayments: number } }>(
      'getFinancingState',
      {}
    );
    const route = await routeData<{ summary: { totalMonthlyPayments: number } }>(
      '/api/v1/analytics/financing'
    );

    expect(tool.summary.totalMonthlyPayments).toBeCloseTo(LOAN_PAYMENT, 2);
    expect(tool).toEqual(route);
  });

  test('getInsuranceState: premiums match GET /analytics/insurance', async () => {
    await seedFullFixture();

    const tool = await runTool<{ summary: { totalMonthlyPremiums: number } }>(
      'getInsuranceState',
      {}
    );
    const route = await routeData<{ summary: { totalMonthlyPremiums: number } }>(
      '/api/v1/analytics/insurance'
    );

    const billedMonths = termBillingMonths(new Date(ago(180)), new Date(ahead(180)));
    expect(tool.summary.totalMonthlyPremiums).toBeCloseTo(INSURANCE_TOTAL / billedMonths, 2);
    expect(tool).toEqual(route);
  });

  test('getUpcomingReminders: templated expense amount matches GET /reminders', async () => {
    await seedFullFixture();

    const tool = await runTool<ApiReminder[]>('getUpcomingReminders', {});
    const route = await routeData<ApiReminder[]>('/api/v1/reminders?isActive=true');

    expect(tool).toHaveLength(1);
    expect(tool[0].reminder.expenseAmount).toBe(REMINDER_AMOUNT);
    expect(tool).toEqual(route);
  });
});

describe('assistant tools scope a shared vehicle to the OWNER books, like the routes', () => {
  async function share(vehicleId: string, level: 'viewer' | 'editor'): Promise<void> {
    const invite = await ctx.authed('POST', '/api/v1/shares', { vehicleId, email: bEmail, level });
    const body = await json<DataEnvelope<{ id: string }>>(invite);
    expect(invite.status, JSON.stringify(body)).toBeLessThan(300);
    expect((await asB('POST', `/api/v1/shares/${body.data.id}/accept`)).status).toBe(200);
    const allowed = await ctx.authed('PUT', '/api/v1/overrides', {
      userId: bUserId,
      scope: 'vehicle',
      scopeId: vehicleId,
      permission: 'vehicle.assistant.use',
      effect: 'allow',
    });
    expect(allowed.status).toBe(200);
  }

  async function routeDataAsB<T>(path: string): Promise<T> {
    const res = await asB('GET', path);
    const body = await json<DataEnvelope<T>>(res);
    expect(res.status, `B GET ${path}: ${JSON.stringify(body)}`).toBe(200);
    return body.data;
  }

  test("getExpenseSummary for a sharee matches the sharee's own GET /expenses/summary", async () => {
    const vehicleId = await seedFullFixture();
    await share(vehicleId, 'editor');

    const tool = await runTool<ApiExpenseSummary>(
      'getExpenseSummary',
      { range: 'all', vehicleId },
      bUserId
    );
    const route = await routeDataAsB<ApiExpenseSummary>(
      `/api/v1/expenses/summary?vehicleId=${vehicleId}&period=all`
    );

    expect(tool.expenseCount).toBe(ALL_TIME_EXPENSE_COUNT - 1);
    expect(tool.totalAmount).toBe(WINDOW_EXPENSES);
    const { currency, ...routeMoney } = route;
    expect(currency).toBe('USD');
    expect(tool).toEqual(routeMoney);
  });

  test("getFuelStats for a sharee matches the sharee's own GET /analytics/fuel-stats", async () => {
    const vehicleId = await seedFullFixture();
    await share(vehicleId, 'viewer');

    const tool = await runTool<{
      fillups: { total: number };
      averageCost: { perFillup: number | null };
    }>('getFuelStats', { range: '30d', vehicleId }, bUserId);
    const route = await routeDataAsB<{
      fillups: { total: number };
      averageCost: { perFillup: number | null };
    }>(`/api/v1/analytics/fuel-stats?${analyticsRange()}&vehicleId=${vehicleId}`);

    expect(tool.averageCost.perFillup).toBeCloseTo((FUEL_ONE + FUEL_TWO) / 2, 2);
    expect(tool).toEqual(route);
  });
});
