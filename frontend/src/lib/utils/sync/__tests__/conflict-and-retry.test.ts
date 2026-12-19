import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import type { SyncConflict } from '../sync-state.svelte';
import { ApiError, userFacingErrorMessage } from '../../error-handling';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { clearUser: vi.fn() } }));

type SyncModule = typeof import('../sync-manager');
type StorageModule = typeof import('#lib/utils/sync/expense-outbox.ts');
type OfflineStoreModule = typeof import('../../../stores/offline.svelte');

let sync: SyncModule;
let storage: StorageModule;
let offline: OfflineStoreModule;

const MODULE_LOAD_TIMEOUT_MS = 60_000;
const RETRY_DELAY_MS = 100;

type Call = { method: string; url: string; body: Record<string, unknown> | undefined };
type Reply = { status: number; data?: unknown; message?: string };
let replies: Array<(call: Call) => Reply | undefined> = [];
const calls: Call[] = [];

const mockFetch = vi.fn((url: string, init?: { method?: string; body?: string }) => {
	const call: Call = {
		method: init?.method ?? 'GET',
		url: String(url),
		body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
	};
	calls.push(call);
	const reply = replies.map(handler => handler(call)).find(Boolean) ?? { status: 200, data: [] };
	const payload =
		reply.status < 400
			? { success: true, data: reply.data }
			: { error: { message: reply.message ?? 'nope' } };
	return Promise.resolve(
		new Response(JSON.stringify(payload), {
			status: reply.status,
			headers: { 'content-type': 'application/json' }
		})
	);
});
global.fetch = mockFetch as unknown as typeof fetch;

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

function local(overrides: Partial<OfflineExpense> = {}): OfflineExpense {
	return {
		id: 'offline-1',
		clientId: 'cid-1',
		vehicleId: 'v1',
		tags: ['misc'],
		category: 'misc',
		amount: 42,
		date: '2026-01-05',
		timestamp: 1_767_600_000_000,
		synced: false,
		version: '3.0',
		...overrides
	};
}

function serverRow(overrides: Record<string, unknown> = {}) {
	return {
		id: 'server-1',
		vehicleId: 'v1',
		userId: 'u1',
		tags: ['misc'],
		category: 'misc',
		expenseAmount: 40,
		date: '2026-01-05T00:00:00.000Z',
		createdAt: '2026-01-05T10:00:00.000Z',
		updatedAt: '2026-01-06T09:00:00.000Z',
		...overrides
	};
}

function conflictFor(expense: OfflineExpense): SyncConflict {
	return {
		id: expense.id,
		localExpense: expense,
		serverExpense: { id: 'server-1', tags: ['misc'], amount: 40, date: '2026-01-05' }
	};
}

const stored = (id = 'offline-1') => storage.loadOfflineExpenses().find(entry => entry.id === id);
const writes = () => calls.filter(call => call.method !== 'GET');

beforeEach(async () => {
	vi.resetModules();
	sync = await import('../sync-manager');
	storage = await import('#lib/utils/sync/expense-outbox.ts');
	offline = await import('../../../stores/offline.svelte');
	ls.clear();
	calls.length = 0;
	replies = [];
	mockFetch.mockClear();
	offline.onlineStatus.current = true;
	offline.syncState.current = 'idle';
	sync.syncConflicts.current = [];
	sync.syncConfig.current = {
		maxRetries: 3,
		retryDelay: RETRY_DELAY_MS,
		conflictResolution: 'ask_user'
	};
}, MODULE_LOAD_TIMEOUT_MS);

afterEach(() => {
	vi.useRealTimers();
});

