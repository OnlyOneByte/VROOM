import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const MODULE_LOAD_TIMEOUT_MS = 60_000;
const OWNER = 'alice';
const ORPHANED_PHOTOS_KEY = 'vroom_orphaned_photos';

const ls = window.localStorage as Storage & { __reset: () => void };

type PhotoOp = { read?: () => unknown; write?: () => void };

function photoStore() {
	const photos = new Map<string, unknown>();
	const health = { writes: true, refused: 0, afterPut: () => {} };
	const database = {
		createObjectStore: () => {},
		close: () => {},
		transaction: (_name: string, mode: 'readonly' | 'readwrite') => {
			const ops: PhotoOp[] = [];
			const request = { result: undefined as unknown };
			const transaction: {
				error: DOMException | null;
				oncomplete?: () => void;
				onerror?: () => void;
				onabort?: () => void;
				objectStore: () => unknown;
			} = {
				error: null,
				objectStore: () => ({
					get: (key: string) => (ops.push({ read: () => photos.get(key) }), request),
					getAll: () => (ops.push({ read: () => [...photos.values()] }), request),
					put: (value: unknown, key: string) => (
						ops.push({ write: () => (photos.set(key, value), health.afterPut()) }),
						request
					),
					delete: (key: string) => (ops.push({ write: () => photos.delete(key) }), request)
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
					if (op.read) request.result = op.read();
					op.write?.();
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

async function start() {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(OWNER);
	await storage.offlineQueueReady();
	return storage;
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
const before = new File(['old'], 'before.jpg', { type: 'image/jpeg' });
const edited = new File(['new'], 'edited.jpg', { type: 'image/jpeg' });

function seed(overrides: Partial<OfflineExpense> = {}) {
	const device = devices();
	device.photos.set('c1', [before]);
	ls.setItem(`vroom_offline_expenses:${OWNER}`, JSON.stringify([parkedEntry(overrides)]));
	return device;
}

function photoStoreBreaksAfterTheEditsPhotos(
	device: ReturnType<typeof devices>,
	{ refuseQueueWrite }: { refuseQueueWrite: boolean }
) {
	device.health.afterPut = () => {
		device.health.writes = false;
		if (refuseQueueWrite) device.outbox.up = false;
	};
}

function recover(device: ReturnType<typeof devices>) {
	device.health.writes = true;
	device.health.afterPut = () => {};
	device.outbox.up = true;
}

async function photosSettleTo(device: ReturnType<typeof devices>, keys: string[]) {
	await vi.waitFor(() => expect([...device.photos.keys()].sort()).toEqual([...keys].sort()));
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('BroadcastChannel', undefined);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('a parked-entry edit when the photo store fails', () => {
	it(
		'a refused same-day edit leaves the original photos and, after the next start, no copies',
		async () => {
			const device = seed();
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');

			expect(device.photos.get('c1')).toEqual([before]);
			recover(device);
			const next = await start();
			await photosSettleTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			expect(next.findParkedExpense('parked')).toMatchObject({ clientId: 'c1', amount: 12 });
			expect(ls.getItem(ORPHANED_PHOTOS_KEY)).toBeNull();
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a refused edit that moves the entry leaves the originals, and the next start drops the copies',
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');

			expect(device.photos.get('c1')).toEqual([before]);
			expect(device.photos.size).toBe(2);
			recover(device);
			await start();
			await photosSettleTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a saved edit whose old photos could not be deleted has them deleted at the next start',
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: false });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			recover(device);
			const next = await start();
			const [row] = next.loadOfflineExpenses();
			const photoKey = row?.photoKey;
			expect(photoKey).toBeDefined();
			await photosSettleTo(device, [photoKey!]);
			expect(device.photos.get(photoKey!)).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a start while the photo store still fails keeps the cleanup for a later start',
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });
			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');
			device.outbox.up = true;

			const refusedBefore = device.health.refused;
			await start();
			await vi.waitFor(() => expect(device.health.refused).toBeGreaterThan(refusedBefore));
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(device.photos.size).toBe(2);
			expect(JSON.parse(ls.getItem(ORPHANED_PHOTOS_KEY) ?? '[]')).toHaveLength(1);

			recover(device);
			await start();
			await photosSettleTo(device, ['c1']);
			await vi.waitFor(() => expect(ls.getItem(ORPHANED_PHOTOS_KEY)).toBeNull());
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'the cleanup at start never deletes photos a queued entry still uses',
		async () => {
			const device = seed();
			ls.setItem(ORPHANED_PHOTOS_KEY, JSON.stringify(['c1']));

			await start();

			await vi.waitFor(() => expect(ls.getItem(ORPHANED_PHOTOS_KEY)).toBeNull());
			expect(device.photos.get('c1')).toEqual([before]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});
