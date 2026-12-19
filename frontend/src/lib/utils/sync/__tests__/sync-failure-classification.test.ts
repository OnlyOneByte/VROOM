import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../error-handling';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import { classifySyncFailure } from '../classify-failure';

const navigation = vi.hoisted(() => ({ onGoto: () => {} }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(() => {
		navigation.onGoto();
		return Promise.resolve();
	})
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { clearUser: vi.fn() } }));

type SyncModule = typeof import('../sync-manager');
type StorageModule = typeof import('#lib/utils/sync/expense-outbox.ts');
type OfflineStoreModule = typeof import('../../../stores/offline.svelte');

let syncManager: SyncModule['syncManager'];
let syncConfig: SyncModule['syncConfig'];
let loadOfflineExpenses: StorageModule['loadOfflineExpenses'];
let saveOfflineExpenses: StorageModule['saveOfflineExpenses'];
let onlineStatus: OfflineStoreModule['onlineStatus'];
let syncState: OfflineStoreModule['syncState'];

const MODULE_LOAD_TIMEOUT_MS = 60_000;

beforeEach(async () => {
	vi.resetModules();
	({ syncManager, syncConfig } = await import('../sync-manager'));
	({ loadOfflineExpenses, saveOfflineExpenses } =
		await import('#lib/utils/sync/expense-outbox.ts'));
	({ onlineStatus, syncState } = await import('../../../stores/offline.svelte'));
}, MODULE_LOAD_TIMEOUT_MS);

const mockFetch = vi.fn();
global.fetch = mockFetch;

