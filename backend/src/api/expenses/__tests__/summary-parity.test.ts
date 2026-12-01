import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { type Expense, expenses } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { zonedCalendar } from '../../../utils/analytics-charts';
import { getPeriodStartDate } from '../../../utils/calculations';
import { FINANCIAL_CATEGORIES, FINANCIAL_SOURCE_TYPES } from '../../../utils/vehicle-access';
import type { ExpenseSummary } from '../repository';

type Period = '7d' | '30d' | '90d' | '1y' | 'all';
type Filters = { vehicleId?: string; period?: Period; timeZone?: string; hideFinancials?: boolean };

const DAY = 24 * 60 * 60 * 1000;
let ctx: TestApp;
let carA: string;
let carB: string;

beforeEach(async () => {
  ctx = await createTestApp();
  carA = await seedVehicle(ctx, { nickname: 'a' });
  carB = await seedVehicle(ctx, { nickname: 'b' });
  const rows: [string, string, number, number, string | null][] = [
    [carA, 'fuel', 2.5, 4000, null],
    [carA, 'maintenance', 10.5, 12000, null],
    [carA, 'financial', 12.5, 38000, 'financing'],
    [carB, 'fuel', 20.5, 3500, null],
    [carB, 'insurance', 45.5, 90000, 'insurance_term'],
    [carA, 'fuel', 100.5, 4100, null],
    [carB, 'financial', 200.5, 38000, null],
    [carA, 'maintenance', 400.5, 25000, null],
  ];
  const at = Date.now();
  await appContext()
    .asyncDb.insert(expenses)
    .values([
      ...rows.map(([vehicleId, category, days, amount, sourceType], i) => ({
        id: `summary-${i}`,
        vehicleId,
        userId: ctx.user.id,
        category,
        date: new Date(at - days * DAY),
        expenseAmount: amount,
        sourceType,
      })),
      {
        id: 'summary-month-edge',
        vehicleId: carB,
        userId: ctx.user.id,
        category: 'fuel',
        date: new Date('2024-03-31T15:00:00Z'),
        expenseAmount: 777,
      },
    ]);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function visible(row: Expense, filters: Filters): boolean {
  if (filters.vehicleId && row.vehicleId !== filters.vehicleId) return false;
  if (!filters.hideFinancials) return true;
  const financialSource = (FINANCIAL_SOURCE_TYPES as readonly (string | null)[]).includes(
    row.sourceType
  );
  const financialCategory = (FINANCIAL_CATEGORIES as readonly string[]).includes(row.category);
  return !financialSource && !financialCategory;
}

function tally<K>(map: Map<K, { amount: number; count: number }>, key: K, amount: number) {
  const bucket = map.get(key) ?? { amount: 0, count: 0 };
  bucket.amount += amount;
  bucket.count += 1;
  map.set(key, bucket);
}

function bucketsOf(rows: Expense[], start: Date | null) {
  const isOwnership = (row: Expense) =>
    (FINANCIAL_CATEGORIES as readonly string[]).includes(row.category);
  const empty = () => ({ ownershipTotal: 0, runningTotal: 0 });
  const add = (acc: { ownershipTotal: number; runningTotal: number }, row: Expense) => {
    if (isOwnership(row)) acc.ownershipTotal += row.expenseAmount;
    else acc.runningTotal += row.expenseAmount;
  };
  const now = Date.now();
  const previousStart = start ? new Date(start.getTime() - (now - start.getTime())) : null;
  const byVehicle = new Map<
    string,
    { current: ReturnType<typeof empty>; previous: ReturnType<typeof empty> }
  >();
  for (const row of rows) {
    if (previousStart && row.date < previousStart) continue;
    const entry = byVehicle.get(row.vehicleId) ?? { current: empty(), previous: empty() };
    add(start && row.date < start ? entry.previous : entry.current, row);
    byVehicle.set(row.vehicleId, entry);
  }
  const list = [...byVehicle.entries()].map(([vehicleId, entry]) => ({
    vehicleId,
    ...entry.current,
    previous: start ? entry.previous : null,
  }));
  const sum = (parts: ReturnType<typeof empty>[]) =>
    parts.reduce(
      (acc, p) => ({
        ownershipTotal: acc.ownershipTotal + p.ownershipTotal,
        runningTotal: acc.runningTotal + p.runningTotal,
      }),
      empty()
    );
  return {
    ...sum(list),
    previous: start ? sum(list.map((v) => v.previous ?? empty())) : null,
    byVehicle: list,
  };
}

function monthsBetween(first: string, last: string): number {
  const [fy, fm] = first.split('-').map(Number) as [number, number];
  const [ly, lm] = last.split('-').map(Number) as [number, number];
  return Math.max((ly - fy) * 12 + (lm - fm) + 1, 1);
}

function expected(all: Expense[], filters: Filters): ExpenseSummary {
  const rows = all.filter((row) => visible(row, filters));
  const start = getPeriodStartDate(filters.period ?? 'all');
  const inPeriod = rows.filter((row) => !start || row.date >= start);
  const calendar = zonedCalendar(filters.timeZone);
  const categories = new Map<string, { amount: number; count: number }>();
  const months = new Map<string, { amount: number; count: number }>();
  for (const row of inPeriod) {
    tally(categories, row.category, row.expenseAmount);
    tally(months, calendar.day(row.date).slice(0, 7), row.expenseAmount);
  }
  const monthlyTrend = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, bucket]) => ({ period, ...bucket }));
  const totalAmount = inPeriod.reduce((acc, row) => acc + row.expenseAmount, 0);
  const first = monthlyTrend[0]?.period;
  const last = monthlyTrend.at(-1)?.period;
  const recentStart = new Date(Date.now() - 30 * DAY);
  return {
    totalAmount,
    expenseCount: inPeriod.length,
    monthlyAverage: first && last ? totalAmount / monthsBetween(first, last) : 0,
    recentAmount: rows
      .filter((row) => row.date >= recentStart)
      .reduce((acc, row) => acc + row.expenseAmount, 0),
    categoryBreakdown: [...categories.entries()].map(([category, bucket]) => ({
      category,
      ...bucket,
    })),
    monthlyTrend,
    costBuckets: bucketsOf(rows, start),
  };
}

