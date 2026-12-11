import { describe, expect, test } from 'vitest';
import { draftPresetFromQuery } from '#lib/utils/reminder-form-model.ts';
import { makeVehicle } from './reminder-form-fixtures';

const vehicles = [makeVehicle('v1'), makeVehicle('v2')];
const preset = (query: string) => draftPresetFromQuery(new URLSearchParams(query), vehicles);

describe('draftPresetFromQuery', () => {
	test('a suggestion from a logged oil change fills the car, name, both intervals and start', () => {
		expect(
			preset(
				'vehicleId=v2&name=Oil+change&everyMonths=6&start=2026-12-02&everyDistance=5000&lastOdometer=46200'
			)
		).toEqual({
			name: 'Oil change',
			selectedVehicleIds: ['v2'],
			frequency: 'custom',
			intervalValue: '6',
			intervalUnit: 'month',
			triggerMode: 'both',
			intervalMileage: '5000',
			lastServiceOdometer: '46200',
			startDate: '2026-12-02'
		});
	});

	test('twelve months is the yearly frequency, and no distance keeps the time trigger', () => {
		expect(preset('vehicleId=v1&name=Brakes&everyMonths=12')).toEqual({
			name: 'Brakes',
			selectedVehicleIds: ['v1'],
			frequency: 'yearly'
		});
	});

	test('nothing in the URL leaves the empty draft alone', () => {
		expect(preset('')).toEqual({});
	});

	test.each([
		['an unknown car', 'vehicleId=gone'],
		['a non-numeric interval', 'everyMonths=six'],
		['a zero interval', 'everyMonths=0'],
		['a distance with no reading to count from', 'everyDistance=5000'],
		['a malformed start date', 'start=12/02/2026'],
		['an impossible start date', 'start=2026-99-99'],
		['an interval past ten years', 'everyMonths=99999999'],
		['a distance with an absurd reading', 'everyDistance=5000&lastOdometer=999999999'],
		['a blank name', 'name=++']
	])('%s is ignored', (_, query) => {
		expect(preset(query)).toEqual({});
	});
});
