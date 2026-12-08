import { describe, expect, test } from 'vitest';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import { createEmptyFormData, type ExpenseFormData } from '../expense-form-data';
import { buildExpenseData } from '../expense-payload';

const CTX = { currency: 'USD', sourceType: null, sourceId: null };

function filled(over: Partial<ExpenseFormData> = {}): ExpenseFormData {
	return {
		...createEmptyFormData(new Date('2026-03-01T12:00:00')),
		vehicleId: 'v1',
		category: 'fuel',
		amount: '42.50',
		mileage: '1300',
		volume: '10.5',
		charge: '',
		fuelType: '87 (Regular)',
		description: 'Shell',
		location: 'Main St',
		tags: ['fuel'],
		missedFillup: true,
		...over
	};
}

describe('buildExpenseData after a location delete', () => {
	const pinned = filled({
		point: { latE6: 1, lngE6: 2, accuracyM: 5 },
		pointPrecision: 'exact',
		pointEdited: true
	});

	test('drops the point but keeps the place name when place names were kept', () => {
		const data = buildExpenseData(pinned, { ...CTX, cleared: { labels: false } });
		expect(data).not.toHaveProperty('latE6');
		expect(data).not.toHaveProperty('locPrecision');
		expect(data.location).toBe('Main St');
	});

	test('drops the place name too when the delete included place names', () => {
		const data = buildExpenseData(pinned, { ...CTX, cleared: { labels: true } });
		expect(data).not.toHaveProperty('latE6');
		expect(data.location).toBeUndefined();
	});
});

describe('buildExpenseData', () => {
	test('parses numeric text fields and carries the entry through', () => {
		expect(buildExpenseData(filled(), CTX)).toEqual({
			vehicleId: 'v1',
			tags: ['fuel'],
			category: 'fuel',
			amount: 42.5,
			date: dateOnlyToISO('2026-03-01'),
			mileage: 1300,
			volume: 10.5,
			charge: undefined,
			fuelType: '87 (Regular)',
			chargerType: null,
			description: 'Shell',
			location: 'Main St',
			currency: 'USD',
			sourceType: undefined,
			sourceId: undefined,
			missedFillup: true
		});
	});

	test('empty optional fields become undefined rather than blank or zero', () => {
		const data = buildExpenseData(
			filled({ mileage: '', volume: '', charge: '', fuelType: '', description: '', location: '' }),
			CTX
		);
		expect(data.mileage).toBeUndefined();
		expect(data.volume).toBeUndefined();
		expect(data.charge).toBeUndefined();
		expect(data.fuelType).toBeUndefined();
		expect(data.description).toBeUndefined();
		expect(data.location).toBeUndefined();
	});

	test('sends a point only once the chip has set or removed one', () => {
		const point = { latE6: 1_000_000, lngE6: 2_000_000, accuracyM: 5 };
		expect(buildExpenseData(filled({ point }), CTX)).not.toHaveProperty('latE6');
		expect(
			buildExpenseData(filled({ point, pointPrecision: 'city', pointEdited: true }), CTX)
		).toMatchObject({ latE6: 1_000_000, lngE6: 2_000_000, locPrecision: 'city' });
		const removed = buildExpenseData(filled({ point: null, pointEdited: true }), CTX);
		expect(removed).toMatchObject({ latE6: null, lngE6: null });
		expect(removed).not.toHaveProperty('locPrecision');
	});

	test('the source link is attached when the entry came from a financing payment', () => {
		const data = buildExpenseData(filled({ category: 'financial' }), {
			currency: 'EUR',
			sourceType: 'financing',
			sourceId: 'loan-1'
		});
		expect(data).toMatchObject({ currency: 'EUR', sourceType: 'financing', sourceId: 'loan-1' });
	});

	test('a charge keeps its charger type; a fill-up or non-fuel entry never sends one', () => {
		const charge = {
			fuelType: 'DC Fast Charging',
			charge: '40',
			volume: '',
			chargerType: 'dc_fast' as const
		};
		expect(buildExpenseData(filled(charge), CTX).chargerType).toBe('dc_fast');
		expect(buildExpenseData(filled({ ...charge, chargerType: '' }), CTX).chargerType).toBeNull();
		expect(buildExpenseData(filled({ chargerType: 'home' }), CTX).chargerType).toBeNull();
		expect(
			buildExpenseData(filled({ ...charge, category: 'maintenance' }), CTX).chargerType
		).toBeNull();
	});
});
