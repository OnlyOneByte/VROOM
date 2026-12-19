import { beforeEach, describe, expect, it, vi } from 'vitest';

const appStore = vi.hoisted(() => ({ addNotification: vi.fn(), dismissToast: vi.fn() }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

import { onlineStatus } from '../../../stores/offline.svelte';
import {
	loadOfflineExpenses,
	type OfflineExpense,
	saveOfflineExpenses
} from '#lib/utils/sync/expense-outbox.ts';
import type { SyncConflict } from '../sync-state.svelte';
import { syncManager } from '../sync-manager';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function apiError(status: number, message: string): Response {
	return new Response(JSON.stringify({ success: false, message }), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

const LOCAL: OfflineExpense = {
	id: 'offline-1',
	clientId: 'cid-1',
	vehicleId: 'v1',
	tags: [],
	category: 'misc',
	amount: 42,
	date: '2026-01-05T12:00:00.000Z',
	timestamp: 1_767_600_000_000,
	synced: false,
	version: '3.0'
};

const CONFLICT: SyncConflict = {
	id: LOCAL.id,
	localExpense: LOCAL,
	serverExpense: { id: 'server-1', tags: [], amount: 40, date: '2026-01-05' }
};

const errorNotices = () =>
	appStore.addNotification.mock.calls
		.map(([notice]) => notice as { type: string; message: string; description?: string })
		.filter(notice => notice.type === 'error');

beforeEach(() => {
	vi.clearAllMocks();
	ls.clear();
	onlineStatus.current = true;
	saveOfflineExpenses([LOCAL]);
});

describe('"Keep my version" refused by the server', () => {
	it('sets the entry aside with the reason and tells the user once', async () => {
		mockFetch.mockResolvedValue(apiError(400, 'Amount must be positive'));

		const resolved = await syncManager.resolveConflict(CONFLICT, 'keep_local');

		expect(resolved).toBe(true);
		const [entry] = loadOfflineExpenses();
		expect(entry?.needsAttention).toBe(true);
		expect(entry?.attentionReason).toBe('Amount must be positive');
		expect(errorNotices()).toHaveLength(1);
		expect(errorNotices()[0]?.message).toMatch(/wasn't saved$/);
		expect(errorNotices()[0]?.description).toBe('Amount must be positive');
	});

	it('a server fault is not announced here: the dialog keeps the conflict and says so itself', async () => {
		mockFetch.mockResolvedValue(apiError(500, 'Server Error'));

		const resolved = await syncManager.resolveConflict(CONFLICT, 'keep_local');

		expect(resolved).toBe(false);
		expect(loadOfflineExpenses()[0]?.needsAttention).toBeFalsy();
		expect(errorNotices()).toEqual([]);
	});

	it('a choice that goes through raises no error', async () => {
		const resolved = await syncManager.resolveConflict(CONFLICT, 'keep_server');

		expect(resolved).toBe(true);
		expect(loadOfflineExpenses()[0]?.synced).toBe(true);
		expect(errorNotices()).toEqual([]);
	});
});
