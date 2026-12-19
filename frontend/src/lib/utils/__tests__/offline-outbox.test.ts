import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

type LocalStorageMock = Storage & { __reset: () => void };

const ls = window.localStorage as LocalStorageMock;
const UNSCOPED = 'vroom_offline_expenses';
const scoped = (owner: string) => `${UNSCOPED}:${owner}`;

const row = (id: string, overrides: Partial<OfflineExpense> = {}): OfflineExpense => ({
	id,
	clientId: `cid-${id}`,
	vehicleId: 'vehicle-1',
	tags: [],
	category: 'misc',
	amount: 12,
	date: '2024-01-01',
	timestamp: 0,
	synced: false,
	version: '3.0',
	...overrides
});

const input = {
	vehicleId: 'vehicle-1',
	tags: [],
	category: 'misc',
	amount: 5,
	date: '2024-02-01'
};

async function openApp() {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	const { offlineExpenseQueue } = await import('#lib/stores/offline.svelte.ts');
	return { storage, queue: offlineExpenseQueue };
}

async function signIn(owner: string) {
	const app = await openApp();
	app.storage.setOfflineQueueOwner(owner);
	await app.storage.offlineQueueReady();
	return app;
}

function storedOutbox(owner: string): Promise<OfflineExpense[] | undefined> {
	return new Promise((resolve, reject) => {
		const open = indexedDB.open('vroom_offline', 1);
		open.onsuccess = () => {
			const db = open.result;
			const get = db.transaction('outbox', 'readonly').objectStore('outbox').get(owner);
			get.onsuccess = () => {
				db.close();
				resolve(get.result as OfflineExpense[] | undefined);
			};
			get.onerror = () => reject(get.error);
		};
		open.onerror = () => reject(open.error);
	});
}

const ids = (rows: OfflineExpense[] | undefined) => (rows ?? []).map(entry => entry.id);

