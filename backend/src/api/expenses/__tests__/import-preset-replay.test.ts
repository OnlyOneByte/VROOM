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
import {
  earlierDialogDateOrder,
  findImportFormat,
  type ImportChoiceField,
  type ImportChoices,
  MAPPING_PRESETS,
} from '../import-mapping-presets';
import DIALOG_REQUESTS from './fixtures/preset-dialog-requests.json';
import ISO_DEV_OUTCOMES from './fixtures/preset-iso-dev-outcomes.json';
import {
  DEV_REFERENCE_COMMIT,
  devPresetDefaults,
  devPresetNativeCsv,
} from './reference/dev-preset-matcher';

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
  devDefaults: ImportChoices;
  devRequest: ColumnMapping;
  defaults: ImportChoices;
  reimportWarning: string | null;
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

const CHOICE_WORDS: Record<ImportChoiceField, string> = {
  dateFormat: 'date order',
  distanceUnit: 'odometer unit',
  volumeUnit: 'volume unit',
};

function presetOf(c: DialogCase) {
  const preset = MAPPING_PRESETS.find((p) => p.id === c.request.source);
  if (!preset) throw new Error(`expected the ${c.request.source} preset`);
  return preset;
}

const leavesDateOpen = (c: DialogCase) => c.defaults.unresolved?.includes('dateFormat') ?? false;

function differsFromPreset(c: DialogCase): ImportChoiceField[] {
  const preset = presetOf(c);
  const away = (field: ImportChoiceField) =>
    c.request[field] !== preset[field] || c.defaults[field] !== preset[field];
  const differs: ImportChoiceField[] = [];
  if (leavesDateOpen(c) || away('dateFormat')) differs.push('dateFormat');
  if (away('distanceUnit')) differs.push('distanceUnit');
  if (away('volumeUnit')) differs.push('volumeUnit');
  return differs;
}

const matchesPresetDefaults = (c: DialogCase) => differsFromPreset(c).length === 0;
const readsColumnsDevSkipped = (c: DialogCase) =>
  c.reimportWarning?.includes('without its') ?? false;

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
  const body = await json<{
    data: { imported: number; duplicates: number; notices: string[]; reimportWarning?: string };
  }>(res);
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

async function replayAfterDev(dialog: DialogCase) {
  const targetVehicle = await seedUsCar();
  const dev = await planFor(
    dialog.csv,
    { ...dialog.devRequest, targetVehicle },
    devPresetNativeCsv
  );
  await saveDevRows(dev);
  const saved = await countExpenses();
  const replay = await importThrough(dialog.csv, { ...dialog.request, targetVehicle });
  return { dev, saved, replay };
}

