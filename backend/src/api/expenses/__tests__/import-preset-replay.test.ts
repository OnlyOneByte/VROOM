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
import { findImportFormat, type ImportChoices } from '../import-mapping-presets';
import DIALOG_REQUESTS from './fixtures/preset-dialog-requests.json';
import { DEV_REFERENCE_COMMIT, devPresetNativeCsv } from './reference/dev-preset-matcher';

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
  notices: string[];
  importedOnDev: boolean;
  request: ColumnMapping;
}

const DEV_DIALOG_KEYS = [
  'categoryMap',
  'columns',
  'dateFormat',
  'distanceUnit',
  'source',
  'targetVehicle',
  'volumeUnit',
];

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
  for (const { name, csv, defaults, notices, request } of DIALOG_CASES) {
    test(`${name}: the fixture's detected choices and notices are what the import returns`, () => {
      expect(findImportFormat(request.source)?.defaults?.(csv)).toEqual(defaults);
      const native = presetNative(csv, request, () => CAR_UNITS, TIME_ZONE);
      expect(native.notices ?? []).toEqual(notices);
    });
  }
});

describe('a dialog request replayed on a file imported on dev', () => {
  for (const { name, csv, request } of DIALOG_CASES.filter((c) => c.importedOnDev)) {
    test(`${name}: sends only the keys dev sent and imports no new rows`, async () => {
      expect(Object.keys(request).sort()).toEqual(DEV_DIALOG_KEYS);
      const mapping = dialogRequest(name, await seedUsCar());

      const dev = await planFor(csv, mapping, devPresetNativeCsv);
      const next = await planFor(csv, mapping);
      expect(dev.rows.every((row) => row.status === 'ready')).toBe(true);
      expect(keysOf(next)).toEqual(keysOf(dev));

      await saveDevRows(dev);
      const saved = await countExpenses();
      expect(saved).toBe(dev.rows.length);
      expect(await importThrough(csv, mapping)).toMatchObject({
        imported: 0,
        duplicates: saved,
      });
      expect(await countExpenses()).toBe(saved);
    });
  }
});

describe('a dialog request for a file dev could not import', () => {
  for (const { name, csv, request } of DIALOG_CASES.filter((c) => !c.importedOnDev)) {
    test(`${name}: sends only the keys dev sent, and a second import adds nothing`, async () => {
      expect(Object.keys(request).sort()).toEqual(DEV_DIALOG_KEYS);
      const mapping = dialogRequest(name, await seedUsCar());
      const dev = await planFor(csv, mapping, devPresetNativeCsv);
      expect(dev.rows.some((row) => row.status !== 'ready')).toBe(true);

      const first = await importThrough(csv, mapping);
      expect(first.imported).toBeGreaterThan(0);
      expect(await importThrough(csv, mapping)).toMatchObject({
        imported: 0,
        duplicates: first.imported,
      });
    });
  }
});

const ISO_DATES_FROM_DEV_TESTS = [
  '2024-03-15',
  '2024-03-15 08:30',
  '2024-03-15T08:30:00Z',
  '2024-03-15T08:30:00.000Z',
  '2024-03-15T00:00:00+02:00',
  '2024-06-01T00:00:00.000Z',
];

const ISO_SHAPES_DEV_READ_ITS_OWN_WAY = [
  '2024-03-16 08:30:00+02:00',
  '2024-03-16 8:30:00+02:00',
  '2024-03-16 00:30:00+02:99',
  '2024/03/17',
  '2024-02-30T08:00:00Z',
  '2024-03-18T24:00:00Z',
];

const ISO_LOOKING_DATES = [...ISO_DATES_FROM_DEV_TESTS, ...ISO_SHAPES_DEV_READ_ITS_OWN_WAY];

const ISO_PRESET_FILES = [
  {
    source: 'fuelly',
    csv: [
      'Date,Odometer,Fill Amount,Price,Fuel Type',
      ...ISO_LOOKING_DATES.map((date, i) => `${date},${1000 + i * 100},10,40.00,Gas`),
    ].join('\n'),
  },
  {
    source: 'drivvo',
    csv: [
      'Date,Odometer,Total price,Volume,Type of fuel',
      ...ISO_LOOKING_DATES.map((date, i) => `${date},${1000 + i * 100},40.00,10,Gas`),
    ].join('\n'),
  },
];

const REQUESTED_DATE_FORMATS: ColumnMapping['dateFormat'][] = ['iso', 'mdy', 'dmy', 'epoch'];

describe(`a preset reads ISO-looking dates exactly as dev ${DEV_REFERENCE_COMMIT} did`, () => {
  for (const { source, csv } of ISO_PRESET_FILES) {
    for (const dateFormat of REQUESTED_DATE_FORMATS) {
      test(`${source}, requested ${dateFormat}: the same native rows, keys and replay`, async () => {
        const mapping: ColumnMapping = {
          source,
          columns: {},
          targetVehicle: await seedUsCar(),
          dateFormat,
        };
        const dev = devPresetNativeCsv(csv, mapping, () => CAR_UNITS, TIME_ZONE);
        const next = presetNative(csv, mapping, () => CAR_UNITS, TIME_ZONE);
        expect(next.csv).toBe(dev.csv);
        expect([...next.rowErrors]).toEqual([...dev.rowErrors]);
        expect([...next.wallClockRows]).toEqual([...dev.wallClockRows]);
        expect(next.unmappedCategories).toEqual(dev.unmappedCategories);

        const devPlan = await planFor(csv, mapping, devPresetNativeCsv);
        expect(keysOf(await planFor(csv, mapping))).toEqual(keysOf(devPlan));
        await saveDevRows(devPlan);
        const saved = await countExpenses();
        expect(saved).toBeGreaterThan(0);
        expect(await importThrough(csv, mapping)).toMatchObject({ imported: 0 });
        expect(await countExpenses()).toBe(saved);
      });
    }
  }
});
