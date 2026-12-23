import { describe, expect, test } from 'bun:test';
import { DistanceUnit, VolumeUnit } from '../../../types';
import { buildImportPlan } from '../import-csv';
import type { ColumnMapping, TargetUnits } from '../import-mapping';
import { findImportFormat, type ImportChoices, type ImportFormat } from '../import-mapping-presets';
import { distanceUnitInLabel, volumeUnitInLabel } from '../import-unit-labels';

const CARS = [{ id: 'veh-1', make: 'Honda', model: 'Civic', year: 2020, nickname: 'Daily Driver' }];
const US_CAR: TargetUnits = { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US };
const METRIC_CAR: TargetUnits = {
  distanceUnit: DistanceUnit.KILOMETERS,
  volumeUnit: VolumeUnit.LITERS,
};

type Choices = Partial<
  Pick<ColumnMapping, 'dateFormat' | 'dateFormatPicked' | 'distanceUnit' | 'volumeUnit'>
>;

function format(id: string): ImportFormat {
  const found = findImportFormat(id);
  if (!found) throw new Error(`expected the ${id} format`);
  return found;
}

function importRows(id: string, csv: string, choices: Choices = {}, target = US_CAR) {
  const native = format(id).toNativeCsv(csv, {
    mapping: {
      source: id,
      columns: {},
      dateFormat: 'iso',
      targetVehicle: 'Daily Driver',
      ...choices,
    },
    targetUnitsFor: () => target,
    timeZone: 'UTC',
  });
  return buildImportPlan(native.csv, CARS, native.rowErrors, 'UTC', 100, native.wallClockRows).rows;
}

function nativeCells(id: string, csv: string, choices: Choices = {}) {
  const native = format(id).toNativeCsv(csv, {
    mapping: {
      source: id,
      columns: {},
      dateFormat: 'iso',
      targetVehicle: 'Daily Driver',
      ...choices,
    },
    targetUnitsFor: () => ({}),
    timeZone: 'UTC',
  });
  const [header = '', ...lines] = native.csv.split('\n');
  const names = header.split(',');
  return lines.map((line) => Object.fromEntries(line.split(',').map((v, i) => [names[i], v])));
}

function detected(id: string, csv: string): ImportChoices | undefined {
  return format(id).defaults?.(csv);
}

function picks(choices: ImportChoices | undefined): Choices {
  const { dateFormat, distanceUnit, volumeUnit } = choices ?? {};
  return { dateFormat, distanceUnit, volumeUnit };
}

const day = (row: { expense?: { date: Date } } | undefined) =>
  row?.expense?.date.toISOString().slice(0, 10);

interface PresetFiles {
  id: string;
  header: (odometer: string, volume: string) => string;
  row: (date: string, odometer: string, volume: string) => string;
  usLabels: [string, string];
  metricLabels: [string, string];
}

const PRESETS: PresetFiles[] = [
  {
    id: 'fuelly',
    header: (odometer, volume) => `Date,${odometer},${volume},Price,Fuel Type`,
    row: (date, odometer, volume) => `${date},${odometer},${volume},40.00,Gas`,
    usLabels: ['Odometer (mi)', 'Fill Amount (US gal)'],
    metricLabels: ['Odometer (km)', 'Fill Amount (L)'],
  },
  {
    id: 'drivvo',
    header: (odometer, volume) => `Date,${odometer},Total price,${volume},Type of fuel`,
    row: (date, odometer, volume) => `${date},${odometer},40.00,${volume},Gas`,
    usLabels: ['Odometer (mi)', 'Volume (US gallon)'],
    metricLabels: ['Odometer (km)', 'Volume (liters)'],
  },
];

const DATE_ORDERS = [
  { order: 'mdy', dates: ['04/25/2026', '05/03/2026'] },
  { order: 'dmy', dates: ['25/04/2026', '03/05/2026'] },
] as const;

