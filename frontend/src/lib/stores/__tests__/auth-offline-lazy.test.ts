import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import type { User } from '#lib/types/index.ts';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

const alice: User = {
	id: 'alice',
	email: 'alice@example.com',
	displayName: 'Alice',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};
const bob: User = { ...alice, id: 'bob', email: 'bob@example.com', displayName: 'Bob' };

function queued(id: string): OfflineExpense {
	return {
		id,
		clientId: `cid-${id}`,
		vehicleId: 'v1',
		tags: [],
		category: 'misc',
		amount: 5,
		date: '2024-06-01',
		timestamp: 0,
		synced: false,
		version: '3.0'
	};
}

function okResponse(): Response {
	return new Response(JSON.stringify({ success: true, data: null }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

async function freshApp() {
	vi.resetModules();
	const { authStore } = await import('../auth.svelte');
	const { offlineExpenseQueue } = await import('../offline.svelte');
	return { authStore, offlineExpenseQueue };
}

const loadedIds = (queue: { current: OfflineExpense[] }) => queue.current.map(e => e.id).sort();

describe('the offline storage code loads on demand', () => {
	beforeEach(() => {
		ls.clear();
		sessionStorage.clear();
		mockFetch.mockReset();
		vi.doUnmock('#lib/utils/sync/expense-outbox.ts');
	});

	it("the first sign-in loads it and shows that user's queue", async () => {
		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([queued('alice-1')]));
		const { authStore, offlineExpenseQueue } = await freshApp();

		authStore.setUser(alice);

		await vi.waitFor(() => expect(loadedIds(offlineExpenseQueue)).toEqual(['alice-1']));
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		expect(storage.currentOfflineQueueOwner()).toBe('alice');
	});

	it("switching accounts before it loads shows only the newest account's queue", async () => {
		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([queued('alice-1')]));
		localStorage.setItem('vroom_offline_expenses:bob', JSON.stringify([queued('bob-1')]));
		const { authStore, offlineExpenseQueue } = await freshApp();

		authStore.setUser(alice);
		authStore.setUser(bob);
		await vi.dynamicImportSettled();

		await vi.waitFor(() => expect(loadedIds(offlineExpenseQueue)).toEqual(['bob-1']));
	});

	it('signing out before it loads leaves no queue on screen', async () => {
		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([queued('alice-1')]));
		const { authStore, offlineExpenseQueue } = await freshApp();

		authStore.setUser(alice);
		authStore.clearUser();
		await vi.dynamicImportSettled();

		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		expect(storage.currentOfflineQueueOwner()).toBeNull();
		expect(offlineExpenseQueue.current).toEqual([]);
	});

	it('signing out wipes cached cars and drafts even when the offline code cannot load', async () => {
		vi.doMock('#lib/utils/sync/expense-outbox.ts', () => {
			throw new Error('chunk unavailable');
		});
		localStorage.setItem('vroom_offline_vehicles:alice', '[]');
		localStorage.setItem('vroom_offline_vehicle_history:v1:alice', '[]');
		localStorage.setItem('vroom_offline_vehicles:bob', '[]');
		sessionStorage.setItem('vroom:back-drafts', '{}');
		const { authStore } = await freshApp();
		authStore.setUser(alice);
		mockFetch.mockResolvedValueOnce(okResponse());

		await authStore.logout();

		expect(authStore.user).toBeNull();
		expect(localStorage.getItem('vroom_offline_vehicles:alice')).toBeNull();
		expect(localStorage.getItem('vroom_offline_vehicle_history:v1:alice')).toBeNull();
		expect(localStorage.getItem('vroom_offline_vehicles:bob')).toBe('[]');
		expect(sessionStorage.getItem('vroom:back-drafts')).toBeNull();
	});
});
