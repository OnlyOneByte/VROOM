import { beforeEach, describe, expect, test } from 'vitest';
import {
	clearQueuedLocations,
	loadOfflineChanges,
	loadOfflineExpenses,
	saveOfflineExpenses,
	type OfflineExpense,
	type OfflineExpenseChange
} from '#lib/utils/sync/expense-outbox.ts';

const CREATE: OfflineExpense = {
	id: 'q1',
	vehicleId: 'v1',
	tags: [],
	category: 'misc',
	amount: 12,
	date: '2026-01-02T12:00:00.000Z',
	location: 'Corner garage',
	latE6: 47_606_200,
	lngE6: -122_332_100,
	locPrecision: 'exact',
	timestamp: 1,
	synced: false
};

const PIN_ONLY: OfflineExpenseChange = {
	kind: 'update',
	id: 'c1',
	serverId: 's1',
	vehicleId: 'v1',
	changes: { latE6: 1, lngE6: 2 },
	timestamp: 2
};

const PIN_AND_AMOUNT: OfflineExpenseChange = {
	kind: 'update',
	id: 'c2',
	serverId: 's2',
	vehicleId: 'v1',
	changes: { amount: 30, latE6: 1, lngE6: 2, location: 'Lot B' },
	timestamp: 3
};

beforeEach(async () => {
	window.localStorage.clear();
	await saveOfflineExpenses([CREATE, PIN_ONLY, PIN_AND_AMOUNT]);
});

describe('clearQueuedLocations', () => {
	test('strips points from queued entries and drops edits that only set a point', async () => {
		expect(await clearQueuedLocations(false)).toBe(true);
		const [create] = loadOfflineExpenses();
		expect(create).not.toHaveProperty('latE6');
		expect(create).not.toHaveProperty('lngE6');
		expect(create).not.toHaveProperty('locPrecision');
		expect(create).toMatchObject({ amount: 12, location: 'Corner garage' });
		const changes = loadOfflineChanges();
		expect(changes.map(change => change.id)).toEqual(['c2']);
		expect(changes[0]?.changes).toEqual({ amount: 30, location: 'Lot B' });
	});

	test('also clears typed place names when asked', async () => {
		await clearQueuedLocations(true);
		expect(loadOfflineExpenses()[0]).not.toHaveProperty('location');
		expect(loadOfflineChanges()[0]?.changes).toEqual({ amount: 30 });
	});
});
