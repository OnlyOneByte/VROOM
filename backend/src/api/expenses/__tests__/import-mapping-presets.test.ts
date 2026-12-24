import { describe, expect, test } from 'bun:test';
import { DistanceUnit, VolumeUnit } from '../../../types';
import { buildImportPlan, type ImportVehicle } from '../import-csv';
import { applyMapping, type ColumnMapping } from '../import-mapping';
import {
  detectImportFormat,
  detectSource,
  findImportFormat,
  IMPORT_FORMATS,
  type ImportFormat,
  inferDateOrder,
  MAPPING_PRESETS,
  normalizeHeader,
  presetToMapping,
  sampleHeaders,
} from '../import-mapping-presets';

describe('normalizeHeader', () => {
  test('lower-cases and strips every non-alphanumeric character', () => {
    expect(normalizeHeader('Odometer (km)')).toBe('odometerkm');
    expect(normalizeHeader('Fuel Type')).toBe('fueltype');
    expect(normalizeHeader('  Total price  ')).toBe('totalprice');
    expect(normalizeHeader('﻿Date')).toBe('date');
  });
});

describe('detectSource — per-preset signatures', () => {
  test('detects a Fuelly export', () => {
    const headers = ['Date', 'Odometer', 'Fill Amount', 'Price', 'Fuel Type', 'Notes'];
    expect(detectSource(headers)?.id).toBe('fuelly');
  });

  test('a flat Fuelio-shaped header row matches no preset (Fuelio exports use the Fuelio parser)', () => {
    expect(detectSource(['Data', 'Odo (km)', 'Fuel (litres)', 'Full', 'Price'])).toBeNull();
    expect(MAPPING_PRESETS.map((p) => p.id)).not.toContain('fuelio');
  });

  test('detects a Drivvo export', () => {
    const headers = ['Date', 'Odometer', 'Total price', 'Price per unit', 'Volume', 'Type of fuel'];
    expect(detectSource(headers)?.id).toBe('drivvo');
  });

  test('an unknown / generic file matches no preset (→ manual mapping)', () => {
    expect(detectSource(['Date', 'Amount', 'Category', 'Vehicle'])).toBeNull();
    expect(detectSource([])).toBeNull();
  });
});

describe('detectSource — robustness', () => {
  test('extra columns and case/spacing/punctuation drift still detect (substring match)', () => {
    const headers = ['NOTES', 'fill_amount!!', 'odometer (mi)', 'date', 'price', 'station'];
    expect(detectSource(headers)?.id).toBe('fuelly');
  });

  test('presets do not cross-detect: a Drivvo file is not read as Fuelly', () => {
    const drivvo = detectSource(['Date', 'Odometer', 'Total price', 'Volume', 'Type of fuel']);
    expect(drivvo?.id).toBe('drivvo');
  });

  test('every preset detects its OWN seeded columns (self-consistency of signature vs columns)', () => {
    for (const preset of MAPPING_PRESETS) {
      const ownHeaders = Object.values(preset.columns);
      expect(
        detectSource(ownHeaders)?.id,
        `preset ${preset.id} should detect its own columns`
      ).toBe(preset.id);
    }
  });
});

describe('presetToMapping feeds applyMapping', () => {
  test('a detected Drivvo preset maps a row end-to-end via applyMapping', () => {
    const headers = ['Date', 'Odometer', 'Volume', 'Total price', 'Type of fuel'];
    const preset = detectSource(headers);
    expect(preset?.id).toBe('drivvo');
    if (!preset) throw new Error('expected Drivvo preset');

    const mapping = presetToMapping(preset, 'Daily Driver');
    expect(mapping.source).toBe('drivvo');
    expect(mapping.targetVehicle).toBe('Daily Driver');
    expect(mapping.dateFormat).toBe('dmy');
    expect(mapping.distanceUnit).toBe(DistanceUnit.KILOMETERS);
    expect(mapping.volumeUnit).toBe(VolumeUnit.LITERS);

    const csv = [
      'Date,Odometer,Volume,Total price,Type of fuel',
      '15/03/2024,160.9344,37.854,52.40,Gas',
    ].join('\n');
    const { csv: native } = applyMapping(csv, mapping, () => ({
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    }));
    const [header, row] = native.split('\n');
    const cells = Object.fromEntries(header.split(',').map((h, i) => [h, row.split(',')[i]]));
    expect(cells.vehicle).toBe('Daily Driver');
    expect(cells.mileage).toBe('100');
    expect(Number(cells.volume)).toBeCloseTo(10, 2);
    expect(cells.amount).toBe('52.40');
  });

  test('presetToMapping leaves targetVehicle undefined when not supplied', () => {
    const preset = MAPPING_PRESETS[0];
    const mapping = presetToMapping(preset);
    expect(mapping.targetVehicle).toBeUndefined();
    expect(mapping.columns).toEqual(preset.columns);
  });
});

