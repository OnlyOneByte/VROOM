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
const LONDON = 'Europe/London';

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

async function storedClientIds(): Promise<string[]> {
  const rows = (await ctx.sql.all('SELECT client_id FROM expenses ORDER BY client_id')) as Array<{
    client_id: string;
  }>;
  return rows.map((r) => r.client_id);
}

const seedDaily = () =>
  seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' });

const CAR = { id: 'car', make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' };
const header = 'date,vehicle,category,amount';
const USD = { seen: 'USD', fallback: 'USD' };

describe('a time that a daylight-saving change skips', () => {
  test('a native row gets the same key in zones with different rules', async () => {
    await seedDaily();
    const csv = [header, '2024-03-10 02:30,Daily,misc,12.50'].join('\n');

    expect(await importFile({ csv, timeZone: NEW_YORK })).toMatchObject({ imported: 1 });
    expect(await importFile({ csv, timeZone: LONDON })).toMatchObject({ imported: 0 });
  });

  test('a mapped row gets the same key in zones with different rules', async () => {
    await seedDaily();
    const csv = ['Date,Cost,Car', '03/10/2024 02:30,12.50,Daily'].join('\n');
    const mapping = {
      columns: { date: 'Date', amount: 'Cost', vehicle: 'Car' },
      dateFormat: 'mdy',
      defaultCategory: 'misc',
    };

    await importFile({ csv, mapping, timeZone: NEW_YORK });
    expect(await importFile({ csv, mapping, timeZone: LONDON })).toMatchObject({ imported: 0 });
  });
});

describe('the key keeps the format stored since the time-zone-stable key shipped', () => {
  test('an ordinary wall-clock row keys on its wall time as UTC milliseconds', () => {
    const csv = [header, '2024-03-15 08:30,Daily,misc,12.50'].join('\n');
    const [row] = buildImportPlan(csv, [CAR], new Map(), NEW_YORK).rows;
    const expense = row?.expense;
    if (!expense) throw new Error('row did not parse');

    expect(expense.clientId).toBe(
      deriveImportClientId(expense, 0, `wall:${Date.UTC(2024, 2, 15, 8, 30)}`)
    );
  });

  test('a date-only row keys on noon of that day', () => {
    const csv = [header, '2024-03-15,Daily,misc,12.50'].join('\n');
    const [row] = buildImportPlan(csv, [CAR], new Map(), LOS_ANGELES).rows;
    const expense = row?.expense;
    if (!expense) throw new Error('row did not parse');

    expect(expense.clientId).toBe(
      deriveImportClientId(expense, 0, `wall:${Date.UTC(2024, 2, 15, 12)}`)
    );
  });
});

describe('without a time zone on a server that is not on UTC', () => {
  const zone = process.env['TZ'];
  afterEach(() => {
    if (zone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = zone;
  });

  test('a timed row keys on its wall time, not the server-local instant', () => {
    const csv = [header, '2024-03-15 08:30,Daily,misc,12.50'].join('\n');
    process.env['TZ'] = 'UTC';
    const onUtc = buildImportPlan(csv, [CAR]).rows[0]?.expense?.clientId;
    process.env['TZ'] = NEW_YORK;
    const onNewYork = buildImportPlan(csv, [CAR]).rows[0]?.expense?.clientId;

    expect(onNewYork).toBe(onUtc);
  });
});

describe('rows stored under the old key', () => {
  test('are moved to the new key on re-import, so a later import from another zone skips them', async () => {
    const vehicleId = await seedDaily();
    const csv = [header, '2024-03-15,Daily,misc,12.50', '2024-03-15,Daily,misc,12.50'].join('\n');
    const plan = buildImportPlan(csv, [{ ...CAR, id: vehicleId }], new Map(), NEW_YORK);
    type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];
    const oldRows = plan.rows.map((row, i) => {
      const expense = row.expense;
      if (!expense) throw new Error('row did not parse');
      return { ...expense, clientId: deriveImportClientId(expense, i) };
    }) as unknown as ImportRows;
    await repos().expenses.importExpenses(oldRows, ctx.user.id, USD);

    expect(await importFile({ csv, timeZone: NEW_YORK })).toMatchObject({
      imported: 0,
      duplicates: 2,
    });
    const newKeys = plan.rows.map((row) => row.expense?.clientId ?? '').sort();
    expect(await storedClientIds()).toEqual(newKeys);

    expect(await importFile({ csv, timeZone: LOS_ANGELES })).toMatchObject({
      imported: 0,
      duplicates: 2,
    });
  });
});

describe('a file whose later row carries the old key that an earlier row upgraded', () => {
  test('gives the same result on the first and the second import', async () => {
    const vehicleId = await seedDaily();
    const csv = [
      header,
      '2024-03-15,Daily,misc,12.50',
      '2024-03-15T16:00:00Z,Daily,misc,12.50',
    ].join('\n');
    const plan = buildImportPlan(csv, [{ ...CAR, id: vehicleId }], new Map(), NEW_YORK);
    const first = plan.rows[0]?.expense;
    if (!first) throw new Error('row did not parse');
    type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];
    const oldRow = [
      { ...first, clientId: deriveImportClientId(first, 0) },
    ] as unknown as ImportRows;
    await repos().expenses.importExpenses(oldRow, ctx.user.id, USD);

    const once = await importFile({ csv, timeZone: NEW_YORK });
    const twice = await importFile({ csv, timeZone: NEW_YORK });

    expect(once).toMatchObject({ imported: 0, duplicates: 2 });
    expect(twice).toMatchObject({ imported: 0, duplicates: 2 });
  });
});

