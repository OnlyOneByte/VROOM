import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
	const storage = await import('../offline-storage');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const data = await import('../device-data');
	return { storage, data, removeDeviceData: data.removeDeviceData, PAGE_CACHE: data.PAGE_CACHE };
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
		const { storage, data, removeDeviceData, PAGE_CACHE } = await signIn('user-a');
		await storage.addOfflineExpense(input, [photo(100)]);
		localStorage.setItem('vroom_offline_vehicles:user-a', '[]');
		sessionStorage.setItem(storage.BACK_DRAFTS_KEY, '{}');

		await removeDeviceData('user-a', { keepUnsynced: false });

		expect(clearReadCache).toHaveBeenCalledWith('user-a');
		expect(deleteCache).toHaveBeenCalledWith(PAGE_CACHE);
		expect(localStorage.getItem('vroom_offline_vehicles:user-a')).toBeNull();
		expect(sessionStorage.getItem(storage.BACK_DRAFTS_KEY)).toBeNull();
		expect(storage.loadOfflineExpenses()).toEqual([]);
		expect(data.countUnsyncedItems()).toBe(0);
		expect((await storage.queuedPhotoTotals()).count).toBe(0);
	});

	it('keeps the unsynced items and their photos when asked to, but not the Back drafts', async () => {
		const { storage, data, removeDeviceData } = await signIn('user-a');
		await storage.addOfflineExpense(input, [photo(100)]);
		sessionStorage.setItem(storage.BACK_DRAFTS_KEY, '{}');

		await removeDeviceData('user-a', { keepUnsynced: true });

		expect(data.countUnsyncedItems()).toBe(1);
		expect((await storage.queuedPhotoTotals()).count).toBe(1);
		expect(sessionStorage.getItem(storage.BACK_DRAFTS_KEY)).toBeNull();
	});

	it("leaves another account's unsynced items on this device alone", async () => {
		const other = await signIn('user-b');
		await other.storage.addOfflineExpense(input, []);
		const { storage, removeDeviceData } = await signIn('user-a');
		await storage.addOfflineExpense(input, []);

		await removeDeviceData('user-a', { keepUnsynced: false });

		const again = await signIn('user-b');
		expect(again.data.countUnsyncedItems()).toBe(1);
	});

	it('still finishes when the browser has no page cache to clear', async () => {
		vi.stubGlobal('caches', undefined);
		const { storage, data, removeDeviceData } = await signIn('user-a');
		await storage.addOfflineExpense(input, []);

		await removeDeviceData('user-a', { keepUnsynced: false });

		expect(data.countUnsyncedItems()).toBe(0);
	});

	it('clears the same page cache the service worker fills', async () => {
		const { PAGE_CACHE } = await signIn('user-a');
		const worker = readFileSync('src/service-worker/index.ts', 'utf8');

		expect(worker).toContain(`const PAGE_CACHE = '${PAGE_CACHE}';`);
	});
});