const SIMPLY_AUTO_HEADER =
  'Row ID,Vehicle ID,Odometer,Qty,Partial Tank,Missed Fill Up,Total Cost,Distance Travelled,Eff,Octane,Fuel Brand,Filling Station,Notes,Day,Month,Year,Receipt Path,Latitude,Longitude,Record Type,Record Desc';
const SIMPLY_AUTO_ROWS = [
  '50088,Ford EcoSport,1000.0,50.0,0,1,4022.5,0.0,0.0,0.0,,MAULI PUMP,,20,1,2020,,0.0,0.0,0,Fuel Record',
  '50089,Ford EcoSport,1100.0,0.0,0,0,3000.0,0.0,0.0,0.0,null,TALERA FORD,,21,1,2020,,18.66294,73.774527,1,Oil change, Tyre Rotation',
  '50090,Ford EcoSport,1501.0,0.0,0,0,11457.0,0.0,0.0,0.0,null,TATA AIG,,29,1,2020,,0.0,0.0,2,Insurance',
];

describe('the Simply Auto preset', () => {
  test('detects a Simply Auto fuel log from its header row', () => {
    expect(detectSource(SIMPLY_AUTO_HEADER.split(','))?.id).toBe('simply-auto');
  });

  test('imports fuel, service and expense records with the date built from Day, Month and Year', () => {
    const preset = detectSource(SIMPLY_AUTO_HEADER.split(','));
    if (!preset) throw new Error('expected the Simply Auto preset');
    const csv = [SIMPLY_AUTO_HEADER, ...SIMPLY_AUTO_ROWS].join('\n');
    const native = applyMapping(csv, presetToMapping(preset, 'Daily Driver'));
    expect(native.unmappedCategories).toEqual([]);
    expect(native.rowErrors.size).toBe(0);
    const plan = buildImportPlan(native.csv, [
      { id: 'veh-1', make: 'Ford', model: 'EcoSport', year: 2016, nickname: 'Daily Driver' },
    ]);
    expect(plan.errorCount, plan.rows.map((row) => row.message).join(' ')).toBe(0);
    const expenses = plan.rows.map((row) => row.expense);
    expect(expenses.map((e) => e?.category)).toEqual(['fuel', 'maintenance', 'misc']);
    const [header, ...lines] = native.csv.split('\n');
    const dateAt = header?.split(',').indexOf('date') ?? -1;
    expect(lines.map((line) => line.split(',')[dateAt]?.slice(0, 10))).toEqual([
      '2020-01-20',
      '2020-01-21',
      '2020-01-29',
    ]);
    expect(expenses.map((e) => e?.expenseAmount)).toEqual([402250, 300000, 1145700]);
    expect(expenses[0]?.volume).toBe(50);
    expect(expenses[0]?.missedFillup).toBe(true);
    expect(expenses.map((e) => e?.description)).toEqual([
      null,
      'Oil change, Tyre Rotation',
      'Insurance',
    ]);
  });

  test('a file with several cars sends each row to the VROOM car named in its Vehicle ID', () => {
    const preset = detectSource(SIMPLY_AUTO_HEADER.split(','));
    if (!preset) throw new Error('expected the Simply Auto preset');
    const second = (SIMPLY_AUTO_ROWS[0] ?? '').replace('Ford EcoSport', 'Honda City');
    const unknown = (SIMPLY_AUTO_ROWS[0] ?? '').replace('Ford EcoSport', 'Old Van');
    const csv = [SIMPLY_AUTO_HEADER, SIMPLY_AUTO_ROWS[0], second, unknown].join('\n');
    const native = applyMapping(csv, presetToMapping(preset, 'Daily Driver'));
    const plan = buildImportPlan(native.csv, [
      { id: 'veh-1', make: 'Ford', model: 'EcoSport', year: 2016, nickname: 'Ford EcoSport' },
      { id: 'veh-2', make: 'Honda', model: 'City', year: 2019, nickname: 'Honda City' },
      { id: 'veh-3', make: 'Toyota', model: 'Camry', year: 2020, nickname: 'Daily Driver' },
    ]);
    expect(plan.rows.map((row) => row.expense?.vehicleId ?? row.message)).toEqual([
      'veh-1',
      'veh-2',
      'No vehicle named "Old Van" in your garage',
    ]);
  });

  test('a file with one car goes to the car picked in the dialog, whatever its Vehicle ID says', () => {
    const preset = detectSource(SIMPLY_AUTO_HEADER.split(','));
    if (!preset) throw new Error('expected the Simply Auto preset');
    const csv = [SIMPLY_AUTO_HEADER, ...SIMPLY_AUTO_ROWS].join('\n');
    const plan = buildImportPlan(applyMapping(csv, presetToMapping(preset, 'Daily Driver')).csv, [
      { id: 'veh-3', make: 'Toyota', model: 'Camry', year: 2020, nickname: 'Daily Driver' },
    ]);
    expect(plan.rows.map((row) => row.expense?.vehicleId)).toEqual(['veh-3', 'veh-3', 'veh-3']);
  });

  test('a service row keeps both its task names and its notes', () => {
    const preset = detectSource(SIMPLY_AUTO_HEADER.split(','));
    if (!preset) throw new Error('expected the Simply Auto preset');
    const service = (SIMPLY_AUTO_ROWS[1] ?? '').replace(
      'TALERA FORD,,',
      'TALERA FORD,Checked brakes,'
    );
    const fuel = (SIMPLY_AUTO_ROWS[0] ?? '').replace('MAULI PUMP,,', 'MAULI PUMP,Full tank,');
    const csv = [SIMPLY_AUTO_HEADER, fuel, service].join('\n');
    const plan = buildImportPlan(applyMapping(csv, presetToMapping(preset, 'Daily Driver')).csv, [
      { id: 'veh-1', make: 'Ford', model: 'EcoSport', year: 2016, nickname: 'Daily Driver' },
    ]);
    expect(plan.rows.map((row) => row.expense?.description)).toEqual([
      'Full tank',
      'Oil change, Tyre Rotation: Checked brakes',
    ]);
  });

  test('a row that ends before a repeated column keeps the first column of that name', () => {
    const csv = ['Date,Price,Note,Note', '2026-03-01,12.50,first'].join('\n');
    const native = applyMapping(csv, {
      columns: { date: 'Date', amount: 'Price', description: 'Note' },
      targetVehicle: 'Daily Driver',
      dateFormat: 'iso',
      defaultCategory: 'misc',
    });
    const plan = buildImportPlan(native.csv, [
      { id: 'veh-1', make: 'Ford', model: 'EcoSport', year: 2016, nickname: 'Daily Driver' },
    ]);
    expect(plan.rows[0]?.expense?.description ?? plan.rows[0]?.message).toBe('first');
  });

  test('a row with a missing date part has no date instead of a wrong one', () => {
    const preset = detectSource(SIMPLY_AUTO_HEADER.split(','));
    if (!preset) throw new Error('expected the Simply Auto preset');
    const complete = SIMPLY_AUTO_ROWS[0] ?? '';
    const missing = complete.replace(',20,1,2020,', ',,1,2020,');
    const csv = [SIMPLY_AUTO_HEADER, complete, missing].join('\n');
    const [header, ...lines] = applyMapping(csv, presetToMapping(preset)).csv.split('\n');
    const dateAt = header?.split(',').indexOf('date') ?? -1;
    const dates = lines.map((line) => line.split(',')[dateAt] ?? '');
    expect(dates[0]?.slice(0, 10)).toBe('2020-01-20');
    expect(dates[1]).toBe('');
  });
});