function apiOk(data: unknown = { id: 'server-1' }): Response {
	return new Response(JSON.stringify({ success: true, data }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

function apiError(status: number, message: string): Response {
	const code = status === 401 ? 'AuthenticationError' : undefined;
	return new Response(JSON.stringify({ error: { code, message } }), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

function postFailsWith(status: number, message = 'nope'): void {
	mockFetch.mockImplementation((_url: string, init?: { method?: string }) => {
		const method = init?.method ?? 'GET';
		if (method === 'GET') return Promise.resolve(apiOk([]));
		return Promise.resolve(apiError(status, message));
	});
}

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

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

const RETRY_DELAYS = new Set([100, 200, 400, 800]);

function retryWasScheduled(spy: { mock: { calls: unknown[][] } }): boolean {
	return spy.mock.calls.some(call => {
		const delay = call[1];
		return typeof delay === 'number' && RETRY_DELAYS.has(delay);
	});
}

describe('classifySyncFailure', () => {
	it('maps a server verdict to terminal and a recoverable failure to transient', () => {
		expect(classifySyncFailure(new ApiError('bad request', 400))).toBe('terminal');
		expect(classifySyncFailure(new ApiError('vehicle not found', 404))).toBe('terminal');
		expect(classifySyncFailure(new ApiError('forbidden', 403))).toBe('terminal');
		expect(classifySyncFailure(new ApiError('conflict', 409))).toBe('terminal');
		expect(classifySyncFailure(new ApiError('unprocessable', 422))).toBe('terminal');

		expect(
			classifySyncFailure(new ApiError('session expired', 401, undefined, 'AuthenticationError'))
		).toBe('auth');
		expect(
			classifySyncFailure(new ApiError('provider token rejected', 401, undefined, 'AUTH_INVALID'))
		).toBe('terminal');
		expect(classifySyncFailure(new ApiError('saved for another account', 412))).toBe('auth');

		expect(classifySyncFailure(new ApiError('timeout', 408))).toBe('transient');
		expect(classifySyncFailure(new ApiError('slow down', 429))).toBe('transient');
		expect(classifySyncFailure(new ApiError('boom', 500))).toBe('transient');
		expect(classifySyncFailure(new ApiError('gateway', 502))).toBe('transient');
		expect(classifySyncFailure(new TypeError('Failed to fetch'))).toBe('transient');
		expect(classifySyncFailure('not even an error')).toBe('transient');
	});
});

describe('SyncManager.syncAll — HTTP failure classification', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ls.clear();
		syncState.current = 'idle';
		onlineStatus.current = true;
		syncConfig.current = {
			maxRetries: 3,
			retryDelay: 100,
			conflictResolution: 'ask_user'
		};
	});

	it('parks a 400-rejected row instead of retrying it forever', async () => {
		saveOfflineExpenses([pending('rejected')]);
		postFailsWith(400, 'amount must be positive');

		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		try {
			const result = await syncManager.syncAll();

			expect(result.needsAttention).toBe(1);
			expect(result.failed).toBe(0);
			expect(result.errors).toContain('amount must be positive');
			expect(loadOfflineExpenses()[0]?.needsAttention).toBe(true);
			expect(loadOfflineExpenses()[0]?.attentionReason).toBe('amount must be positive');
			expect(retryWasScheduled(setTimeoutSpy)).toBe(false);
		} finally {
			setTimeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it('parks a 404-rejected row (the deleted-vehicle case) and never re-POSTs it', async () => {
		saveOfflineExpenses([pending('gone')]);
		postFailsWith(404, 'Vehicle not found');

		vi.useFakeTimers();
		try {
			await syncManager.syncAll();
			expect(loadOfflineExpenses()[0]?.needsAttention).toBe(true);

			mockFetch.mockClear();
			const second = await syncManager.syncAll();
			expect(mockFetch).not.toHaveBeenCalled();
			expect(second.needsAttention).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		[403, "You don't have permission to do that"],
		[404, 'Vehicle not found']
	])(
		'a %i on a car it can no longer log on parks the row and says what to do',
		async (status, message) => {
			const { CAR_NOT_AVAILABLE } = await import('../expense-delivery');
			saveOfflineExpenses([pending('lost-car')]);
			postFailsWith(status, message);

			vi.useFakeTimers();
			try {
				const result = await syncManager.syncAll();
				expect(result.needsAttention).toBe(1);
				expect(loadOfflineExpenses()[0]?.attentionReason).toBe(CAR_NOT_AVAILABLE);
			} finally {
				vi.useRealTimers();
			}
		}
	);

	it('keeps the server reason for any other refusal', async () => {
		saveOfflineExpenses([pending('refused')]);
		postFailsWith(403, 'You can only record yourself as the driver');

		vi.useFakeTimers();
		try {
			await syncManager.syncAll();
			expect(loadOfflineExpenses()[0]?.attentionReason).toBe(
				'You can only record yourself as the driver'
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps a 500-failed row pending WITH a retry (a server fault can still resolve)', async () => {
		saveOfflineExpenses([pending('flaky')]);
		postFailsWith(500, 'Server Error');

		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		try {
			const result = await syncManager.syncAll();

			expect(result.failed).toBe(1);
			expect(result.needsAttention).toBe(0);
			expect(loadOfflineExpenses()[0]?.needsAttention).toBeUndefined();
			expect(retryWasScheduled(setTimeoutSpy)).toBe(true);
		} finally {
			setTimeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it('a 429 is transient, not a verdict: the row is kept pending, not parked', async () => {
		saveOfflineExpenses([pending('throttled')]);
		postFailsWith(429, 'Too many requests');

		vi.useFakeTimers();
		try {
			const result = await syncManager.syncAll();

			expect(result.needsAttention).toBe(0);
			expect(result.failed).toBe(1);
			expect(loadOfflineExpenses()[0]?.needsAttention).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it('a 401 leaves the row pending, unparked, and does not burn a retry', async () => {
		saveOfflineExpenses([pending('signedout')]);
		postFailsWith(401, 'Session expired');

		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		try {
			const result = await syncManager.syncAll();

			expect(result.failed).toBe(1);
			expect(result.needsAttention).toBe(0);
			const [row] = loadOfflineExpenses();
			expect(row?.synced).toBe(false);
			expect(row?.needsAttention).toBeUndefined();
			expect(retryWasScheduled(setTimeoutSpy)).toBe(false);
		} finally {
			setTimeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it('a row saved for a different account is kept for that account, not parked or retried', async () => {
		saveOfflineExpenses([pending('other-account')]);
		postFailsWith(412, 'These changes were saved for a different account.');

		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		try {
			const result = await syncManager.syncAll();

			expect(result.needsAttention).toBe(0);
			const [row] = loadOfflineExpenses();
			expect(row?.synced).toBe(false);
			expect(row?.needsAttention).toBeUndefined();
			expect(row?.lastError).toBe(
				'Saved while another account was signed in. Sign in to that account to sync it.'
			);
			expect(retryWasScheduled(setTimeoutSpy)).toBe(false);
		} finally {
			setTimeoutSpy.mockRestore();
			vi.useRealTimers();
		}
	});

	it('a row whose session ended asks for a sign-in, not another account', async () => {
		saveOfflineExpenses([pending('expired')]);
		postFailsWith(401, 'Session expired');

		await syncManager.syncAll();

		expect(loadOfflineExpenses()[0]?.lastError).toBe('Sign in to sync this entry');
	});
});

describe('SyncManager.syncAll — delivery', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ls.clear();
		syncState.current = 'idle';
		onlineStatus.current = true;
		syncConfig.current = {
			maxRetries: 3,
			retryDelay: 100,
			conflictResolution: 'ask_user'
		};
	});

	function postBodies(): Array<Record<string, unknown>> {
		return mockFetch.mock.calls
			.filter(([, init]) => (init as { method?: string } | undefined)?.method === 'POST')
			.map(([, init]) => JSON.parse((init as { body: string }).body));
	}

	it('POSTs each pending expense with its clientId, then clears the queue', async () => {
		saveOfflineExpenses([pending('a'), pending('b')]);
		mockFetch.mockImplementation(() => Promise.resolve(apiOk([])));

		const result = await syncManager.syncAll();

		expect(result.synced).toBe(2);
		expect(postBodies().map(b => b['clientId'])).toEqual(['cid-a', 'cid-b']);
		expect(loadOfflineExpenses()).toHaveLength(0);
		expect(syncState.current).toBe('success');
	});

	it('queued rows are sent for the account that saved them, and other requests are not marked', async () => {
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-a');
		saveOfflineExpenses([pending('mine')]);
		mockFetch.mockImplementation(() => Promise.resolve(apiOk([])));

		await syncManager.syncAll();
		const { apiClient } = await import('#lib/services/api-client.ts');
		await apiClient.get('/vehicles');

		const headersOf = (method: string) =>
			mockFetch.mock.calls
				.map(([, init]) => init as { method?: string; headers: Record<string, string> })
				.filter(init => (init.method ?? 'GET') === method)
				.map(init => init.headers['X-Queued-For']);
		expect(headersOf('POST')).toEqual(['user-a']);
		expect(headersOf('GET').at(-1)).toBeUndefined();
	});

	it('a run cut short by another sign-in reports nothing about the earlier account', async () => {
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-a');
		saveOfflineExpenses([pending('fails')]);
		mockFetch.mockImplementation((_url: string, init?: { method?: string }) => {
			if ((init?.method ?? 'GET') === 'GET') return Promise.resolve(apiOk([]));
			storage.setOfflineQueueOwner('user-b');
			return Promise.reject(new TypeError('Failed to fetch'));
		});

		const result = await syncManager.syncAll();

		expect(result).toEqual({
			success: false,
			synced: 0,
			failed: 0,
			needsAttention: 0,
			conflicts: [],
			errors: []
		});
		expect(syncState.current).toBe('idle');
	});

	it("a sign-in during the expense sends does not send the new account's expense changes in the old run", async () => {
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-b');
		await storage.offlineQueueReady();
		await storage.queueExpenseDelete({ serverId: 'exp-b', vehicleId: 'v1', updatedAt: 'v1' });
		storage.setOfflineQueueOwner('user-a');
		await storage.offlineQueueReady();
		saveOfflineExpenses([pending('fails')]);
		mockFetch.mockImplementation(async (_url: string, init?: { method?: string }) => {
			if ((init?.method ?? 'GET') === 'GET') return apiOk([]);
			storage.setOfflineQueueOwner('user-b');
			await storage.offlineQueueReady();
			throw new TypeError('Failed to fetch');
		});

		await syncManager.syncAll();

		expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
		expect(storage.loadOfflineChanges()).toHaveLength(1);
	});

	it('a request made while queued rows are sending is not marked as queued', async () => {
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-a');
		saveOfflineExpenses([pending('slow')]);
		let release = () => {};
		const held = new Promise<void>(done => (release = done));
		mockFetch.mockImplementation((_url: string, init?: { method?: string }) =>
			(init?.method ?? 'GET') === 'POST' ? held.then(() => apiOk()) : Promise.resolve(apiOk([]))
		);

		const sync = syncManager.syncAll();
		await vi.waitFor(() =>
			expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true)
		);
		const { apiClient } = await import('#lib/services/api-client.ts');
		await apiClient.get('/vehicles');
		release();
		await sync;

		const [, init] = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/vehicles'))!;
		expect((init as { headers: Record<string, string> }).headers['X-Queued-For']).toBeUndefined();
	});

	it('a conflict is resolved for the account that saved the row, even after another signs in', async () => {
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-a');
		saveOfflineExpenses([pending('both')]);
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				apiOk({
					id: 'server-1',
					clientId: 'cid-both',
					vehicleId: 'v1',
					tags: ['misc'],
					category: 'misc',
					expenseAmount: 99,
					date: '2024-06-01',
					createdAt: '2024-06-01T00:00:00.000Z',
					updatedAt: '2024-06-02T00:00:00.000Z'
				})
			)
		);

		const { conflicts } = await syncManager.syncAll();
		expect(conflicts).toHaveLength(1);
		storage.setOfflineQueueOwner('user-b');
		mockFetch.mockClear();
		await syncManager.resolveConflict(conflicts[0]!, 'keep_local');

		const [, init] = mockFetch.mock.calls.find(([, call]) => call?.method === 'PUT')!;
		expect((init as { headers: Record<string, string> }).headers['X-Queued-For']).toBe('user-a');
	});

	it('on a mid-batch transient failure keeps only the failed row and still attempts the rest', async () => {
		saveOfflineExpenses([pending('a'), pending('b'), pending('c')]);
		vi.useFakeTimers();
		mockFetch.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
			if ((init?.method ?? 'GET') === 'GET') return Promise.resolve(apiOk([]));
			const body = JSON.parse(init?.body ?? '{}');
			if (body.clientId === 'cid-b') return Promise.reject(new TypeError('Failed to fetch'));
			return Promise.resolve(apiOk());
		});
		try {
			await syncManager.syncAll();

			expect(postBodies()).toHaveLength(3);
			expect(syncState.current).toBe('error');
			const remaining = loadOfflineExpenses();
			expect(remaining.map(e => e.id)).toEqual(['b']);
			expect(remaining[0]?.synced).toBe(false);
			expect(remaining[0]?.needsAttention).toBeFalsy();
		} finally {
			vi.useRealTimers();
		}
	});

	it('parks an incomplete fuel row without POSTing it, and still delivers the others', async () => {
		saveOfflineExpenses([{ ...pending('fuel-bad'), category: 'fuel' }, pending('ok')]);
		mockFetch.mockImplementation(() => Promise.resolve(apiOk([])));

		const result = await syncManager.syncAll();

		expect(result.needsAttention).toBe(1);
		expect(postBodies().map(b => b['clientId'])).toEqual(['cid-ok']);
		const remaining = loadOfflineExpenses();
		expect(remaining.map(e => e.id)).toEqual(['fuel-bad']);
		expect(remaining[0]?.needsAttention).toBe(true);
	});
});

describe('SyncManager.syncAll — replay across vehicles', () => {
	const ROUND_TRIP_MS = 20;

	beforeEach(() => {
		vi.clearAllMocks();
		ls.clear();
		syncState.current = 'idle';
		onlineStatus.current = true;
	});

	const forVehicle = (id: string, vehicleId: string): OfflineExpense => ({
		...pending(id),
		vehicleId
	});

	function slowPosts(
		respond: (clientId: string) => Response,
		holdUntil: (clientId: string) => Promise<void> | undefined = () => undefined
	): Array<{
		clientId: string;
		start: number;
		end: number;
	}> {
		const posts: Array<{ clientId: string; start: number; end: number }> = [];
		mockFetch.mockImplementation((_url: string, init?: { method?: string; body?: string }) => {
			if ((init?.method ?? 'GET') === 'GET') return Promise.resolve(apiOk([]));
			const clientId = JSON.parse(init?.body ?? '{}').clientId as string;
			const post = { clientId, start: performance.now(), end: 0 };
			posts.push(post);
			return new Promise<void>(done => setTimeout(done, ROUND_TRIP_MS))
				.then(() => holdUntil(clientId))
				.then(() => {
					post.end = performance.now();
					return respond(clientId);
				});
		});
		return posts;
	}

	it('overlaps two vehicles and keeps each vehicle in queue order', async () => {
		saveOfflineExpenses([
			forVehicle('a1', 'va'),
			forVehicle('b1', 'vb'),
			forVehicle('a2', 'va'),
			forVehicle('b2', 'vb'),
			forVehicle('a3', 'va'),
			forVehicle('b3', 'vb')
		]);
		const posts = slowPosts(() => apiOk());

		const result = await syncManager.syncAll();

		expect(result).toMatchObject({ synced: 6, failed: 0, needsAttention: 0 });
		const lane = (prefix: string) => posts.filter(p => p.clientId.startsWith(`cid-${prefix}`));
		for (const prefix of ['a', 'b']) {
			const own = lane(prefix);
			expect(own.map(p => p.clientId)).toEqual([1, 2, 3].map(n => `cid-${prefix}${n}`));
			own.slice(1).forEach((post, i) => expect(post.start).toBeGreaterThanOrEqual(own[i]!.end));
		}
		const [a1, b1] = [lane('a')[0]!, lane('b')[0]!];
		expect(b1.start).toBeLessThan(a1.end);
		expect(loadOfflineExpenses()).toHaveLength(0);
	});

	it('stops starting entries in every vehicle once the session has ended', async () => {
		saveOfflineExpenses([
			forVehicle('a1', 'va'),
			forVehicle('b1', 'vb'),
			forVehicle('a2', 'va'),
			forVehicle('b2', 'vb'),
			forVehicle('b3', 'vb')
		]);
		const sessionEnded = new Promise<void>(done => {
			navigation.onGoto = () => setTimeout(done, 0);
		});
		const posts = slowPosts(
			clientId => (clientId === 'cid-a1' ? apiError(401, 'Session expired') : apiOk()),
			clientId => (clientId === 'cid-b1' ? sessionEnded : undefined)
		);

		const result = await syncManager.syncAll().finally(() => {
			navigation.onGoto = () => {};
		});

		expect(posts.map(p => p.clientId).sort()).toEqual(['cid-a1', 'cid-b1']);
		expect(result).toMatchObject({ synced: 1, failed: 4, needsAttention: 0, success: false });
		expect(loadOfflineExpenses().map(e => e.id)).toEqual(['a1', 'a2', 'b2', 'b3']);
	});
});

describe('SyncManager.retryParked', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ls.clear();
		syncState.current = 'idle';
		onlineStatus.current = true;
		syncConfig.current = {
			maxRetries: 3,
			retryDelay: 100,
			conflictResolution: 'ask_user'
		};
	});

	const parked = (id: string): OfflineExpense => ({
		...pending(id),
		needsAttention: true,
		attentionReason: 'Vehicle not found'
	});

	it('re-admits parked rows and re-sends them, so a since-fixed rejection can still deliver', async () => {
		saveOfflineExpenses([parked('p1')]);
		mockFetch.mockImplementation(() => Promise.resolve(apiOk([])));

		const result = await syncManager.retryParked();

		expect(result.synced).toBe(1);
		const posts = mockFetch.mock.calls.filter(
			([, init]) => (init as { method?: string } | undefined)?.method === 'POST'
		);
		expect(posts).toHaveLength(1);
		expect(loadOfflineExpenses()).toHaveLength(0);
	});

	it('re-parks a row the server still rejects, with the fresh reason', async () => {
		saveOfflineExpenses([parked('p1')]);
		postFailsWith(400, 'amount must be positive');

		const result = await syncManager.retryParked();

		expect(result.needsAttention).toBe(1);
		const [row] = loadOfflineExpenses();
		expect(row?.needsAttention).toBe(true);
		expect(row?.attentionReason).toBe('amount must be positive');
	});

	it('refuses while offline and leaves the parked rows parked', async () => {
		saveOfflineExpenses([parked('p1')]);
		onlineStatus.current = false;

		await expect(syncManager.retryParked()).rejects.toThrow(/offline/i);

		expect(mockFetch).not.toHaveBeenCalled();
		expect(loadOfflineExpenses()[0]?.needsAttention).toBe(true);
	});
});

describe('SyncManager test isolation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ls.clear();
		onlineStatus.current = true;
	});

	it('leaves a sync in flight when its request never settles', () => {
		saveOfflineExpenses([pending('stuck')]);
		mockFetch.mockImplementation(() => new Promise(() => {}));

		void syncManager.syncAll();

		expect(syncState.current).toBe('syncing');
	});

	it('starts the next test with no sync in progress', async () => {
		saveOfflineExpenses([pending('next')]);
		mockFetch.mockImplementation(() => Promise.resolve(apiOk([])));

		await expect(syncManager.syncAll()).resolves.toMatchObject({ synced: 1 });
	});
});
