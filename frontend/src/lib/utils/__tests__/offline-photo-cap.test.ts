import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const input = { vehicleId: 'vehicle-1', tags: [], category: 'misc', amount: 5, date: '2024-02-01' };

function photo(bytes: number, name = 'receipt.jpg'): File {
	return new File([new Uint8Array(bytes)], name, { type: 'image/jpeg' });
}

async function signIn(owner: string) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const queuedPhotos = await import('../sync/outbox-photos');
	return { storage, queuedPhotos };
}

function memoryPhotoDb() {
	const photos = new Map<unknown, unknown>();
	const store = {
		put: (value: unknown, key: unknown) => (photos.set(key, value), { result: key }),
		get: (key: unknown) => ({ result: photos.get(key) }),
		getAll: () => ({ result: [...photos.values()] }),
		delete: (key: unknown) => (photos.delete(key), { result: undefined })
	};
	const database = {
		transaction: () => {
			const transaction: { oncomplete?: () => void; objectStore: () => typeof store } = {
				objectStore: () => store
			};
			queueMicrotask(() => transaction.oncomplete?.());
			return transaction;
		},
		close: () => undefined
	};
	return () => {
		const request: { result?: unknown; onsuccess?: () => void } = {};
		queueMicrotask(() => {
			request.result = database;
			request.onsuccess?.();
		});
		return request;
	};
}

beforeEach(() => {
	ls.__reset();
	const real = new IDBFactory();
	const openPhotos = memoryPhotoDb();
	vi.stubGlobal('indexedDB', {
		open: (name: string, version?: number) =>
			name === 'vroom_offline_photos' ? openPhotos() : real.open(name, version)
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('photos waiting to upload', () => {
	it('counts every queued photo and its size', async () => {
		const { storage, queuedPhotos } = await signIn('user-a');
		await storage.addOfflineExpense(input, [photo(100), photo(200)]);
		await storage.addOfflineExpense(input, [photo(50)]);

		expect(await queuedPhotos.queuedPhotoTotals()).toEqual({ count: 3, bytes: 350 });
	});

	it('refuses an expense whose photos would go past the photo count cap', async () => {
		const { storage, queuedPhotos } = await signIn('user-a');
		const many = Array.from({ length: queuedPhotos.MAX_QUEUED_PHOTOS - 1 }, () => photo(10));
		expect(await storage.addOfflineExpense(input, many)).toBe(true);

		expect(await queuedPhotos.hasRoomForQueuedPhotos([photo(10)])).toBe(true);
		expect(await storage.addOfflineExpense(input, [photo(10), photo(10)])).toBe(false);
		expect(storage.loadOfflineExpenses()).toHaveLength(1);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(queuedPhotos.MAX_QUEUED_PHOTOS - 1);
	});

	it('refuses photos that would go past the size cap, and still queues an expense with none', async () => {
		const { storage, queuedPhotos } = await signIn('user-a');
		const tooBig = { size: queuedPhotos.MAX_QUEUED_PHOTO_BYTES + 1 } as File;

		expect(await queuedPhotos.hasRoomForQueuedPhotos([tooBig])).toBe(false);
		expect(await storage.addOfflineExpense(input, [])).toBe(true);
	});
});
