import { describe, expect, test } from 'bun:test';
import { DistanceUnit, VolumeUnit } from '../../../types';
import { buildImportPlan } from '../import-csv';
import type { ColumnMapping } from '../import-mapping';
import {
  findImportFormat,
  IMPORT_DETECT_SAMPLE_LENGTH,
  type ImportFormat,
} from '../import-mapping-presets';

const CARS = [{ id: 'veh-1', make: 'Honda', model: 'Civic', year: 2020, nickname: 'Daily Driver' }];

function format(id: string): ImportFormat {
  const found = findImportFormat(id);
  if (!found) throw new Error(`expected the ${id} format`);
  return found;
}

function importRows(
  id: string,
  csv: string,
  choices: Partial<Pick<ColumnMapping, 'dateFormat' | 'distanceUnit' | 'volumeUnit'>> = {}
) {
  const native = format(id).toNativeCsv(csv, {
    mapping: {
      source: id,
      columns: {},
      dateFormat: 'iso',
      targetVehicle: 'Daily Driver',
      ...choices,
    },
    targetUnitsFor: () => ({ distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US }),
  });
  return buildImportPlan(native.csv, CARS, native.rowErrors, 'UTC', 100, native.wallClockRows).rows;
}

const METRIC_FUELLY = [
  'Date,Odometer (km),Fill Amount (L),Price,Fuel Type',
  '03/04/2026,160.9344,37.8541,36.00,Gas',
].join('\n');

const US_DRIVVO = [
  'Date,Odometer (mi),Total price,Price per unit,Volume (gal),Type of fuel',
  '04/03/2026,100,52.00,5.20,10,Gas',
].join('\n');

describe('a preset file whose headers name their units', () => {
  test('a Fuelly file in kilometers and liters imports its odometer and volume', () => {
    const [row] = importRows('fuelly', METRIC_FUELLY);
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(100);
    expect(row?.expense?.volume).toBeCloseTo(10, 2);
  });

  test('a Drivvo file in miles and US gallons is not converted from kilometers and liters', () => {
    const [row] = importRows('drivvo', US_DRIVVO);
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(100);
    expect(row?.expense?.volume).toBe(10);
  });

  test('detection offers the units the headers name', () => {
    expect(format('fuelly').defaults?.(METRIC_FUELLY)).toMatchObject({
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.LITERS,
    });
    expect(format('drivvo').defaults?.(US_DRIVVO)).toMatchObject({
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
    expect(
      format('fuelly').defaults?.('Date,Odometer,Fill Amount (UK gal),Price\n03/04/2026,1,1,1')
    ).toMatchObject({ distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_UK });
  });

  test('a header with no unit keeps the preset units', () => {
    expect(format('drivvo').defaults?.('Date,Odometer,Total price,Volume,Type of fuel')).toEqual({
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.LITERS,
    });
  });

  test('a picked unit still wins over the one the header names', () => {
    const [row] = importRows('fuelly', METRIC_FUELLY, {
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
    expect(row?.expense?.mileage).toBe(161);
    expect(row?.expense?.volume).toBeCloseTo(37.854, 3);
  });

  test('a column whose header adds something other than a unit is not read as that column', () => {
    const csv = ['Date,Odometer,Fill Amount,Price per unit,Fuel Type', '03/04/2026,1,1,4.00,Gas'];
    const [row] = importRows('fuelly', csv.join('\n'));
    expect(row?.status).toBe('error');
    expect(row?.expense).toBeUndefined();
  });

  test('a preset with no units of its own converts nothing, whatever its headers say', () => {
    const csv = [
      'Vehicle ID,Odometer (km),Qty,Total Cost,Day,Month,Year,Record Type',
      'Daily Driver,1000,50,40.00,20,1,2020,0',
    ].join('\n');
    const [row] = importRows('simply-auto', csv);
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(1000);
    expect(row?.expense?.volume).toBe(50);
  });

  test('a unit of the wrong kind does not make a header match', () => {
    expect(format('fuelly').defaults?.('Date,Odometer (L),Fill Amount (km),Price')).toMatchObject({
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
  });
});

describe('the date order of a preset import with no picked order', () => {
  const header = 'Date,Odometer,Fill Amount,Price,Fuel Type';
  const ambiguous = Array.from(
    { length: Math.ceil(IMPORT_DETECT_SAMPLE_LENGTH / 20) },
    (_, i) => `04/03/2026,${1000 + i},9,36.00,Gas`
  );
  const csv = [header, ...ambiguous, `25/03/2026,${5000},9,36.00,Gas`].join('\n');

  test("reads the order the whole file's dates settle, past the detect sample", () => {
    expect(format('fuelly').defaults?.(csv.slice(0, IMPORT_DETECT_SAMPLE_LENGTH))?.dateFormat).toBe(
      'mdy'
    );
    const rows = importRows('fuelly', csv);
    expect(rows.every((row) => row.status === 'ready')).toBe(true);
    expect(rows[0]?.expense?.date.toISOString().slice(0, 10)).toBe('2026-03-04');
    expect(rows.at(-1)?.expense?.date.toISOString().slice(0, 10)).toBe('2026-03-25');
  });

  test('a picked order still wins over the file', () => {
    const rows = importRows('fuelly', csv, { dateFormat: 'mdy' });
    expect(rows[0]?.expense?.date.toISOString().slice(0, 10)).toBe('2026-04-03');
    expect(rows.at(-1)?.status).toBe('error');
  });
});
