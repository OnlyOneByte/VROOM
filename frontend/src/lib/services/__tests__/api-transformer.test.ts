import { describe, expect, test } from 'vitest';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import { clearedMeasurements, fromBackendExpense, toBackendExpense } from '../api-transformer';

function backend(over: Partial<BackendExpenseResponse> = {}): BackendExpenseResponse {
	return {
		id: 'e1',
		vehicleId: 'v1',
		userId: 'u1',
		tags: ['fuel'],
		category: 'fuel',
		expenseAmount: 40,
		date: '2025-01-15T00:00:00.000Z',
		createdAt: '2025-01-15T00:00:00.000Z',
		updatedAt: '2025-01-15T00:00:00.000Z',
		...over
	};
}

describe('toBackendExpense', () => {
	test('maps amount to expenseAmount and defaults tags', () => {
		const result = toBackendExpense({
			vehicleId: 'v1',
			category: 'maintenance',
			amount: 99,
			date: '2025-02-01T00:00:00.000Z'
		});
		expect(result).toEqual({
			vehicleId: 'v1',
			tags: [],
			category: 'maintenance',
			expenseAmount: 99,
			date: '2025-02-01T00:00:00.000Z'
		});
	});

	test('defaults a missing date to now as an ISO string', () => {
		const result = toBackendExpense({ vehicleId: 'v1', category: 'misc', amount: 1 });
		expect(result.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	test('electric expenses send charge as volume and ignore volume', () => {
		const result = toBackendExpense({
			vehicleId: 'v1',
			category: 'fuel',
			amount: 12,
			fuelType: 'Electric',
			charge: 30,
			volume: 5
		});
		expect(result.volume).toBe(30);
		expect(result.fuelType).toBe('Electric');
	});

	test('electric expenses without charge send no volume', () => {
		const result = toBackendExpense({
			vehicleId: 'v1',
			category: 'fuel',
			amount: 12,
			fuelType: 'Electric',
			volume: 5
		});
		expect(result.volume).toBeUndefined();
	});

	test('passes mileage, source, and missedFillup through when present', () => {
		const result = toBackendExpense({
			vehicleId: 'v1',
			category: 'financial',
			amount: 300,
			mileage: 0,
			sourceType: 'financing',
			sourceId: 'fin-1',
			missedFillup: false,
			description: 'Loan payment'
		});
		expect(result).toMatchObject({
			mileage: 0,
			sourceType: 'financing',
			sourceId: 'fin-1',
			missedFillup: false,
			description: 'Loan payment'
		});
	});

	test('an edit with an emptied description clears it with null', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'misc', amount: 1, description: '' },
			{ isEdit: true }
		);
		expect(result.description).toBeNull();
	});

	test('an edit that clears every nullable field sends each one as null', () => {
		const result = toBackendExpense(
			{
				vehicleId: 'v1',
				category: 'fuel',
				amount: 1,
				fuelType: '',
				chargerType: null,
				description: '',
				location: '',
				latE6: null,
				lngE6: null,
				sourceType: null,
				sourceId: null,
				paidByDriverId: null
			},
			{ isEdit: true, clearedFields: new Set(['mileage', 'volume', 'charge'] as const) }
		);
		expect(result).toMatchObject({
			mileage: null,
			volume: null,
			fuelType: null,
			chargerType: null,
			description: null,
			location: null,
			latE6: null,
			lngE6: null,
			sourceType: null,
			sourceId: null,
			paidByDriverId: null
		});
	});

	test('an edit omits mileage, volume and charge it never cleared, so newer server values survive', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'maintenance', amount: 1 },
			{ isEdit: true }
		);
		expect('mileage' in result).toBe(false);
		expect('volume' in result).toBe(false);
	});

	test('only the cleared measurements go out as null', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'maintenance', amount: 1 },
			{ isEdit: true, clearedFields: new Set(['mileage'] as const) }
		);
		expect(result.mileage).toBeNull();
		expect('volume' in result).toBe(false);
	});

	test('a fill-up recategorised as maintenance with its volume cleared sends volume null', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'maintenance', amount: 1, mileage: 1000 },
			{ isEdit: true, clearedFields: new Set(['volume'] as const) }
		);
		expect(result.volume).toBeNull();
		expect(result.mileage).toBe(1000);
	});

	test('an electric edit with a cleared charge clears volume, even with a stale volume', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, fuelType: 'Electric', volume: 5 },
			{ isEdit: true, clearedFields: new Set(['charge'] as const) }
		);
		expect(result.volume).toBeNull();
	});

	test('a cleared charge never clears the volume a fuel type change just entered', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, fuelType: 'Regular', volume: 12 },
			{ isEdit: true, clearedFields: new Set(['charge'] as const) }
		);
		expect(result.volume).toBe(12);
	});

	test('a cleared field that still carries a value sends the value', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, mileage: 900, volume: 10 },
			{ isEdit: true, clearedFields: new Set(['mileage', 'volume'] as const) }
		);
		expect(result).toMatchObject({ mileage: 900, volume: 10 });
	});

	test('an edit keeps entered mileage, volume and charge', () => {
		const gas = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, mileage: 0, volume: 12 },
			{ isEdit: true }
		);
		const electric = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, fuelType: 'Electric', charge: 30 },
			{ isEdit: true }
		);
		expect(gas).toMatchObject({ mileage: 0, volume: 12 });
		expect(electric.volume).toBe(30);
	});

	test('a create with no mileage, volume or charge omits them', () => {
		const result = toBackendExpense({ vehicleId: 'v1', category: 'fuel', amount: 1 });
		expect('mileage' in result).toBe(false);
		expect('volume' in result).toBe(false);
	});

	test('a create with no description omits it', () => {
		const result = toBackendExpense({ vehicleId: 'v1', category: 'misc', amount: 1 });
		expect('description' in result).toBe(false);
		expect('sourceType' in result).toBe(false);
	});
});