describe('fuel-log presets import rows as fuel', () => {
  const vehicles: ImportVehicle[] = [
    { id: 'veh-1', make: 'Honda', model: 'Civic', year: 2020, nickname: 'Daily Driver' },
  ];

  const PRESET_ROWS: Record<string, string> = {
    fuelly: [
      'Date,Odometer,Fill Amount,Price,Fuel Type,Notes',
      '03/01/2026,30000,9,36.00,Gas,x',
    ].join('\n'),
    drivvo: [
      'Date,Odometer,Total price,Price per unit,Volume,Type of fuel,Observation',
      '01/03/2026,48280,52.00,1.53,34,Gas,x',
    ].join('\n'),
    'simply-auto': [SIMPLY_AUTO_HEADER, SIMPLY_AUTO_ROWS[0]].join('\n'),
  };

  test('every preset defaults a file with no category column to fuel', () => {
    for (const preset of MAPPING_PRESETS) {
      const mapping = presetToMapping(preset, 'Daily Driver');
      expect(mapping.defaultCategory, `${preset.id} default category`).toBe('fuel');
      const csv = PRESET_ROWS[preset.id];
      expect(csv, `add a sample row for preset ${preset.id}`).toBeDefined();

      const native = applyMapping(csv, mapping, () => ({
        distanceUnit: DistanceUnit.MILES,
        volumeUnit: VolumeUnit.GALLONS_US,
      }));
      const plan = buildImportPlan(native.csv, vehicles);

      expect(plan.errorCount, `${preset.id} errors: ${plan.rows[0]?.message}`).toBe(0);
      expect(plan.readyCount, `${preset.id} ready count`).toBe(1);
      expect(plan.rows[0]?.expense?.category, `${preset.id} category`).toBe('fuel');
      expect(plan.rows[0]?.expense?.vehicleId).toBe('veh-1');
    }
  });
});

