import { describe, expect, test } from 'vitest';
import { getVehicleDisplayName, getVehicleMetaName } from '../vehicle-helpers';

describe('getVehicleMetaName', () => {
	test('a car with a nickname shows its year, make and model in the meta line', () => {
		expect(
			getVehicleMetaName({ year: 2020, make: 'Toyota', model: 'Camry', nickname: 'Daily Driver' })
		).toBe('2020 Toyota Camry');
	});

	test('a car without a nickname has no meta name, since its name already says it', () => {
		expect(getVehicleMetaName({ year: 2020, make: 'Toyota', model: 'Camry' })).toBeNull();
	});
});

describe('getVehicleDisplayName', () => {
	test('nickname wins when set (the user-chosen label)', () => {
		expect(
			getVehicleDisplayName({ year: 2021, make: 'Ford', model: 'F-150', nickname: 'Daily Driver' })
		).toBe('Daily Driver');
	});

	test('falls back to "year make model" when no nickname', () => {
		expect(getVehicleDisplayName({ year: 2021, make: 'Ford', model: 'F-150' })).toBe(
			'2021 Ford F-150'
		);
	});

	test('an empty-string nickname falls through to "year make model" (|| is falsy-checked)', () => {
		expect(
			getVehicleDisplayName({ year: 2020, make: 'Toyota', model: 'Camry', nickname: '' })
		).toBe('2020 Toyota Camry');
	});

	test('null vehicle → "Unknown vehicle" (deleted-vehicle fallback, never dereferences null)', () => {
		expect(getVehicleDisplayName(null)).toBe('Unknown vehicle');
	});

	test('undefined vehicle → "Unknown vehicle" (transient/loading data)', () => {
		expect(getVehicleDisplayName(undefined)).toBe('Unknown vehicle');
	});
});