describe('every request in the dialog fixture', () => {
  for (const dialog of DIALOG_CASES) {
    const { name, csv, devDefaults, devRequest, defaults, reimportWarning, request } = dialog;
    test(`${name}: devDefaults are what dev ${DEV_REFERENCE_COMMIT} detected`, () => {
      expect(devPresetDefaults(request.source ?? '', csv)).toEqual(devDefaults);
      expect(Object.keys(devRequest).sort()).toEqual(DEV_DIALOG_KEYS);
      expect(devRequest).toMatchObject({ ...devDefaults, source: request.source });
    });

    test(`${name}: the date order the earlier dialog read is the one dev ${DEV_REFERENCE_COMMIT} sent`, () => {
      expect(earlierDialogDateOrder(csv, 'Date') ?? presetOf(dialog).dateFormat).toBe(
        devRequest.dateFormat
      );
    });

    test(`${name}: the detected choices and re-import warning are what the import returns`, () => {
      expect(findImportFormat(request.source)?.defaults?.(csv)).toEqual(defaults);
      const native = presetNative(csv, request, () => CAR_UNITS, TIME_ZONE);
      expect(native.reimportWarning ?? null).toBe(reimportWarning);
      expect(native.notices).toBeUndefined();
      expect(Object.keys(request).sort()).toEqual(DEV_DIALOG_KEYS);
    });

    test(`${name}: one re-import warning names exactly the choices that differ from the preset's`, () => {
      const differs = differsFromPreset(dialog);
      expect(reimportWarning === null).toBe(differs.length === 0);
      for (const field of Object.keys(CHOICE_WORDS) as ImportChoiceField[]) {
        expect(reimportWarning?.includes(CHOICE_WORDS[field]) ?? false, field).toBe(
          differs.includes(field)
        );
      }
    });

    if (matchesPresetDefaults(dialog)) {
      test(`${name}: a date order and units that match the preset's send dev's request and read the file as dev did`, () => {
        expect(request).toEqual(devRequest);
        const next = presetNative(csv, request, () => CAR_UNITS, TIME_ZONE);
        const dev = devPresetNativeCsv(csv, devRequest, () => CAR_UNITS, TIME_ZONE);
        expect(next).toEqual(dev);
      });
    }

    test(`${name}: replaying dev's import adds no rows unless the preview warns that it may`, async () => {
      const { dev, saved, replay } = await replayAfterDev(dialog);
      expect(dev.rows.length).toBeGreaterThan(0);
      expect(saved).toBe(dev.rows.filter((row) => row.expense).length);
      expect(replay.notices).toEqual([]);
      expect(replay.reimportWarning ?? null).toBe(reimportWarning);
      if (matchesPresetDefaults(dialog)) {
        expect(replay).toMatchObject({ imported: 0, duplicates: saved });
        expect(await countExpenses()).toBe(saved);
      }
    });
  }

  test('the fixture covers agreeing, disagreeing, ambiguous, picked-away, unit-changing and newly read files', () => {
    const agreeing = DIALOG_CASES.filter(matchesPresetDefaults);
    expect(agreeing.map((c) => c.request.source).sort()).toEqual(['drivvo', 'fuelly', 'fuelly']);
    expect(agreeing.some((c) => c.csv.includes('(US gal)'))).toBe(true);
    expect(DIALOG_CASES.filter(leavesDateOpen).length).toBeGreaterThanOrEqual(3);
    const devReadOtherOrder = DIALOG_CASES.filter(
      (c) => c.devRequest.dateFormat !== presetOf(c).dateFormat
    );
    expect([...new Set(devReadOtherOrder.map((c) => c.request.source))].sort()).toEqual([
      'drivvo',
      'fuelly',
    ]);
    expect(devReadOtherOrder.every(leavesDateOpen)).toBe(true);
    const pickedAwayFromDetected = DIALOG_CASES.filter(
      (c) => !leavesDateOpen(c) && c.request.dateFormat !== c.defaults.dateFormat
    );
    expect(pickedAwayFromDetected.length).toBeGreaterThanOrEqual(1);
    const onlyVolumeDiffers = DIALOG_CASES.filter(
      (c) => differsFromPreset(c).join() === 'volumeUnit'
    );
    expect(onlyVolumeDiffers.map((c) => c.request.volumeUnit).sort()).toEqual([
      VolumeUnit.GALLONS_UK,
      VolumeUnit.GALLONS_US,
    ]);
    expect(DIALOG_CASES.some((c) => readsColumnsDevSkipped(c) && !leavesDateOpen(c))).toBe(true);
  });
});

describe('a request whose picks differ from what dev sent', () => {
  const pickedAway = DIALOG_CASES.filter((c) => !Bun.deepEquals(c.request, c.devRequest));
  for (const dialog of pickedAway) {
    test(`${dialog.name}: the preview warns, since replaying dev's import adds rows`, async () => {
      expect(dialog.reimportWarning).not.toBeNull();
      const { saved, replay } = await replayAfterDev(dialog);
      expect(replay.imported).toBeGreaterThan(0);
      expect(await countExpenses()).toBe(saved + replay.imported);
    });
  }
});

