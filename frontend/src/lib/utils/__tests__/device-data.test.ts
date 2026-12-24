import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-owner.ts';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const input = { vehicleId: 'vehicle-1', tags: [], category: 'misc', amount: 5, date: '2024-02-01' };
const clearReadCache = vi.hoisted(() => vi.fn(async (_owner: string) => {}));
vi.mock('#lib/utils/read-cache.ts', () => ({ clearReadCache }));

function photo(bytes: number): File {
	return new File([new Uint8Array(bytes)], 'receipt.jpg', { type: 'image/jpeg' });
}

async function signIn(owner: string) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const data = await import('../device-data');
	const queuedPhotos = await import('../sync/outbox-photos');
	return {
		storage,
		queuedPhotos,
		data,
		removeDeviceData: data.removeDeviceData,
		PAGE_CACHE: data.PAGE_CACHE
	};
}

const deleteCache = vi.fn(async (_name: string) => true);

beforeEach(() => {
	ls.__reset();
	sessionStorage.clear();
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal('caches', { delete: deleteCache });
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

describe("removing this device's data", () => {
	it('removes the saved pages, reads, vehicles, Back drafts, unsynced items and their photos', async () => {
		const { storage, data, removeDeviceData, PAGE_CACHE, queuedPhotos } = await signIn('user-a');
		await storage.addOfflineExpense(input, [photo(100)]);
		localStorage.setItem('vroom_offline_vehicles:user-a', '[]');
		sessionStorage.setItem(BACK_DRAFTS_KEY, '{}');

		await removeDeviceData('user-a', { keepUnsynced: false });

		expect(clearReadCache).toHaveBeenCalledWith('user-a');
		expect(deleteCache).toHaveBeenCalledWith(PAGE_CACHE);
		expect(localStorage.getItem('vroom_offline_vehicles:user-a')).toBeNull();
		expect(sessionStorage.getItem(BACK_DRAFTS_KEY)).toBeNull();
		expect(storage.loadOfflineExpenses()).toEqual([]);
		expect(await data.countUnsyncedItems('user-a')).toBe(0);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});

	it('keeps the unsynced items and their photos when asked to, but not the Back drafts', async () => {
		const { storage, data, removeDeviceData, queuedPhotos } = await signIn('user-a');
		await storage.addOfflineExpense(input, [photo(100)]);
		sessionStorage.setItem(BACK_DRAFTS_KEY, '{}');

		await removeDeviceData('user-a', { keepUnsynced: true });

		expect(await data.countUnsyncedItems('user-a')).toBe(1);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(1);
		expect(sessionStorage.getItem(BACK_DRAFTS_KEY)).toBeNull();
	});

	it("leaves another account's unsynced items on this device alone", async () => {
		const other = await signIn('user-b');
		await other.storage.addOfflineExpense(input, []);
		const { storage, removeDeviceData } = await signIn('user-a');
		await storage.addOfflineExpense(input, []);

		await removeDeviceData('user-a', { keepUnsynced: false });

		const again = await signIn('user-b');
		expect(await again.data.countUnsyncedItems('user-b')).toBe(1);
	});

	it('still finishes when the browser has no page cache to clear', async () => {
		vi.stubGlobal('caches', undefined);
		const { storage, data, removeDeviceData } = await signIn('user-a');
		await storage.addOfflineExpense(input, []);

		await removeDeviceData('user-a', { keepUnsynced: false });

		expect(await data.countUnsyncedItems('user-a')).toBe(0);
	});

	it('clears the same page cache the service worker fills', async () => {
		const { PAGE_CACHE } = await signIn('user-a');
		const worker = readFileSync('src/service-worker/index.ts', 'utf8');

		expect(worker).toContain(`const PAGE_CACHE = '${PAGE_CACHE}';`);
	});
});

const trip = {
	clientId: 'trip-1',
	serverId: 'server-trip-1',
	vehicleId: 'vehicle-1',
	vehicleName: 'Camry',
	distanceUnit: 'miles',
	startOdometer: 100,
	purpose: 'personal',
	startedAt: '2026-01-05T12:00:00.000Z',
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false
} as const;

async function saveTrip(owner: string, saved: Record<string, unknown>) {
	const { tripQueueStore } = await import('#lib/active-trip/trip-queue-db.ts');
	await tripQueueStore(owner).update(() => ({ ...trip, ...saved }) as never);
	return tripQueueStore(owner);
}

describe('the small things kept for this account', () => {
	it("forgets quick-add memory, location cleared marks, the recurring check and a provider form's state", async () => {
		const { removeDeviceData } = await signIn('user-a');
		const { quickAddMemoryKey } =
			await import('#lib/components/expenses/form/expense-form/quick-add-memory.ts');
		const { clearedKey } = await import('#lib/location/location-cleared.ts');
		const { recurringTriggerKey } = await import('#lib/utils/reminder-helpers.ts');
		const kept = [quickAddMemoryKey('user-a'), clearedKey('user-a'), recurringTriggerKey('user-a')];
		for (const key of kept) localStorage.setItem(key, '1');
		localStorage.setItem(quickAddMemoryKey('user-b'), '1');
		sessionStorage.setItem('provider-form-state', '{}');

		await removeDeviceData('user-a', { keepUnsynced: true });

		for (const key of kept) expect(localStorage.getItem(key)).toBeNull();
		expect(localStorage.getItem(quickAddMemoryKey('user-b'))).toBe('1');
		expect(sessionStorage.getItem('provider-form-state')).toBeNull();
	});

	it("forgets this account's remembered import picks on sign-out and device-data removal, and keeps another account's", async () => {
		const { removeDeviceData } = await signIn('user-a');
		const { importPicksKey } =
			await import('#lib/components/expenses/import-expenses/import-picks-memory.ts');
		const picks = JSON.stringify({ fuelly: { dateFormat: 'dmy' } });

		for (const keepUnsynced of [true, false]) {
			localStorage.setItem(importPicksKey('user-a'), picks);
			localStorage.setItem(importPicksKey('user-b'), picks);

			await removeDeviceData('user-a', { keepUnsynced });

			expect(localStorage.getItem(importPicksKey('user-a'))).toBeNull();
			expect(localStorage.getItem(importPicksKey('user-b'))).toBe(picks);
		}
	});

	it('an import that finishes after device-data removal does not bring its picks back', async () => {
		const { removeDeviceData } = await signIn('user-a');
		const { holdImportPicks, importPicksKey } =
			await import('#lib/components/expenses/import-expenses/import-picks-memory.ts');
		localStorage.setItem(
			importPicksKey('user-a'),
			JSON.stringify({ fuelly: { dateFormat: 'dmy' } })
		);
		const pending = holdImportPicks('fuelly', { distanceUnit: 'kilometers' });

		await removeDeviceData('user-a', { keepUnsynced: true });
		pending?.save();

		expect(pending).not.toBeNull();
		expect(localStorage.getItem(importPicksKey('user-a'))).toBeNull();
	});

	it('forgets which cars had the community comparison dismissed, and keeps other settings', async () => {
		const { removeDeviceData } = await signIn('user-a');
		const { COMMUNITY_DISMISS_PREFIX } =
			await import('#lib/components/vehicles/community-dismiss.ts');
		localStorage.setItem(`${COMMUNITY_DISMISS_PREFIX}vehicle-1`, '1');
		localStorage.setItem(`${COMMUNITY_DISMISS_PREFIX}vehicle-2`, '1');
		localStorage.setItem('vroom-theme', 'dark');

		await removeDeviceData('user-a', { keepUnsynced: true });

		expect(localStorage.getItem(`${COMMUNITY_DISMISS_PREFIX}vehicle-1`)).toBeNull();
		expect(localStorage.getItem(`${COMMUNITY_DISMISS_PREFIX}vehicle-2`)).toBeNull();
		expect(localStorage.getItem('vroom-theme')).toBe('dark');
	});
});

describe('a trip in progress', () => {
	it('counts as unsynced while it still has something to send', async () => {
		const { data } = await signIn('user-a');
		await saveTrip('user-a', { points: [{ clientId: 'p1' }], sentPoints: 0 });

		expect(await data.countUnsyncedItems('user-a')).toBe(1);
		expect(await data.countUnsyncedItems('user-b')).toBe(0);
	});

	it('does not count once everything in it has been sent', async () => {
		const { data } = await signIn('user-a');
		await saveTrip('user-a', {});

		expect(await data.countUnsyncedItems('user-a')).toBe(0);
	});

	it('is removed with the unsynced items, and kept when they are kept', async () => {
		const { removeDeviceData } = await signIn('user-a');
		const store = await saveTrip('user-a', { serverId: null });

		await removeDeviceData('user-a', { keepUnsynced: true });
		expect(await store.read()).not.toBeNull();

		await removeDeviceData('user-a', { keepUnsynced: false });
		expect(await store.read()).toBeNull();
	});
});

const reading = {
	clientId: 'reading-1',
	vehicleId: 'vehicle-1',
	odometer: 45210,
	recordedAt: '2026-11-10T12:00:00.000Z'
};

describe('an odometer reading saved on this device', () => {
	it('counts as unsynced for its own account only', async () => {
		const { data } = await signIn('user-a');
		const outbox = await import('#lib/utils/sync/odometer-outbox.ts');
		await outbox.queueReading('user-a', reading, [], { shrink: false });

		expect(await data.countUnsyncedItems('user-a')).toBe(1);
		expect(await data.countUnsyncedItems('user-b')).toBe(0);
	});

	it('a queued edit or delete of a reading also counts as unsynced, so sign-out asks first', async () => {
		const { data } = await signIn('user-a');
		const outbox = await import('#lib/utils/sync/odometer-outbox.ts');
		const change = {
			entryId: 'entry-1',
			vehicleId: 'vehicle-1',
			expectedUpdatedAt: 'v1',
			odometer: 45300,
			recordedAt: '2026-11-10T12:00:00.000Z'
		};
		await outbox.queueReadingChange('user-a', { ...change, kind: 'update' });
		expect(await data.countUnsyncedItems('user-a')).toBe(1);

		await outbox.queueReadingChange('user-a', { ...change, kind: 'delete' });
		expect(await data.countUnsyncedItems('user-a')).toBe(1);

		await data.clearOfflineQueue('user-a');
		expect(await data.countUnsyncedItems('user-a')).toBe(0);
	});

	it('is removed with its photos alongside the unsynced items, and kept when they are kept', async () => {
		const { data, removeDeviceData, queuedPhotos } = await signIn('user-a');
		const outbox = await import('#lib/utils/sync/odometer-outbox.ts');
		await outbox.queueReading('user-a', reading, [photo(100)], { shrink: false });

		await removeDeviceData('user-a', { keepUnsynced: true });
		expect(await data.countUnsyncedItems('user-a')).toBe(1);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(1);

		await removeDeviceData('user-a', { keepUnsynced: false });
		expect(await data.countUnsyncedItems('user-a')).toBe(0);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});
});

describe('reminder and vehicle changes saved on this device', () => {
	async function queueBoth(owner: string) {
		const reminders = await import('#lib/utils/sync/reminder-outbox.ts');
		const vehicles = await import('#lib/utils/sync/vehicle-outbox.ts');
		await reminders.queueReminder(owner, {
			kind: 'delete',
			reminderId: 'rem-1',
			name: 'Oil',
			expectedUpdatedAt: 'v1'
		});
		await reminders.queueReminder(owner, {
			kind: 'update',
			reminderId: 'rem-2',
			name: 'Tyres',
			expectedUpdatedAt: 'v1',
			payload: { isActive: false }
		});
		await vehicles.queueVehicleEdit(owner, {
			vehicleId: 'vehicle-1',
			name: 'Camry',
			expectedUpdatedAt: 'v1',
			payload: { nickname: 'Daily' }
		});
	}

	it('count as unsynced for their own account only', async () => {
		const { data } = await signIn('user-a');
		await queueBoth('user-a');

		expect(await data.countUnsyncedItems('user-a')).toBe(3);
		expect(await data.countUnsyncedItems('user-b')).toBe(0);
	});

	it('are removed alongside the unsynced items, and kept when they are kept', async () => {
		const { data, removeDeviceData } = await signIn('user-a');
		await queueBoth('user-a');

		await removeDeviceData('user-a', { keepUnsynced: true });
		expect(await data.countUnsyncedItems('user-a')).toBe(3);

		await removeDeviceData('user-a', { keepUnsynced: false });
		expect(await data.countUnsyncedItems('user-a')).toBe(0);
	});
});