describe('the ImportFormat registry', () => {
  const FUELIO_SAMPLE = '"## Vehicle"\n"Name"\n"Golf"\n\n"## Log"\n"Data","Odo (km)"\n';

  test('every format has a unique id and every preset is registered', () => {
    const ids = IMPORT_FORMATS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const preset of MAPPING_PRESETS)
      expect(findImportFormat(preset.id)?.label).toBe(preset.label);
  });

  test('detectImportFormat reads a multi-section export and a header row from the same sample input', () => {
    expect(detectImportFormat(FUELIO_SAMPLE)?.id).toBe('fuelio');
    expect(
      detectImportFormat('"Date","Odometer","Fill Amount","Price"\n03/01/2026,1,2,3')?.id
    ).toBe('fuelly');
    expect(detectImportFormat('date,vehicle,category,amount')).toBeNull();
    expect(detectImportFormat('')).toBeNull();
  });

  test('sampleHeaders takes the first non-blank line and unquotes it', () => {
    expect(sampleHeaders('\n"Total price","Type of fuel"\nx,y')).toEqual([
      'Total price',
      'Type of fuel',
    ]);
    expect(sampleHeaders('')).toEqual([]);
  });

  test('a preset format fills its own columns, units and category map from the format id', () => {
    const fuelly = findImportFormat('fuelly');
    if (!fuelly) throw new Error('expected the Fuelly format');
    const { csv, unmappedCategories } = fuelly.toNativeCsv(
      'Date,Odometer,Fill Amount,Price,Fuel Type\n03/01/2026,30000,9,36.00,Gas',
      {
        mapping: {
          source: 'fuelly',
          columns: {},
          dateFormat: 'iso',
          targetVehicle: 'Daily Driver',
        },
        targetUnitsFor: () => ({}),
      }
    );
    expect(unmappedCategories).toEqual([]);
    const plan = buildImportPlan(csv, [
      { id: 'veh-1', make: 'Honda', model: 'Civic', year: 2020, nickname: 'Daily Driver' },
    ]);
    expect(plan.rows[0]?.expense).toMatchObject({ category: 'fuel', mileage: 30000, volume: 9 });
  });
});

const FUELLY_HEADER = 'Date,Odometer,Fill Amount,Price,Fuel Type';

function format(id: string): ImportFormat {
  const found = findImportFormat(id);
  if (!found) throw new Error(`expected the ${id} format`);
  return found;
}

function nativeRow(
  id: string,
  csv: string,
  choices: Partial<Pick<ColumnMapping, 'dateFormat' | 'distanceUnit' | 'volumeUnit'>>
): Record<string, string> {
  const { csv: native } = format(id).toNativeCsv(csv, {
    mapping: {
      source: id,
      columns: {},
      dateFormat: 'iso',
      targetVehicle: 'Daily Driver',
      ...choices,
    },
    targetUnitsFor: () => ({ distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US }),
  });
  const [header, row] = native.split('\n');
  return Object.fromEntries(header.split(',').map((h, i) => [h, row.split(',')[i] ?? '']));
}