describe('a Fuelly or Drivvo file is detected in its own units and date order', () => {
  for (const preset of PRESETS) {
    for (const { order, dates } of DATE_ORDERS) {
      test(`${preset.id}, ${order}, miles and US gallons into a km and litre car`, () => {
        const csv = [
          preset.header(...preset.usLabels),
          preset.row(dates[0], '100', '10'),
          preset.row(dates[1], '200', '10'),
        ].join('\n');
        const choices = detected(preset.id, csv);
        expect(choices).toEqual({
          dateFormat: order,
          distanceUnit: DistanceUnit.MILES,
          volumeUnit: VolumeUnit.GALLONS_US,
          unresolved: [],
        });
        const rows = importRows(preset.id, csv, picks(choices), METRIC_CAR);
        expect(rows.map((r) => r.status)).toEqual(['ready', 'ready']);
        expect(rows.map(day)).toEqual(['2026-04-25', '2026-05-03']);
        expect(rows[0]?.expense?.mileage).toBe(161);
        expect(rows[0]?.expense?.volume).toBeCloseTo(37.854, 3);
      });

      test(`${preset.id}, ${order}, km and litres into a miles and US gallon car`, () => {
        const csv = [
          preset.header(...preset.metricLabels),
          preset.row(dates[0], '160.9344', '37.8541'),
          preset.row(dates[1], '321.8688', '37.8541'),
        ].join('\n');
        const choices = detected(preset.id, csv);
        expect(choices).toEqual({
          dateFormat: order,
          distanceUnit: DistanceUnit.KILOMETERS,
          volumeUnit: VolumeUnit.LITERS,
          unresolved: [],
        });
        const rows = importRows(preset.id, csv, picks(choices), US_CAR);
        expect(rows.map((r) => r.status)).toEqual(['ready', 'ready']);
        expect(rows.map(day)).toEqual(['2026-04-25', '2026-05-03']);
        expect(rows[0]?.expense?.mileage).toBe(100);
        expect(rows[0]?.expense?.volume).toBeCloseTo(10, 2);
      });
    }
  }
});

