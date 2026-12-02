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
			start: '2026-12-02'
		});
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
