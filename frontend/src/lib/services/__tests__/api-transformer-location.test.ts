import { describe, expect, test } from 'vitest';
import { fromBackendExpense, toBackendExpense } from '../api-transformer';
import type { ExpenseCategory } from '#lib/types/index.ts';

const base = { vehicleId: 'v1', category: 'misc' as ExpenseCategory, amount: 10 };

describe('api-transformer location mapping', () => {
	test('toBackendExpense sends a provided location', () => {
		const out = toBackendExpense({ ...base, location: 'Shell, Main St' });
		expect(out.location).toBe('Shell, Main St');
	});

	test('toBackendExpense omits location on a create with no value (offline-safe payload)', () => {
		const out = toBackendExpense({ ...base });
		expect('location' in out).toBe(false);
	});

	test('toBackendExpense sends location:null on an EDIT with an emptied value (clear-on-edit)', () => {
		const out = toBackendExpense({ ...base, location: '' }, { isEdit: true });
		expect(out.location).toBeNull();
	});

	test('toBackendExpense leaves location absent on a NON-edit with no value', () => {
		const out = toBackendExpense({ ...base, location: '' });
		expect('location' in out).toBe(false);
	});

	test('fromBackendExpense copies a present location through', () => {
		const fe = fromBackendExpense({
			id: 'e1',
			vehicleId: 'v1',
			userId: 'u1',
			tags: [],
			category: 'misc',
			expenseAmount: 10,
			date: '2026-03-12T12:00:00.000Z',
			location: 'Downtown garage',
			createdAt: '2026-03-12T12:00:00.000Z',
			updatedAt: '2026-03-12T12:00:00.000Z'
		});
		expect(fe.location).toBe('Downtown garage');
	});

	test('fromBackendExpense leaves location undefined when the row has none (null/absent)', () => {
		const fe = fromBackendExpense({
			id: 'e2',
			vehicleId: 'v1',
			userId: 'u1',
			tags: [],
			category: 'misc',
			expenseAmount: 10,
			date: '2026-03-12T12:00:00.000Z',
			location: null,
			createdAt: '2026-03-12T12:00:00.000Z',
			updatedAt: '2026-03-12T12:00:00.000Z'
		});
		expect(fe.location).toBeUndefined();
	});

	test('toBackendExpense sends a point as a pair, or nulls for a removed one, and never on its own', () => {
		expect(toBackendExpense({ ...base, latE6: 1, lngE6: 2 })).toMatchObject({ latE6: 1, lngE6: 2 });
		expect(toBackendExpense({ ...base, latE6: null, lngE6: null }, { isEdit: true })).toMatchObject(
			{ latE6: null, lngE6: null }
		);
		const untouched = toBackendExpense({ ...base }, { isEdit: true });
		expect('latE6' in untouched || 'lngE6' in untouched).toBe(false);
	});

	test('fromBackendExpense keeps the point and its precision', () => {
		const fe = fromBackendExpense({
			id: 'e3',
			vehicleId: 'v1',
			userId: 'u1',
			tags: [],
			category: 'misc',
			expenseAmount: 10,
			date: '2026-03-12T12:00:00.000Z',
			latE6: 45_000_000,
			lngE6: -100_000_000,
			locPrecision: 'city',
			createdAt: '2026-03-12T12:00:00.000Z',
			updatedAt: '2026-03-12T12:00:00.000Z'
		});
		expect(fe).toMatchObject({ latE6: 45_000_000, lngE6: -100_000_000, locPrecision: 'city' });
	});
});
