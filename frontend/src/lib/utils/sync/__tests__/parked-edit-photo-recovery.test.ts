import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const MODULE_LOAD_TIMEOUT_MS = 60_000;
const OWNER = 'alice';
const BOB = 'bob';

const ls = window.localStorage as Storage & { __reset: () => void };

type PhotoRequest = { result?: unknown; onsuccess?: () => void };
type PhotoOp = { request: PhotoRequest; run: () => unknown };

function photoStore() {
	const photos = new Map<string, unknown>();
	const health = { writes: true, refused: 0, afterPut: () => {} };
	const database = {
		createObjectStore: () => {},
		close: () => {},
		transaction: (_name: string, mode: 'readonly' | 'readwrite') => {
			const ops: PhotoOp[] = [];
			const queue = (run: () => unknown) => {
				const request: PhotoRequest = {};
				ops.push({ request, run });
				return request;
			};
			const transaction: {
				error: DOMException | null;
				oncomplete?: () => void;
				onerror?: () => void;
				onabort?: () => void;
				objectStore: () => unknown;
			} = {
				error: null,
				objectStore: () => ({
					get: (key: string) => queue(() => photos.get(key)),
					getAll: () => queue(() => [...photos.values()]),
					getAllKeys: () => queue(() => [...photos.keys()]),
					put: (value: unknown, key: string) =>
						queue(() => (photos.set(key, value), health.afterPut())),
					delete: (key: string) => queue(() => photos.delete(key))
				})
			};
			queueMicrotask(() => {
				if (mode === 'readwrite' && !health.writes) {
					health.refused += 1;
					transaction.error = new DOMException('broken', 'UnknownError');
					transaction.onabort?.();
					return;
				}
				for (const op of ops) {
					op.request.result = op.run();
					op.request.onsuccess?.();
				}
				transaction.oncomplete?.();
			});
			return transaction;
		}
	};
	const open = () => {
		const request: { result?: unknown; onsuccess?: () => void; onupgradeneeded?: () => void } = {};
		queueMicrotask(() => {
			request.result = database;
			request.onsuccess?.();
		});
		return request;
	};
	return { photos, health, open };
}

function devices() {
	const store = photoStore();
	const outbox = { up: true, idb: new IDBFactory() };
	const indexedDB = {
		open(name: string, version?: number) {
			if (name === 'vroom_offline_photos') return store.open();
			if (outbox.up) return outbox.idb.open(name, version);
			const refused: { error?: DOMException; onerror?: () => void } = {};
			queueMicrotask(() => {
				refused.error = new DOMException('blocked', 'UnknownError');
				refused.onerror?.();
			});
			return refused;
		}
	};
	vi.stubGlobal('indexedDB', indexedDB);
	return { ...store, outbox };
}

type Device = ReturnType<typeof devices>;

function serialLocks() {
	let tail: Promise<unknown> = Promise.resolve();
	const locks = {
		request<T>(_name: string, options: unknown, run?: () => Promise<T>): Promise<T> {
			const task = run ?? (options as () => Promise<T>);
			const result = tail.then(task);
			tail = result.catch(() => undefined);
			return result;
		}
	};
	Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
}

async function start(owner = OWNER) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	return storage;
}

async function sweepDone() {
	const { sweepUnqueuedPhotos } = await import('#lib/utils/sync/outbox-photos.ts');
	await sweepUnqueuedPhotos();
}

function parkedEntry(overrides: Partial<OfflineExpense> = {}): OfflineExpense {
	return {
		id: 'parked',
		clientId: 'c1',
		vehicleId: 'v1',
		tags: [],
		category: 'misc',
		amount: 12,
		date: '2026-01-06',
		timestamp: 1,
		synced: false,
		version: '3.0',
		needsAttention: true,
		attentionReason: 'Refused',
		...overrides
	};
}

