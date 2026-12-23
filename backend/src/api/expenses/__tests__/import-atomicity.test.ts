import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { traceStatements } from '../../../db/statement-count';
import { ConflictError } from '../../../errors';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { buildImportPlan } from '../import-csv';
import { IMPORT_ROWS_PER_INSERT, IMPORT_UPGRADES_PER_UPDATE } from '../import-write';
import { DEV_REFERENCE_SHA, devImportExpenses } from './reference/import-expenses-dev';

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

const SEEDED_AT = new Date('2025-06-01T12:00:00.250Z');
const IMPORTED_AT = new Date('2025-06-01T12:00:00.600Z');
const LATER = new Date('2025-06-01T13:30:00.000Z');
const CAR = '<car>';
const MISSING_CAR = 'missing-car';
const NEW_YORK = 'America/New_York';
const NICKNAME = 'Daily';

type ImportRow = ImportRows[number];
type Currency = { seen: string; fallback: string };
type Arm = 'dev' | 'new';

interface Scenario {
  name: string;
  seed?: (car: string) => ImportRows[];
  currency?: Currency;
  storedCurrency?: string;
  importedAt?: Date;
  file: (car: string) => ImportRows;
}

function row(car: string, n: number, keys: Partial<ImportRow> = {}): ImportRow {
  return {
    id: `exp-${n}`,
    vehicleId: car,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1, 12) + n * 60_000),
    expenseAmount: 1000 + n,
    description: `row ${n}`,
    clientId: `key-${n}`,
    ...keys,
  } as ImportRow;
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

const SCENARIOS: Scenario[] = [
  { name: 'a fresh 20-row file', file: (car) => range(0, 20).map((n) => row(car, n)) },
  {
    name: 'an all-duplicate re-import',
    seed: (car) => [range(0, 20).map((n) => row(car, n))],
    file: (car) => range(0, 20).map((n) => row(car, n + 100, { clientId: `key-${n}` })),
  },
  {
    name: 'a clientId repeated within the file',
    file: (car) => [row(car, 1, { clientId: 'same' }), row(car, 2, { clientId: 'same' })],
  },
  {
    name: 'legacy-key upgrades next to fresh rows',
    seed: (car) => [range(0, 3).map((n) => row(car, n, { clientId: `legacy-${n}` }))],
    file: (car) => [
      ...range(0, 3).map((n) =>
        row(car, n + 10, { clientId: `new-${n}`, legacyClientId: `legacy-${n}` })
      ),
      ...range(20, 4).map((n) => row(car, n)),
    ],
  },
  {
    name: 'legacy-key upgrades an hour after the stored rows',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    importedAt: LATER,
    file: (car) => [row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' })],
  },
  {
    name: 'an alias key that is stored',
    seed: (car) => [[row(car, 0, { clientId: 'alias-0' })]],
    file: (car) => [row(car, 10, { clientId: 'wall-0', aliasClientId: 'alias-0' }), row(car, 11)],
  },
  {
    name: 'an alias key that an earlier row of the file upgraded to',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    file: (car) => [
      row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' }),
      row(car, 11, { clientId: 'other-0', aliasClientId: 'new-0' }),
      row(car, 12, { clientId: 'other-1', aliasClientId: 'legacy-0' }),
    ],
  },
  {
    name: 'two rows sharing one stored legacy key',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    file: (car) => [
      row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' }),
      row(car, 11, { clientId: 'new-1', legacyClientId: 'legacy-0' }),
    ],
  },
  {
    name: 'a legacy key whose current key is already stored',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' }), row(car, 1, { clientId: 'new-0' })]],
    file: (car) => [row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' })],
  },
  {
    name: 'a legacy key that is not stored',
    file: (car) => [row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' })],
  },
  {
    name: 'an upgrade chain',
    seed: (car) => [[row(car, 0, { clientId: 'k0' })], [row(car, 1, { clientId: 'k1' })]],
    file: (car) => [
      row(car, 10, { clientId: 'w0', legacyClientId: 'k0' }),
      row(car, 11, { clientId: 'k0', legacyClientId: 'k1' }),
    ],
  },
  {
    name: 'rows without a clientId',
    file: (car) => [
      row(car, 1, { clientId: null }),
      row(car, 2, { clientId: null }),
      row(car, 3, { clientId: '' }),
      row(car, 4, { clientId: undefined, legacyClientId: '', aliasClientId: '' }),
    ],
  },
  {
    name: 'a file read at another currency',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    storedCurrency: 'KWD',
    file: (car) => [row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' }), row(car, 11)],
  },
  {
    name: 'upgrades only, read at another currency',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    storedCurrency: 'KWD',
    file: (car) => [row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' })],
  },
  {
    name: 'a file read at the stored currency over the fallback',
    storedCurrency: 'KWD',
    currency: { seen: 'KWD', fallback: 'USD' },
    file: (car) => range(0, 3).map((n) => row(car, n)),
  },
  {
    name: 'a row for a missing car',
    seed: (car) => [[row(car, 0, { clientId: 'legacy-0' })]],
    file: (car) => [
      row(car, 10, { clientId: 'new-0', legacyClientId: 'legacy-0' }),
      row(MISSING_CAR, 11),
    ],
  },
  {
    name: 'an id that is already taken',
    seed: (car) => [[row(car, 0, { id: 'taken' })]],
    file: (car) => [row(car, 1), row(car, 2, { id: 'taken' })],
  },
  {
    name: 'a file over one insert batch',
    file: (car) => range(0, IMPORT_ROWS_PER_INSERT + 5).map((n) => row(car, n)),
  },
];
interface Arena {
  app: TestApp;
  car: string;
  labels?: ReadonlyMap<string, string>;
}

async function openArena(): Promise<Arena> {
  const app = await createTestApp();
  ctx = app;
  const car = await seedVehicle(app, {
    make: 'Honda',
    model: 'Civic',
    year: 2021,
    nickname: NICKNAME,
  });
  return { app, car };
}

async function storeCurrency(app: TestApp, currency: string): Promise<void> {
  await repos().preferences.getOrCreate(app.user.id);
  await app.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
    currency,
    app.user.id,
  ]);
}

async function outcomeOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return { result: await work() };
  } catch (error) {
    const failure = error as Error;
    return { error: failure.constructor.name, message: failure.message };
  }
}

function normalised(value: unknown, arena: Arena): unknown {
  if (value === arena.app.user.id) return '<user>';
  if (value === arena.car) return CAR;
  if (typeof value === 'string') return arena.labels?.get(value) ?? value;
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map((item) => normalised(item, arena));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalised(item, arena)])
    );
  }
  return value;
}

