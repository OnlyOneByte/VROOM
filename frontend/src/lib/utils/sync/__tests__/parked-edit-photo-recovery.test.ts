import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const MODULE_LOAD_TIMEOUT_MS = 60_000;
const OWNER = 'alice';
const BOB = 'bob';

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

async function start(owner = OWNER) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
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

function seed(overrides: Partial<OfflineExpense> = {}, owner = OWNER) {
	const device = devices();
	device.photos.set('c1', [before]);
	ls.setItem(`vroom_offline_expenses:${owner}`, JSON.stringify([parkedEntry(overrides)]));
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

function photoKeys(device: ReturnType<typeof devices>) {
	return [...device.photos.keys()].filter(key => !key.startsWith('edit:')).sort();
}

function pendingEdits(device: ReturnType<typeof devices>) {
	return [...device.photos.keys()].filter(key => key.startsWith('edit:'));
}

async function settlesTo(device: ReturnType<typeof devices>, keys: string[]) {
	await vi.waitFor(() => {
		expect(photoKeys(device)).toEqual([...keys].sort());
		expect(pendingEdits(device)).toEqual([]);
	});
}

async function storedRows(owner = OWNER) {
	const { allOutboxRows } = await import('#lib/utils/offline-outbox-db.ts');
	const local = JSON.parse(ls.getItem(`vroom_offline_expenses:${owner}`) ?? '[]');
	return [...local, ...(await allOutboxRows())] as OfflineExpense[];
}

async function refusedMoveWithBrokenStore(owner = OWNER) {
	const device = seed({ vehicleId: 'v2' }, owner);
	const storage = await start(owner);
	photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });
	expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');
	expect(photoKeys(device)).toHaveLength(2);
	expect(pendingEdits(device)).toHaveLength(1);
	return device;
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('BroadcastChannel', undefined);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('a refused parked-entry edit when the photo store fails', () => {
	it(
		'a same-day edit has its original photos back after the next start',
		async () => {
			const device = seed();
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');

			expect(device.photos.get('c1')).toEqual([edited]);
			expect(pendingEdits(device)).toHaveLength(1);
			recover(device);
			const next = await start();
			await settlesTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			expect(next.findParkedExpense('parked')).toMatchObject({ clientId: 'c1', amount: 12 });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'an edit that moves the entry leaves the originals, and the next start drops the copy',
		async () => {
			const device = await refusedMoveWithBrokenStore();
			expect(device.photos.get('c1')).toEqual([before]);

			recover(device);
			const next = await start();
			await settlesTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			expect(next.findParkedExpense('parked')).toMatchObject({ clientId: 'c1', vehicleId: 'v2' });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a start while the photo store still fails keeps the cleanup for a later start',
		async () => {
			const device = await refusedMoveWithBrokenStore();
			device.outbox.up = true;

			const refusedBefore = device.health.refused;
			await start();
			await vi.waitFor(() => expect(device.health.refused).toBeGreaterThan(refusedBefore));
			expect(photoKeys(device)).toHaveLength(2);
			expect(pendingEdits(device)).toHaveLength(1);

			recover(device);
			await start();
			await settlesTo(device, ['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a start with no photo store at all keeps the cleanup for a start that has one',
		async () => {
			const device = await refusedMoveWithBrokenStore();
			recover(device);
			const indexedDB = globalThis.indexedDB;
			vi.stubGlobal('indexedDB', undefined);
			await start();
			expect(pendingEdits(device)).toHaveLength(1);

			vi.stubGlobal('indexedDB', indexedDB);
			await start();
			await settlesTo(device, ['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		"another account's start never touches the cleanup, and the account's own next start does it",
		async () => {
			const device = await refusedMoveWithBrokenStore();
			recover(device);

			await start(BOB);
			await new Promise(resolve => setTimeout(resolve, 0));
			expect(photoKeys(device)).toHaveLength(2);
			expect(pendingEdits(device)).toHaveLength(1);

			await start(OWNER);
			await settlesTo(device, ['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		"signing out does the departing account's cleanup once the photo store works again",
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });
			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');
			recover(device);

			storage.setOfflineQueueOwner(null);

			await settlesTo(device, ['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		"removing the account's queued data from the device also removes the edit's copies",
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: true });
			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('failed');
			recover(device);

			const { outbox } = await import('#lib/utils/sync/expense-queue.ts');
			await outbox.clear(OWNER);

			await settlesTo(device, []);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('a saved parked-entry edit when the photo store fails', () => {
	it(
		'an edit that moves the entry has its old photos deleted at the next start',
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: false });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			recover(device);
			const next = await start();
			const [row] = next.loadOfflineExpenses();
			expect(row?.clientId).not.toBe('c1');
			await settlesTo(device, [row!.clientId!]);
			expect(device.photos.get(row!.clientId!)).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'a same-day edit keeps the edited photos under the same client id after the next start',
		async () => {
			const device = seed();
			const storage = await start();
			photoStoreBreaksAfterTheEditsPhotos(device, { refuseQueueWrite: false });

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			recover(device);
			const next = await start();
			await settlesTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([edited]);
			expect(next.loadOfflineExpenses()[0]).toMatchObject({ clientId: 'c1', amount: 5 });
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('a tab closed in the middle of a parked-entry edit', () => {
	async function editInterrupted(device: ReturnType<typeof devices>) {
		const { beginPhotoEdit } = await import('#lib/utils/sync/outbox-photos.ts');
		const pending = {
			editId: 'e1',
			owner: OWNER,
			entryId: 'parked',
			clientId: 'c1',
			before: [before]
		};
		expect(await beginPhotoEdit(pending, [edited])).toBe(true);
		expect(device.photos.get('c1')).toEqual([edited]);
	}

	it(
		'before the queue write: the next start puts the original photos back',
		async () => {
			const device = seed();
			await editInterrupted(device);

			const next = await start();

			await settlesTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([before]);
			expect(next.findParkedExpense('parked')).toMatchObject({ amount: 12 });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'after the queue write: the next start keeps the edited photos',
		async () => {
			const device = seed({ amount: 5, needsAttention: false, photoEditId: 'e1' });
			await editInterrupted(device);

			await start();

			await settlesTo(device, ['c1']);
			expect(device.photos.get('c1')).toEqual([edited]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('photo cleanup after a parked-entry edit', () => {
	it(
		'never deletes old photos that another stored copy of the entry still uses',
		async () => {
			const device = devices();
			device.photos.set('c1', [before]);
			const { updateOutbox } = await import('#lib/utils/offline-outbox-db.ts');
			const migrated = parkedEntry({ vehicleId: 'v2' });
			await updateOutbox(OWNER, () => [migrated]);
			ls.setItem(`vroom_offline_expenses:${OWNER}`, JSON.stringify([migrated]));
			device.outbox.up = false;
			const storage = await start();

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			expect(device.photos.get('c1')).toEqual([before]);
			device.outbox.up = true;
			const next = await start();
			await settlesTo(device, ['c1']);
			expect(next.findParkedExpense('parked')).toMatchObject({ clientId: 'c1' });
			expect(device.photos.get('c1')).toEqual([before]);
			expect((await storedRows()).map(row => row.clientId)).toEqual(['c1']);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'deletes old photos at once when every stored queue can be read',
		async () => {
			const device = seed({ vehicleId: 'v2' });
			const storage = await start();

			expect(await storage.replaceParkedExpense('parked', edit, [edited])).toBe('saved');

			const [row] = storage.loadOfflineExpenses();
			expect(photoKeys(device)).toEqual([row!.clientId!]);
			expect(pendingEdits(device)).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});
