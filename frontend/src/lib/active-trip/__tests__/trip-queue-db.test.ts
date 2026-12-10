import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tripQueueStore } from '../trip-queue-db.ts';
import type { LocalTrip } from '../trip-queue.ts';

const trip = (clientId: string): LocalTrip => ({
	clientId,
	serverId: null,
	vehicleId: 'car-1',
	vehicleName: 'Civic',
	distanceUnit: 'kilometers',
	startOdometer: 10,
	purpose: 'personal',
	startedAt: '2024-06-01T09:00:00.000Z',
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false
});

beforeEach(() => {
	vi.stubGlobal('indexedDB', new IDBFactory());
});

describe('trip queue storage', () => {
	it('keeps one trip per account', async () => {
		const mine = tripQueueStore('user-a');
		const theirs = tripQueueStore('user-b');
		await mine.update(() => trip('a'));
		expect(await mine.read()).toMatchObject({ clientId: 'a' });
		expect(await theirs.read()).toBeNull();
	});

	it('leaves the stored trip alone when the change returns undefined', async () => {
		const store = tripQueueStore('user-a');
		await store.update(() => trip('a'));
		expect(await store.update(() => undefined)).toMatchObject({ clientId: 'a' });
		expect(await store.update(stored => stored ?? trip('b'))).toMatchObject({ clientId: 'a' });
	});

	it('removes the trip when the change returns null', async () => {
		const store = tripQueueStore('user-a');
		await store.update(() => trip('a'));
		await store.update(() => null);
		expect(await store.read()).toBeNull();
	});

	it('stores nothing when the change throws', async () => {
		const store = tripQueueStore('user-a');
		await expect(
			store.update(() => {
				throw new Error('nope');
			})
		).rejects.toThrow('nope');
		expect(await store.read()).toBeNull();
	});
});
