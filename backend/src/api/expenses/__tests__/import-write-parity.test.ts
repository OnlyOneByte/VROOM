import { describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { expenses } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { type ImportCurrency, type ImportRow, importExpenseRows } from '../import-write';
import { devImportExpenses } from './reference/dev-import-write';

type Importer = (
  db: AppDb,
  rows: ImportRow[],
  userId: string,
  currency: ImportCurrency
) => Promise<{ imported: number; duplicates: number }>;

const USD = { seen: 'USD', fallback: 'USD' };
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const AHEAD_SECONDS = Math.floor(Date.now() / 1000) + 3600;
const AHEAD = new Date(AHEAD_SECONDS * 1000);

interface StoredSeed {
  id: string;
  clientId: string;
  updatedAt?: 'long ago' | 'ahead';
}

interface Scenario {
  name: string;
  stored: StoredSeed[];
  file: (Partial<ImportRow> & { id: string; clientId: string })[];
  currency?: string;
  onePipeline: boolean;
}

const SCENARIOS: Scenario[] = [
  {
    name: 'a mixed file: new rows, stored keys, alias matches and legacy-key upgrades',
    stored: [
      { id: 's0', clientId: 'legacy-0' },
      { id: 's1', clientId: 'legacy-1', updatedAt: 'ahead' },
      { id: 's2', clientId: 'current-2' },
      { id: 's3', clientId: 'alias-3' },
    ],
    file: [
      { id: 'f0', clientId: 'current-0', legacyClientId: 'legacy-0' },
      { id: 'f1', clientId: 'current-1', legacyClientId: 'legacy-1' },
      { id: 'f2', clientId: 'current-2', legacyClientId: 'legacy-2' },
      { id: 'f3', clientId: 'current-3', aliasClientId: 'alias-3' },
      { id: 'f4', clientId: 'current-4', legacyClientId: 'legacy-4', aliasClientId: 'alias-4' },
      { id: 'f5', clientId: 'current-5' },
    ],
    onePipeline: true,
  },
  {
    name: 'a duplicate-only file',
    stored: [
      { id: 's0', clientId: 'current-0' },
      { id: 's1', clientId: 'legacy-1' },
      { id: 's2', clientId: 'alias-2' },
    ],
    file: [
      { id: 'f0', clientId: 'current-0' },
      { id: 'f1', clientId: 'current-1', legacyClientId: 'legacy-1' },
      { id: 'f2', clientId: 'current-2', aliasClientId: 'alias-2' },
    ],
    onePipeline: true,
  },
  {
    name: 'a chain where one upgrade takes the key another frees',
    stored: [
      { id: 's0', clientId: 'k0' },
      { id: 's1', clientId: 'k1' },
    ],
    file: [
      { id: 'f0', clientId: 'w0', legacyClientId: 'k0' },
      { id: 'f1', clientId: 'k0', legacyClientId: 'k1' },
      { id: 'f2', clientId: 'w2' },
    ],
    onePipeline: false,
  },
  {
    name: 'a key repeated within the file',
    stored: [],
    file: [
      { id: 'f0', clientId: 'repeated' },
      { id: 'f1', clientId: 'repeated' },
      { id: 'f2', clientId: 'other' },
    ],
    onePipeline: false,
  },
  {
    name: 'a file read at another currency, with rows to insert',
    stored: [{ id: 's0', clientId: 'legacy-0', updatedAt: 'long ago' }],
    file: [
      { id: 'f0', clientId: 'current-0', legacyClientId: 'legacy-0' },
      { id: 'f1', clientId: 'current-1' },
    ],
    currency: 'KWD',
    onePipeline: true,
  },
  {
    name: 'a file read at another currency, with only upgrades and duplicates',
    stored: [
      { id: 's0', clientId: 'legacy-0', updatedAt: 'long ago' },
      { id: 's1', clientId: 'current-1' },
    ],
    file: [
      { id: 'f0', clientId: 'current-0', legacyClientId: 'legacy-0' },
      { id: 'f1', clientId: 'current-1' },
    ],
    currency: 'KWD',
    onePipeline: true,
  },
];

function expenseRow(vehicleId: string, i: number, fields: Partial<ImportRow>): ImportRow {
  return {
    vehicleId,
    category: i % 2 === 0 ? 'misc' : 'fuel',
    date: new Date(Date.UTC(2024, 0, 1, 12) + i * 60_000),
    expenseAmount: 1000 + i,
    description: `row ${i}`,
    tags: [`tag-${i}`],
    ...fields,
  } as ImportRow;
}

function storedTime(seed: StoredSeed): Date {
  return seed.updatedAt === 'ahead' ? AHEAD : LONG_AGO;
}

const wallSecond = () => Math.floor(Date.now() / 1000);

async function seedScenario(ctx: TestApp, scenario: Scenario): Promise<string> {
  const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
  for (const [i, seed] of scenario.stored.entries()) {
    await appContext()
      .asyncDb.insert(expenses)
      .values({
        ...expenseRow(vehicleId, i, { id: seed.id, clientId: seed.clientId }),
        userId: ctx.user.id,
        createdAt: LONG_AGO,
        updatedAt: storedTime(seed),
      });
  }
  if (scenario.currency) {
    await ctx.sql.run('UPDATE user_preferences SET currency_unit = ? WHERE user_id = ?', [
      scenario.currency,
      ctx.user.id,
    ]);
  }
  return vehicleId;
}

function normalized(
  rows: Record<string, unknown>[],
  ids: { userId: string; vehicleId: string },
  window: { from: number; to: number }
) {
  const stamp = (value: unknown) => {
    const at = Number(value);
    return at >= window.from && at <= window.to ? 'during the import' : at;
  };
  return rows.map(
    (row): Record<string, unknown> => ({
      ...row,
      user_id: row.user_id === ids.userId ? 'USER' : row.user_id,
      vehicle_id: row.vehicle_id === ids.vehicleId ? 'CAR' : row.vehicle_id,
      created_at: stamp(row.created_at),
      updated_at: stamp(row.updated_at),
    })
  );
}

async function outcomeOf(scenario: Scenario, importer: Importer) {
  const ctx = await createTestApp();
  try {
    await repos().preferences.getOrCreate(ctx.user.id);
    const vehicleId = await seedScenario(ctx, scenario);
    const rows = scenario.file.map((fields, i) => expenseRow(vehicleId, i + 10, fields));
    const from = wallSecond();
    const { result, live } = await traceStatements(() =>
      importer(appContext().asyncDb, rows, ctx.user.id, USD).then(
        (value) => ({ value }),
        (error: Error) => ({ error: `${error.constructor.name}: ${error.message}` })
      )
    );
    const to = wallSecond();
    const stored = await ctx.sql.all('SELECT * FROM expenses ORDER BY id');
    return {
      result,
      rows: normalized(stored, { userId: ctx.user.id, vehicleId }, { from, to }),
      roundTrips: live.sent.length - live.riders.length,
    };
  } finally {
    ctx.close();
  }
}

describe(`the import write matches dev's on ${ACTIVE_DIALECT}`, () => {
  for (const scenario of SCENARIOS) {
    test(
      scenario.name,
      async () => {
        const dev = await outcomeOf(scenario, devImportExpenses);
        const now = await outcomeOf(scenario, importExpenseRows);

        expect(now.result).toEqual(dev.result);
        expect(now.rows).toEqual(dev.rows);
        for (const row of now.rows.filter((stored) => String(stored.id).startsWith('f'))) {
          expect([row.created_at, row.updated_at]).toEqual([
            'during the import',
            'during the import',
          ]);
        }
        const pipelined = ACTIVE_DIALECT === 'pg' && scenario.onePipeline;
        if (pipelined) expect(now.roundTrips).toBe(1);
        else expect(now.roundTrips).toBe(dev.roundTrips);
      },
      SETUP_TIMEOUT_MS
    );
  }

  test('an upgrade batch steps past the latest stored edit, as on dev', async () => {
    const [mixed] = SCENARIOS as [Scenario];
    const now = await outcomeOf(mixed, importExpenseRows);
    const upgraded = now.rows.filter((row) => ['s0', 's1'].includes(String(row.id)));

    expect(upgraded.map((row) => row.client_id)).toEqual(['current-0', 'current-1']);
    for (const row of upgraded) expect(row.updated_at).toBe(AHEAD_SECONDS + 1);
  });
});
