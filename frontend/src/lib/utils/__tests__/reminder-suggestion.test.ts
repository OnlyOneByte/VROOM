import { describe, expect, test } from 'vitest';
import { reminderSuggestionParams, suggestReminder } from '../reminder-suggestion.ts';

const service = (over: Partial<Parameters<typeof suggestReminder>[0]> = {}) => ({
	vehicleId: 'v1',
	category: 'maintenance' as const,
	description: 'Oil change',
	tags: [],
	mileage: 46200,
	date: '2026-12-02T12:00:00.000Z',
	...over
});

describe('suggestReminder', () => {
	test('an oil change comes back in 6 months or 5,000 mi from its reading', () => {
		expect(suggestReminder(service(), 'miles')).toEqual({
			vehicleId: 'v1',
			name: 'Oil change',
			months: 6,
			distance: 5000,
			lastOdometer: 46200,
			start: '2027-06-02'
		});
	});

	test('the reminder is first due one interval after the service, not on its day', () => {
		expect(suggestReminder(service({ date: '2026-08-31' }), 'miles')?.start).toBe('2027-02-28');
		expect(
			suggestReminder(service({ description: 'Wipers', date: '2024-02-29' }), 'miles')?.start
		).toBe('2025-02-28');
	});

	test.each([
		['Oil leak repair', 12, undefined],
		['Transmission oil change', 24, 30000],
		['Transmission repair', 12, undefined],
		['Oil and filter', 6, 5000],
		['Oil & filter', 6, 5000],
		['Oil filter', 6, 5000],
		['Engine oil', 6, 5000],
		['Coolant leak', 12, undefined],
		['Coolant flush', 24, 30000],
		['Replaced coolant', 24, 30000],
		['Coolant change', 24, 30000],
		['Coolant flushed', 24, 30000],
		['Flushed coolant', 24, 30000],
		['Changed coolant', 24, 30000],
		['Coolant service', 24, 30000],
		['Replace coolant hose', 12, undefined],
		['Replaced coolant reservoir', 12, undefined],
		['Coolant flush and brake inspection', 24, 30000],
		['Changed coolant and brake fluid', 24, 30000],
		['Coolant flush + tire rotation', 24, 30000],
		['Coolant flush, new radiator cap', 24, 30000],
		['Replaced coolant temperature sensor', 12, undefined],
		['Replaced coolant temp sensor', 12, undefined],
		['Replaced coolant hoses', 12, undefined],
		['Changed coolant expansion tank', 12, undefined],
		['Replaced coolant overflow bottle', 12, undefined],
		['Coolant service light', 12, undefined],
		['Flushed coolant lines', 24, 30000],
		['Coolant flush and thermostat', 24, 30000],
		['Coolant flush and thermostat replacement', 24, 30000],
		['Replaced coolant and thermostat', 24, 30000],
		['Changed coolant and hoses', 24, 30000],
		['Coolant flush with thermostat', 24, 30000],
		['Coolant flush, thermostat', 24, 30000],
		['Oil change and coolant flush', 6, 5000],
		['Oil change, replaced coolant', 6, 5000],
		['Transmission oil change', 24, 30000],
		['Synthetic oil', 6, 5000],
		['Engine oil leak (repair)', 12, undefined],
		['Topped up engine oil', 12, undefined],
		['Engine oil pressure sensor', 12, undefined],
		['Oil filter housing gasket', 12, undefined],
		['Tire rotation and pressure check', 6, 6000],
		['Oil change, new drain plug gasket', 6, 5000],
		['Oil change + tire pressure check', 6, 5000],
		['Oil change, topped up coolant', 6, 5000],
		['Oil change, reset oil life light', 6, 5000],
		['Transmission service with pan gasket', 24, 30000],
		['Transmission fluid change, new filter and gasket', 24, 30000]
	])('%s matches the service it names, not a word in it', (description, months, distance) => {
		const suggestion = suggestReminder(service({ description }), 'miles');
		expect(suggestion?.months).toBe(months);
		expect(suggestion?.distance).toBe(distance);
	});

	test('the tire-rotation tag picks the rotation interval', () => {
		expect(
			suggestReminder(service({ description: 'Shop visit', tags: ['tire-rotation'] }), 'miles')
		).toMatchObject({ months: 6, distance: 6000 });
	});

	test('a long description is cut to the reminder name limit', () => {
		const long = 'x'.repeat(240);
		expect(suggestReminder(service({ description: long }), 'miles')?.name).toHaveLength(100);
	});

	test('the oil-change tag is enough, whatever the description says', () => {
		const tagged = service({ description: 'Quick Lane visit', tags: ['oil-change'] });
		expect(suggestReminder(tagged, 'kilometers')).toMatchObject({ months: 6, distance: 8000 });
		expect(
			suggestReminder(service({ description: 'Synthetic 5W-30', tags: [] }), 'miles')
		).toMatchObject({ months: 12 });
	});

	test('a word that only contains "oil" is not an oil change', () => {
		const suggestion = suggestReminder(service({ description: 'Coil pack' }), 'miles');
		expect(suggestion).toMatchObject({ months: 12 });
		expect(suggestion).not.toHaveProperty('distance');
	});

	test.each([
		['Tire rotation', 6, 6000],
		['Rotate tyres', 6, 6000],
		['Cabin filter', 12, 15000],
		['Coolant flush', 24, 30000]
	])('%s gets its own interval', (description, months, distance) => {
		expect(suggestReminder(service({ description }), 'miles')).toMatchObject({ months, distance });
	});

	test('brakes and any other service come back by time only', () => {
		for (const description of ['Front brake pads', 'Wiper blades']) {
			const suggestion = suggestReminder(service({ description }), 'miles');
			expect(suggestion).toMatchObject({ months: 12 });
			expect(suggestion).not.toHaveProperty('distance');
		}
	});

	test('without an odometer reading a distance interval falls back to time only', () => {
		const suggestion = suggestReminder(service({ mileage: undefined }), 'miles');
		expect(suggestion).toMatchObject({ months: 6 });
		expect(suggestion).not.toHaveProperty('distance');
	});

	test('a regulatory expense is yearly and named after its category when undescribed', () => {
		expect(
			suggestReminder(service({ category: 'regulatory', description: '  ' }), 'miles')
		).toMatchObject({ name: 'Regulatory', months: 12 });
	});

	test('fuel, financial and other categories get no suggestion', () => {
		for (const category of ['fuel', 'financial', 'enhancement', 'misc'] as const) {
			expect(suggestReminder(service({ category }), 'miles')).toBeNull();
		}
	});
});

describe('reminderSuggestionParams', () => {
	test('carries the distance only with the reading it counts from', () => {
		expect(
			reminderSuggestionParams({
				vehicleId: 'v1',
				name: 'Oil change',
				months: 6,
				distance: 5000,
				lastOdometer: 46200,
				start: '2026-12-02'
			})
		).toEqual({
			vehicleId: 'v1',
			name: 'Oil change',
			everyMonths: '6',
			start: '2026-12-02',
			everyDistance: '5000',
			lastOdometer: '46200'
		});
		expect(
			reminderSuggestionParams({ vehicleId: 'v1', name: 'Brakes', months: 12, start: '2026-12-02' })
		).not.toHaveProperty('everyDistance');
	});
});
