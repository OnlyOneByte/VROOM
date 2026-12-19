import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const MODULE_LOAD_TIMEOUT_MS = 60_000;

const ls = window.localStorage as Storage & { __reset: () => void };

const input = {
	vehicleId: 'v1',
	tags: ['misc'],
	category: 'misc',
	amount: 12.34,
	date: '2024-06-01'
};

function apiOk(data: unknown): Response {
	return new Response(JSON.stringify({ success: true, data }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

function deliveries(): number {
	return mockFetch.mock.calls.filter(([url, init]) => {
		const method = (init as { method?: string } | undefined)?.method ?? 'GET';
		return method === 'POST' && String(url).includes('/api/v1/expenses');
	}).length;
}

async function openTab() {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	const { onlineStatus } = await import('../../../stores/offline.svelte');
	const { syncManager } = await import('../sync-manager');
	onlineStatus.current = true;
	storage.setOfflineQueueOwner('alice');
	await storage.offlineQueueReady();
	return { storage, syncManager };
}

beforeEach(() => {
	ls.__reset();
	mockFetch.mockReset();
	mockFetch.mockImplementation((_url: string, init?: { method?: string }) =>
		Promise.resolve(apiOk((init?.method ?? 'GET') === 'GET' ? [] : { id: 'server-1' }))
	);
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal('BroadcastChannel', undefined);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('syncing with the outbox open in two tabs', () => {
	it(
		'never sends an entry another tab discarded',
		async () => {
			const first = await openTab();
			expect(await first.storage.addOfflineExpense(input)).toBe(true);
			const second = await openTab();
			const [queued] = second.storage.getPendingExpenses();

			await first.storage.removeOfflineExpense(queued!.id);
			await second.syncManager.syncAll();

			expect(deliveries()).toBe(0);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'sends an entry another tab added',
		async () => {
			const first = await openTab();
			const second = await openTab();
			expect(await first.storage.addOfflineExpense(input)).toBe(true);

			await second.syncManager.syncAll();

			expect(deliveries()).toBe(1);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});