await import('#lib/utils/sync/expense-outbox.ts');

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('the offline outbox in IndexedDB', () => {
	it("moves the owner's localStorage queue into the outbox once and clears the unscoped one", async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('a1'), row('shared')]));
		ls.setItem(UNSCOPED, JSON.stringify([row('shared', { amount: 99 }), row('guest')]));

		const { storage, queue } = await signIn('alice');

		expect(ids(queue.current)).toEqual(['a1', 'shared']);
		expect(queue.current.find(entry => entry.id === 'shared')?.amount).toBe(12);
		expect(ids(await storedOutbox('alice'))).toEqual(['a1', 'shared']);
		expect(ls.getItem(scoped('alice'))).toBeNull();
		expect(ls.getItem(UNSCOPED)).toBeNull();
		expect(ids(storage.getPendingExpenses())).toEqual(['a1', 'shared']);
	});

	it('clearing the old queue keeps the photos another queue still needs', async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('shared')]));
		await signIn('alice');
		const photos = await import('#lib/utils/sync/outbox-photos.ts');
		const photo = new File([new Uint8Array(4)], 'a.jpg', { type: 'image/jpeg' });
		await photos.savePendingPhotos('cid-shared', [photo]);
		await photos.savePendingPhotos('cid-guest', [photo]);
		ls.setItem(UNSCOPED, JSON.stringify([row('shared'), row('guest')]));

		await signIn('bob');
		const queuedPhotos = await import('#lib/utils/sync/outbox-photos.ts');

		await vi.waitFor(async () =>
			expect(await queuedPhotos.loadPendingPhotos('cid-guest')).toEqual([])
		);
		expect(await queuedPhotos.loadPendingPhotos('cid-shared')).toHaveLength(1);
		expect(ls.getItem(UNSCOPED)).toBeNull();
	});

	it('a tab closed after the copy but before localStorage was cleared loses and repeats nothing', async () => {
		const legacy = JSON.stringify([row('a1'), row('a2')]);
		ls.setItem(scoped('alice'), legacy);
		await signIn('alice');
		ls.setItem(scoped('alice'), legacy);

		const { queue } = await signIn('alice');

		expect(ids(queue.current)).toEqual(['a1', 'a2']);
		expect(ids(await storedOutbox('alice'))).toEqual(['a1', 'a2']);
		expect(ls.getItem(scoped('alice'))).toBeNull();
	});

	it('a tab closed before the copy committed keeps the queue in localStorage for the next start', async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('a1')]));
		vi.stubGlobal('indexedDB', {
			open: () => {
				const request: { error?: DOMException; onerror?: () => void } = {};
				queueMicrotask(() => {
					request.error = new DOMException('closed', 'AbortError');
					request.onerror?.();
				});
				return request;
			}
		});
		const first = await signIn('alice');
		expect(ids(first.queue.current)).toEqual(['a1']);
		expect(ls.getItem(scoped('alice'))).not.toBeNull();

		vi.stubGlobal('indexedDB', new IDBFactory());
		const { queue } = await signIn('alice');

		expect(ids(queue.current)).toEqual(['a1']);
		expect(ids(await storedOutbox('alice'))).toEqual(['a1']);
		expect(ls.getItem(scoped('alice'))).toBeNull();
	});

	it('keeps a corrupt localStorage queue aside instead of dropping it', async () => {
		ls.setItem(scoped('alice'), '{broken');

		const { queue } = await signIn('alice');

		expect(queue.current).toEqual([]);
		expect(ls.getItem(scoped('alice'))).toBe('{broken');
		expect(ls.getItem(`${scoped('alice')}.corrupt`)).toBe('{broken');
	});

	it('changes are written to IndexedDB and are still there after a reload', async () => {
		const { storage } = await signIn('alice');
		expect(await storage.addOfflineExpense(input)).toBe(true);
		const [queued] = storage.loadOfflineExpenses();
		await storage.noteSyncError(queued!.id, 'offline');

		const reopened = await signIn('alice');

		expect(reopened.queue.current).toHaveLength(1);
		expect(reopened.queue.current[0]).toMatchObject({ amount: 5, lastError: 'offline' });
		expect(ls.getItem(scoped('alice'))).toBeNull();
	});

	it('stores form values that arrive as reactive proxies, which IndexedDB cannot clone', async () => {
		const { storage } = await signIn('alice');
		const tags = new Proxy(['fuel'], {});

		expect(await storage.addOfflineExpense({ ...input, tags })).toBe(true);

		expect((await storedOutbox('alice'))?.[0]?.tags).toEqual(['fuel']);
	});

	it('changes made at the same time are all kept', async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('a1'), row('a2'), row('a3')]));
		const { storage } = await signIn('alice');

		await Promise.all([
			storage.markExpenseAsSynced('a1', 'server-1'),
			storage.noteSyncError('a2', 'timed out'),
			storage.markExpenseNeedsAttention('a3', 'rejected'),
			storage.addOfflineExpense(input)
		]);

		const stored = await storedOutbox('alice');
		expect(stored).toHaveLength(4);
		expect(stored?.[0]).toMatchObject({ synced: true, serverId: 'server-1' });
		expect(stored?.[1]).toMatchObject({ lastError: 'timed out' });
		expect(stored?.[2]).toMatchObject({ needsAttention: true, attentionReason: 'rejected' });
	});

	it('a removed entry stays removed after a reload', async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('a1'), row('a2')]));
		const { storage } = await signIn('alice');

		await storage.removeOfflineExpense('a1');
		await storage.clearSyncedExpenses();

		const { queue } = await signIn('alice');
		expect(ids(queue.current)).toEqual(['a2']);
	});

	it('a second account on the same browser never sees or sends the first account entries', async () => {
		const alice = await signIn('alice');
		expect(await alice.storage.addOfflineExpense({ ...input, description: 'alice' })).toBe(true);
		alice.storage.setOfflineQueueOwner(null);
		expect(alice.queue.current).toEqual([]);

		alice.storage.setOfflineQueueOwner('bob');
		await alice.storage.offlineQueueReady();
		expect(alice.queue.current).toEqual([]);
		expect(alice.storage.getPendingExpenses()).toEqual([]);
		expect(alice.storage.findParkedExpense(ids(await storedOutbox('alice'))[0]!)).toBeUndefined();
		expect(await alice.storage.addOfflineExpense({ ...input, description: 'bob' })).toBe(true);

		const bob = await signIn('bob');
		expect(bob.queue.current.map(entry => entry.description)).toEqual(['bob']);
		const aliceAgain = await signIn('alice');
		expect(aliceAgain.queue.current.map(entry => entry.description)).toEqual(['alice']);
	});

	it('an entry queued for the previous account while switching lands in that account only', async () => {
		const { storage, queue } = await signIn('alice');
		const save = storage.addOfflineExpense(input, [], 'cid-late', 'alice');
		storage.setOfflineQueueOwner('bob');
		expect(await save).toBe(true);
		await storage.offlineQueueReady();

		expect(queue.current).toEqual([]);
		expect((await storedOutbox('alice'))?.map(entry => entry.clientId)).toEqual(['cid-late']);
		expect(await storedOutbox('bob')).toBeUndefined();
	});

	it('a localStorage queue written while the copy is in flight is kept for the next start', async () => {
		ls.setItem(scoped('alice'), JSON.stringify([row('a1')]));
		const { storage, queue } = await openApp();

		storage.setOfflineQueueOwner('alice');
		ls.setItem(scoped('alice'), JSON.stringify([row('a1'), row('late')]));
		await storage.offlineQueueReady();

		expect(ids(queue.current)).toEqual(['a1']);
		expect(ls.getItem(scoped('alice'))).not.toBeNull();
		const next = await signIn('alice');
		expect(ids(next.queue.current)).toEqual(['a1', 'late']);
	});

	it('another tab sees what this tab changed before it syncs', async () => {
		const first = await signIn('alice');
		expect(await first.storage.addOfflineExpense(input)).toBe(true);
		const second = await signIn('alice');
		const [queued] = second.storage.getPendingExpenses();

		await first.storage.removeOfflineExpense(queued!.id);
		expect(await first.storage.addOfflineExpense({ ...input, amount: 7 })).toBe(true);
		await second.storage.refreshOfflineQueue();

		expect(second.storage.getPendingExpenses().map(entry => entry.amount)).toEqual([7]);
	});

	it('another tab open on the same account updates its list when this tab changes the outbox', async () => {
		const first = await signIn('alice');
		const second = await signIn('alice');

		expect(await first.storage.addOfflineExpense(input)).toBe(true);

		await vi.waitFor(() => expect(second.queue.current).toHaveLength(1));
	});

	it('falls back to localStorage when IndexedDB cannot be opened', async () => {
		vi.stubGlobal('indexedDB', {
			open: () => {
				const request: { error?: DOMException; onerror?: () => void } = {};
				queueMicrotask(() => {
					request.error = new DOMException('blocked', 'SecurityError');
					request.onerror?.();
				});
				return request;
			}
		});
		const { storage } = await signIn('alice');

		expect(await storage.addOfflineExpense(input)).toBe(true);

		expect(JSON.parse(ls.getItem(scoped('alice'))!)).toHaveLength(1);
		expect(storage.getPendingExpenses()).toHaveLength(1);
		expect(await storage.addOfflineExpense(input, [], 'cid-carol', 'carol')).toBe(true);
		expect(JSON.parse(ls.getItem(scoped('carol'))!)).toHaveLength(1);
	});
});