describe('clearedMeasurements', () => {
	test('lists the measurements the form opened with and submitted blank', () => {
		const cleared = clearedMeasurements(
			{ mileage: 12000, volume: 40, charge: undefined },
			{ mileage: undefined, volume: null, charge: undefined }
		);
		expect([...cleared].sort()).toEqual(['mileage', 'volume']);
	});

	test('a field that opened empty or kept its value is not cleared', () => {
		const cleared = clearedMeasurements(
			{ mileage: undefined, volume: 40, charge: null },
			{ mileage: undefined, volume: 41, charge: undefined }
		);
		expect(cleared.size).toBe(0);
	});

	test('a zero reading counts as a value, so blanking it is a clear', () => {
		expect([...clearedMeasurements({ mileage: 0 }, {})]).toEqual(['mileage']);
	});
});

describe('fromBackendExpense', () => {
	test('copies split, source and optional fields through', () => {
		const result = fromBackendExpense(
			backend({
				mileage: 1_000,
				fuelType: 'Regular',
				description: 'Fill',
				groupId: 'g1',
				groupTotal: 80,
				splitMethod: 'even',
				sourceType: 'financing',
				sourceId: 'fin-1',
				missedFillup: true
			})
		);
		expect(result).toMatchObject({
			amount: 40,
			mileage: 1_000,
			fuelType: 'Regular',
			description: 'Fill',
			groupId: 'g1',
			groupTotal: 80,
			splitMethod: 'even',
			sourceType: 'financing',
			sourceId: 'fin-1',
			missedFillup: true
		});
	});

	test('defaults missing tags and missedFillup and leaves absent fields undefined', () => {
		const result = fromBackendExpense(
			backend({ tags: undefined as unknown as string[], description: null })
		);
		expect(result.tags).toEqual([]);
		expect(result.missedFillup).toBe(false);
		expect(result.description).toBeUndefined();
		expect(result.groupId).toBeUndefined();
		expect(result.groupTotal).toBeUndefined();
		expect(result.splitMethod).toBeUndefined();
		expect(result.sourceType).toBeUndefined();
	});

	test('a groupTotal of zero is preserved', () => {
		expect(fromBackendExpense(backend({ groupTotal: 0 })).groupTotal).toBe(0);
	});

	test("the server's canEdit and canDelete come through as sent, false included, and stay absent when not sent", () => {
		const flagged = fromBackendExpense(backend({ canEdit: true, canDelete: false }));
		expect([flagged.canEdit, flagged.canDelete]).toEqual([true, false]);
		const plain = fromBackendExpense(backend({}));
		expect('canEdit' in plain || 'canDelete' in plain).toBe(false);
	});
});
