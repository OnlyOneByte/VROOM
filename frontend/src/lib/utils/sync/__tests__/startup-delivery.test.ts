import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

function apiOk(data: unknown): Response {
	return new Response(JSON.stringify({ success: true, data }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

function pending(id: string): OfflineExpense {
	return {
		id,
		clientId: `cid-${id}`,
		vehicleId: 'v1',
		tags: ['misc'],
		category: 'misc',
		amount: 12.34,
		date: '2024-06-01',
		timestamp: Date.now(),
		synced: false,
		version: '3.0'
	};
}

function deliveries(): number {
	return mockFetch.mock.calls.filter(([url, init]) => {
		const method = (init as { method?: string } | undefined)?.method ?? 'GET';
		return method === 'POST' && String(url).includes('/api/v1/expenses');
	}).length;
}

async function freshGraph() {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	const { onlineStatus, syncState } = await import('../../../stores/offline.svelte');
	const { syncConfig, syncManager } = await import('../sync-manager');
	await import('../expense-queue');
	syncState.current = 'idle';
	syncConfig.current = {
		maxRetries: 3,
		retryDelay: 100,
		conflictResolution: 'ask_user'
	};
	return { storage, onlineStatus, syncManager };
}

const MODULE_LOAD_TIMEOUT_MS = 60_000;

describe('setupAutoSync — delivery at app open', () => {
	let graph: Awaited<ReturnType<typeof freshGraph>>;

	beforeEach(async () => {
		vi.clearAllMocks();
		ls.clear();
		mockFetch.mockImplementation((_url: string, init?: { method?: string }) =>
			Promise.resolve(apiOk((init?.method ?? 'GET') === 'GET' ? [] : { id: 'server-1' }))
		);
		graph = await freshGraph();
		vi.useFakeTimers();
	}, MODULE_LOAD_TIMEOUT_MS);

	afterEach(() => {
		vi.useRealTimers();
	});

	it('delivers a queued expense on mount, with no online transition', async () => {
		const { storage, onlineStatus, syncManager } = graph;
		onlineStatus.current = true;
		expect(await storage.saveOfflineExpenses([pending('queued')])).toBe(true);

		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);

		expect(deliveries()).toBe(1);
		expect(storage.getPendingExpenses()).toHaveLength(0);
	});

	it('delivers a queue that loads after the app opened, when its account signs in', async () => {
		const { storage, onlineStatus, syncManager } = graph;
		onlineStatus.current = true;
		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);
		expect(deliveries()).toBe(0);

		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([pending('queued')]));
		storage.setOfflineQueueOwner('alice');
		await vi.advanceTimersByTimeAsync(2500);

		expect(deliveries()).toBe(1);
		storage.setOfflineQueueOwner(null);
	});

	it('signing out does not start a sync', async () => {
		const { storage, onlineStatus, syncManager } = graph;
		onlineStatus.current = true;
		storage.setOfflineQueueOwner('alice');
		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);
		localStorage.setItem('vroom_offline_expenses', JSON.stringify([pending('guest')]));

		storage.setOfflineQueueOwner(null);
		await vi.advanceTimersByTimeAsync(2500);

		expect(deliveries()).toBe(0);
	});

	it('remembers the delivered expense with its server id, found by client id', async () => {
		const { storage, onlineStatus, syncManager } = graph;
		const recent = await import('../recently-synced.svelte');
		onlineStatus.current = true;
		storage.saveOfflineExpenses([pending('queued')]);

		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);

		expect(recent.syncedExpenseByClientId('cid-queued')).toMatchObject({
			id: 'server-1',
			amount: 12.34
		});
	});

	it('stays quiet on mount when the outbox is empty', async () => {
		const { onlineStatus, syncManager } = graph;
		onlineStatus.current = true;

		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);

		expect(deliveries()).toBe(0);
	});

	it('stays quiet on mount while offline — the transition listener owns that case', async () => {
		const { storage, onlineStatus, syncManager } = graph;
		onlineStatus.current = false;
		storage.saveOfflineExpenses([pending('queued')]);

		syncManager.setupAutoSync();
		await vi.advanceTimersByTimeAsync(2500);

		expect(deliveries()).toBe(0);
		expect(storage.getPendingExpenses()).toHaveLength(1);
	});
});
