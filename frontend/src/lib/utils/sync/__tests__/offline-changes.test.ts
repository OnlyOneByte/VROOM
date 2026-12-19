import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExpenseChanges } from '#lib/utils/sync/expense-outbox.ts';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const MODULE_LOAD_TIMEOUT_MS = 60_000;

const ls = window.localStorage as Storage & { __reset: () => void };

const BASE = '2024-06-01T10:00:00.000Z';
const NEWER = '2024-06-02T10:00:00.000Z';
const synced = { serverId: 'exp-1', vehicleId: 'v1', updatedAt: BASE };

const input = {
	vehicleId: 'v1',
	tags: ['misc'],
	category: 'misc',
	amount: 12.34,
	date: '2024-06-01'
};

const serverRow = (id: string, updatedAt = NEWER) => ({
	id,
	vehicleId: 'v1',
	tags: ['misc'],
	category: 'misc',
	expenseAmount: 40,
	date: '2024-06-01T00:00:00.000Z',
	createdAt: BASE,
	updatedAt
});

type Reply = (url: string, init: { method: string; body?: string }) => Response | undefined;

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

const ok = (data: unknown) => json(200, { success: true, data });
const refused = (status: number, code: string, details?: unknown) =>
	json(status, { success: false, error: { code, message: code, details } });

let reply: Reply = () => undefined;

function requests(): { method: string; url: string; body: Record<string, unknown> | undefined }[] {
	return mockFetch.mock.calls
		.map(([url, init]) => ({
			method: (init as { method?: string } | undefined)?.method ?? 'GET',
			url: String(url),
			body: (init as { body?: string } | undefined)?.body
				? JSON.parse((init as { body: string }).body)
				: undefined
		}))
		.filter(call => call.url.includes('/api/v1/expenses'));
}

const writes = () => requests().filter(call => call.method !== 'GET');

async function openTab(owner = 'alice') {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	const { onlineStatus } = await import('../../../stores/offline.svelte');
	const { syncManager, syncConflicts } = await import('../sync-manager');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	onlineStatus.current = true;
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	return { storage, syncManager, syncConflicts, appStore };
}

