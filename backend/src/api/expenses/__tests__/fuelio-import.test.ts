import { describe, expect, test } from 'bun:test';
import { DistanceUnit, VolumeUnit } from '../../../types';
import { calendarDayIn } from '../../../utils/time-zone';
import { convertDistance, convertVolume } from '../../../utils/unit-conversions';
import { FuelioParseError, isFuelioExport, parseFuelioExport } from '../fuelio-import';
import { buildImportPlan, type ImportableExpense, type ImportVehicle } from '../import-csv';

const FUELIO_CSV = `"## Vehicle"
"Name","Description","DistUnit","FuelUnit","ConsumptionUnit","ImportCSVDateFormat","VIN","Insurance","Plate","Make","Model","Year","TankCount","Tank1Type","Tank2Type"
"Golf","Daily driver","0","0","2","yyyy-MM-dd","","","ABC-123","Volkswagen","Golf","2018","1","0","0"

"## Log"
"Data","Odo (km)","Fuel (litres)","Full","Price (optional)","mpg (optional)","latitude (optional)","longitude (optional)","City (optional)","Notes (optional)","Missed","TankNumber","FuelType","VolumePrice","StationID (optional)"
"2024-01-05","45210","42.10","1","68.90",,,,,"first fill",0,"1","0","1.636",
"2024-01-19","45620","20.00","0","32.80",,,,,"partial top-up",1,"1","0","1.640",

"## CostCategories"
"CostTypeID","Name","priority","color"
"1","Service","0","#795548"
"9","Ferry","0","#9E9E9E"

"## Costs"
"CostTitle","Date","Odo","CostTypeID","Notes","Cost","flag","idR","read","RemindOdo","RemindDate","isTemplate","RepeatOdo","RepeatMonths"
"Oil change","2024-01-10","45300","1","5W-30","89.00","0","0","1","0","2011-01-01","0","0","0"
"Ferry ticket","2024-02-01","46000","9","","25.00","0","0","1","0","2011-01-01","0","0","0"
`;

const TARGET_VEHICLE = '2018 Volkswagen Golf';
const TARGET_UNITS = { distanceUnit: DistanceUnit.MILES, volumeUnit: VolumeUnit.GALLONS_US };
const VEHICLES: ImportVehicle[] = [
  { id: 'veh-1', make: 'Volkswagen', model: 'Golf', year: 2018, nickname: null },
];

function categoryCounts(csv: string): { fuel: number; other: number } {
  const plan = buildImportPlan(csv, VEHICLES);
  const fuel = plan.rows.filter((r) => r.expense?.category === 'fuel').length;
  return { fuel, other: plan.rows.length - fuel };
}

describe('isFuelioExport', () => {
  test('recognizes a Fuelio multi-section export', () => {
    expect(isFuelioExport(FUELIO_CSV)).toBe(true);
  });
});

describe('parseFuelioExport', () => {
  test('emits every log and cost row and reports the unmapped cost category', () => {
    const r = parseFuelioExport(FUELIO_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    expect(categoryCounts(r.csv)).toEqual({ fuel: 2, other: 2 });
    expect(r.unmappedCategories).toEqual(['Ferry']);
  });

  test('throws on a non-Fuelio file', () => {
    expect(() => parseFuelioExport('a,b\n1,2', { targetVehicle: 'x', targetUnits: {} })).toThrow(
      /Fuelio/
    );
  });

  test('a file cut off inside a quoted cell fails as a Fuelio read error, not a crash', () => {
    const cut = FUELIO_CSV.slice(0, FUELIO_CSV.indexOf('5W-30') + 3);
    expect(() =>
      parseFuelioExport(cut, { targetVehicle: TARGET_VEHICLE, targetUnits: TARGET_UNITS })
    ).toThrow(FuelioParseError);
  });

  test('omitting costs migrates only the fuel log', () => {
    const r = parseFuelioExport(FUELIO_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
      includeCosts: false,
    });
    expect(categoryCounts(r.csv)).toEqual({ fuel: 2, other: 0 });
  });
});

