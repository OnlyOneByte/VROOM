import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const updateReminder = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { create: vi.fn(), update: updateReminder, delete: vi.fn(), list: vi.fn() }
}));
vi.mock('#lib/utils/read-cache.ts', () => ({ clearReadCache: vi.fn(async () => {}) }));

const queuedEdit = {
	kind: 'update',
	clientId: 'm1',
	reminderId: 'rem-1',
	name: 'Oil',
	expectedUpdatedAt: 'v1',
	payload: { name: 'Oil and filter' }
};

const flush = async () => {
	for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 5));
};

async function signedInWithQueuedEdit() {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	const { onlineStatus, syncState } = await import('../../../stores/offline.svelte');
	onlineStatus.current = false;
	storage.setOfflineQueueOwner('user-a');
	await storage.offlineQueueReady();
	const { updateOutbox } = await import('#lib/utils/offline-outbox-db.ts');
	await updateOutbox('reminders:user-a', () => [queuedEdit]);
	const { syncManager } = await import('../sync-manager');
	syncManager.setupAutoSync();
	await flush();
	return { storage, onlineStatus, syncState, syncManager };
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response(JSON.stringify({ success: true, data: null })))
	);
	updateReminder.mockResolvedValue({
		reminder: { id: 'rem-1', name: 'Oil and filter', updatedAt: 'v2' },
		vehicleIds: []
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

async function autoSyncRunsWithin(
	graph: Awaited<ReturnType<typeof signedInWithQueuedEdit>>,
	ms: number
): Promise<boolean> {
	const syncAll = vi.spyOn(graph.syncManager, 'syncAll');
	graph.onlineStatus.current = true;
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	graph.syncManager.requestAutoSync();
	await vi.advanceTimersByTimeAsync(ms);
	vi.useRealTimers();
	return syncAll.mock.calls.length > 0;
}

describe('auto-sync after signing out with unsynced items kept', () => {
	it('still syncs the kept items once the same account signs in again', async () => {
		const graph = await signedInWithQueuedEdit();
		graph.storage.setOfflineQueueOwner(null);
		await flush();
		graph.storage.setOfflineQueueOwner('user-a');
		await graph.storage.offlineQueueReady();
		await flush();

		expect(await autoSyncRunsWithin(graph, 60_000)).toBe(true);
		await vi.waitFor(() => expect(updateReminder).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(graph.syncState.current).not.toBe('syncing'));
	});

	it('runs no syncs while signed out', async () => {
		const graph = await signedInWithQueuedEdit();
		graph.storage.setOfflineQueueOwner(null);
		await flush();

		expect(await autoSyncRunsWithin(graph, 20 * 60_000)).toBe(false);
		expect(updateReminder).not.toHaveBeenCalled();
	});
});