describe('resolving a sync conflict', () => {
	it('"keep mine" overwrites the server copy with the local values and marks the entry synced', async () => {
		const expense = local({ amount: 42, description: 'Oil change' });
		storage.saveOfflineExpenses([expense]);
		replies.push(call =>
			call.method === 'PUT' ? { status: 200, data: serverRow({ expenseAmount: 42 }) } : undefined
		);

		const resolved = await sync.syncManager.resolveConflict(conflictFor(expense), 'keep_local');

		expect(resolved).toBe(true);
		expect(writes()).toHaveLength(1);
		expect(writes()[0]?.method).toBe('PUT');
		expect(writes()[0]?.url).toMatch(/\/expenses\/server-1$/);
		expect(writes()[0]?.body).toMatchObject({ expenseAmount: 42, description: 'Oil change' });
		expect(stored()?.synced).toBe(true);
		expect(stored()?.needsAttention).toBeFalsy();
	});

	it('"keep mine" re-creates the expense when the server copy was deleted meanwhile', async () => {
		const expense = local();
		storage.saveOfflineExpenses([expense]);
		replies.push(call =>
			call.method === 'PUT' ? { status: 404, message: 'Expense not found' } : undefined
		);
		replies.push(call =>
			call.method === 'POST' ? { status: 201, data: serverRow({ id: 'server-2' }) } : undefined
		);

		const resolved = await sync.syncManager.resolveConflict(conflictFor(expense), 'keep_local');

		expect(resolved).toBe(true);
		expect(writes().map(call => call.method)).toEqual(['PUT', 'POST']);
		expect(writes()[1]?.body).toMatchObject({ expenseAmount: 42, clientId: 'cid-1' });
		expect(stored()?.synced).toBe(true);
	});

	it('"keep server version" writes nothing and marks the entry synced', async () => {
		const expense = local();
		storage.saveOfflineExpenses([expense]);

		const resolved = await sync.syncManager.resolveConflict(conflictFor(expense), 'keep_server');

		expect(resolved).toBe(true);
		expect(writes()).toEqual([]);
		expect(stored()?.synced).toBe(true);
	});

	it('a server refusal of "keep mine" parks the entry with the reason, so it leaves the conflict queue', async () => {
		const expense = local();
		storage.saveOfflineExpenses([expense]);
		replies.push(call =>
			call.method === 'PUT' ? { status: 400, message: 'Amount must be positive' } : undefined
		);

		const resolved = await sync.syncManager.resolveConflict(conflictFor(expense), 'keep_local');

		expect(resolved).toBe(true);
		expect(stored()?.synced).toBe(false);
		expect(stored()?.needsAttention).toBe(true);
		expect(stored()?.attentionReason).toBe('Amount must be positive');
	});

	it('a server fault leaves the conflict unresolved and the entry untouched', async () => {
		const expense = local();
		storage.saveOfflineExpenses([expense]);
		replies.push(call =>
			call.method === 'PUT' ? { status: 500, message: 'Server Error' } : undefined
		);

		const resolved = await sync.syncManager.resolveConflict(conflictFor(expense), 'keep_local');

		expect(resolved).toBe(false);
		expect(stored()?.synced).toBe(false);
		expect(stored()?.needsAttention).toBeFalsy();
	});
});

describe('retrying one entry after a transient failure', () => {
	async function failOnceThen(next: (call: Call) => Reply | undefined) {
		vi.useFakeTimers();
		storage.saveOfflineExpenses([local()]);
		offline.offlineExpenseQueue.current = storage.loadOfflineExpenses();
		replies = [
			call => (call.method === 'POST' ? { status: 500, message: 'Server Error' } : undefined)
		];
		await sync.syncManager.syncAll();
		expect(stored()?.synced).toBe(false);
		replies = [next];
		calls.length = 0;
	}

	it('delivers the entry when the server recovers, and the queue shows it synced', async () => {
		await failOnceThen(call =>
			call.method === 'POST'
				? { status: 201, data: serverRow({ createdAt: 'x', updatedAt: 'x' }) }
				: undefined
		);

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(writes().map(call => call.method)).toEqual(['POST']);
		expect(stored()?.synced).toBe(true);
		expect(stored()?.serverId).toBe('server-1');
		expect(offline.offlineExpenseQueue.current.find(e => e.id === 'offline-1')?.synced).toBe(true);
	});

	it('meeting a copy edited on the server queues one conflict for the user', async () => {
		await failOnceThen(call =>
			call.method === 'POST' ? { status: 201, data: serverRow({ expenseAmount: 40 }) } : undefined
		);

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(sync.syncConflicts.current).toHaveLength(1);
		expect(sync.syncConflicts.current[0]?.localExpense.id).toBe('offline-1');
		expect(sync.syncConflicts.current[0]?.serverExpense.amount).toBe(40);
		expect(offline.syncState.current).toBe('error');
		expect(stored()?.synced).toBe(false);
	});

	it('a refusal on retry parks the entry instead of retrying again', async () => {
		await failOnceThen(call =>
			call.method === 'POST' ? { status: 422, message: 'Vehicle was archived' } : undefined
		);

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
		expect(stored()?.needsAttention).toBe(true);
		expect(stored()?.attentionReason).toBe('Vehicle was archived');

		calls.length = 0;
		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 8);
		expect(writes()).toEqual([]);
	});

	it('an entry discarded before the retry fires is not sent again', async () => {
		await failOnceThen(() => ({ status: 201, data: serverRow() }));
		storage.saveOfflineExpenses([]);

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(writes()).toEqual([]);
	});

	it('an entry synced by a full sync before the retry fires is not sent again', async () => {
		await failOnceThen(() => ({ status: 201, data: serverRow() }));
		storage.markExpenseAsSynced('offline-1', 'server-9');

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(writes()).toEqual([]);
		expect(stored()?.serverId).toBe('server-9');
	});

	it('a conflict already waiting for the user is not queued twice', async () => {
		await failOnceThen(call =>
			call.method === 'POST' ? { status: 201, data: serverRow({ expenseAmount: 40 }) } : undefined
		);
		sync.syncConflicts.current = [conflictFor(local())];

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(writes().map(call => call.method)).toEqual(['POST']);
		expect(sync.syncConflicts.current).toHaveLength(1);
	});

	it('a new temporary failure on retry is recorded on the entry', async () => {
		const first = userFacingErrorMessage(new ApiError('Server Error', 500));
		const again = userFacingErrorMessage(new ApiError('Slow down', 429));
		expect(again).not.toBe(first);
		await failOnceThen(call =>
			call.method === 'POST' ? { status: 429, message: 'Slow down' } : undefined
		);
		expect(stored()?.lastError).toBe(first);

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(stored()?.lastError).toBe(again);
		expect(stored()?.needsAttention).toBeFalsy();
		expect(stored()?.synced).toBe(false);
	});

	it('the queue shows a delivered entry as synced even when saving to this device fails', async () => {
		await failOnceThen(call =>
			call.method === 'POST'
				? { status: 201, data: serverRow({ createdAt: 'x', updatedAt: 'x' }) }
				: undefined
		);
		const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
			throw new DOMException('Quota exceeded', 'QuotaExceededError');
		});

		try {
			await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
		} finally {
			setItem.mockRestore();
		}

		expect(writes().map(call => call.method)).toEqual(['POST']);
		expect(offline.offlineExpenseQueue.current.find(e => e.id === 'offline-1')?.synced).toBe(true);
	});

	it('going offline before the retry fires sends nothing', async () => {
		await failOnceThen(() => ({ status: 201, data: serverRow() }));
		offline.onlineStatus.current = false;

		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);

		expect(writes()).toEqual([]);
		expect(stored()?.synced).toBe(false);
	});
});

