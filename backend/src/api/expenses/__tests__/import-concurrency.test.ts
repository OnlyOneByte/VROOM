import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { repos } from '../../../app-context';
import { ConflictError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { buildImportPlan } from '../import-csv';

type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];

const USD = { seen: 'USD', fallback: 'USD' };
const NEW_YORK = 'America/New_York';
const HEADER = 'date,vehicle,category,amount';

let ctx: TestApp;
let car: { id: string; make: string; model: string; year: number; nickname: string };

beforeEach(async () => {
  ctx = await createTestApp();
  const fields = { make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' };
  car = { ...fields, id: await seedVehicle(ctx, fields) };
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function rowsOf(lines: string[]): ImportRows {
  const plan = buildImportPlan([HEADER, ...lines].join('\n'), [car], new Map(), NEW_YORK);
  return plan.rows.map((row) => ({
    ...row.expense,
    legacyClientId: row.legacyClientId,
    aliasClientId: row.aliasClientId,
  })) as ImportRows;
}

function importOf(rows: ImportRows) {
  return repos().expenses.importExpenses(rows, ctx.user.id, USD);
}

async function settled(rows: ImportRows[]) {
  return Promise.allSettled(rows.map(importOf));
}

async function expenseCount(): Promise<number> {
  const r = await ctx.sql.get<{ n: number | string }>('SELECT COUNT(*) as n FROM expenses');
  return Number(r?.n);
}

async function clientIds(): Promise<string[]> {
  const rows = await ctx.sql.all<{ client_id: string }>(
    'SELECT client_id FROM expenses ORDER BY client_id'
  );
  return rows.map((row) => row.client_id);
}

describe('overlapping imports for one account', () => {
  test('the wall-clock and offset forms of one moment store it once', async () => {
    const wallClock = rowsOf(['2024-03-15,Daily,misc,12.50']);
    const offset = rowsOf(['2024-03-15T16:00:00Z,Daily,misc,12.50']);

    const results = await settled([wallClock, offset]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await expenseCount()).toBe(1);
  });

  test('the same file sent twice at once imports its rows once', async () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `2024-03-${10 + (i % 15)},Daily,misc,${i + 1}`
    );
    const rows = rowsOf(lines);

    const results = await settled([rows, rows]);
    const imported = results.map((r) => (r.status === 'fulfilled' ? r.value.imported : -1));

    expect(imported.sort()).toEqual([0, 30]);
    expect(await expenseCount()).toBe(30);
  });

  test('two overlapping upgrade chains end with each row renamed once', async () => {
    const [a, b] = rowsOf(['2024-03-15,Daily,misc,1', '2024-03-16,Daily,misc,2']) as [
      ImportRows[number],
      ImportRows[number],
    ];
    await importOf([{ ...a, clientId: 'k0' }] as ImportRows);
    await importOf([{ ...b, clientId: 'k1' }] as ImportRows);
    const chained = [
      { ...a, clientId: 'w0', legacyClientId: 'k0', aliasClientId: undefined },
      { ...b, clientId: 'k0', legacyClientId: 'k1', aliasClientId: undefined },
    ] as ImportRows;

    const results = await settled([chained, chained]);

    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(ConflictError);
    }
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await clientIds()).toEqual(['k0', 'w0']);
  });
});