beforeEach(() => {
	ls.__reset();
	mockFetch.mockReset();
	reply = () => undefined;
	mockFetch.mockImplementation((url: string, init: { method?: string; body?: string } = {}) => {
		const method = init.method ?? 'GET';
		const custom = reply(String(url), { method, ...(init.body && { body: init.body }) });
		if (custom) return Promise.resolve(custom);
		if (method === 'POST') return Promise.resolve(ok(serverRow('server-new', BASE)));
		if (method === 'GET') return Promise.resolve(ok([]));
		return Promise.resolve(ok(serverRow('exp-1')));
	});
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal('BroadcastChannel', undefined);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('queuing offline edits and deletes', () => {
	it(
		'keeps one update per expense, with only the changed fields and the first version seen',
		async () => {
			const { storage } = await openTab();

			expect(await storage.queueExpenseEdit(synced, { amount: 20 })).toBe(true);
			expect(
				await storage.queueExpenseEdit({ ...synced, updatedAt: NEWER }, { description: '' })
			).toBe(true);

			const changes = storage.loadOfflineChanges();
			expect(changes).toHaveLength(1);
			expect(changes[0]).toMatchObject({ kind: 'update', serverId: 'exp-1', baseUpdatedAt: BASE });
			expect(changes[0]!.changes).toEqual({ amount: 20, description: null });
			expect(storage.loadOfflineExpenses()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'turns an edit followed by a delete into one delete',
		async () => {
			const { storage } = await openTab();

			await storage.queueExpenseEdit(synced, { amount: 20 });
			expect(await storage.queueExpenseDelete(synced)).toBe(true);

			const changes = storage.loadOfflineChanges();
			expect(changes).toHaveLength(1);
			expect(changes[0]).toMatchObject({ kind: 'delete', serverId: 'exp-1', baseUpdatedAt: BASE });
			expect(changes[0]!.changes).toBeUndefined();
			expect(await storage.queueExpenseEdit(synced, { amount: 30 })).toBe(false);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'changes an unsynced create in place instead of queuing an update',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.addOfflineExpense(input);
			const [create] = storage.loadOfflineExpenses();

			expect(await storage.queueExpenseEdit({ entryId: create!.id }, { amount: 99 })).toBe(true);
			await syncManager.syncAll();

			expect(storage.loadOfflineChanges()).toEqual([]);
			expect(writes()).toHaveLength(1);
			expect(writes()[0]).toMatchObject({ method: 'POST', body: { expenseAmount: 99 } });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'removes an unsynced create that is deleted, so nothing is sent',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.addOfflineExpense(input);
			const [create] = storage.loadOfflineExpenses();

			expect(await storage.queueExpenseDelete({ entryId: create!.id })).toBe(true);
			expect(storage.loadOfflineExpenses()).toEqual([]);
			await syncManager.syncAll();

			expect(writes()).toEqual([]);
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('syncing offline edits and deletes', () => {
	it(
		'sends creates, then updates, then deletes, each with the version the user saw',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.queueExpenseDelete({ serverId: 'exp-2', vehicleId: 'v1', updatedAt: NEWER });
			await storage.queueExpenseEdit(synced, { amount: 20, volume: null });
			await storage.addOfflineExpense(input);

			const result = await syncManager.syncAll();

			expect(result.success).toBe(true);
			expect(writes().map(call => call.method)).toEqual(['POST', 'PUT', 'DELETE']);
			const [, put, del] = writes();
			expect(put!.url).toContain('/expenses/exp-1');
			expect(put!.body).toEqual({
				expenseAmount: 20,
				volume: null,
				timeZone: expect.any(String),
				expectedUpdatedAt: BASE
			});
			expect(del!.url).toContain(`/expenses/exp-2?expectedUpdatedAt=${encodeURIComponent(NEWER)}`);
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'hands a 409 to the conflict resolver and re-sends on the newer version when the user keeps theirs',
		async () => {
			const { storage, syncManager, syncConflicts } = await openTab();
			await storage.queueExpenseEdit(synced, { amount: 20 });
			reply = (url, { method }) => {
				if (method === 'PUT' && !mockFetch.mock.calls.some(([, i]) => i?.method === 'GET')) {
					return refused(409, 'EXPENSE_CHANGED', { updatedAt: NEWER });
				}
				if (method === 'GET' && url.includes('/expenses/exp-1')) return ok(serverRow('exp-1'));
				return undefined;
			};

			const result = await syncManager.syncAll();

			expect(result.conflicts).toHaveLength(1);
			const [conflict] = syncConflicts.current;
			expect(conflict!.change).toMatchObject({ kind: 'update', serverId: 'exp-1' });
			expect(conflict!.localExpense.amount).toBe(20);
			expect(conflict!.serverExpense.amount).toBe(40);
			expect(storage.loadOfflineChanges()).toHaveLength(1);

			expect(await syncManager.resolveConflict(conflict!, 'keep_local')).toBe(true);
			syncConflicts.current = [];
			expect(storage.loadOfflineChanges()[0]!.baseUpdatedAt).toBe(NEWER);
			await syncManager.syncAll();

			const puts = writes().filter(call => call.method === 'PUT');
			expect(puts).toHaveLength(2);
			expect(puts[1]!.body).toMatchObject({ expenseAmount: 20, expectedUpdatedAt: NEWER });
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'drops the queued change when the user keeps the server copy',
		async () => {
			const { storage, syncManager, syncConflicts } = await openTab();
			await storage.queueExpenseDelete(synced);
			reply = (url, { method }) => {
				if (method === 'DELETE') return refused(409, 'EXPENSE_CHANGED', { updatedAt: NEWER });
				if (method === 'GET' && url.includes('/expenses/exp-1')) return ok(serverRow('exp-1'));
				return undefined;
			};
			await syncManager.syncAll();

			expect(await syncManager.resolveConflict(syncConflicts.current[0]!, 'keep_server')).toBe(
				true
			);

			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	async function conflictOnFirstPut() {
		const tab = await openTab();
		await tab.storage.queueExpenseEdit(synced, { amount: 20 });
		reply = (url, { method }) => {
			const putsSoFar = writes().filter(call => call.method === 'PUT').length;
			if (method === 'PUT' && putsSoFar === 1) {
				return refused(409, 'EXPENSE_CHANGED', { updatedAt: NEWER });
			}
			if (method === 'GET' && url.includes('/expenses/exp-1')) return ok(serverRow('exp-1'));
			return undefined;
		};
		await tab.syncManager.syncAll();
		const [conflict] = tab.syncConflicts.current;
		await tab.storage.queueExpenseEdit(synced, { description: 'after the conflict' });
		return { ...tab, conflict: conflict! };
	}

	it(
		'keeping mine sends the latest edit, including one made after the conflict appeared',
		async () => {
			const { syncManager, syncConflicts, storage, conflict } = await conflictOnFirstPut();

			expect(await syncManager.resolveConflict(conflict, 'keep_local')).toBe(true);
			syncConflicts.current = [];
			await syncManager.syncAll();

			const puts = writes().filter(call => call.method === 'PUT');
			expect(puts[1]!.body).toMatchObject({
				expenseAmount: 20,
				description: 'after the conflict',
				expectedUpdatedAt: NEWER
			});
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'keeping the server copy drops my sent change but sends an edit made after the conflict, on that copy',
		async () => {
			const { syncManager, syncConflicts, storage, conflict } = await conflictOnFirstPut();

			expect(await syncManager.resolveConflict(conflict, 'keep_server')).toBe(true);
			syncConflicts.current = [];
			await syncManager.syncAll();

			const puts = writes().filter(call => call.method === 'PUT');
			expect(puts).toHaveLength(2);
			expect(puts[1]!.body).toEqual({
				description: 'after the conflict',
				timeZone: expect.any(String),
				expectedUpdatedAt: NEWER
			});
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it.each([
		['update', 404],
		['update', 403],
		['delete', 403],
		['delete', 404]
	] as const)(
		'drops a queued %s the server answers with %i, with a message, and never retries it',
		async (kind, status) => {
			const { storage, syncManager, appStore } = await openTab();
			const notify = vi.spyOn(appStore, 'addNotification');
			if (kind === 'update') await storage.queueExpenseEdit(synced, { amount: 20 });
			else await storage.queueExpenseDelete(synced);
			const code = status === 403 ? 'ForbiddenError' : 'NotFoundError';
			reply = (_url, { method }) =>
				method === 'PUT' || method === 'DELETE' ? refused(status, code) : undefined;

			await syncManager.syncAll();
			await syncManager.syncAll();

			expect(writes()).toHaveLength(1);
			expect(storage.loadOfflineChanges()).toEqual([]);
			expect(notify).toHaveBeenCalledTimes(1);
			expect(
				String(notify.mock.calls[0]![0].description ?? notify.mock.calls[0]![0].message)
			).toMatch(/deleted|access|gone/);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'parks, and keeps, a queued change refused for a reason that is not about the expense',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.queueExpenseEdit(synced, { amount: 20 });
			reply = (_url, { method }) =>
				method === 'PUT' ? refused(403, 'ACCOUNT_PENDING') : undefined;

			await syncManager.syncAll();
			await syncManager.syncAll();

			expect(writes()).toHaveLength(1);
			expect(storage.loadOfflineChanges()).toHaveLength(1);
			expect(storage.getParkedChanges()).toHaveLength(1);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'keeps an edit made while its update was being sent, and sends just that edit on the new version',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.queueExpenseEdit(synced, { amount: 20 });
			reply = (_url, { method }) => {
				if (method === 'PUT') void storage.queueExpenseEdit(synced, { description: 'later' });
				return undefined;
			};
			await syncManager.syncAll();
			reply = () => undefined;

			const [left] = storage.loadOfflineChanges();
			expect(left).toMatchObject({ kind: 'update', baseUpdatedAt: NEWER });
			expect(left!.changes).toEqual({ description: 'later' });
			await syncManager.syncAll();

			const puts = writes().filter(call => call.method === 'PUT');
			expect(puts).toHaveLength(2);
			expect(puts[1]!.body).toEqual({
				description: 'later',
				timeZone: expect.any(String),
				expectedUpdatedAt: NEWER
			});
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'keeps a delete made while its update was being sent',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.queueExpenseEdit(synced, { amount: 20 });
			reply = (_url, { method }) => {
				if (method === 'PUT') void storage.queueExpenseDelete(synced);
				return undefined;
			};

			await syncManager.syncAll();
			await syncManager.syncAll();

			const del = writes().find(call => call.method === 'DELETE');
			expect(del?.url).toContain(`expectedUpdatedAt=${encodeURIComponent(NEWER)}`);
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'sends the volume when a charge is cleared in the same edit',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.queueExpenseEdit(synced, { volume: 30, charge: null, fuelType: 'regular' });

			await syncManager.syncAll();

			expect(writes()[0]!.body).toMatchObject({ volume: 30, fuelType: 'regular' });
			expect(writes()[0]!.body).not.toHaveProperty('charge');
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'never sends null for a field the server requires',
		async () => {
			const { storage } = await openTab();
			const cleared: Record<string, unknown> = {
				amount: 20,
				missedFillup: undefined,
				tags: undefined
			};
			await storage.queueExpenseEdit(synced, cleared as ExpenseChanges);

			expect(storage.loadOfflineChanges()[0]!.changes).toEqual({ amount: 20 });
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'keeps an edit made while its create was being sent, and sends it as an update',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.addOfflineExpense(input);
			const [create] = storage.loadOfflineExpenses();
			reply = (_url, { method }) => {
				if (method !== 'POST') return undefined;
				void storage.queueExpenseEdit({ entryId: create!.id }, { description: 'edited' });
				return undefined;
			};
			const firstSync = syncManager.syncAll();
			await firstSync;
			reply = () => undefined;
			await syncManager.syncAll();

			const put = writes().find(call => call.method === 'PUT');
			expect(put?.url).toContain('/expenses/server-new');
			expect(put?.body).toMatchObject({ description: 'edited', expectedUpdatedAt: BASE });
			expect(put?.body).not.toHaveProperty('expenseAmount');
		},
		MODULE_LOAD_TIMEOUT_MS
	);

	it(
		'deletes a create that was deleted while it was being sent',
		async () => {
			const { storage, syncManager } = await openTab();
			await storage.addOfflineExpense(input);
			const [create] = storage.loadOfflineExpenses();
			reply = (_url, { method }) => {
				if (method === 'POST') void storage.queueExpenseDelete({ entryId: create!.id });
				return undefined;
			};

			await syncManager.syncAll();

			expect(writes().map(call => call.method)).toEqual(['POST', 'DELETE']);
			expect(writes()[1]!.url).toContain('/expenses/server-new');
			expect(storage.loadOfflineChanges()).toEqual([]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});

describe('offline changes on a shared browser', () => {
	it(
		'a second account never sees or sends the first account’s queued changes',
		async () => {
			const alice = await openTab('alice');
			await alice.storage.queueExpenseEdit(synced, { amount: 20 });
			await alice.storage.queueExpenseDelete({ ...synced, serverId: 'exp-2' });

			const bob = await openTab('bob');
			expect(bob.storage.loadOfflineChanges()).toEqual([]);
			expect(bob.storage.getPendingChanges()).toEqual([]);
			await bob.syncManager.syncAll();
			expect(writes()).toEqual([]);

			const back = await openTab('alice');
			expect(back.storage.loadOfflineChanges().map(change => change.kind)).toEqual([
				'update',
				'delete'
			]);
		},
		MODULE_LOAD_TIMEOUT_MS
	);
});
