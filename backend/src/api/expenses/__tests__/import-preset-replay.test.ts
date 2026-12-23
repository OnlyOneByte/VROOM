import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { DistanceUnit, VolumeUnit } from '../../../types';
import { buildImportPlan } from '../import-csv';
import { applyMapping, type ColumnMapping, type TargetUnits } from '../import-mapping';
import { findImportFormat, type ImportChoices } from '../import-mapping-presets';
import DIALOG_REQUESTS from './fixtures/preset-dialog-requests.json';
import { devPresetNativeCsv } from './reference/dev-preset-matcher';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const TIME_ZONE = 'UTC';
const USD = { seen: 'USD', fallback: 'USD' };
const CAR_UNITS: TargetUnits = {
  distanceUnit: DistanceUnit.MILES,
  volumeUnit: VolumeUnit.GALLONS_US,
};

const REPLAYED_FILES = [
  {
    source: 'fuelly',
    csv: [
      'Date,Odometer,Fill Amount,Price,notes,fuel type,PRICE',
      '04/03/2026,1000,10,40.00,Highway,Diesel,99.00',
      '04/10/2026,1300,11,44.00,On the highway,Diesel,99.00',
    ].join('\n'),
  },
  {
    source: 'drivvo',
    csv: [
      'Date,Odometer,Total price,Volume,Type of fuel,observation,total price',
      '03/04/2026,1000,40.00,10,Gas,Highway,99.00',
      '10/04/2026,1300,44.00,11,Gas,On the highway,99.00',
    ].join('\n'),
  },
];

function legacyRequest(source: string): ColumnMapping {
  return { source, columns: {}, targetVehicle: 'Daily Driver', dateFormat: 'iso' };
}

async function ownCars() {
  return repos().vehicles.findByUserId(ctx.user.id);
}

function keysOf(plan: ReturnType<typeof buildImportPlan>) {
  return plan.rows.map((row) => ({
    status: row.status,
    clientId: row.expense?.clientId,
    legacyClientId: row.legacyClientId,
    aliasClientId: row.aliasClientId,
    expense: row.expense,
  }));
}

async function countExpenses(): Promise<number> {
  const rows = (await ctx.sql.all('SELECT id FROM expenses')) as unknown[];
  return rows.length;
}

describe('a preset request that imported on dev, replayed on this code', () => {
  for (const { source, csv } of REPLAYED_FILES) {
    test(`${source}: gets the same dedupe keys and imports no new rows`, async () => {
      await seedVehicle(ctx, {
        make: 'Honda',
        model: 'Civic',
        year: 2021,
        nickname: 'Daily Driver',
        extra: {
          unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
        },
      });
      const cars = await ownCars();
      const mapping = legacyRequest(source);
      const targetUnitsFor = () => CAR_UNITS;
      const planOf = (native: ReturnType<typeof devPresetNativeCsv>) =>
        buildImportPlan(native.csv, cars, native.rowErrors, TIME_ZONE, 100, native.wallClockRows);

      const dev = planOf(devPresetNativeCsv(csv, mapping, targetUnitsFor, TIME_ZONE));
      const format = findImportFormat(source);
      if (!format) throw new Error(`expected the ${source} format`);
      const next = planOf(
        format.toNativeCsv(csv, { mapping, targetUnitsFor, timeZone: TIME_ZONE })
      );

      expect(dev.rows.map((row) => row.status)).toEqual(['ready', 'ready']);
      expect(keysOf(next)).toEqual(keysOf(dev));

      const devRows = dev.rows.flatMap((row) =>
        row.expense
          ? [
              {
                ...row.expense,
                userId: ctx.user.id,
                legacyClientId: row.legacyClientId,
                aliasClientId: row.aliasClientId,
              },
            ]
          : []
      );
      await repos().expenses.importExpenses(devRows, ctx.user.id, USD);
      expect(await countExpenses()).toBe(2);

      const res = await ctx.authed('POST', '/api/v1/expenses/import', {
        csv,
        mapping,
        timeZone: TIME_ZONE,
      });
      const body = await json<{ data: { imported: number; duplicates: number } }>(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.data).toMatchObject({ imported: 0, duplicates: 2 });
      expect(await countExpenses()).toBe(2);
    });
  }
});

interface DialogCase {
  name: string;
  csv: string;
  defaults: ImportChoices;
  request: ColumnMapping;
}

const DIALOG_CASES = DIALOG_REQUESTS as DialogCase[];

function dialogCase(name: string): DialogCase {
  const found = DIALOG_CASES.find((c) => c.name === name);
  if (!found) throw new Error(`expected the ${name} dialog case`);
  return found;
}

