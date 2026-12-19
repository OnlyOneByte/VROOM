import { describe, expect, test } from 'vitest';
import { offlineExpenseToBackend, type OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import type { Expense } from '#lib/types/index.ts';
import { offlineEditChanges, toOfflineExpense, type ParsedExpenseForm } from '../offline-expense';

const BASE: ParsedExpenseForm = {
	vehicleId: 'v1',
	tags: ['commute'],
	category: 'fuel',
	amount: 42.5,
	date: '2026-03-04T12:00:00.000Z'
};

describe('toOfflineExpense', () => {
	test('carries fuelType so an electric charge survives sync', () => {
		const queued = toOfflineExpense({ ...BASE, fuelType: 'electric', charge: 30 });
		expect(queued.fuelType).toBe('electric');
		expect(queued.charge).toBe(30);
		expect(queued).not.toHaveProperty('volume');
	});

	test('carries the charger type through the queue to the synced request', () => {
		const queued = toOfflineExpense({
			...BASE,
			fuelType: 'Electric',
			charge: 30,
			chargerType: 'home'
		});
		expect(queued.chargerType).toBe('home');
		const synced = offlineExpenseToBackend({
			...queued,
			id: 'q1',
			timestamp: 0,
			synced: false
		} as OfflineExpense);
		expect(synced.chargerType).toBe('home');
	});

	test('carries missedFillup, including false, so MPG pairing stays correct', () => {
		expect(toOfflineExpense({ ...BASE, missedFillup: true }).missedFillup).toBe(true);
		expect(toOfflineExpense({ ...BASE, missedFillup: false }).missedFillup).toBe(false);
	});

	test('carries every entered numeric field and the identity fields', () => {
		expect(
			toOfflineExpense({
				...BASE,
				mileage: 12000,
				volume: 11.2,
				fuelType: 'regular',
				description: 'Costco',
				missedFillup: false
			})
		).toEqual({
			...BASE,
			mileage: 12000,
			volume: 11.2,
			fuelType: 'regular',
			description: 'Costco',
			missedFillup: false
		});
	});

	test('carries the location through the queue to the synced request', () => {
		const queued = toOfflineExpense({ ...BASE, location: 'Shell on Main St' });
		expect(queued.location).toBe('Shell on Main St');
		const stored: OfflineExpense = { ...queued, id: 'o1', timestamp: 0, synced: false };
		expect(offlineExpenseToBackend(stored).location).toBe('Shell on Main St');
	});

	test('carries the pinned point and its precision through the queue to the synced request', () => {
		const queued = toOfflineExpense({
			...BASE,
			latE6: 47_610_000,
			lngE6: -122_330_000,
			locPrecision: 'approx'
		});
		expect(queued).toMatchObject({
			latE6: 47_610_000,
			lngE6: -122_330_000,
			locPrecision: 'approx'
		});
		const stored: OfflineExpense = { ...queued, id: 'o1', timestamp: 0, synced: false };
		const sent = offlineExpenseToBackend(stored);
		expect(sent.latE6).toBe(47_610_000);
		expect(sent.lngE6).toBe(-122_330_000);
	});

	test('a removed or missing point is not queued', () => {
		expect(toOfflineExpense({ ...BASE, latE6: null, lngE6: null })).not.toHaveProperty('latE6');
	});

	test('carries the financing link through the queue to the synced request', () => {
		const queued = toOfflineExpense({ ...BASE, sourceType: 'financing', sourceId: 'loan-1' });
		const stored: OfflineExpense = { ...queued, id: 'o1', timestamp: 0, synced: false };
		const sent = offlineExpenseToBackend(stored);
		expect(sent.sourceType).toBe('financing');
		expect(sent.sourceId).toBe('loan-1');
	});

	test('omits unentered optional fields and defaults description to empty', () => {
		expect(toOfflineExpense(BASE)).toEqual({ ...BASE, description: '' });
	});
});

describe('offlineEditChanges', () => {
	const BEFORE = {
		id: 'e1',
		userId: 'u1',
		vehicleId: 'v1',
		tags: ['commute'],
		category: 'fuel',
		amount: 42.5,
		date: '2026-03-04T12:00:00.000Z',
		description: '',
		latE6: 10,
		lngE6: 20,
		createdAt: '',
		updatedAt: ''
	} as Expense;

	test('leaves the point alone when the chip was not touched', () => {
		expect(offlineEditChanges(BEFORE, { ...BASE, description: '' })).not.toHaveProperty('latE6');
	});

	test('sends both coordinates when the point moves, and nulls both when it is removed', () => {
		const moved = offlineEditChanges(BEFORE, { ...BASE, description: '', latE6: 11, lngE6: 20 });
		expect(moved).toMatchObject({ latE6: 11, lngE6: 20 });
		const removed = offlineEditChanges(BEFORE, {
			...BASE,
			description: '',
			latE6: null,
			lngE6: null
		});
		expect(removed).toMatchObject({ latE6: null, lngE6: null });
	});
});