describe('Fuelio → native CSV → buildImportPlan (end-to-end)', () => {
  const { csv } = parseFuelioExport(FUELIO_CSV, {
    targetVehicle: TARGET_VEHICLE,
    targetUnits: TARGET_UNITS,
  });
  const plan = buildImportPlan(csv, VEHICLES);

  test('every row is ready (fuel + costs), attached to the owned vehicle', () => {
    expect(plan.errorCount).toBe(0);
    expect(plan.readyCount).toBe(4);
    for (const row of plan.rows) expect(row.expense?.vehicleId).toBe('veh-1');
  });

  test('fuel rows: km→mi + litres→gal conversion, cents amount, Missed→missedFillup', () => {
    const fuel: ImportableExpense[] = plan.rows.flatMap((r) =>
      r.expense?.category === 'fuel' ? [r.expense] : []
    );
    expect(fuel).toHaveLength(2);

    const full = fuel[0];
    expect(full.expenseAmount).toBe(6890);
    expect(full.mileage).toBe(
      Math.round(convertDistance(45210, DistanceUnit.KILOMETERS, DistanceUnit.MILES))
    );
    expect(full.volume).toBeCloseTo(
      convertVolume(42.1, VolumeUnit.LITERS, VolumeUnit.GALLONS_US),
      2
    );
    expect(full.missedFillup).toBe(false);

    const partial = fuel[1];
    expect(partial.expenseAmount).toBe(3280);
    expect(partial.missedFillup).toBe(true);
    expect(partial.tags).toEqual(['partial fill']);
    expect(full.tags).toEqual([]);
  });

  test('cost rows: category-mapped, cents amount, no fuel fields leaked', () => {
    const costs: ImportableExpense[] = plan.rows.flatMap((r) =>
      r.expense && r.expense.category !== 'fuel' ? [r.expense] : []
    );
    expect(costs).toHaveLength(2);

    const service = costs.find((e) => e.description?.includes('Oil change'));
    if (!service) throw new Error('no "Oil change" cost row in the plan');
    expect(service.category).toBe('maintenance');
    expect(service.expenseAmount).toBe(8900);
    expect(service.mileage).toBe(
      Math.round(convertDistance(45300, DistanceUnit.KILOMETERS, DistanceUnit.MILES))
    );
    expect(service.volume).toBeNull();

    const ferry = costs.find((e) => e.description?.includes('Ferry'));
    if (!ferry) throw new Error('no "Ferry" cost row in the plan');
    expect(ferry.category).toBe('misc');
    expect(ferry.expenseAmount).toBe(2500);
  });
});