const edit = { vehicleId: 'v1', tags: [], category: 'misc', amount: 5, date: '2026-01-06' };
const before = new File(['old'], 'before.jpg', { type: 'image/jpeg', lastModified: 1 });
const edited = new File(['new'], 'edited.jpg', { type: 'image/jpeg', lastModified: 2 });

function seed(overrides: Partial<OfflineExpense> = {}, owner = OWNER) {
	const device = devices();
	device.photos.set('c1', [before]);
	ls.setItem(`vroom_offline_expenses:${owner}`, JSON.stringify([parkedEntry(overrides)]));
	return device;
}

function photoStoreBreaksAfterTheEditsPhotos(device: Device, { refuseQueueWrite = false } = {}) {
	device.health.afterPut = () => {
		device.health.writes = false;
		if (refuseQueueWrite) device.outbox.up = false;
	};
}

function recover(device: Device) {
	device.health.writes = true;
	device.health.afterPut = () => {};
	device.outbox.up = true;
}

const photoKeys = (device: Device) => [...device.photos.keys()].sort();

async function refusedEditWithBrokenStore(overrides: Partial<OfflineExpense> = {}) {
	const device = seed(overrides);
	const storage = await start();
	await sweepDone();
	photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });

	expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');

	expect(device.photos.get('c1')).toEqual([before]);
	expect(photoKeys(device)).toHaveLength(2);
	return { device, storage };
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('BroadcastChannel', undefined);
	serialLocks();
});

afterEach(() => {
	vi.unstubAllGlobals();
	Reflect.deleteProperty(navigator, 'locks');
});