describe('the same moment written with and without an offset in separate files', () => {
  test('re-importing the offset file after the wall-clock file adds nothing', async () => {
    await seedDaily();
    const offsetCsv = [header, '2024-03-15T08:30:00Z,Daily,misc,12.50'].join('\n');
    const wallCsv = [header, '2024-03-15 08:30,Daily,misc,12.50'].join('\n');
    const timeZone = 'UTC';

    expect(await importFile({ csv: offsetCsv, timeZone })).toMatchObject({ imported: 1 });
    expect(await importFile({ csv: wallCsv, timeZone })).toMatchObject({
      imported: 0,
      duplicates: 1,
    });
    expect(await importFile({ csv: offsetCsv, timeZone })).toMatchObject({
      imported: 0,
      duplicates: 1,
    });
    expect(await importFile({ csv: wallCsv, timeZone })).toMatchObject({
      imported: 0,
      duplicates: 1,
    });
  });

  test('importing the wall-clock file first and the offset file second adds nothing', async () => {
    await seedDaily();
    const offsetCsv = [header, '2024-03-15T12:30:00Z,Daily,misc,12.50'].join('\n');
    const wallCsv = [header, '2024-03-15 08:30,Daily,misc,12.50'].join('\n');

    expect(await importFile({ csv: wallCsv, timeZone: NEW_YORK })).toMatchObject({
      imported: 1,
    });
    expect(await importFile({ csv: offsetCsv, timeZone: NEW_YORK })).toMatchObject({
      imported: 0,
    });
  });

  test('the same holds when both files are imported in a named zone', async () => {
    await seedDaily();
    const offsetCsv = [header, '2024-03-15T12:30:00Z,Daily,misc,12.50'].join('\n');
    const wallCsv = [header, '2024-03-15 08:30,Daily,misc,12.50'].join('\n');

    expect(await importFile({ csv: offsetCsv, timeZone: NEW_YORK })).toMatchObject({
      imported: 1,
    });
    expect(await importFile({ csv: wallCsv, timeZone: NEW_YORK })).toMatchObject({
      imported: 0,
    });
    expect(await importFile({ csv: offsetCsv, timeZone: NEW_YORK })).toMatchObject({
      imported: 0,
    });
  });
});

describe('a row with an offset next to a wall-clock row at the same moment', () => {
  test('keeps one key in every zone', async () => {
    await seedDaily();
    const csv = [
      header,
      '2024-03-15 08:30,Daily,misc,12.50',
      '2024-03-15T12:30:00Z,Daily,misc,12.50',
    ].join('\n');

    expect(await importFile({ csv, timeZone: NEW_YORK })).toMatchObject({ imported: 2 });
    expect(await importFile({ csv, timeZone: LOS_ANGELES })).toMatchObject({
      imported: 0,
      duplicates: 2,
    });
  });
});