async function storedRows(arena: Arena): Promise<Record<string, unknown>[]> {
  const rows = await arena.app.sql.all<Record<string, unknown>>(
    'SELECT * FROM expenses ORDER BY client_id, id'
  );
  return rows.map((stored) => normalised(stored, arena) as Record<string, unknown>);
}

function withDevImporter<T>(arm: Arm, work: () => Promise<T>): Promise<T> {
  if (arm === 'new') return work();
  const repo = repos().expenses;
  const db = appContext().asyncDb;
  repo.importExpenses = (rows, userId, currency) => devImportExpenses(db, rows, userId, currency);
  return work().finally(() => {
    delete (repo as Partial<typeof repo>).importExpenses;
  });
}

async function runArm(arm: Arm, scenario: Scenario) {
  const arena = await openArena();
  const { app, car } = arena;
  if (scenario.storedCurrency) await storeCurrency(app, 'USD');
  const db = appContext().asyncDb;
  setSystemTime(SEEDED_AT);
  for (const rows of scenario.seed?.(car) ?? []) {
    await devImportExpenses(db, rows, app.user.id, USD);
  }
  if (scenario.storedCurrency) await storeCurrency(app, scenario.storedCurrency);
  setSystemTime(scenario.importedAt ?? IMPORTED_AT);
  const file = scenario.file(car);
  const currency = scenario.currency ?? USD;
  const outcome = await outcomeOf(() =>
    withDevImporter(arm, () => repos().expenses.importExpenses(file, app.user.id, currency))
  );
  const stored = await storedRows(arena);
  setSystemTime();
  return { outcome, stored };
}

function csvOf(count: number, from = 0): string {
  const lines = range(from, count).map(
    (n) => `2024-03-${String(1 + (n % 28)).padStart(2, '0')},${NICKNAME},misc,${n + 1}.25`
  );
  return ['date,vehicle,category,amount', ...lines].join('\n');
}

interface HttpScenario {
  name: string;
  seed?: { csv: string; underLegacyKeys: boolean; at: Date };
  csv: string;
}

const HTTP_SCENARIOS: HttpScenario[] = [
  { name: 'a fresh 20-row file', csv: csvOf(20) },
  {
    name: 'a re-import of a stored 20-row file',
    seed: { csv: csvOf(20), underLegacyKeys: false, at: SEEDED_AT },
    csv: csvOf(20),
  },
  {
    name: 'half the file stored an hour earlier under its legacy keys',
    seed: { csv: csvOf(10), underLegacyKeys: true, at: new Date(SEEDED_AT.getTime() - 3_600_000) },
    csv: csvOf(20),
  },
  {
    name: 'a file whose rows repeat one another',
    csv: [csvOf(5), csvOf(5).split('\n').slice(1).join('\n')].join('\n'),
  },
];

function seedRowsOf({ csv, underLegacyKeys }: NonNullable<HttpScenario['seed']>, car: string) {
  const vehicle = { id: car, make: 'Honda', model: 'Civic', year: 2021, nickname: NICKNAME };
  return buildImportPlan(csv, [vehicle], new Map(), NEW_YORK).rows.map((planned) => ({
    ...planned.expense,
    clientId:
      underLegacyKeys && planned.legacyClientId
        ? planned.legacyClientId
        : planned.expense?.clientId,
  })) as ImportRows;
}

