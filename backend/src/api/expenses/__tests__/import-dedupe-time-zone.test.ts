import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { repos } from '../../../app-context';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { buildImportPlan, deriveImportClientId } from '../import-csv';

const NEW_YORK = 'America/New_York';
const LOS_ANGELES = 'America/Los_Angeles';
const USD = { seen: 'USD', fallback: 'USD' };

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type ImportResult = { imported: number; duplicates: number };

async function importFile(body: Record<string, unknown>): Promise<ImportResult> {
  const res = await ctx.authed('POST', '/api/v1/expenses/import', body);
  const parsed = await json<{ data: ImportResult }>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(200);
  return parsed.data;
}

async function expenseCount(): Promise<number> {
  const r = (await ctx.sql.get('SELECT COUNT(*) as n FROM expenses')) as { n: number };
  return r.n;
}

const seedDaily = () =>
  seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' });

describe('re-importing a file from another time zone', () => {
  test('a date-only row is not imported twice', async () => {
    await seedDaily();
    const csv = ['date,vehicle,category,amount', '2024-03-15,Daily,misc,12.50'].join('\n');

    expect(await importFile({ csv, timeZone: NEW_YORK })).toMatchObject({ imported: 1 });
    expect(await importFile({ csv, timeZone: LOS_ANGELES })).toMatchObject({
      imported: 0,
      duplicates: 1,
    });
    expect(await expenseCount()).toBe(1);
  });

  test('a row with a time and no offset is not imported twice', async () => {
    await seedDaily();
    const csv = ['date,vehicle,category,amount', '2024-03-15 08:30,Daily,misc,12.50'].join('\n');

    await importFile({ csv, timeZone: NEW_YORK });
    expect(await importFile({ csv, timeZone: LOS_ANGELES })).toMatchObject({ imported: 0 });
    expect(await expenseCount()).toBe(1);
  });

  test('a mapped day-first row is not imported twice', async () => {
    await seedDaily();
    const csv = ['Date,Cost,Car', '15/03/2024 08:30,12.50,Daily'].join('\n');
    const mapping = {
      columns: { date: 'Date', amount: 'Cost', vehicle: 'Car' },
      dateFormat: 'dmy',
      defaultCategory: 'misc',
    };

    await importFile({ csv, mapping, timeZone: NEW_YORK });
    expect(await importFile({ csv, mapping, timeZone: LOS_ANGELES })).toMatchObject({
      imported: 0,
    });
    expect(await expenseCount()).toBe(1);
  });

  test('a row with an explicit offset is still one instant in every zone', async () => {
    await seedDaily();
    const csv = ['date,vehicle,category,amount', '2024-03-15T08:30:00Z,Daily,misc,12.50'].join(
      '\n'
    );

    await importFile({ csv, timeZone: NEW_YORK });
    expect(await importFile({ csv, timeZone: LOS_ANGELES })).toMatchObject({ imported: 0 });
    expect(await expenseCount()).toBe(1);
  });

  test('the same day imported in two zones but different rows are both kept', async () => {
    await seedDaily();
    const first = ['date,vehicle,category,amount', '2024-03-15,Daily,misc,12.50'].join('\n');
    const second = ['date,vehicle,category,amount', '2024-03-16,Daily,misc,12.50'].join('\n');

    await importFile({ csv: first, timeZone: NEW_YORK });
    expect(await importFile({ csv: second, timeZone: LOS_ANGELES })).toMatchObject({
      imported: 1,
    });
    expect(await expenseCount()).toBe(2);
  });
});

describe('files imported before the time-zone-stable key', () => {
  test('a row stored under the old key is a duplicate when the file is imported again', async () => {
    const vehicleId = await seedDaily();
    const csv = [
      'date,vehicle,category,amount',
      '2024-03-15,Daily,misc,12.50',
      '2024-03-15,Daily,misc,12.50',
    ].join('\n');
    const vehicles = [
      { id: vehicleId, make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' },
    ];
    const plan = buildImportPlan(csv, vehicles, new Map(), NEW_YORK);
    type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];
    const oldRows = plan.rows.map((row, i) => {
      const expense = row.expense;
      if (!expense) throw new Error('row did not parse');
      return { ...expense, clientId: deriveImportClientId(expense, i) };
    }) as unknown as ImportRows;
    await repos().expenses.importExpenses(oldRows, ctx.user.id, USD);
    expect(await expenseCount()).toBe(2);

    expect(await importFile({ csv, timeZone: NEW_YORK })).toMatchObject({
      imported: 0,
      duplicates: 2,
    });
    expect(await expenseCount()).toBe(2);
  });

  test('new imports store a key that differs from the old one only for wall-clock rows', () => {
    const vehicles = [{ id: 'car', make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' }];
    const csv = [
      'date,vehicle,category,amount',
      '2024-03-15,Daily,misc,12.50',
      '2024-03-15T08:30:00Z,Daily,misc,12.50',
    ].join('\n');
    const [floating, absolute] = buildImportPlan(csv, vehicles, new Map(), NEW_YORK).rows;
    const oldKey = (row: typeof floating) =>
      row?.expense ? deriveImportClientId(row.expense, 0) : undefined;

    expect(floating?.expense?.clientId).not.toBe(oldKey(floating));
    expect(floating?.legacyClientId).toBe(oldKey(floating));
    expect(absolute?.expense?.clientId).toBe(oldKey(absolute));
    expect(absolute?.legacyClientId).toBeUndefined();
  });
});
