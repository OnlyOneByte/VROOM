import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { traceStatements } from '../../../db/statement-count';
import { ConflictError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { buildImportPlan } from '../import-csv';
import { IMPORT_ROWS_PER_INSERT, IMPORT_UPGRADES_PER_UPDATE } from '../import-write';

type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];

const USD = { seen: 'USD', fallback: 'USD' };

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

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

async function updatedAts(): Promise<string[]> {
  const rows = await ctx.sql.all<{ updated_at: unknown }>(
    'SELECT updated_at FROM expenses ORDER BY client_id'
  );
  return rows.map((row) => String(row.updated_at));
}

function rowsFor(vehicleId: string, count: number, prefix = 'row'): ImportRows {
  return Array.from({ length: count }, (_, i) => ({
    vehicleId,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1, 12) + i * 60_000),
    expenseAmount: 1000 + i,
    description: `${prefix} ${i}`,
    clientId: `${prefix}-${i}`,
  })) as ImportRows;
}

function poisoned(rows: ImportRows, at: number): ImportRows {
  return rows.map((row, i) => (i === at ? { ...row, vehicleId: 'nonexistent-vehicle-id' } : row));
}

async function importFails(rows: ImportRows, currency = USD): Promise<unknown> {
  try {
    await repos().expenses.importExpenses(rows, ctx.user.id, currency);
  } catch (error) {
    return error;
  }
  return null;
}

describe('importExpenses atomicity', () => {
  test('an FK failure on one row of a single-batch file keeps none of its rows', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    expect(await expenseCount()).toBe(0);

    const error = await importFails(poisoned(rowsFor(vehicleId, 5), 4));

    expect(error, 'the FK violation should surface as a throw').not.toBeNull();
    expect(await expenseCount(), 'the one statement wrote nothing').toBe(0);
  });

  test('a failure in a later batch rolls back the batches that already inserted', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const rows = rowsFor(vehicleId, IMPORT_ROWS_PER_INSERT * 2 + 10);

    const { result: error, live } = await traceStatements(() =>
      importFails(poisoned(rows, IMPORT_ROWS_PER_INSERT * 2 + 3))
    );
    const inserts = live.sent.filter((text) => /^\s*insert into "expenses"/i.test(text));

    expect(error).not.toBeNull();
    expect(inserts, 'batches 1 and 2 were sent before batch 3 failed').toHaveLength(3);
    expect(await expenseCount()).toBe(0);
  });

  test('an insert failure after the upgrades undoes the legacy-key upgrades', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await repos().expenses.importExpenses(rowsFor(vehicleId, 3, 'legacy'), ctx.user.id, USD);
    const upgrades = rowsFor(vehicleId, 3, 'current').map((row, i) => ({
      ...row,
      legacyClientId: `legacy-${i}`,
    }));
    const fresh = poisoned(rowsFor(vehicleId, IMPORT_ROWS_PER_INSERT + 5, 'fresh'), 2);
    const before = await updatedAts();

    const error = await importFails([...upgrades, ...fresh] as ImportRows);

    expect(error).not.toBeNull();
    expect(await clientIds()).toEqual(['legacy-0', 'legacy-1', 'legacy-2']);
    expect(await updatedAts()).toEqual(before);
  });

  test('a clientId repeated WITHIN one file is counted as a duplicate, not inserted twice', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const [one, two] = rowsFor(vehicleId, 2) as [ImportRows[number], ImportRows[number]];
    const rows = [
      { ...one, clientId: 'repeated-within-file' },
      { ...two, clientId: 'repeated-within-file' },
    ] as ImportRows;

    const first = await repos().expenses.importExpenses(rows, ctx.user.id, USD);
    expect(first).toEqual({ imported: 1, duplicates: 1 });
    expect(await expenseCount()).toBe(1);

    const second = await repos().expenses.importExpenses(rows, ctx.user.id, USD);
    expect(second).toEqual({ imported: 0, duplicates: 2 });
    expect(await expenseCount()).toBe(1);
  });
});