describe('the date order a preset file is read in', () => {
  test('a first number over 12 means day first, a second one over 12 means month first', () => {
    expect(
      inferDateOrder(`${FUELLY_HEADER}\n03/01/2026,1,1,1,Gas\n25/01/2026,2,1,1,Gas`, 'Date')
    ).toBe('dmy');
    expect(
      inferDateOrder(`${FUELLY_HEADER}\n01/03/2026,1,1,1,Gas\n01/25/2026,2,1,1,Gas`, 'Date')
    ).toBe('mdy');
  });

  test('dates that fit either order, or disagree, settle nothing', () => {
    expect(
      inferDateOrder(`${FUELLY_HEADER}\n03/01/2026,1,1,1,Gas\n04/02/2026,2,1,1,Gas`, 'Date')
    ).toBeNull();
    expect(
      inferDateOrder(`${FUELLY_HEADER}\n25/01/2026,1,1,1,Gas\n01/25/2026,2,1,1,Gas`, 'Date')
    ).toBeNull();
    expect(inferDateOrder(`${FUELLY_HEADER}\n25/01/2026,1,1,1,Gas`, 'When')).toBeNull();
  });

  test("detection offers the file's own date order, or the preset's marked unresolved", () => {
    const fuelly = format('fuelly');
    expect(fuelly.defaults?.(`${FUELLY_HEADER}\n25/03/2026,30000,9,36.00,Gas`)).toEqual({
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
      unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit'],
    });
    expect(fuelly.defaults?.(`${FUELLY_HEADER}\n03/04/2026,30000,9,36.00,Gas`)).toMatchObject({
      dateFormat: 'mdy',
      unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit'],
    });
    expect(fuelly.defaults?.(`${FUELLY_HEADER}\n03/25/2026,30000,9,36.00,Gas`)).toMatchObject({
      dateFormat: 'mdy',
      unresolved: ['distanceUnit', 'volumeUnit'],
    });
    const drivvo = 'Date,Odometer,Volume,Total price,Type of fuel\n03/04/2026,100,10,20,Gas';
    expect(format('drivvo').defaults?.(drivvo)).toEqual({
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.LITERS,
      unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit'],
    });
  });

  test('a sample cut off inside a quoted cell still settles the order from its whole rows', () => {
    const rows = [
      '25/03/2026,30000,9,36.00,"filled up, all good"',
      '02/04/2026,30320,8.5,34.10,"half',
    ];
    const sample = `${FUELLY_HEADER.replace('Fuel Type', 'Notes')}\n${rows.join('\n')}`;
    expect(inferDateOrder(sample, 'Date')).toBe('dmy');
    expect(format('fuelly').defaults?.(sample)?.dateFormat).toBe('dmy');
  });

  test('a preset that builds its date from separate columns offers no choices', () => {
    expect(format('simply-auto').defaults?.(SIMPLY_AUTO_HEADER)).toBeUndefined();
  });
});

describe("the person's date order and units win over the preset's", () => {
  const FILE = `${FUELLY_HEADER}\n04/03/2026,160.9344,37.8541,36.00,Gas`;

  test('a picked date order and units are used instead of the defaults', () => {
    const row = nativeRow('fuelly', FILE, {
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.LITERS,
    });
    expect(row.date?.slice(0, 10)).toBe('2026-03-04');
    expect(row.mileage).toBe('100');
    expect(Number(row.volume)).toBeCloseTo(10, 2);
  });

  test('a request with no choices keeps the preset defaults', () => {
    const row = nativeRow('fuelly', FILE, {});
    expect(row.date?.slice(0, 10)).toBe('2026-04-03');
    expect(row.mileage).toBe('161');
    expect(Number(row.volume)).toBeCloseTo(37.8541, 3);
  });

  test('only a day or month order can replace a preset date order', () => {
    expect(nativeRow('fuelly', FILE, { dateFormat: 'epoch' }).date?.slice(0, 10)).toBe(
      '2026-04-03'
    );
  });
});

describe("the person's date order and units win over Drivvo's", () => {
  const FILE = 'Date,Odometer,Volume,Total price,Type of fuel\n04/03/2026,100,10,20,Gas';

  test('a picked month-first order and US units replace day-first kilometers and liters', () => {
    const row = nativeRow('drivvo', FILE, {
      dateFormat: 'mdy',
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
    expect(row.date?.slice(0, 10)).toBe('2026-04-03');
    expect(row.mileage).toBe('100');
    expect(Number(row.volume)).toBeCloseTo(10, 2);
  });

  test('with no choices the Drivvo defaults apply', () => {
    const row = nativeRow('drivvo', FILE, {});
    expect(row.date?.slice(0, 10)).toBe('2026-03-04');
    expect(row.mileage).toBe('62');
    expect(Number(row.volume)).toBeCloseTo(2.6417, 3);
  });
});