describe('cost categories that resolve to no name are still surfaced (never a silent misc)', () => {
  const ORPHAN_ID_CSV = `"## Vehicle"
"Name","DistUnit","FuelUnit","ImportCSVDateFormat"
"Golf","0","0","yyyy-MM-dd"

"## Log"
"Data","Odo (km)","Fuel (litres)","Price","Missed"
"2024-01-05","45210","42.10","68.90",0

"## CostCategories"
"CostTypeID","Name","priority","color"
"1","Service","0","#795548"

"## Costs"
"CostTitle","Date","Odo","CostTypeID","Notes","Cost"
"Mystery charge","2024-02-01","46000","99","","25.00"
`;

  const NO_CATEGORIES_CSV = ORPHAN_ID_CSV.replace(
    /"## CostCategories"\n"CostTypeID","Name","priority","color"\n"1","Service","0","#795548"\n\n/,
    ''
  );

  test('an orphaned CostTypeID lands in misc AND is reported by id', () => {
    const r = parseFuelioExport(ORPHAN_ID_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    expect(categoryCounts(r.csv)).toEqual({ fuel: 1, other: 1 });
    expect(r.unmappedCategories).toEqual(['Unknown category 99']);

    const plan = buildImportPlan(r.csv, VEHICLES);
    const cost = plan.rows.find((row) => row.expense?.description === 'Mystery charge');
    expect(cost?.status).toBe('ready');
    expect(cost?.expense?.category).toBe('misc');
  });

  test('a Costs section with no CostCategories section surfaces every id', () => {
    const r = parseFuelioExport(NO_CATEGORIES_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    expect(categoryCounts(r.csv)).toEqual({ fuel: 1, other: 1 });
    expect(r.unmappedCategories).toEqual(['Unknown category 99']);
  });

  test('a named-but-unmapped category is still reported by NAME, not by id', () => {
    const r = parseFuelioExport(FUELIO_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    expect(r.unmappedCategories).toEqual(['Ferry']);
  });

  test('a categoryMap entry remaps an unmapped category by its reported name', () => {
    const r = parseFuelioExport(FUELIO_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
      categoryMap: { Ferry: 'regulatory' },
    });
    expect(r.unmappedCategories).toEqual([]);
    const plan = buildImportPlan(r.csv, VEHICLES);
    const ferry = plan.rows.find((row) => row.expense?.description?.startsWith('Ferry ticket'));
    expect(ferry?.expense?.category).toBe('regulatory');
  });
});

function fileWithLogHeaders(odoHeader: string, fuelHeader: string, odo = '45210', fuel = '42.10') {
  return `"## Vehicle"
"Name","ImportCSVDateFormat"
"Golf","yyyy-MM-dd"

"## Log"
"Data","${odoHeader}","${fuelHeader}","Price","Missed"
"2024-01-05","${odo}","${fuel}","68.90",0
`;
}

describe('the ## Log header units drive conversion into the vehicle units', () => {
  const CASES: [string, string, DistanceUnit | null, VolumeUnit | null][] = [
    ['Odo (km)', 'Fuel (litres)', DistanceUnit.KILOMETERS, VolumeUnit.LITERS],
    ['Odo (mi)', 'Fuel (us gallons)', DistanceUnit.MILES, VolumeUnit.GALLONS_US],
    ['Odo (mi)', 'Fuel (uk gallons)', DistanceUnit.MILES, VolumeUnit.GALLONS_UK],
    ['Odo (miles)', 'Fuel (gallons)', DistanceUnit.MILES, VolumeUnit.GALLONS_US],
    ['Odo (kilometers)', 'Fuel (liters)', DistanceUnit.KILOMETERS, VolumeUnit.LITERS],
    ['Odometer', 'Fuel', null, null],
  ];

  for (const [odoHeader, fuelHeader, distance, volume] of CASES) {
    test(`${odoHeader} / ${fuelHeader} → ${distance ?? 'unknown'} / ${volume ?? 'unknown'}`, () => {
      const r = parseFuelioExport(fileWithLogHeaders(odoHeader, fuelHeader), {
        targetVehicle: TARGET_VEHICLE,
        targetUnits: TARGET_UNITS,
      });
      const expense = buildImportPlan(r.csv, VEHICLES).rows[0]?.expense;
      expect(expense?.mileage).toBe(
        distance ? Math.round(convertDistance(45210, distance, DistanceUnit.MILES)) : 45210
      );
      expect(expense?.volume).toBeCloseTo(
        volume ? convertVolume(42.1, volume, VolumeUnit.GALLONS_US) : 42.1,
        2
      );
    });
  }

  test('an imperial file into a miles vehicle passes the odometer through unconverted', () => {
    const r = parseFuelioExport(
      fileWithLogHeaders('Odo (mi)', 'Fuel (us gallons)', '45210', '11.5'),
      {
        targetVehicle: TARGET_VEHICLE,
        targetUnits: TARGET_UNITS,
      }
    );
    const row = buildImportPlan(r.csv, VEHICLES).rows[0];
    expect(row?.status).toBe('ready');
    expect(row?.expense?.mileage).toBe(45210);
    expect(row?.expense?.volume).toBe(11.5);
  });
});

describe('per-row errors survive the adapter', () => {
  test('a fill-up with a blank price is reported, not silently imported', () => {
    const csv = `"## Vehicle"
"Name","ImportCSVDateFormat"
"Golf","yyyy-MM-dd"

"## Log"
"Data","Odo (km)","Fuel (litres)","Price","Missed"
"2024-01-05","45210","42.10","68.90",0
"2024-01-19","45620","20.00","",1
`;
    const r = parseFuelioExport(csv, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const plan = buildImportPlan(r.csv, VEHICLES);
    expect(plan.readyCount).toBe(1);
    expect(plan.errorCount).toBe(1);
    expect(plan.rows.find((row) => row.status === 'error')?.message).toMatch(/amount/i);
  });
});

describe('re-importing the same export dedups', () => {
  test('every emitted row carries a distinct clientId, including identical fill-ups', () => {
    const twinRows = `"## Vehicle"
"Name","ImportCSVDateFormat"
"Golf","yyyy-MM-dd"

"## Log"
"Data","Odo (km)","Fuel (litres)","Price","Missed"
"2024-01-05","45210","42.10","68.90",0
"2024-01-05","45210","42.10","68.90",0
`;
    const r = parseFuelioExport(twinRows, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const plan = buildImportPlan(r.csv, VEHICLES);
    const ids = plan.rows.map((row) => row.expense?.clientId);
    expect(plan.readyCount).toBe(2);
    expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  test('the same file re-parsed derives the same clientIds (stable dedup key)', () => {
    const ids = () => {
      const r = parseFuelioExport(FUELIO_CSV, {
        targetVehicle: TARGET_VEHICLE,
        targetUnits: TARGET_UNITS,
      });
      return buildImportPlan(r.csv, VEHICLES).rows.map((row) => row.expense?.clientId);
    };
    expect(ids()).toEqual(ids());
  });
});

describe('parseFuelioExport with a time zone', () => {
  test('log and cost rows land on their own calendar day for a UTC+14 user', () => {
    const zone = 'Pacific/Kiritimati';
    const { csv } = parseFuelioExport(FUELIO_CSV, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
      includeCosts: true,
      timeZone: zone,
    });
    const days = buildImportPlan(csv, VEHICLES, new Map(), zone)
      .rows.map((r) => (r.expense ? calendarDayIn(r.expense.date, zone) : null))
      .sort();
    expect(days).toEqual(['2024-01-05', '2024-01-10', '2024-01-19', '2024-02-01']);
  });
});

describe('a Fuelio odometer of 0', () => {
  test('a fill-up at 0 is refused, and a cost row still imports with no mileage', () => {
    const csv = `"## Vehicle"
"Name","ImportCSVDateFormat"
"Golf","yyyy-MM-dd"

"## Log"
"Data","Odo (km)","Fuel (litres)","Price","Missed"
"2024-01-05","0","42.10","68.90",0

"## CostCategories"
"CostTypeID","Name"
"1","Service"

"## Costs"
"CostTitle","Date","Odo","CostTypeID","Cost"
"Oil change","2024-01-10","0","1","89.00"
`;
    const r = parseFuelioExport(csv, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const plan = buildImportPlan(r.csv, VEHICLES);
    expect(plan.rows.map((row) => [row.status, row.message, row.expense?.mileage])).toEqual([
      ['error', 'Mileage must be greater than 0', undefined],
      ['ready', undefined, null],
    ]);
  });
});

describe('a full Fuelio backup with stations, skipped costs, pictures and a trip log', () => {
  const FULL_BACKUP = `"## Vehicle"
"Name","Description","DistUnit","FuelUnit","ConsumptionUnit","ImportCSVDateFormat","VIN","Insurance","Plate","Make","Model","Year","TankCount","Tank1Type","Tank2Type","Active","Tank1Capacity","Tank2Capacity","FuelUnitTank2","FuelConsumptionTank2"
"Hatch","Test car","1","1","1","yyyy-MM-dd","","","","Mazda","3","2019","1","100","0","1","13.0","0.0","0","0"
"## Log"
"Data","Odo (mi)","Fuel (us gallons)","Full","Price (optional)","mpg (optional)","latitude (optional)","longitude (optional)","City (optional)","Notes (optional)","Missed","TankNumber","FuelType","VolumePrice","StationID (optional)","ExcludeDistance","UniqueId","TankCalc"
"2025-03-02 08:15","12000.0","9.5","1","30.40",,"10.0","20.0","Acme Fuel - Springfield","grade 87","0","1","102","3.2","1001","0.0","1","0.0"
"2025-03-12 18:40","12300.0","4.0","0","13.20",,"10.0","20.0","No name - ","","0","1","102","3.3","1002","0.0","2","0.0"
"## CostCategories"
"CostTypeID","Name","priority","color"
"1","Service","0",""
"31","Insurance","0",""
"## Costs"
"CostTitle","Date","Odo","CostTypeID","Notes","Cost","flag","idR","read","RemindOdo","RemindDate","isTemplate","RepeatOdo","RepeatMonths","isIncome","UniqueId"
"Wipers","2025-03-05 10:00","12100","1","front pair","20.0","0","0","1","0","2011-01-01","0","0","0","0","10"
"Policy","2025-03-01 00:00","0","31","","80.0","0","0","1","0","2011-01-01","0","0","0","0","11"
"Policy split","2025-04-01 00:00","0","31","","40.005","0","0","1","0","2011-01-01","0","0","0","0","14"
"Toll","2025-04-02 00:00","0","7","","2.4999999999999996","0","0","1","0","2011-01-01","0","0","0","0","15"
"Sold old rims","2025-03-08 12:00","0","1","","50.0","0","0","1","0","2011-01-01","0","0","0","1","12"
"Oil change plan","2025-03-09 12:00","0","1","","40.0","0","0","1","0","2011-01-01","1","0","0","0","13"
"## Pictures"
"Filename","Note","Type","target_id"
"JPEG_20250302_081600_1.jpg",,"1","1"
"JPEG_20250305_100100_2.jpg",,"2","10"
"## Category"
"IdCategory","Name"
"1","Private"
"## TripLog"
"title","StartName","StartLat","StartLong","StartDate","StartOdo","EndName","EndLat","EndLong","EndDate","EndOdo","TripCost","TripCategory","TripCostKm","TripNote","TripDist","TripLogFile","TripAvgSpeed","TripTopSpeed","TripDuration","TripShowLog"
"Weekend","A","10.0","20.0","2025-03-10 09:00","0.0","B","11.0","21.0","2025-03-10 12:00","0.0","5.0","1","0.05","","100000.0","1","30.0","60.0","10800","0"
`;
  const result = parseFuelioExport(FULL_BACKUP, {
    targetVehicle: TARGET_VEHICLE,
    targetUnits: TARGET_UNITS,
  });
  const plan = buildImportPlan(result.csv, VEHICLES, result.rowErrors);

  test('fill-ups keep the station in the description and tag a partial fill', () => {
    const fuel = plan.rows.flatMap((r) => (r.expense?.category === 'fuel' ? [r.expense] : []));
    expect(fuel.map((e) => [e.description, e.tags, e.mileage, e.volume])).toEqual([
      ['Acme Fuel - Springfield — grade 87', [], 12000, 9.5],
      [null, ['partial fill'], 12300, 4],
    ]);
  });

  test('a cost keeps its odometer when Fuelio has one, and none when it wrote 0', () => {
    const wipers = plan.rows.find((r) => r.expense?.description?.startsWith('Wipers'));
    const policy = plan.rows.find((r) => r.expense?.description === 'Policy');
    expect(wipers?.expense?.mileage).toBe(12100);
    expect(policy?.expense?.mileage).toBeNull();
    expect(policy?.expense?.category).toBe('financial');
  });

  test('amounts Fuelio stored past the cent are rounded to the cent it shows', () => {
    const amount = (description: string) =>
      plan.rows.find((r) => r.expense?.description === description)?.expense?.expenseAmount;
    expect(amount('Policy split')).toBe(4001);
    expect(amount('Toll')).toBe(250);
  });

  test('a whole-unit currency rounds to the unit, not the cent', () => {
    const yen = parseFuelioExport(FULL_BACKUP, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
      scale: 1,
    });
    const rows = buildImportPlan(yen.csv, VEHICLES, yen.rowErrors, undefined, 1).rows;
    const amount = (description: string) =>
      rows.find((r) => r.expense?.description === description)?.expense?.expenseAmount;
    expect(amount('Policy split')).toBe(4000);
    expect(amount('Toll')).toBe(200);
    expect(rows.filter((r) => r.status === 'ready')).toHaveLength(6);
  });

  test('an unquoted station keeps no dangling separator', () => {
    const unquoted = FULL_BACKUP.replace('"Acme Fuel - Springfield"', 'Acme Fuel - ').replace(
      '"No name - "',
      'No name - '
    );
    const r = parseFuelioExport(unquoted, {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const fuel = buildImportPlan(r.csv, VEHICLES, r.rowErrors).rows.filter(
      (row) => row.expense?.category === 'fuel'
    );
    expect(fuel.map((row) => row.expense?.description)).toEqual(['Acme Fuel — grade 87', null]);
  });

  test('income and template entries are skipped with a reason, everything else is ready', () => {
    expect(plan.readyCount).toBe(6);
    expect(plan.rows.filter((r) => r.status === 'error').map((r) => r.message)).toEqual([
      'This Fuelio entry is income, not an expense, so it is not imported',
      'This Fuelio entry is a cost template, not a cost, so it is not imported',
    ]);
  });

  test('pictures and the trip log are named in the notices, not silently dropped', () => {
    expect(result.notices).toHaveLength(2);
    expect(result.notices[0]).toMatch(/^This file lists 2 photos\./);
    expect(result.notices[1]).toMatch(/^This file has 1 trip in its trip log\./);
  });

  test("a sync file's pictures of other cars' entries are not counted", () => {
    const sync = FULL_BACKUP.replace(
      '"## Category"',
      '"other-car-1.jpg",,"1","999"\n"other-car-2.jpg",,"2","998"\n"## Category"'
    );
    const r = parseFuelioExport(sync, { targetVehicle: TARGET_VEHICLE, targetUnits: TARGET_UNITS });
    expect(r.notices[0]).toMatch(/^This file lists 2 photos\./);
  });

  test('a file with no pictures or trip log has no notices', () => {
    expect(parseFuelioExport(FUELIO_CSV, { targetVehicle: 'x', targetUnits: {} }).notices).toEqual(
      []
    );
  });
});

describe('Fuelio notes', () => {
  const withNote = (note: string) =>
    FUELIO_CSV.replace('"first fill"', `"${note}"`).replace('"5W-30"', `"${note}"`);

  test('a note too long for a description is shortened, not dropped, with a notice', () => {
    const r = parseFuelioExport(withNote('x'.repeat(600)), {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const plan = buildImportPlan(r.csv, VEHICLES, r.rowErrors);
    expect(plan.readyCount).toBe(4);
    const long = plan.rows.flatMap((row) =>
      (row.expense?.description?.length ?? 0) > 100 ? [row.expense?.description ?? ''] : []
    );
    expect(long.map((d) => [d.length, d.endsWith('…')])).toEqual([
      [500, true],
      [500, true],
    ]);
    expect(r.notices).toEqual([
      '2 entries have descriptions longer than 500 characters. They were shortened to fit and end in "…".',
    ]);
  });

  const fitted = (note: string) => {
    const r = parseFuelioExport(withNote(note), {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    return buildImportPlan(r.csv, VEHICLES, r.rowErrors).rows[0]?.expense?.description ?? '';
  };

  test('a long note is cut at the end of a word, not mid-word or after a space', () => {
    const description = fitted('words '.repeat(150));
    expect(description.length).toBeLessThanOrEqual(500);
    expect(description).toMatch(/ words…$/);
    expect(description).not.toMatch(/\s…$/);
  });

  test('a cut that already lands at the end of a word keeps that word', () => {
    const description = fitted(`${'abcd '.repeat(99)}last ${'more '.repeat(30)}`);
    expect(description).toBe(`${'abcd '.repeat(99)}last…`);
    expect(description.length).toBe(500);
  });

  test('a long note is never cut inside an emoji or a letter with an accent', () => {
    const family = '👨‍👩‍👧';
    const family500 = fitted(family.repeat(80));
    expect(family500.length).toBeLessThanOrEqual(500);
    expect(family500.slice(0, -1).split(family).join('')).toBe('');

    const accented = fitted('é'.repeat(300));
    expect(accented.length).toBeLessThanOrEqual(500);
    expect(accented.slice(0, -1).split('é').join('')).toBe('');
  });

  test('blank lines inside a multi-line note are kept', () => {
    const r = parseFuelioExport(withNote('line one\n\nline three'), {
      targetVehicle: TARGET_VEHICLE,
      targetUnits: TARGET_UNITS,
    });
    const plan = buildImportPlan(r.csv, VEHICLES, r.rowErrors);
    expect(plan.readyCount).toBe(4);
    expect(plan.rows[0]?.expense?.description).toBe('line one\n\nline three');
  });
});

describe('Fuelio notices count only what is imported', () => {
  const BACKUP = `"## Vehicle"
"Name","DistUnit","FuelUnit","ImportCSVDateFormat"
"Hatch","1","1","yyyy-MM-dd"
"## Log"
"Data","Odo (mi)","Fuel (us gallons)","Full","Price (optional)","City (optional)","Notes (optional)","Missed"
"2025-03-02 08:15","12000.0","9.5","1","30.40","Acme","grade 87","0"
"## CostCategories"
"CostTypeID","Name"
"1","Service"
"## Costs"
"CostTitle","Date","Odo","CostTypeID","Notes","Cost","isTemplate","isIncome","UniqueId"
"Wipers","2025-03-05 10:00","12100","1","front pair","20.0","0","0","10"
"Sold old rims","2025-03-08 12:00","0","1","${'y'.repeat(600)}","50.0","0","1","12"
"## Pictures"
"Filename","Note","Type","target_id"
"fill-up.jpg",,"1","1"
"wipers.jpg",,"2","10"
"other-car.jpg",,"2","999"
`;
  const parse = (text: string) =>
    parseFuelioExport(text, { targetVehicle: TARGET_VEHICLE, targetUnits: TARGET_UNITS });

  test('a skipped income entry with a long note does not add to the shortened count', () => {
    const r = parse(BACKUP);
    expect(r.notices.some((n) => n.includes('longer than'))).toBe(false);
    expect([...r.rowErrors.values()]).toEqual([
      'This Fuelio entry is income, not an expense, so it is not imported',
    ]);
  });

  test('with ids only in Costs, every fill-up photo is still counted, and other cars are not', () => {
    expect(parse(BACKUP).notices[0]).toMatch(/^This file lists 2 photos\./);
  });
});