function keyLabelsFor(csvs: string[], car: string): Map<string, string> {
  const vehicle = { id: car, make: 'Honda', model: 'Civic', year: 2021, nickname: NICKNAME };
  const labels = new Map<string, string>();
  for (const csv of csvs) {
    for (const { expense, legacyClientId, aliasClientId } of buildImportPlan(
      csv,
      [vehicle],
      new Map(),
      NEW_YORK
    ).rows) {
      const n = labels.size;
      for (const [kind, key] of [
        ['key', expense?.clientId],
        ['legacy', legacyClientId],
        ['alias', aliasClientId],
      ]) {
        if (key && !labels.has(key)) labels.set(key, `<${kind} ${n}>`);
      }
    }
  }
  return labels;
}

const byContent = (stored: Record<string, unknown>) =>
  JSON.stringify([stored.date, stored.expense_amount, stored.client_id]);

async function runHttpArm(arm: Arm, scenario: HttpScenario) {
  const opened = await openArena();
  const { app, car } = opened;
  const csvs = [scenario.seed?.csv ?? '', scenario.csv].filter(Boolean);
  const arena = { ...opened, labels: keyLabelsFor(csvs, car) };
  if (scenario.seed) {
    setSystemTime(scenario.seed.at);
    const seedRows = seedRowsOf(scenario.seed, car);
    await devImportExpenses(appContext().asyncDb, seedRows, app.user.id, USD);
  }
  setSystemTime(IMPORTED_AT);
  const res = await withDevImporter(arm, () =>
    app.authed('POST', '/api/v1/expenses/import', { csv: scenario.csv, timeZone: NEW_YORK })
  );
  const response = { status: res.status, body: normalised(await res.json(), arena) };
  const stored = (await storedRows(arena)).sort((a, b) => byContent(a).localeCompare(byContent(b)));
  setSystemTime();
  const ids = new Map(stored.map((stored, i) => [stored.id, `<expense ${i}>`]));
  return {
    response,
    stored: stored.map(
      (stored): Record<string, unknown> => ({ ...stored, id: ids.get(stored.id) })
    ),
  };
}

describe(`importExpenses matches dev (${DEV_REFERENCE_SHA})`, () => {
  afterEach(() => setSystemTime());

  for (const scenario of SCENARIOS) {
    test(
      scenario.name,
      async () => {
        const dev = await runArm('dev', scenario);
        const now = await runArm('new', scenario);

        expect(now).toEqual(dev);
      },
      SETUP_TIMEOUT_MS
    );
  }

  test(
    'the scenarios write, upgrade and refuse',
    async () => {
      const outcomes = [];
      for (const name of [
        'legacy-key upgrades next to fresh rows',
        'a file read at another currency',
      ]) {
        const scenario = SCENARIOS.find((candidate) => candidate.name === name) as Scenario;
        outcomes.push(await runArm('new', scenario));
      }
      const [upgraded, refused] = outcomes as [
        Awaited<ReturnType<typeof runArm>>,
        Awaited<ReturnType<typeof runArm>>,
      ];

      expect(upgraded.outcome).toEqual({ result: { imported: 4, duplicates: 3 } });
      expect(upgraded.stored.map((stored) => (stored as { client_id: string }).client_id)).toEqual([
        'key-20',
        'key-21',
        'key-22',
        'key-23',
        'new-0',
        'new-1',
        'new-2',
      ]);
      expect(refused.outcome).toMatchObject({ error: 'ConflictError' });
      expect(refused.stored).toHaveLength(1);
    },
    SETUP_TIMEOUT_MS
  );
});

describe(`POST /api/v1/expenses/import matches dev (${DEV_REFERENCE_SHA})`, () => {
  afterEach(() => setSystemTime());

  for (const scenario of HTTP_SCENARIOS) {
    test(
      scenario.name,
      async () => {
        const dev = await runHttpArm('dev', scenario);
        const now = await runHttpArm('new', scenario);

        expect(now).toEqual(dev);
      },
      SETUP_TIMEOUT_MS
    );
  }

  test(
    'the HTTP scenarios insert, skip and upgrade',
    async () => {
      const results = [];
      for (const scenario of HTTP_SCENARIOS.slice(0, 3)) {
        results.push(await runHttpArm('new', scenario));
      }
      const [fresh, again, legacy] = results.map(
        (result) =>
          (result.response.body as { data: { imported: number; duplicates: number } }).data
      );

      expect(fresh).toMatchObject({ imported: 20, duplicates: 0 });
      expect(again).toMatchObject({ imported: 0, duplicates: 20 });
      expect(legacy).toMatchObject({ imported: 10, duplicates: 10 });
      const upgradedRows = results[2]?.stored ?? [];
      const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
      expect(upgradedRows).toHaveLength(20);
      expect(new Set(upgradedRows.map((stored) => Number(stored.created_at)))).toEqual(
        new Set([seconds(SEEDED_AT) - 3600, seconds(IMPORTED_AT)])
      );
      expect(new Set(upgradedRows.map((stored) => Number(stored.updated_at)))).toEqual(
        new Set([seconds(IMPORTED_AT)])
      );
    },
    SETUP_TIMEOUT_MS
  );
});
