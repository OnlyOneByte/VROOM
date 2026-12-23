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
import { findImportFormat } from '../import-mapping-presets';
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

const ISO_FILES = [
  {
    source: 'fuelly',
    units: { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US },
    csv: [
      'Date,Odometer,Fill Amount,Price',
      '2026-03-25,1000,10,40.00',
      '2026-04-02T08:00:00Z,1300,11,44.00',
    ].join('\n'),
  },
  {
    source: 'drivvo',
    units: { distanceUnit: DistanceUnit.KILOMETERS, volumeUnit: VolumeUnit.LITERS },
    csv: [
      'Date,Odometer,Total price,Volume,Type of fuel',
      '2026-03-25,1000,40.00,10,Gas',
      '2026-04-02 08:00:00+02:00,1300,44.00,11,Gas',
    ].join('\n'),
  },
];

function dialogRequest(
  source: string,
  targetVehicle: string,
  units: TargetUnits,
  dateFormat: ColumnMapping['dateFormat'] = 'iso'
): ColumnMapping {
  return {
    source,
    columns: {},
    targetVehicle,
    dateFormat,
    dateFormatPicked: true,
    ...units,
    categoryMap: {},
  };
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

describe('a detected ISO file accepted unchanged in the dialog', () => {
  for (const { source, units, csv } of ISO_FILES) {
    test(`${source}: is detected as ISO with nothing left to pick`, () => {
      const format = findImportFormat(source);
      const choices = format?.defaults?.(csv);
      expect(choices?.dateFormat).toBe('iso');
      expect(choices?.unresolved).not.toContain('dateFormat');
    });

    test(`${source}: imported twice through the dialog adds nothing the second time`, async () => {
      const car = await seedUsCar();
      const mapping = dialogRequest(source, car, units);

      expect(await importThrough(csv, mapping)).toMatchObject({ imported: 2, duplicates: 0 });
      expect(await importThrough(csv, mapping)).toMatchObject({ imported: 0, duplicates: 2 });
      expect(await countExpenses()).toBe(2);
    });

    test(`${source}: gets the keys the old request got, so a file imported on dev is not imported again`, async () => {
      const car = await seedUsCar();
      const cars = await ownCars();
      const targetUnitsFor = () => CAR_UNITS;
      const planOf = (native: ReturnType<typeof devPresetNativeCsv>) =>
        buildImportPlan(native.csv, cars, native.rowErrors, TIME_ZONE, 100, native.wallClockRows);
      const format = findImportFormat(source);
      if (!format) throw new Error(`expected the ${source} format`);
      const dialog = dialogRequest(source, car, units);
      const legacy = { ...legacyRequest(source), targetVehicle: car };

      const dev = planOf(devPresetNativeCsv(csv, legacy, targetUnitsFor, TIME_ZONE));
      const next = planOf(
        format.toNativeCsv(csv, { mapping: dialog, targetUnitsFor, timeZone: TIME_ZONE })
      );
      expect(dev.rows.map((row) => row.status)).toEqual(['ready', 'ready']);
      expect(keysOf(next)).toEqual(keysOf(dev));

      await saveDevRows(dev);
      expect(await countExpenses()).toBe(2);
      expect(await importThrough(csv, dialog)).toMatchObject({ imported: 0, duplicates: 2 });
      expect(await countExpenses()).toBe(2);
    });
  }
});

const NORMALIZED_ISO_FILES = [
  {
    source: 'fuelly',
    units: { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US },
    csv: [
      'Date,Odometer (mi),Fill Amount (US gal),Price',
      '2026-03-25 8:30,1000,10,40.00',
      '2026/03/26,1100,10,40.00',
    ].join('\n'),
  },
  {
    source: 'drivvo',
    units: { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US },
    csv: [
      'Date,Odometer (mi),Total price,Volume (US gal),Type of fuel',
      '2026-03-25 8:30,1000,40.00,10,Gas',
      '2026/03/26,1100,40.00,10,Gas',
    ].join('\n'),
  },
];

describe('a year-first date only the ISO reader understands', () => {
  for (const { source, units, csv } of NORMALIZED_ISO_FILES) {
    test(`${source}: detected as ISO, imports from the request the dialog sends`, async () => {
      const choices = findImportFormat(source)?.defaults?.(csv);
      expect(choices).toEqual({ dateFormat: 'iso', ...units, unresolved: [] });
      const car = await seedUsCar();

      expect(await importThrough(csv, dialogRequest(source, car, units))).toMatchObject({
        imported: 2,
        duplicates: 0,
      });
      const native = findImportFormat(source)?.toNativeCsv(csv, {
        mapping: dialogRequest(source, car, units),
        targetUnitsFor: () => CAR_UNITS,
        timeZone: TIME_ZONE,
      });
      const plan = buildImportPlan(
        native?.csv ?? '',
        await ownCars(),
        native?.rowErrors,
        TIME_ZONE
      );
      expect(plan.rows.map((row) => row.expense?.date.toISOString())).toEqual([
        '2026-03-25T08:30:00.000Z',
        '2026-03-26T12:00:00.000Z',
      ]);
      expect(await importThrough(csv, dialogRequest(source, car, units))).toMatchObject({
        imported: 0,
        duplicates: 2,
      });
    });
  }
});

const MIXED_FILES = [
  {
    source: 'fuelly',
    otherOrder: 'dmy' as const,
    units: { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US },
    csv: [
      'Date,Odometer,Fill Amount,Price',
      '2026-03-25T08:00:00Z,1000,10,40.00',
      '04/03/2026,1100,10,44.00',
    ].join('\n'),
  },
  {
    source: 'drivvo',
    otherOrder: 'mdy' as const,
    units: { distanceUnit: DistanceUnit.KILOMETERS, volumeUnit: VolumeUnit.LITERS },
    csv: [
      'Date,Odometer,Total price,Volume,Type of fuel',
      '2026-03-25 00:30:00+02:00,1000,40.00,10,Gas',
      '03/04/2026,1100,44.00,10,Gas',
    ].join('\n'),
  },
];

describe('a file imported on dev, re-imported with its date format picked', () => {
  for (const { source, otherOrder, units, csv } of MIXED_FILES) {
    for (const picked of ['iso', otherOrder] as const) {
      test(`${source}: picking ${picked} does not import the row dev read as written again`, async () => {
        const car = await seedUsCar();
        const cars = await ownCars();
        const legacy = { ...legacyRequest(source), targetVehicle: car };
        const devNative = devPresetNativeCsv(csv, legacy, () => CAR_UNITS, TIME_ZONE);
        const dev = buildImportPlan(
          devNative.csv,
          cars,
          devNative.rowErrors,
          TIME_ZONE,
          100,
          devNative.wallClockRows
        );
        expect(dev.rows.map((row) => row.status)).toEqual(['ready', 'ready']);
        const choices = findImportFormat(source)?.defaults?.(csv);
        expect(choices?.unresolved).toContain('dateFormat');
        await saveDevRows(dev);

        const result = await importThrough(csv, dialogRequest(source, car, units, picked));

        expect(result.duplicates).toBe(1);
        expect(result.imported).toBe(picked === 'iso' ? 0 : 1);
        expect(await countExpenses()).toBe(picked === 'iso' ? 2 : 3);
      });
    }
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
