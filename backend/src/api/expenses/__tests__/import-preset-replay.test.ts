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
import type { ColumnMapping, TargetUnits } from '../import-mapping';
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

function dialogRequest(source: string, targetVehicle: string, units: TargetUnits): ColumnMapping {
  return { source, columns: {}, targetVehicle, dateFormat: 'iso', ...units, categoryMap: {} };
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
    test(`${source}: is detected as ISO, so the dialog sends its unchanged request`, () => {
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
