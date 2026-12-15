import { describe, expect, test } from 'bun:test';
import { buildVehicleRadar, type FuelExpenseRow } from '../analytics-charts';

function fill(over: Partial<FuelExpenseRow> & { vehicleId: string }): FuelExpenseRow {
  return {
    date: new Date(2024, 0, 1),
    mileage: null,
    volume: null,
    fuelType: 'Regular',
    missedFillup: false,
    expenseAmount: 40,
    ...over,
  };
}

const names = new Map([
  ['gas-a', 'Gas A'],
  ['gas-b', 'Gas B'],
  ['no-fillups', 'No Fill-ups'],
  ['ev', 'EV'],
]);

const fuelRows: FuelExpenseRow[] = [
  fill({ vehicleId: 'gas-a', mileage: 10000, volume: 10, date: new Date(2024, 0, 1) }),
  fill({ vehicleId: 'gas-a', mileage: 10300, volume: 10, date: new Date(2024, 0, 15) }),
  fill({ vehicleId: 'gas-b', mileage: 20000, volume: 10, date: new Date(2024, 0, 1) }),
  fill({ vehicleId: 'gas-b', mileage: 20200, volume: 10, date: new Date(2024, 0, 15) }),
  fill({ vehicleId: 'no-fillups', mileage: 5000, volume: 12, date: new Date(2024, 0, 3) }),
  fill({
    vehicleId: 'ev',
    mileage: 1000,
    volume: 30,
    fuelType: 'Electric',
    date: new Date(2024, 0, 2),
  }),
  fill({
    vehicleId: 'ev',
    mileage: 1150,
    volume: 30,
    fuelType: 'Electric',
    date: new Date(2024, 0, 9),
  }),
];

describe('buildVehicleRadar fuel economy per vehicle', () => {
  const radar = buildVehicleRadar(fuelRows, names);
  const value = (r: typeof radar, id: string) =>
    r.find((v) => v.vehicleId === id)?.fuelEfficiencyValue;

  test('each vehicle carries only its id, name and economy', () => {
    expect(radar).toEqual([
      { vehicleId: 'gas-a', vehicleName: 'Gas A', fuelEfficiencyValue: 30 },
      { vehicleId: 'gas-b', vehicleName: 'Gas B', fuelEfficiencyValue: 20 },
      { vehicleId: 'no-fillups', vehicleName: 'No Fill-ups', fuelEfficiencyValue: null },
      { vehicleId: 'ev', vehicleName: 'EV', fuelEfficiencyValue: null },
    ]);
  });

  test('the economy is unit-converted per vehicle', () => {
    const kmPerLitre = (mpg: number) => mpg * 0.425144;
    const converted = buildVehicleRadar(fuelRows, names, {
      efficiency: (v) => kmPerLitre(v),
      distance: (v) => v * 1.609344,
    });
    expect(value(converted, 'gas-a')).toBeCloseTo(kmPerLitre(30));
    expect(value(converted, 'gas-b')).toBeCloseTo(kmPerLitre(20));
    expect(value(converted, 'no-fillups')).toBeNull();
  });

  test('no vehicles gives no rows', () => {
    expect(buildVehicleRadar(fuelRows, new Map())).toEqual([]);
  });
});
