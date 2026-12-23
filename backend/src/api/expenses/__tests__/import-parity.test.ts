import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { appContext, repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { IMPORT_ROWS_PER_INSERT } from '../import-write';
import { DEV_REFERENCE_SHA, devImportExpenses } from './reference/import-expenses-dev';

type ImportRows = Parameters<AppContext['repos']['expenses']['importExpenses']>[0];
type ImportRow = ImportRows[number];
type Currency = { seen: string; fallback: string };
type Arm = 'dev' | 'new';

const USD: Currency = { seen: 'USD', fallback: 'USD' };
const SEEDED_AT = new Date('2025-06-01T12:00:00.250Z');
const IMPORTED_AT = new Date('2025-06-01T12:00:00.750Z');
const LATER = new Date('2025-06-01T13:30:00.000Z');
const CAR = '<car>';
const MISSING_CAR = 'missing-car';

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

let ctx: TestApp | undefined;

afterEach(() => {
  setSystemTime();
  ctx?.close();
  ctx = undefined;
});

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

function normalised(value: unknown, app: TestApp, car: string): unknown {
  if (value === app.user.id) return '<user>';
  if (value === car) return CAR;
  return typeof value === 'bigint' ? Number(value) : value;
}

async function storedRows(app: TestApp, car: string): Promise<unknown[]> {
  const rows = await app.sql.all<Record<string, unknown>>('SELECT * FROM expenses ORDER BY id');
  return rows.map((stored) =>
    Object.fromEntries(
      Object.entries(stored).map(([key, value]) => [key, normalised(value, app, car)])
    )
  );
}

async function runArm(arm: Arm, scenario: Scenario) {
  const app = await createTestApp();
  ctx = app;
  const car = await seedVehicle(app, { make: 'Honda', model: 'Civic', year: 2021 });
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
    arm === 'dev'
      ? devImportExpenses(db, file, app.user.id, currency)
      : repos().expenses.importExpenses(file, app.user.id, currency)
  );
  const stored = await storedRows(app, car);
  setSystemTime();
  app.close();
  ctx = undefined;
  return { outcome, stored };
}

describe(`importExpenses matches dev (${DEV_REFERENCE_SHA})`, () => {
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
        'new-0',
        'new-1',
        'new-2',
        'key-20',
        'key-21',
        'key-22',
        'key-23',
      ]);
      expect(refused.outcome).toMatchObject({ error: 'ConflictError' });
      expect(refused.stored).toHaveLength(1);
    },
    SETUP_TIMEOUT_MS
  );
});