describe('Retry on a parked entry', () => {
	it('clears the refusal and sends the entry again', async () => {
		storage.saveOfflineExpenses([
			local({ needsAttention: true, attentionReason: 'Vehicle was archived' })
		]);
		replies.push(call =>
			call.method === 'POST'
				? { status: 201, data: serverRow({ createdAt: 'x', updatedAt: 'x' }) }
				: undefined
		);

		sync.syncManager.retryEntry('offline-1');

		expect(stored()?.needsAttention).toBe(false);
		expect(stored()?.attentionReason).toBeUndefined();
		await vi.waitFor(() =>
			expect(storage.loadOfflineExpenses().filter(entry => !entry.synced)).toEqual([])
		);
		expect(writes().map(call => call.method)).toEqual(['POST']);
		expect(writes()[0]?.body).toMatchObject({ clientId: 'cid-1', expenseAmount: 42 });
	});
});

describe('the retry budget', () => {
	it('stops scheduling retries once spent, and Retry on the entry gives it a fresh one', async () => {
		vi.useFakeTimers();
		sync.syncConfig.current = { ...sync.syncConfig.current, maxRetries: 1 };
		storage.saveOfflineExpenses([local()]);
		replies = [
			call => (call.method === 'POST' ? { status: 500, message: 'Server Error' } : undefined)
		];
		const posts = () => calls.filter(call => call.method === 'POST').length;

		await sync.syncManager.syncAll();
		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
		expect(posts()).toBe(2);

		await sync.syncManager.syncAll();
		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 8);
		expect(posts()).toBe(3);

		sync.syncManager.retryEntry('offline-1');
		await vi.waitFor(() => expect(posts()).toBe(4));
		await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
		expect(posts()).toBe(5);
	});
});

describe('the last sync time', () => {
	it('is the later of the last Sheets sync and the last backup', async () => {
		replies.push(call =>
			call.url.endsWith('/sync/status')
				? {
						status: 200,
						data: {
							lastSyncDate: '2026-01-02T08:00:00.000Z',
							lastBackupDate: '2026-01-03T08:00:00.000Z'
						}
					}
				: undefined
		);

		await sync.fetchLastSyncTime();
		expect(sync.lastSyncTime.current?.toISOString()).toBe('2026-01-03T08:00:00.000Z');
		expect(sync.lastSheetsSync.current?.toISOString()).toBe('2026-01-02T08:00:00.000Z');

		replies.unshift(call =>
			call.url.endsWith('/sync/status')
				? { status: 200, data: { lastSyncDate: '2026-01-04T08:00:00.000Z' } }
				: undefined
		);
		await sync.fetchLastSyncTime();
		expect(sync.lastSyncTime.current?.toISOString()).toBe('2026-01-04T08:00:00.000Z');
		expect(sync.lastBackupTime.current).toBeNull();
	});
});