describe('what detection leaves for the person to pick', () => {
  test('a Fuelly file with no unit labels and only ambiguous dates settles nothing', () => {
    const csv = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,10,40.00';
    expect(detected('fuelly', csv)).toEqual({
      dateFormat: 'mdy',
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
      unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit'],
    });
  });

  test('a Drivvo file with no unit labels settles its dates but not its units', () => {
    const csv = 'Date,Odometer,Total price,Volume,Type of fuel\n25/03/2026,50000,40,10,Gas';
    expect(detected('drivvo', csv)).toEqual({
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.LITERS,
      unresolved: ['distanceUnit', 'volumeUnit'],
    });
  });

  test('the units the person picks for an unlabelled Drivvo file are the ones imported', () => {
    const csv = 'Date,Odometer,Total price,Volume,Type of fuel\n25/03/2026,50000,40,10,Gas';
    const [row] = importRows('drivvo', csv, {
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
    expect(row?.expense?.mileage).toBe(50000);
    expect(row?.expense?.volume).toBe(10);
  });

  test('a bare gallon label suggests US gallons but leaves the choice to the person', () => {
    for (const label of ['gal', 'gallons', 'Gallon']) {
      const csv = `Date,Odometer (mi),Total price,Volume (${label}),Type of fuel\n25/03/2026,100,40,10,Gas`;
      expect(detected('drivvo', csv)).toMatchObject({
        distanceUnit: DistanceUnit.MILES,
        volumeUnit: VolumeUnit.GALLONS_US,
        unresolved: ['volumeUnit'],
      });
    }
    const csv =
      'Date,Odometer (mi),Total price,Volume (gal),Type of fuel\n25/03/2026,100,40,10,Gas';
    const [row] = importRows('drivvo', csv, { volumeUnit: VolumeUnit.GALLONS_UK });
    expect(row?.expense?.volume).toBeCloseTo(12.009, 3);
  });

  test('a label that names no unit still reads the column and asks for the unit', () => {
    const csv = 'Date,Odometer (reading),Fill Amount,Price\n25/03/2026,1609.344,10,40.00';
    expect(detected('fuelly', csv)?.unresolved).toEqual(['distanceUnit', 'volumeUnit']);
    const [row] = importRows('fuelly', csv, {
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
    });
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(1000);
  });

  test('dates that disagree, or are all ambiguous, leave the date format to the person', () => {
    const header = 'Date,Odometer,Total price,Volume,Type of fuel';
    for (const dates of [
      ['04/03/2026', '05/06/2026'],
      ['25/03/2026', '03/25/2026'],
      ['2026-03-25', '04/03/2026'],
      [''],
    ]) {
      const csv = [header, ...dates.map((d) => `${d},100,40,10,Gas`)].join('\n');
      const choices = detected('drivvo', csv);
      expect(choices?.dateFormat).toBe('dmy');
      expect(choices?.unresolved).toContain('dateFormat');
    }
  });

  test('a date no order can read is not evidence for either order', () => {
    for (const impossible of [
      '31/02/2026',
      '30/02/2026',
      '13/13/2026',
      '25/03/1800',
      '25/03/2200',
    ]) {
      const csv = `Date,Odometer,Fill Amount,Price\n${impossible},1,1,1\n04/03/2026,2,1,1`;
      expect(detected('fuelly', csv)?.unresolved).toContain('dateFormat');
    }
  });
});

describe('the date format detection reports', () => {
  test('year-first dates are detected as ISO and import on their own day', () => {
    for (const id of ['fuelly', 'drivvo']) {
      const csv =
        id === 'fuelly'
          ? 'Date,Odometer,Fill Amount,Price\n2026-03-25,1,1,1\n2026-04-02T08:30:00,2,1,1'
          : 'Date,Odometer,Total price,Volume,Type of fuel\n2026-03-25,1,1,1,Gas\n2026-04-02T08:30:00,2,1,1,Gas';
      const choices = detected(id, csv);
      expect(choices?.dateFormat).toBe('iso');
      expect(choices?.unresolved).not.toContain('dateFormat');
      const rows = importRows(id, csv, { dateFormat: 'iso' });
      expect(rows.map(day)).toEqual(['2026-03-25', '2026-04-02']);
    }
  });

  test('a date with a T before its time settles the order and imports', () => {
    const csv = 'Date,Odometer,Fill Amount,Price\n25/03/2026T08:00:00,1,1,1';
    const choices = detected('fuelly', csv);
    expect(choices?.dateFormat).toBe('dmy');
    expect(choices?.unresolved).not.toContain('dateFormat');
    const [row] = importRows('fuelly', csv, picks(choices));
    expect(row?.status, row?.message).toBe('ready');
    expect(day(row)).toBe('2026-03-25');
  });

  test('an unreadable date does not stop the readable ones from settling the order', () => {
    const csv =
      'Date,Odometer,Fill Amount,Price\n31/02/2026,1,1,1\n25/03/2026,2,1,1\n04/03/2026,3,1,1';
    expect(detected('fuelly', csv)).toMatchObject({ dateFormat: 'dmy' });
    expect(detected('fuelly', csv)?.unresolved).not.toContain('dateFormat');
  });
});

describe('the Fuelio import reads the shared vocabulary with its own cues', () => {
  const fuelioDistance = (key: string) => {
    if (/\bmi\b|mile/i.test(key)) return DistanceUnit.MILES;
    if (/\bkm\b|kilomet/i.test(key)) return DistanceUnit.KILOMETERS;
    return null;
  };
  const fuelioVolume = (key: string) => {
    if (/us\s*gallon/i.test(key)) return VolumeUnit.GALLONS_US;
    if (/uk\s*gallon|imp/i.test(key)) return VolumeUnit.GALLONS_UK;
    if (/gallon/i.test(key)) return VolumeUnit.GALLONS_US;
    if (/litre|liter/i.test(key)) return VolumeUnit.LITERS;
    return null;
  };
  const HEADERS = [
    'Odo (km)',
    'Odo (mi)',
    'Odo (kms)',
    'Odo (miles)',
    'Odo(Kilometres)',
    'Odometer milestone',
    'Odo (kilometro)',
    'Fuel (litres)',
    'Fuel (liters)',
    'Fuel (US gallon)',
    'Fuel (USgallons)',
    'Fuel (UK gallon)',
    'Fuel (imported)',
    'Fuel (Imp. gal)',
    'Fuel (gallons)',
    'Fuel (gal)',
    'Fuel (US gal)',
    'Fuel (L)',
    'Fuel (kWh)',
    'Data',
  ];

  test('every header gets the unit the Fuelio patterns gave it', () => {
    for (const header of HEADERS) {
      expect(distanceUnitInLabel(header, 'fuelio'), header).toBe(fuelioDistance(header));
      expect(volumeUnitInLabel(header, 'fuelio')?.unit ?? null, header).toBe(fuelioVolume(header));
    }
  });
});

describe('unit labels', () => {
  test('every spelling the Fuelio import knows is read the same way here', () => {
    expect(distanceUnitInLabel('Odo (km)')).toBe(DistanceUnit.KILOMETERS);
    expect(distanceUnitInLabel('Odo (mi)')).toBe(DistanceUnit.MILES);
    expect(volumeUnitInLabel('Fuel (litres)')).toEqual({ unit: VolumeUnit.LITERS, sure: true });
    expect(volumeUnitInLabel('Fuel (US gallon)')).toEqual({
      unit: VolumeUnit.GALLONS_US,
      sure: true,
    });
    expect(volumeUnitInLabel('Fuel (UK gallon)')).toEqual({
      unit: VolumeUnit.GALLONS_UK,
      sure: true,
    });
  });

  test('qualified gallon labels are read as that gallon', () => {
    const cases: [string, VolumeUnit][] = [
      ['US gallon', VolumeUnit.GALLONS_US],
      ['gallons US', VolumeUnit.GALLONS_US],
      ['US gal', VolumeUnit.GALLONS_US],
      ['UK gallon', VolumeUnit.GALLONS_UK],
      ['gallons UK', VolumeUnit.GALLONS_UK],
      ['Imperial gallons', VolumeUnit.GALLONS_UK],
      ['L', VolumeUnit.LITERS],
      ['ltr', VolumeUnit.LITERS],
    ];
    for (const [label, unit] of cases) {
      const csv = `Date,Odometer (mi),Total price,Volume (${label}),Type of fuel\n25/03/2026,100,40,10,Gas`;
      expect(detected('drivvo', csv), label).toMatchObject({ volumeUnit: unit, unresolved: [] });
      const [row] = importRows('drivvo', csv, {}, METRIC_CAR);
      expect(row?.status, `${label}: ${row?.message}`).toBe('ready');
      expect(row?.expense?.mileage).toBe(161);
    }
  });

  test('a picked unit wins over the one the header names', () => {
    const csv = 'Date,Odometer (km),Fill Amount (L),Price\n25/03/2026,160.9344,37.8541,40.00';
    const [row] = importRows('fuelly', csv, {
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.MILES,
      volumeUnit: VolumeUnit.GALLONS_US,
    });
    expect(row?.expense?.mileage).toBe(161);
    expect(row?.expense?.volume).toBeCloseTo(37.854, 3);
  });

  test('with no unit picked, the unit the header names is used', () => {
    const csv = 'Date,Odometer (km),Fill Amount (L),Price\n25/03/2026,160.9344,37.8541,40.00';
    const [row] = importRows('fuelly', csv, { dateFormat: 'dmy' });
    expect(row?.expense?.mileage).toBe(100);
    expect(row?.expense?.volume).toBeCloseTo(10, 2);
  });
});

describe('which header a preset column reads', () => {
  test('a date, odometer or volume header that differs only in case or punctuation is read', () => {
    const csv = 'DATE,odometer,Fill-Amount,Price\n25/03/2026,1000,10,40.00';
    const [row] = importRows('fuelly', csv, { dateFormat: 'dmy' });
    expect(row?.status, row?.message).toBe('ready');
    expect(day(row)).toBe('2026-03-25');
    expect(row?.expense?.mileage).toBe(1000);
    expect(row?.expense?.volume).toBe(10);
  });

  test('every other column reads only its exact header', () => {
    const fuelly =
      'Date,Odometer,Fill Amount,PRICE,price,notes,fuel type\n25/03/2026,1,1,40,40,Highway,Diesel';
    expect(nativeCells('fuelly', fuelly, { dateFormat: 'dmy' })[0]).toMatchObject({
      amount: '',
      description: '',
      fuelType: '',
    });
    const drivvo =
      'Date,Odometer,Total Price,Volume,Type of fuel,observation\n25/03/2026,1,40,1,Gas,Highway';
    expect(nativeCells('drivvo', drivvo, { dateFormat: 'dmy' })[0]).toMatchObject({
      amount: '',
      description: '',
      fuelType: 'Gas',
    });
  });

  test('the exact header wins over one that only matches loosely', () => {
    const csv = 'Date,odometer,Odometer,Fill Amount,Price\n25/03/2026,5,1000,10,40.00';
    const [row] = importRows('fuelly', csv, { dateFormat: 'dmy' });
    expect(row?.expense?.mileage).toBe(1000);
  });

  test('an unbracketed unit label binds the column and names its unit', () => {
    const csv =
      'Date,Odometer km,Total price,Volume US gallon,Type of fuel\n25/03/2026,100,40,10,Gas';
    expect(detected('drivvo', csv)).toEqual({
      dateFormat: 'dmy',
      distanceUnit: DistanceUnit.KILOMETERS,
      volumeUnit: VolumeUnit.GALLONS_US,
      unresolved: [],
    });
    const [row] = importRows('drivvo', csv, picks(detected('drivvo', csv)), METRIC_CAR);
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(100);
    expect(row?.expense?.volume).toBeCloseTo(37.854, 3);
  });

  test('an unbracketed suffix that is not a unit label does not bind', () => {
    const csv = 'Date,Odometer reading,Fill Amount per tank,Price\n25/03/2026,100,10,40';
    expect(nativeCells('fuelly', csv, { dateFormat: 'dmy' })[0]).toMatchObject({
      mileage: '',
      volume: '',
    });
  });

  test('a unit is resolved only from a whole unit word, not from part of another word', () => {
    const drivvo = (volume: string, odometer = 'Odometer (km)') =>
      `Date,${odometer},Total price,Volume (${volume}),Type of fuel\n25/03/2026,100,40,10,Gas`;
    for (const label of ['imported', 'galore', 'legal', 'multimeter']) {
      const csv = drivvo(label);
      expect(detected('drivvo', csv)?.unresolved, label).toEqual(['volumeUnit']);
      expect(nativeCells('drivvo', csv, { dateFormat: 'dmy' })[0]?.volume, label).toBe('10');
    }
    for (const label of ['milestone', 'kmh']) {
      const csv = drivvo('L', `Odometer (${label})`);
      expect(detected('drivvo', csv)?.unresolved, label).toEqual(['distanceUnit']);
    }
    expect(detected('drivvo', drivvo('Lt.'))?.unresolved).toEqual([]);
  });

  test('a header that adds something other than a bracketed label is not read', () => {
    const csv = 'Date,Odometer,Fill Amount,Price per unit,Fuel Type\n03/04/2026,1,1,4.00,Gas';
    const [row] = importRows('fuelly', csv);
    expect(row?.status).toBe('error');
    expect(row?.expense).toBeUndefined();
  });

  test('an odometer labelled with a volume unit is not read as the odometer', () => {
    const csv = 'Date,Odometer (L),Fill Amount (US gal),Price\n25/03/2026,1000,10,40.00';
    expect(detected('fuelly', csv)?.unresolved).toEqual(['distanceUnit']);
    expect(nativeCells('fuelly', csv, { dateFormat: 'dmy' })[0]).toMatchObject({
      mileage: '',
      volume: '10',
    });
  });

  test('a volume labelled with a distance unit is not read as the volume', () => {
    const csv = 'Date,Odometer (mi),Fill Amount (km),Price\n25/03/2026,1000,10,40.00';
    expect(detected('fuelly', csv)?.unresolved).toEqual(['volumeUnit']);
    expect(nativeCells('fuelly', csv, { dateFormat: 'dmy' })[0]).toMatchObject({
      mileage: '1000',
      volume: '',
    });
  });

  test('Simply Auto reads only its exact headers, so a labelled odometer is not misread', () => {
    const csv = [
      'Vehicle ID,Odometer (km),Qty,Total Cost,Day,Month,Year,Record Type,Missed Fill Up',
      'Daily Driver,1000,50,40.00,20,1,2020,0,0',
    ].join('\n');
    const [row] = importRows('simply-auto', csv);
    expect(row?.status).toBe('error');
    expect(row?.expense).toBeUndefined();
  });
});

describe('an import request that picks no date order', () => {
  const csv = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,10,40.00\n25/03/2026,1010,10,40.00';

  test("keeps the preset's order, whatever the file's dates say", () => {
    const rows = importRows('fuelly', csv, { dateFormat: 'iso' });
    expect(day(rows[0])).toBe('2026-04-03');
    expect(rows[1]?.status).toBe('error');
  });

  test('a picked ISO format is honoured, so a day-month date is refused, not guessed', () => {
    const rows = importRows('fuelly', csv, { dateFormat: 'iso', dateFormatPicked: true });
    expect(rows.map((r) => r.status)).toEqual(['error', 'error']);
    const iso = 'Date,Odometer,Fill Amount,Price\n2026-03-04,1000,10,40.00';
    const [row] = importRows('fuelly', iso, { dateFormat: 'iso', dateFormatPicked: true });
    expect(day(row)).toBe('2026-03-04');
  });

  test('a picked day-month order is used as before', () => {
    const rows = importRows('fuelly', csv, { dateFormat: 'dmy', dateFormatPicked: true });
    expect(rows.map(day)).toEqual(['2026-03-04', '2026-03-25']);
  });

  test('a replay gets the same import keys as before, so nothing is imported twice', () => {
    const legacy = importRows('fuelly', csv, { dateFormat: 'mdy' });
    const replay = importRows('fuelly', csv, { dateFormat: 'iso' });
    expect(replay[0]?.expense?.clientId).toBe(legacy[0]?.expense?.clientId);
    expect(replay[0]?.legacyClientId).toBe(legacy[0]?.legacyClientId);
  });
});

describe('one label matcher reads bracketed and unbracketed unit labels', () => {
  const drivvo = (odometer: string, volume: string) =>
    `Date,${odometer},Total price,${volume},Type of fuel\n25/03/2026,100,40,10,Gas`;

  test('every imperial gallon spelling is read the same way with or without brackets', () => {
    for (const label of [
      'Imp. gal',
      'Imp gal',
      'imp',
      'Imperial gallons',
      'UK gal',
      'gal UK',
      'U.K. gal',
      'U.K. gallons',
    ]) {
      for (const volume of [`Volume (${label})`, `Volume ${label}`]) {
        const csv = drivvo('Odometer km', volume);
        expect(detected('drivvo', csv), volume).toEqual({
          dateFormat: 'dmy',
          distanceUnit: DistanceUnit.KILOMETERS,
          volumeUnit: VolumeUnit.GALLONS_UK,
          unresolved: [],
        });
        const [row] = importRows('drivvo', csv, picks(detected('drivvo', csv)), METRIC_CAR);
        expect(row?.status, `${volume}: ${row?.message}`).toBe('ready');
        expect(row?.expense?.volume).toBeCloseTo(45.461, 3);
      }
    }
  });

  test('a label that names more than one unit is left to the person, and its column still reads', () => {
    for (const [odometer, volume] of [
      ['Odometer (km/mi)', 'Volume (L / UK gal)'],
      ['Odometer km/mi', 'Volume L / UK gal'],
      ['Odometer (mi or km)', 'Volume (US gal or UK gal)'],
      ['Odometer mi or km', 'Volume US gal or UK gal'],
      ['Odometer (km)', 'Volume UK and US gallons'],
      ['Odometer (km)', 'Volume (UK and US gallons)'],
      ['Odometer (km)', 'Volume (L/gal)'],
      ['Odometer (km)', 'Volume (UK/US gallons)'],
      ['Odometer (km)', 'Volume UK/US gallons'],
      ['Odometer (km)', 'Volume (U.S./U.K. gal)'],
    ] as const) {
      const csv = drivvo(odometer, volume);
      const choices = detected('drivvo', csv);
      expect(choices?.unresolved, `${odometer} ${volume}`).toContain('volumeUnit');
      if (odometer !== 'Odometer (km)') expect(choices?.unresolved).toContain('distanceUnit');
      const cells = nativeCells('drivvo', csv, { dateFormat: 'dmy' })[0];
      expect(cells, `${odometer} ${volume}`).toMatchObject({ mileage: '100', volume: '10' });
    }
  });

  test('a label naming both gallon standards imports the one the person picks', () => {
    const csv = drivvo('Odometer (km)', 'Volume (UK/US gallons)');
    const [row] = importRows(
      'drivvo',
      csv,
      { dateFormat: 'dmy', volumeUnit: VolumeUnit.GALLONS_UK },
      METRIC_CAR
    );
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.volume).toBeCloseTo(45.461, 3);
  });

  test('a label naming two gallons with a joining word imports the pick, with or without brackets', () => {
    for (const volume of [
      'Volume (US gal or UK gal)',
      'Volume US gal or UK gal',
      'Volume (UK and US gallons)',
      'Volume UK and US gallons',
    ]) {
      const csv = drivvo('Odometer (km)', volume);
      expect(detected('drivvo', csv)?.unresolved, volume).toEqual(['volumeUnit']);
      const [row] = importRows(
        'drivvo',
        csv,
        { dateFormat: 'dmy', volumeUnit: VolumeUnit.GALLONS_UK },
        METRIC_CAR
      );
      expect(row?.status, `${volume}: ${row?.message}`).toBe('ready');
      expect(row?.expense?.volume).toBeCloseTo(45.461, 3);
    }
    for (const volume of ['Fill Amount (UK gal or US gal)', 'Fill Amount UK gal or US gal']) {
      const csv = `Date,Odometer (mi),${volume},Price\n2026-03-25,1000,10,40.00`;
      expect(detected('fuelly', csv)?.unresolved, volume).toEqual(['volumeUnit']);
      const [row] = importRows('fuelly', csv, { volumeUnit: VolumeUnit.GALLONS_UK }, METRIC_CAR);
      expect(row?.status, `${volume}: ${row?.message}`).toBe('ready');
      expect(row?.expense?.volume).toBeCloseTo(45.461, 3);
    }
  });

  test('a joining word beside a single unit is still not a unit label', () => {
    const csv = drivvo('Odometer (km)', 'Volume or UK gal');
    expect(nativeCells('drivvo', csv, { dateFormat: 'dmy' })[0]).toMatchObject({ volume: '' });
  });

  test('a dotted US gallon abbreviation is read with or without brackets', () => {
    for (const volume of ['Volume (U.S. gal)', 'Volume U.S. gal']) {
      const csv = drivvo('Odometer km', volume);
      expect(detected('drivvo', csv), volume).toMatchObject({
        volumeUnit: VolumeUnit.GALLONS_US,
        unresolved: [],
      });
      const [row] = importRows('drivvo', csv, picks(detected('drivvo', csv)), METRIC_CAR);
      expect(row?.expense?.volume, volume).toBeCloseTo(37.854, 3);
    }
  });

  test('the units picked for a label naming two units are the ones imported', () => {
    const csv = drivvo('Odometer (km/mi)', 'Volume (L / UK gal)');
    const [row] = importRows(
      'drivvo',
      csv,
      { distanceUnit: DistanceUnit.KILOMETERS, volumeUnit: VolumeUnit.LITERS },
      METRIC_CAR
    );
    expect(row?.status, row?.message).toBe('ready');
    expect(row?.expense?.mileage).toBe(100);
    expect(row?.expense?.volume).toBe(10);
  });
});

describe('an invalid calendar date in a timestamp', () => {
  const INVALID = [
    '2026-02-30T08:00:00Z',
    '2026-02-30 08:00:00Z',
    '2026-13-01T08:00:00+02:00',
    '2026-13-01 08:00:00+02:00',
    '2024-02-30T08:00:00-0500',
    '2026-03-25T24:00:00Z',
  ];
  const fixture = [
    'Date,Odometer (mi),Fill Amount (US gal),Price',
    ...INVALID.map((date, i) => `${date},${1000 + i},10,40.00`),
  ].join('\n');

  test('is not evidence for ISO, and fails its row on import exactly as the old request does', () => {
    expect(detected('fuelly', fixture)?.unresolved).toContain('dateFormat');
    const old = importRows('fuelly', fixture);
    expect(old.map((r) => r.status)).toEqual(INVALID.map(() => 'error'));
    const picked = importRows('fuelly', fixture, { dateFormat: 'iso', dateFormatPicked: true });
    expect(picked.map((r) => r.status)).toEqual(INVALID.map(() => 'error'));
    expect(picked.map((r) => r.message)).toEqual(old.map((r) => r.message));
    expect(picked.map((r) => r.message)).toEqual(
      INVALID.map((d) => `Invalid date "${d}". Use YYYY-MM-DD`)
    );
  });

  test('beside valid timestamps, still fails its row instead of rolling over', () => {
    const csv = [
      'Date,Odometer (mi),Fill Amount (US gal),Price',
      '2026-03-25T08:00:00Z,1000,10,40.00',
      '2026-02-30T08:00:00Z,1100,10,40.00',
    ].join('\n');
    const choices = detected('fuelly', csv);
    expect(choices?.dateFormat).toBe('iso');
    const rows = importRows('fuelly', csv, { ...picks(choices), dateFormatPicked: true });
    expect(rows.map((r) => r.status)).toEqual(['ready', 'error']);
    expect(rows[1]?.expense).toBeUndefined();
  });

  test('a valid offset is kept with either separator', () => {
    const csv = [
      'Date,Odometer (mi),Fill Amount (US gal),Price',
      '2026-03-25T00:30:00+02:00,1000,10,40.00',
      '2026-03-25 00:30:00+02:00,1100,10,40.00',
      '2026-03-25 00:30:00+0200,1200,10,40.00',
    ].join('\n');
    const choices = detected('fuelly', csv);
    expect(choices?.dateFormat).toBe('iso');
    expect(choices?.unresolved).toEqual([]);
    const rows = importRows('fuelly', csv, { ...picks(choices), dateFormatPicked: true });
    expect(rows.map((r) => r.expense?.date.toISOString())).toEqual([
      '2026-03-24T22:30:00.000Z',
      '2026-03-24T22:30:00.000Z',
      '2026-03-24T22:30:00.000Z',
    ]);
  });

  test('an offset after a one-digit hour is kept, picked or imported as detected', () => {
    const csv = [
      'Date,Odometer (mi),Fill Amount (US gal),Price',
      '2026-03-25 0:30:00+02:00,1000,10,40.00',
      '2026-03-25 8:30:00+02:00,1100,10,40.00',
      '2026-03-25T8:30-0500,1200,10,40.00',
      '2026-03-25 8:30:00.250Z,1300,10,40.00',
    ].join('\n');
    const choices = detected('fuelly', csv);
    expect(choices).toMatchObject({ dateFormat: 'iso', unresolved: [] });
    const instants = [
      '2026-03-24T22:30:00.000Z',
      '2026-03-25T06:30:00.000Z',
      '2026-03-25T13:30:00.000Z',
      '2026-03-25T08:30:00.250Z',
    ];
    for (const request of [picks(choices), { ...picks(choices), dateFormatPicked: true }]) {
      const rows = importRows('fuelly', csv, request);
      expect(rows.map((r) => r.expense?.date.toISOString())).toEqual(instants);
    }
  });

  test('an invalid offset after a space is no evidence for ISO and fails its row', () => {
    const csv = [
      'Date,Odometer (mi),Fill Amount (US gal),Price',
      '2026-03-25 00:30:00+02:99,1000,10,40.00',
      '2026-03-25 0:30:00+02:99,1100,10,40.00',
      '2026-03-25 0:30:00+2,1200,10,40.00',
      '2026-03-25 25:30:00+02:00,1300,10,40.00',
    ].join('\n');
    expect(detected('fuelly', csv)?.unresolved).toContain('dateFormat');
    for (const request of [
      {},
      { dateFormat: 'iso' as const },
      { dateFormat: 'iso' as const, dateFormatPicked: true },
    ]) {
      const rows = importRows('fuelly', csv, request);
      expect(rows.map((r) => r.status)).toEqual(['error', 'error', 'error', 'error']);
    }
  });
});