describe('importExpenses batching', () => {
  test('imports 5000 rows in one go and counts a re-import as duplicates', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const rows = rowsFor(vehicleId, 5000);

    expect(await repos().expenses.importExpenses(rows, ctx.user.id, USD)).toEqual({
      imported: 5000,
      duplicates: 0,
    });
    expect(await expenseCount()).toBe(5000);

    expect(await repos().expenses.importExpenses(rows, ctx.user.id, USD)).toEqual({
      imported: 0,
      duplicates: 5000,
    });
    expect(await expenseCount()).toBe(5000);
  }, 60_000);

  test('the import route takes a 5000-row file', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const lines = Array.from(
      { length: 5000 },
      (_, i) => `2024-01-01T${String(i % 24).padStart(2, '0')}:00:00Z,${vehicleId},misc,${i + 1}`
    );
    const csv = ['date,vehicle,category,amount', ...lines].join('\n');

    const res = await ctx.authed('POST', '/api/v1/expenses/import', { csv });
    const body = (await res.json()) as { data: { imported: number; duplicates: number } };

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ imported: 5000, duplicates: 0 });
    expect(await expenseCount()).toBe(5000);
  }, 60_000);

  test('sends one insert per batch, plus one read of the stored keys', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const count = IMPORT_ROWS_PER_INSERT * 3 + 1;
    const { live } = await traceStatements(() =>
      repos().expenses.importExpenses(rowsFor(vehicleId, count), ctx.user.id, USD)
    );
    const inserts = live.sent.filter((text) => /^\s*insert into "expenses"/i.test(text));
    const reads = live.sent.filter((text) => /^\s*select "client_id"/i.test(text));

    expect(inserts).toHaveLength(4);
    expect(reads).toHaveLength(1);
    expect(await expenseCount()).toBe(count);
  }, 60_000);

  test('upgrades legacy keys with one update per batch of upgrades', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const count = IMPORT_UPGRADES_PER_UPDATE + 7;
    await repos().expenses.importExpenses(rowsFor(vehicleId, count, 'legacy'), ctx.user.id, USD);
    const rows = rowsFor(vehicleId, count, 'current').map((row, i) => ({
      ...row,
      legacyClientId: `legacy-${i}`,
    })) as ImportRows;

    const { result, live } = await traceStatements(() =>
      repos().expenses.importExpenses(rows, ctx.user.id, USD)
    );
    const updates = live.sent.filter((text) => /^\s*update "expenses"/i.test(text));

    expect(result).toEqual({ imported: 0, duplicates: count });
    expect(updates).toHaveLength(2);
    const ids = await clientIds();
    expect(ids).toHaveLength(count);
    expect(ids.every((id) => id.startsWith('current-'))).toBe(true);
  }, 60_000);

  for (const storedOrder of [
    ['k0', 'k1'],
    ['k1', 'k0'],
  ]) {
    test(`an upgrade that takes a key another upgrade frees still lands (stored ${storedOrder})`, async () => {
      const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
      const [a, b] = rowsFor(vehicleId, 2) as [ImportRows[number], ImportRows[number]];
      for (const key of storedOrder) {
        const row = { ...(key === 'k0' ? a : b), clientId: key };
        await repos().expenses.importExpenses([row] as ImportRows, ctx.user.id, USD);
      }
      const chained = [
        { ...a, clientId: 'w0', legacyClientId: 'k0' },
        { ...b, clientId: 'k0', legacyClientId: 'k1' },
      ] as ImportRows;

      const result = await repos().expenses.importExpenses(chained, ctx.user.id, USD);

      expect(result).toEqual({ imported: 0, duplicates: 2 });
      expect(await clientIds()).toEqual(['k0', 'w0']);
    });
  }

  test('re-imports a wall-clock and offset pair stored under their legacy keys', async () => {
    const fields = { make: 'Honda', model: 'Civic', year: 2021, nickname: 'Daily' };
    const car = { ...fields, id: await seedVehicle(ctx, fields) };
    const csv = [
      'date,vehicle,category,amount',
      '2024-03-15,Daily,misc,12.50',
      '2024-03-15T16:00:00Z,Daily,misc,12.50',
    ].join('\n');
    const timeZone = 'America/New_York';
    for (const row of buildImportPlan(csv, [car], new Map(), timeZone).rows) {
      const stored = { ...row.expense, clientId: row.legacyClientId ?? row.expense?.clientId };
      await repos().expenses.importExpenses([stored] as ImportRows, ctx.user.id, USD);
    }

    const res = await ctx.authed('POST', '/api/v1/expenses/import', { csv, timeZone });
    const body = (await res.json()) as { data: { imported: number; duplicates: number } };

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ imported: 0, duplicates: 2 });
    expect(await expenseCount()).toBe(2);
  });

  test('a unique index the insert does not target fails as a conflict and keeps nothing', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const [first, ...rest] = rowsFor(vehicleId, 3, 'taken') as ImportRows;
    await repos().expenses.importExpenses(
      [{ ...first, id: 'taken-id' }] as ImportRows,
      ctx.user.id,
      USD
    );
    const clash = rest.map((row, i) => (i === 1 ? { ...row, id: 'taken-id' } : row));

    const error = await importFails(clash as ImportRows);

    expect(error).toBeInstanceOf(ConflictError);
    expect(await expenseCount()).toBe(1);
  });

  test('a single batch reads the keys and inserts inside one locked transaction', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const { live } = await traceStatements(() =>
      repos().expenses.importExpenses(rowsFor(vehicleId, 20), ctx.user.id, USD)
    );
    const steps = live.sent.map((text) =>
      /pg_advisory_xact_lock/.test(text) ? 'lock' : text.trim().split(/\s/)[0]?.toLowerCase()
    );
    const roundTrips = live.sent.length - live.riders.length;

    if (ACTIVE_DIALECT === 'pg') {
      expect(steps).toEqual(['begin', 'lock', 'with', 'commit']);
      expect(roundTrips, 'BEGIN, the lock, the key read and the write ride together').toBe(1);
    } else {
      expect(steps).toEqual(['begin', 'select', 'insert', 'commit']);
    }
    expect(await expenseCount()).toBe(20);
  });

  test('a re-import of a stored file still waits for the import lock', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const rows = rowsFor(vehicleId, 20);
    await repos().expenses.importExpenses(rows, ctx.user.id, USD);

    const { result, live } = await traceStatements(() =>
      repos().expenses.importExpenses(rows, ctx.user.id, USD)
    );
    const locks = live.sent.filter((text) => /pg_advisory_xact_lock/.test(text));

    expect(result).toEqual({ imported: 0, duplicates: 20 });
    expect(locks).toHaveLength(ACTIVE_DIALECT === 'pg' ? 1 : 0);
  });

  test('a file whose clientId is another row legacy key keeps the stepwise transaction', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const [a, b] = rowsFor(vehicleId, 2) as [ImportRows[number], ImportRows[number]];
    const chained = [
      { ...a, clientId: 'w0', legacyClientId: 'k0' },
      { ...b, clientId: 'k0', legacyClientId: 'k1' },
    ] as ImportRows;

    const { live } = await traceStatements(() =>
      repos().expenses.importExpenses(chained, ctx.user.id, USD)
    );

    expect(live.sent[0]?.trim().split(/\s/)[0]?.toLowerCase()).toBe('begin');
    expect(live.riders).toHaveLength(0);
  });
});

describe('importExpenses currency guard', () => {
  async function switchCurrency(currency: string): Promise<void> {
    await repos().preferences.getOrCreate(ctx.user.id);
    await ctx.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
      currency,
      ctx.user.id,
    ]);
  }

  test('refuses a single-batch file read at another currency', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await switchCurrency('KWD');

    const error = await importFails(rowsFor(vehicleId, 3));

    expect(error).toBeInstanceOf(ConflictError);
    expect(await expenseCount()).toBe(0);
  });

  test('refuses a multi-batch file read at another currency and keeps nothing', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await switchCurrency('KWD');

    const error = await importFails(rowsFor(vehicleId, IMPORT_ROWS_PER_INSERT + 5));

    expect(error).toBeInstanceOf(ConflictError);
    expect(await expenseCount()).toBe(0);
  });

  test('imports when the stored currency matches the one the file was read at', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await switchCurrency('KWD');

    const result = await repos().expenses.importExpenses(rowsFor(vehicleId, 3), ctx.user.id, {
      seen: 'KWD',
      fallback: 'USD',
    });

    expect(result).toEqual({ imported: 3, duplicates: 0 });
  });
});