function normalized(summary: ExpenseSummary) {
  const byKey =
    <T>(key: (item: T) => string) =>
    (a: T, b: T) =>
      key(a).localeCompare(key(b));
  return {
    ...summary,
    categoryBreakdown: [...summary.categoryBreakdown].sort(byKey((c) => c.category)),
    costBuckets: {
      ...summary.costBuckets,
      byVehicle: [...summary.costBuckets.byVehicle].sort(byKey((v) => v.vehicleId)),
    },
  };
}

describe('expense summary', () => {
  test('matches the per-row totals for every period, zone and visibility', async () => {
    const all = await appContext()
      .asyncDb.select()
      .from(expenses)
      .where(eq(expenses.userId, ctx.user.id));
    const periods: Period[] = ['7d', '30d', '90d', '1y', 'all'];
    for (const period of periods) {
      for (const timeZone of [undefined, 'Pacific/Auckland', 'Asia/Kathmandu']) {
        for (const vehicleId of [undefined, carA, carB]) {
          for (const hideFinancials of [false, true]) {
            const filters = { period, timeZone, vehicleId, hideFinancials };
            const got = await repos().expenses.getSummary({ userId: ctx.user.id, ...filters });
            expect({ filters, summary: normalized(got) }).toEqual({
              filters,
              summary: normalized(expected(all, filters)),
            });
          }
        }
      }
    }
  });

  test('an empty account answers zeros', async () => {
    const got = await repos().expenses.getSummary({ userId: 'nobody', period: '30d' });
    expect(got).toEqual(expected([], { period: '30d' }));
  });

  test('takes one statement', async () => {
    for (const timeZone of [undefined, 'Pacific/Auckland']) {
      const { live } = await traceStatements(() =>
        repos().expenses.getSummary({ userId: ctx.user.id, period: '90d', timeZone })
      );
      expect({ timeZone, statements: live.sent.length }).toEqual({ timeZone, statements: 1 });
    }
  });
});