describe('a refused parked-entry edit when the photo store fails', () => {
	it(
		'a same-day edit keeps the entry on its original photos, and the next start removes the copy',
		async () => {
			const { device, storage } = await refusedEditWithBrokenStore();
			expect(storage.findParkedExpense('parked')).toMatchObject({ clientId: 'c1', amount: 12 });

			recover(device);
			const next = await start();
			await sweepDone();

			expect(photoKeys(device)).toEqual(['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			const row = next.findParkedExpense('parked');
			expect(row).toMatchObject({ clientId: 'c1', amount: 12 });
			const { loadPendingPhotos } = await import('#lib/utils/sync/outbox-photos.ts');
			expect(await loadPendingPhotos(row!.clientId!)).toEqual([before]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'an edit that moves the entry keeps the originals, and the next start removes the copy',
		async () => {
			const { device } = await refusedEditWithBrokenStore({ vehicleId: 'v2' });

			recover(device);
			const next = await start();
			await sweepDone();

			expect(photoKeys(device)).toEqual(['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			expect(next.findParkedExpense('parked')).toMatchObject({ clientId: 'c1', vehicleId: 'v2' });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a start where the photo store still cannot write removes nothing, and a later start does',
		async () => {
			const { device } = await refusedEditWithBrokenStore();
			device.outbox.up = true;
			const refusedBefore = device.health.refused;

			await start();
			await sweepDone();
			expect(device.health.refused).toBeGreaterThan(refusedBefore);
			expect(photoKeys(device)).toHaveLength(2);
			expect(device.photos.get('c1')).toEqual([before]);

			recover(device);
			await start();
			await sweepDone();
			expect(photoKeys(device)).toEqual(['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a start where the outbox cannot be read removes nothing',
		async () => {
			const { device } = await refusedEditWithBrokenStore();
			device.health.writes = true;
			device.health.afterPut = () => {};

			await start();
			await sweepDone();

			expect(photoKeys(device)).toHaveLength(2);
			expect(device.photos.get('c1')).toEqual([before]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('a saved parked-entry edit', () => {
	it(
		'whose old photos cannot be deleted leaves no copy after the next start',
		async () => {
			const device = seed();
			const storage = await start();
			await sweepDone();
			photoStoreBreaksAfterTheEditsPhotos(device);

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			const saved = storage.loadOfflineExpenses().find(row => row.id === 'parked')!;
			expect(saved.clientId).not.toBe('c1');
			expect(photoKeys(device)).toEqual([saved.clientId, 'c1'].sort());

			recover(device);
			await start();
			await sweepDone();
			expect(photoKeys(device)).toEqual([saved.clientId]);
			expect(device.photos.get(saved.clientId!)).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'is kept through later edits that leave its photos alone',
		async () => {
			const device = seed();
			const storage = await start();
			await sweepDone();
			photoStoreBreaksAfterTheEditsPhotos(device);
			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');
			recover(device);
			const { clientId } = storage.loadOfflineExpenses().find(row => row.id === 'parked')!;

			await storage.markExpenseNeedsAttention('parked', 'Refused again');
			expect(await storage.replaceParkedExpense('parked', { ...edit, amount: 6 }, null)).toBe(
				'saved'
			);
			await storage.markExpenseNeedsAttention('parked', 'Refused again');
			const reread = new File(['new'], 'edited.jpg', { type: 'image/jpeg', lastModified: 2 });
			expect(await storage.replaceParkedExpense('parked', { ...edit, amount: 7 }, [reread])).toBe(
				'saved'
			);

			const next = await start();
			await sweepDone();
			expect(next.loadOfflineExpenses().find(row => row.id === 'parked')).toMatchObject({
				clientId,
				amount: 7
			});
			expect(photoKeys(device)).toEqual([clientId]);
			expect(device.photos.get(clientId!)).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('the start sweep', () => {
	it(
		'runs at each start once the queue has loaded',
		async () => {
			const device = seed();
			device.photos.set('orphan', [edited]);

			await start();

			await vi.waitFor(() => expect(photoKeys(device)).toEqual(['c1']));
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'never removes photos that a queued row of any account or outbox names',
		async () => {
			const device = devices();
			const { updateOutbox } = await import('#lib/utils/offline-outbox-db.ts');
			const kept = ['c1', 'bob-c', 'reading-c', 'legacy-id', 'corrupt-c'];
			for (const key of [...kept, 'orphan']) device.photos.set(key, [before]);
			ls.setItem(`vroom_offline_expenses:${OWNER}`, JSON.stringify([parkedEntry()]));
			ls.setItem(
				`vroom_offline_expenses:${BOB}`,
				JSON.stringify([parkedEntry({ id: 'b', clientId: 'bob-c' })])
			);
			ls.setItem(`vroom_offline_expenses:${OWNER}.corrupt`, '[{"clientId":"corrupt-c",');
			await updateOutbox(`odometer:${BOB}`, () => [{ clientId: 'reading-c', vehicleId: 'v1' }]);
			await updateOutbox(BOB, () => [{ ...parkedEntry({ id: 'legacy-id' }), clientId: undefined }]);

			await start();
			await sweepDone();

			expect(photoKeys(device)).toEqual([...kept].sort());
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'waits for a write that has stored its photos but not yet its queued row',
		async () => {
			const device = devices();
			const storage = await start();
			const { withPhotoWrites, savePendingPhotos, sweepUnqueuedPhotos } =
				await import('#lib/utils/sync/outbox-photos.ts');
			let release = () => {};
			const rowWritten = new Promise<void>(resolve => (release = resolve));
			const writing = withPhotoWrites(async () => {
				await savePendingPhotos('fresh', [edited]);
				await rowWritten;
				await storage.saveOfflineExpenses([parkedEntry({ clientId: 'fresh' })]);
			});
			await vi.waitFor(() => expect(device.photos.has('fresh')).toBe(true));

			const sweeping = sweepUnqueuedPhotos();
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(device.photos.has('fresh')).toBe(true);
			release();
			await Promise.all([writing, sweeping]);

			expect(device.photos.get('fresh')).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'removes nothing where the browser has no Web Locks',
		async () => {
			const device = devices();
			device.photos.set('orphan', [before]);
			Reflect.deleteProperty(navigator, 'locks');

			await start();
			await sweepDone();

			expect(photoKeys(device)).toEqual(['orphan']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});
