import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/vehicle.ts';

const { updateVehicle } = vi.hoisted(() => ({ updateVehicle: vi.fn() }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { updateVehicle } }));

const { changedUnit, switchVehicleUnits, unitName, vehiclesToSwitch } =
	await import('../vehicle-unit-switch.ts');

const MILES = { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' } as const;
const KM = { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' } as const;

function car(id: string, overrides: Partial<Vehicle> = {}): Vehicle {
	return {
		id,
		make: 'Toyota',
		model: id,
		year: 2020,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		unitPreferences: { ...MILES },
		createdAt: '2024-01-01T00:00:00.000Z',
		updatedAt: '2024-01-01T00:00:00.000Z',
		...overrides
	};
}

beforeEach(() => updateVehicle.mockReset());

describe('changedUnit', () => {
	test('names the distance or the fuel unit that changed, and nothing for no change', () => {
		expect(changedUnit(MILES, { ...MILES, distanceUnit: 'kilometers' })).toEqual({
			key: 'distanceUnit',
			value: 'kilometers'
		});
		expect(changedUnit(MILES, { ...MILES, volumeUnit: 'liters' })).toEqual({
			key: 'volumeUnit',
			value: 'liters'
		});
		expect(changedUnit(MILES, { ...MILES })).toBeNull();
	});
});

describe('vehiclesToSwitch', () => {
	test('picks only your own cars that use a different unit', () => {
		const cars = [
			car('miles'),
			car('km', { unitPreferences: { ...KM } }),
			car('shared', { sharedAccess: { level: 'editor', sharedBy: 'Sam' } })
		];
		expect(
			vehiclesToSwitch(cars, { key: 'distanceUnit', value: 'kilometers' }).map(c => c.id)
		).toEqual(['miles']);
	});

	test('a fuel unit change leaves electric cars out', () => {
		const cars = [
			car('gas'),
			car('hybrid', { vehicleType: 'hybrid' }),
			car('ev', { vehicleType: 'electric' })
		];
		expect(vehiclesToSwitch(cars, { key: 'volumeUnit', value: 'liters' }).map(c => c.id)).toEqual([
			'gas',
			'hybrid'
		]);
	});

	test('no cars, no switch', () => {
		expect(vehiclesToSwitch([], { key: 'distanceUnit', value: 'kilometers' })).toEqual([]);
	});
});

describe('switchVehicleUnits', () => {
	test('switches each car with the confirm flag, sending only the unit that changed, and returns the ones that failed', async () => {
		updateVehicle.mockImplementation(async (id: string) => {
			if (id === 'b') throw new Error('offline');
			return car(id);
		});

		const failed = await switchVehicleUnits([car('a'), car('b')], {
			key: 'distanceUnit',
			value: 'kilometers'
		});

		expect(updateVehicle).toHaveBeenCalledWith('a', {
			unitPreferences: { distanceUnit: 'kilometers' },
			confirmUnitChange: true
		});
		expect(failed.map(c => c.id)).toEqual(['b']);
	});
});

test('unit names read naturally in a sentence', () => {
	expect(unitName({ key: 'distanceUnit', value: 'kilometers' })).toBe('kilometers');
	expect(unitName({ key: 'volumeUnit', value: 'gallons_uk' })).toBe('gallons (UK)');
});
