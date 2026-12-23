import { describe, expect, test } from 'vitest';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import { fromBackendExpense, toBackendExpense } from '../api-transformer';
import { buildExpenseData } from '#lib/components/expenses/form/expense-form/expense-payload.ts';
import { createEmptyFormData } from '#lib/components/expenses/form/expense-form/expense-form-data.ts';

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

	test('an edit with an emptied odometer and volume clears both with null', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'maintenance', amount: 1 },
			{ isEdit: true }
		);
		expect(result).toMatchObject({ mileage: null, volume: null });
	});

	test('an electric edit with an emptied charge clears the volume with null', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, fuelType: 'Electric', volume: 5 },
			{ isEdit: true }
		);
		expect(result.volume).toBeNull();
	});

	test('an edit keeps an odometer and volume that are still filled in', () => {
		const result = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, mileage: 45_000, volume: 40 },
			{ isEdit: true }
		);
		expect(result).toMatchObject({ mileage: 45_000, volume: 40 });
	});

	test('an online edit of a form with the odometer and volume emptied sends null for both', () => {
		const form = {
			...createEmptyFormData(new Date('2025-02-01T12:00:00Z')),
			vehicleId: 'v1',
			category: 'maintenance',
			amount: '25'
		};
		const data = buildExpenseData(form, { currency: 'EUR', sourceType: null, sourceId: null });
		const result = toBackendExpense(data, { isEdit: true });
		expect(result).toMatchObject({ mileage: null, volume: null });
	});

	test('recategorising a fill-up as maintenance clears its volume with null', () => {
		const form = {
			...createEmptyFormData(new Date('2025-02-01T12:00:00Z')),
			vehicleId: 'v1',
			category: 'maintenance',
			amount: '25',
			mileage: '45000',
			volume: '40',
			fuelType: 'Regular'
		};
		const data = buildExpenseData(form, { currency: 'EUR', sourceType: null, sourceId: null });
		const result = toBackendExpense(data, { isEdit: true });
		expect(result).toMatchObject({ mileage: 45_000, volume: null, fuelType: null });
	});

	test('an edit payload carries null for every cleared nullable field', () => {
		const clearable = [
			'mileage',
			'volume',
			'fuelType',
			'chargerType',
			'description',
			'location'
		] as const;
		const form = {
			...createEmptyFormData(new Date('2025-02-01T12:00:00Z')),
			vehicleId: 'v1',
			category: 'fuel',
			amount: '25'
		};
		const data = buildExpenseData(form, { currency: 'EUR', sourceType: null, sourceId: null });
		const result: Record<string, unknown> = toBackendExpense(data, { isEdit: true });
		expect(clearable.filter(field => result[field] !== null)).toEqual([]);
	});

	test('a reload after a clearing edit shows the odometer and volume empty', () => {
		const sent = toBackendExpense(
			{ vehicleId: 'v1', category: 'fuel', amount: 1, fuelType: 'Regular' },
			{ isEdit: true }
		);
		const reloaded = fromBackendExpense(
			Object.assign(backend(), { mileage: sent.mileage, volume: sent.volume })
		);
		expect(reloaded.mileage?.toString() ?? '').toBe('');
		expect(reloaded.volume?.toString() ?? '').toBe('');
		expect(reloaded.charge?.toString() ?? '').toBe('');
	});

	test('a create with no odometer or volume omits both', () => {
		const result = toBackendExpense({ vehicleId: 'v1', category: 'misc', amount: 1 });
		expect('mileage' in result).toBe(false);
		expect('volume' in result).toBe(false);
	});

	test('a create with no description omits it', () => {
		const result = toBackendExpense({ vehicleId: 'v1', category: 'misc', amount: 1 });
		expect('description' in result).toBe(false);
		expect('sourceType' in result).toBe(false);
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