describe('a labelled file whose odometer and volume dev did not read', () => {
  for (const { name, csv, devRequest, request } of DIALOG_CASES.filter(readsColumnsDevSkipped)) {
    test(`${name}: dev read no odometer or volume, this import reads both and replays to nothing`, async () => {
      const targetVehicle = await seedUsCar();
      const dev = await planFor(csv, { ...devRequest, targetVehicle }, devPresetNativeCsv);
      const devExpenses = dev.rows.flatMap((row) => (row.expense ? [row.expense] : []));
      expect(devExpenses.every((e) => e.mileage == null && e.volume == null)).toBe(true);

      const picked = { ...request, targetVehicle };
      const next = await planFor(csv, picked);
      const ready = next.rows.filter((row) => row.status === 'ready');
      expect(ready.length).toBeGreaterThan(0);
      expect(ready.every((row) => row.expense?.mileage != null && row.expense.volume != null)).toBe(
        true
      );

      const first = await importThrough(csv, picked);
      expect(first.imported).toBe(ready.length);
      expect(await importThrough(csv, picked)).toMatchObject({
        imported: 0,
        duplicates: first.imported,
      });
    });
  }
});

type PlanRow = ReturnType<typeof buildImportPlan>['rows'][number];

interface PinnedRow {
  status: PlanRow['status'];
  message: string | null;
  date: string | null;
  clientId: string | null;
  legacyClientId: string | null;
  aliasClientId: string | null;
}

interface PinnedIsoCase {
  name: string;
  source: string;
  dateFormat: ColumnMapping['dateFormat'];
  csv: string;
  native: {
    csv: string;
    rowErrors: [number, string][];
    wallClockRows: [number, number][];
    unmappedCategories: string[];
  };
  rows: PinnedRow[];
}

const ISO_CASES = ISO_DEV_OUTCOMES.cases as unknown as PinnedIsoCase[];

const PINNED_CARS = [
  { id: 'veh-1', make: 'Honda', model: 'Civic', year: 2020, nickname: 'Daily Driver' },
];

function pinnedRow(row: PlanRow): PinnedRow {
  return {
    status: row.status,
    message: row.message ?? null,
    date: row.expense?.date.toISOString() ?? null,
    clientId: row.expense?.clientId ?? null,
    legacyClientId: row.legacyClientId ?? null,
    aliasClientId: row.aliasClientId ?? null,
  };
}

describe(`a preset reads ISO-looking dates exactly as dev ${ISO_DEV_OUTCOMES.devCommit} did`, () => {
  test('the pinned outcomes come from the dev commit this branch is based on', () => {
    expect(ISO_DEV_OUTCOMES.devCommit).toBe(DEV_REFERENCE_COMMIT);
    expect(ISO_CASES.length).toBe(16);
  });

  for (const pinned of ISO_CASES) {
    test(`${pinned.name}: the native rows, rejected rows, wall clocks and keys dev produced`, () => {
      const mapping: ColumnMapping = {
        source: pinned.source,
        columns: {},
        targetVehicle: 'Daily Driver',
        dateFormat: pinned.dateFormat,
      };
      const next = presetNative(pinned.csv, mapping, () => CAR_UNITS, TIME_ZONE);
      expect(next.csv).toBe(pinned.native.csv);
      expect([...next.rowErrors]).toEqual(pinned.native.rowErrors);
      expect([...next.wallClockRows]).toEqual(pinned.native.wallClockRows);
      expect(next.unmappedCategories).toEqual(pinned.native.unmappedCategories);
      const plan = buildImportPlan(
        next.csv,
        PINNED_CARS,
        next.rowErrors,
        TIME_ZONE,
        100,
        next.wallClockRows
      );
      expect(plan.rows.map(pinnedRow)).toEqual(pinned.rows);
    });
  }

  for (const pinned of ISO_CASES.filter((c) => c.rows.some((row) => row.status === 'ready'))) {
    test(`${pinned.name}: rows dev imported are not imported again`, async () => {
      const mapping: ColumnMapping = {
        source: pinned.source,
        columns: {},
        targetVehicle: await seedUsCar(),
        dateFormat: pinned.dateFormat,
      };
      const devPlan = await planFor(pinned.csv, mapping, devPresetNativeCsv);
      expect(devPlan.rows.map((row) => row.status)).toEqual(pinned.rows.map((row) => row.status));
      await saveDevRows(devPlan);
      const saved = await countExpenses();
      expect(await importThrough(pinned.csv, mapping)).toMatchObject({ imported: 0 });
      expect(await countExpenses()).toBe(saved);
    });
  }
});
