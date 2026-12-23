import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { type SQL, sql } from 'drizzle-orm';
import type { AppContext } from '../../../app-context';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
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
afterEach(() => {
  setSystemTime();
  ctx.close();
});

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

type Pipeline = (lock: SQL, write: SQL) => Promise<Record<string, unknown>[]>;

const LOCK_WAIT_MS = 1500;

async function withLockWait<T>(work: () => Promise<T>): Promise<T> {
  const db = appContext().asyncDb as unknown as { pipeline: Pipeline };
  const pipeline = db.pipeline;
  db.pipeline = (lock, write) =>
    pipeline(sql`select pg_sleep(${LOCK_WAIT_MS / 1000}) from (${lock}) as held`, write);
  try {
    return await work();
  } finally {
    db.pipeline = pipeline;
  }
}

async function stampsOf(clientId: string): Promise<{ created: number; updated: number }> {
  const stamps = await ctx.sql.get<{ created_at: unknown; updated_at: unknown }>(
    'SELECT created_at, updated_at FROM expenses WHERE client_id = ?',
    [clientId]
  );
  return { created: Number(stamps?.created_at), updated: Number(stamps?.updated_at) };
}

async function preferenceRowLocker(): Promise<string> {
  const row = await ctx.sql.get<{ locker: string }>(
    'SELECT xmax::text AS locker FROM user_preferences WHERE user_id = ?',
    [ctx.user.id]
  );
  return String(row?.locker);
}

describe.skipIf(ACTIVE_DIALECT !== 'pg')('the one-pipeline import on Postgres', () => {
  test(
    'stamps the rows with the time the import lock was granted, not the time it was sent',
    async () => {
      const [stored, fresh] = rowsOf(['2024-03-15,Daily,misc,1', '2024-03-16,Daily,misc,2']) as [
        ImportRows[number],
        ImportRows[number],
      ];
      setSystemTime(new Date(Date.now() - 3_600_000));
      await importOf([{ ...stored, clientId: 'legacy-0' }] as ImportRows);
      setSystemTime();
      const file = [
        { ...stored, clientId: 'new-0', legacyClientId: 'legacy-0', aliasClientId: undefined },
        { ...fresh, clientId: 'fresh-0', legacyClientId: undefined, aliasClientId: undefined },
      ] as ImportRows;

      const sentAt = Date.now();
      const result = await withLockWait(() => importOf(file));
      const doneAt = Date.now();

      const granted = Math.floor((sentAt + LOCK_WAIT_MS) / 1000);
      const done = Math.floor(doneAt / 1000);
      expect(granted).toBeGreaterThan(Math.floor(sentAt / 1000));
      expect(result).toEqual({ imported: 1, duplicates: 1 });
      const upgraded = await stampsOf('new-0');
      const inserted = await stampsOf('fresh-0');
      for (const stamp of [upgraded.updated, inserted.created, inserted.updated]) {
        expect(stamp).toBeGreaterThanOrEqual(granted);
        expect(stamp).toBeLessThanOrEqual(done);
      }
    },
    SETUP_TIMEOUT_MS
  );

  test('a duplicate-only or upgrade-only import leaves the preference row unlocked', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    const [a, b] = rowsOf(['2024-03-15,Daily,misc,1', '2024-03-16,Daily,misc,2']) as [
      ImportRows[number],
      ImportRows[number],
    ];
    await importOf([
      a,
      { ...b, clientId: 'legacy-1', legacyClientId: undefined, aliasClientId: undefined },
    ] as ImportRows);
    const lockerBefore = await preferenceRowLocker();

    const duplicates = await importOf([a] as ImportRows);
    const upgrades = await importOf([
      { ...b, clientId: 'new-1', legacyClientId: 'legacy-1', aliasClientId: undefined },
    ] as ImportRows);

    expect(duplicates).toEqual({ imported: 0, duplicates: 1 });
    expect(upgrades).toEqual({ imported: 0, duplicates: 1 });
    expect(await clientIds()).toEqual([a.clientId as string, 'new-1'].sort());
    expect(await preferenceRowLocker()).toBe(lockerBefore);
  });

  test('an import with a row to insert takes the currency lock on the preference row', async () => {
    await repos().preferences.getOrCreate(ctx.user.id);
    const lockerBefore = await preferenceRowLocker();

    const result = await importOf(rowsOf(['2024-03-15,Daily,misc,1']));

    expect(result).toEqual({ imported: 1, duplicates: 0 });
    expect(await preferenceRowLocker()).not.toBe(lockerBefore);
  });
});