function dialogRequest(name: string, targetVehicle: string): ColumnMapping {
  return { ...dialogCase(name).request, targetVehicle };
}

async function seedUsCar(): Promise<string> {
  return seedVehicle(ctx, {
    make: 'Honda',
    model: 'Civic',
    year: 2021,
    extra: {
      unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
    },
  });
}

async function saveDevRows(plan: ReturnType<typeof buildImportPlan>): Promise<void> {
  const rows = plan.rows.flatMap((row) =>
    row.expense
      ? [
          {
            ...row.expense,
            userId: ctx.user.id,
            legacyClientId: row.legacyClientId,
            aliasClientId: row.aliasClientId,
          },
        ]
      : []
  );
  await repos().expenses.importExpenses(rows, ctx.user.id, USD);
}

async function importThrough(csv: string, mapping: ColumnMapping) {
  const res = await ctx.authed('POST', '/api/v1/expenses/import', {
    csv,
    mapping,
    timeZone: TIME_ZONE,
  });
  const body = await json<{ data: { imported: number; duplicates: number } }>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

async function planFor(csv: string, mapping: ColumnMapping, native = presetNative) {
  const out = native(csv, mapping, () => CAR_UNITS, TIME_ZONE);
  return buildImportPlan(
    out.csv,
    await ownCars(),
    out.rowErrors,
    TIME_ZONE,
    100,
    out.wallClockRows
  );
}

function presetNative(
  csv: string,
  mapping: ColumnMapping,
  targetUnitsFor: () => TargetUnits,
  timeZone: string
) {
  const format = findImportFormat(mapping.source);
  if (!format) throw new Error(`expected the ${mapping.source} format`);
  return format.toNativeCsv(csv, { mapping, targetUnitsFor, timeZone });
}

describe('every request in the dialog fixture', () => {
  for (const { name, csv, defaults, request } of DIALOG_CASES) {
    test(`${name}: the fixture's detected choices are what detection returns`, () => {
      expect(findImportFormat(request.source)?.defaults?.(csv)).toEqual(defaults);
    });
  }
});

describe('a detected ISO file accepted unchanged in the dialog', () => {
  for (const name of ['fuelly-iso-accepted', 'drivvo-iso-accepted']) {
    test(`${name}: the dialog sends the old request, so a file imported on dev is not imported again`, async () => {
      const { csv } = dialogCase(name);
      const mapping = dialogRequest(name, await seedUsCar());
      expect(mapping.dateFormatPicked).toBeUndefined();

      const dev = await planFor(csv, mapping, devPresetNativeCsv);
      const next = await planFor(csv, mapping);
      expect(dev.rows.every((row) => row.status === 'ready')).toBe(true);
      expect(keysOf(next)).toEqual(keysOf(dev));

      await saveDevRows(dev);
      const saved = await countExpenses();
      expect(await importThrough(csv, mapping)).toMatchObject({
        imported: 0,
        duplicates: saved,
      });
      expect(await countExpenses()).toBe(saved);
    });
  }

  test('a two-digit year-first date keeps the day-month reading dev gave it', async () => {
    const { csv } = dialogCase('drivvo-iso-accepted');
    const plan = await planFor(csv, dialogRequest('drivvo-iso-accepted', await seedUsCar()));
    expect(plan.rows.map((row) => row.expense?.date.toISOString().slice(0, 10))).toEqual([
      '2026-03-25',
      '2005-04-26',
      '2026-04-02',
    ]);
  });
});

const LABELLED_ISO_INSTANTS: Record<string, string[]> = {
  'fuelly-iso-labelled-accepted': [
    '2026-03-25T06:30:00.000Z',
    '2026-03-24T22:30:00.000Z',
    '2026-03-26T08:30:00.000Z',
    '2026-03-27T12:00:00.000Z',
  ],
  'drivvo-iso-labelled-accepted': [
    '2026-03-25T13:30:00.000Z',
    '2026-03-26T08:30:00.000Z',
    '2026-03-27T12:00:00.000Z',
  ],
};

describe('a detected ISO file whose dates the native importer cannot read as written', () => {
  for (const [name, instants] of Object.entries(LABELLED_ISO_INSTANTS)) {
    test(`${name}: imports as detected, keeps each offset, and adds nothing the second time`, async () => {
      const { csv } = dialogCase(name);
      const mapping = dialogRequest(name, await seedUsCar());

      const plan = await planFor(csv, mapping);
      expect(plan.rows.map((row) => row.expense?.date.toISOString())).toEqual(instants);
      expect(await importThrough(csv, mapping)).toMatchObject({
        imported: instants.length,
        duplicates: 0,
      });
      expect(await importThrough(csv, mapping)).toMatchObject({
        imported: 0,
        duplicates: instants.length,
      });
    });
  }
});

describe('a legacy request that names the day-month order', () => {
  const csv = [
    'Date,Odometer,Fill Amount,Price',
    '25/03/2026,1000,10,40.00',
    '2026-03-25T08:00:00Z,1100,10,44.00',
  ].join('\n');

  test('gets the keys dev gave its ISO row, so replaying it imports nothing', async () => {
    const car = await seedUsCar();
    const mapping: ColumnMapping = {
      source: 'fuelly',
      columns: {},
      targetVehicle: car,
      dateFormat: 'dmy',
    };
    const dev = await planFor(csv, mapping, devPresetNativeCsv);
    const next = await planFor(csv, mapping);
    expect(dev.rows.map((row) => row.status)).toEqual(['ready', 'ready']);
    expect(keysOf(next)).toEqual(keysOf(dev));

    await saveDevRows(dev);
    expect(await importThrough(csv, mapping)).toMatchObject({ imported: 0, duplicates: 2 });
    expect(await countExpenses()).toBe(2);
  });
});

describe('a file imported on dev, re-imported with its date format picked', () => {
  for (const [name, newRows] of [
    ['fuelly-mixed-picked-iso', 0],
    ['fuelly-mixed-picked-dmy', 1],
    ['drivvo-mixed-picked-iso', 0],
    ['drivvo-mixed-picked-mdy', 1],
  ] as const) {
    test(`${name}: does not import the row dev read as written again`, async () => {
      const { csv, request } = dialogCase(name);
      const car = await seedUsCar();
      const legacy = { ...legacyRequest(request.source ?? ''), targetVehicle: car };
      const dev = await planFor(csv, legacy, devPresetNativeCsv);
      expect(dev.rows.map((row) => row.status)).toEqual(['ready', 'ready']);
      await saveDevRows(dev);

      const result = await importThrough(csv, dialogRequest(name, car));

      expect(result).toMatchObject({ imported: newRows, duplicates: 1 });
      expect(await countExpenses()).toBe(2 + newRows);
    });
  }
});

describe('a manual ISO mapping imported on dev, replayed on this code', () => {
  const csv = 'Date,Category,Amount\n2026-03-25 00:30:00+02:00,misc,40.00';

  test('keeps the wall-clock reading and key dev gave a space-separated offset', async () => {
    const car = await seedUsCar();
    const cars = await ownCars();
    const devNative = `date,vehicle,category,amount\n2026-03-25T00:30:00.000Z,${car},misc,40.00`;
    const devWall = new Map([[0, Date.UTC(2026, 2, 25, 0, 30, 0)]]);
    const dev = buildImportPlan(devNative, cars, new Map(), TIME_ZONE, 100, devWall);
    expect(dev.rows.map((row) => row.status)).toEqual(['ready']);
    await saveDevRows(dev);

    const mapping: ColumnMapping = {
      columns: { date: 'Date', category: 'Category', amount: 'Amount' },
      targetVehicle: car,
      dateFormat: 'iso',
    };
    const native = applyMapping(csv, mapping, () => CAR_UNITS, TIME_ZONE);
    const next = buildImportPlan(
      native.csv,
      cars,
      native.rowErrors,
      TIME_ZONE,
      100,
      native.wallClockRows
    );
    expect(keysOf(next)).toEqual(keysOf(dev));
    expect(await importThrough(csv, mapping)).toMatchObject({ imported: 0, duplicates: 1 });
    expect(await countExpenses()).toBe(1);
  });
});

describe('a manual ISO mapping with an end-of-day time, replayed on this code', () => {
  test('still reads 24:00 as the next midnight, as dev did', async () => {
    const car = await seedUsCar();
    const csv = 'Date,Category,Amount\n2026-03-25T24:00:00Z,misc,40.00';
    const mapping: ColumnMapping = {
      columns: { date: 'Date', category: 'Category', amount: 'Amount' },
      targetVehicle: car,
      dateFormat: 'iso',
    };
    const native = applyMapping(csv, mapping, () => CAR_UNITS, TIME_ZONE);
    const plan = buildImportPlan(native.csv, await ownCars(), native.rowErrors, TIME_ZONE);
    expect(plan.rows.map((row) => row.expense?.date.toISOString())).toEqual([
      '2026-03-26T00:00:00.000Z',
    ]);
    expect(await importThrough(csv, mapping)).toMatchObject({ imported: 1, duplicates: 0 });
  });
});
