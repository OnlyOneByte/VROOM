import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedExpenseValues } from '../../offline-storage';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const ls = window.localStorage as Storage & { __reset: () => void };

const MODULE_LOAD_TIMEOUT_MS = 60_000;
const BASE = '2026-01-01T10:00:00.000Z';
const SERVER_NOW = '2026-01-02T10:00:00.000Z';

const values = (amount: number): QueuedExpenseValues => ({
	vehicleId: 'v1',
	tags: ['misc'],
	category: 'misc',
	amount,
	date: '2026-01-01T12:00:00.000Z',
	description: `Car wash ${amount}`
});

const serverRow = {
	id: 'exp-1',
	vehicleId: 'v1',
	userId: 'alice',
	tags: ['misc'],
	category: 'misc',
	expenseAmount: 40,
	date: '2026-01-01T12:00:00.000Z',
	createdAt: BASE,
	updatedAt: SERVER_NOW
};

function respond(status: number, data: unknown = null): Response {
	const body =
		status < 300
			? { success: true, data }
			: { error: { message: `status ${status}`, code: status === 409 ? 'EXPENSE_CHANGED' : 'X' } };
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

type Route = { method: string; status: number; data?: unknown };

function serve(routes: Record<string, Route[]>) {
	mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
		const method = init?.method ?? 'GET';
		const path = new URL(String(url), 'http://x').pathname.replace('/api/v1', '');
		const route = routes[`${method} ${path}`]?.shift();
		if (route) return Promise.resolve(respond(route.status, route.data));
		return Promise.resolve(respond(200, method === 'GET' ? [] : { id: 'server-new' }));
	});
}

function calls(): string[] {
	return mockFetch.mock.calls
		.map(([url, init]) => {
			const method = (init as { method?: string } | undefined)?.method ?? 'GET';
			const parsed = new URL(String(url), 'http://x');
			return `${method} ${parsed.pathname.replace('/api/v1', '')}${parsed.search}`;
		})
		.filter(call => !call.startsWith('GET /sync'));
}

function sentBody(method: string): Record<string, unknown> {
	const call = mockFetch.mock.calls.find(
		([, init]) => (init as { method?: string } | undefined)?.method === method
	);
	return JSON.parse(String((call?.[1] as { body?: string } | undefined)?.body ?? '{}'));
}

async function openApp() {
	vi.resetModules();
	const storage = await import('../../offline-storage');
	const { onlineStatus } = await import('../../../stores/offline.svelte');
	const { syncManager, syncConflicts } = await import('../sync-manager');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	onlineStatus.current = true;
	storage.setOfflineQueueOwner('alice');
	await storage.offlineQueueReady();
	return { storage, syncManager, syncConflicts, appStore };
}

const target = { serverId: 'exp-1', updatedAt: BASE };

beforeEach(() => {
	ls.__reset();
	mockFetch.mockReset();
	serve({});
});

describe('queueing a change to a synced expense', () => {
	it('keeps one entry per expense: the latest values, and the version first seen', async () => {
		const { storage } = await openApp();

		await storage.queueExpenseChange('update', target, values(41));
		await storage.queueExpenseChange('update', { ...target, updatedAt: SERVER_NOW }, values(42));

		const [entry, ...rest] = storage.getPendingExpenses();
		expect(rest).toEqual([]);
		expect(entry).toMatchObject({ op: 'update', amount: 42, baseUpdatedAt: BASE, serverId: 'exp-1' });

		await storage.queueExpenseChange('delete', target, values(42));
		expect(storage.getPendingExpenses().map(e => [e.op, e.id])).toEqual([['delete', entry!.id]]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('keeps changes for each account apart', async () => {
		const { storage } = await openApp();
		await storage.queueExpenseChange('delete', target, values(40));

		storage.setOfflineQueueOwner('bob');
		await storage.offlineQueueReady();

		expect(storage.getPendingExpenses()).toEqual([]);
	}, MODULE_LOAD_TIMEOUT_MS);
});

describe('syncing queued changes', () => {
	it('sends an edit with the version it was made against, then clears it', async () => {
		const { storage, syncManager } = await openApp();
		await storage.queueExpenseChange('update', target, values(41));

		await syncManager.syncAll();

		expect(calls()).toEqual(['PUT /expenses/exp-1']);
		expect(sentBody('PUT')).toMatchObject({ expenseAmount: 41, expectedUpdatedAt: BASE });
		expect(storage.loadOfflineExpenses()).toEqual([]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('sends a delete with the version in the query, and an expense already gone counts as done', async () => {
		serve({ 'DELETE /expenses/exp-1': [{ method: 'DELETE', status: 404 }] });
		const { storage, syncManager, appStore } = await openApp();
		await storage.queueExpenseChange('delete', target, values(40));

		await syncManager.syncAll();

		expect(calls()).toEqual([`DELETE /expenses/exp-1?expectedUpdatedAt=${encodeURIComponent(BASE)}`]);
		expect(storage.loadOfflineExpenses()).toEqual([]);
		expect(appStore.notifications).toEqual([]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('sends new expenses first, then edits, then deletes', async () => {
		const { storage, syncManager } = await openApp();
		await storage.queueExpenseChange('delete', { serverId: 'exp-2', updatedAt: BASE }, values(2));
		await storage.queueExpenseChange('update', target, values(41));
		await storage.addOfflineExpense(values(5));

		await syncManager.syncAll();

		expect(calls().map(call => call.split('?')[0])).toEqual([
			'POST /expenses',
			'PUT /expenses/exp-1',
			'DELETE /expenses/exp-2'
		]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('an edit the server says changed elsewhere becomes a conflict with the server copy', async () => {
		serve({
			'PUT /expenses/exp-1': [{ method: 'PUT', status: 409 }],
			'GET /expenses/exp-1': [{ method: 'GET', status: 200, data: serverRow }]
		});
		const { storage, syncManager, syncConflicts } = await openApp();
		await storage.queueExpenseChange('update', target, values(41));

		await syncManager.syncAll();

		expect(syncConflicts.current).toHaveLength(1);
		expect(syncConflicts.current[0]?.serverExpense).toMatchObject({
			id: 'exp-1',
			amount: 40,
			updatedAt: SERVER_NOW
		});
		expect(storage.getPendingExpenses()).toHaveLength(1);
	}, MODULE_LOAD_TIMEOUT_MS);

	for (const [status, reason] of [
		[403, 'You no longer have access'],
		[404, 'This expense was deleted']
	] as const) {
		it(`an edit refused with ${status} is dropped, said out loud, and never retried`, async () => {
			serve({ 'PUT /expenses/exp-1': [{ method: 'PUT', status }] });
			const { storage, syncManager, appStore } = await openApp();
			await storage.queueExpenseChange('update', target, values(41));

			await syncManager.syncAll();
			await syncManager.syncAll().catch(() => undefined);

			expect(calls()).toEqual(['PUT /expenses/exp-1']);
			expect(storage.loadOfflineExpenses()).toEqual([]);
			expect(appStore.notifications.map(n => n.description)).toEqual([
				expect.stringContaining(reason)
			]);
		}, MODULE_LOAD_TIMEOUT_MS);
	}

	it('a delete refused with 403 is dropped and said out loud', async () => {
		serve({ 'DELETE /expenses/exp-1': [{ method: 'DELETE', status: 403 }] });
		const { storage, syncManager, appStore } = await openApp();
		await storage.queueExpenseChange('delete', target, values(40));

		await syncManager.syncAll();

		expect(storage.loadOfflineExpenses()).toEqual([]);
		expect(appStore.notifications[0]?.message).toContain('deleting');
	}, MODULE_LOAD_TIMEOUT_MS);
});

describe('settling a conflict on a queued change', () => {
	async function conflicted() {
		serve({
			'PUT /expenses/exp-1': [{ method: 'PUT', status: 409 }],
			'GET /expenses/exp-1': [{ method: 'GET', status: 200, data: serverRow }]
		});
		const app = await openApp();
		await app.storage.queueExpenseChange('update', target, values(41));
		await app.syncManager.syncAll();
		mockFetch.mockClear();
		return { ...app, conflict: app.syncConflicts.current[0]! };
	}

	it('keeping mine sends it again against the server copy it was compared with', async () => {
		const { storage, syncManager, conflict } = await conflicted();

		expect(await syncManager.resolveConflict(conflict, 'keep_local')).toBe(true);

		expect(calls()).toEqual(['PUT /expenses/exp-1']);
		expect(sentBody('PUT')).toMatchObject({ expenseAmount: 41, expectedUpdatedAt: SERVER_NOW });
		expect(storage.getPendingExpenses()).toEqual([]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('keeping the server copy sends nothing and drops my change', async () => {
		const { storage, syncManager, conflict } = await conflicted();

		expect(await syncManager.resolveConflict(conflict, 'keep_server')).toBe(true);

		expect(calls()).toEqual([]);
		expect(storage.getPendingExpenses()).toEqual([]);
	}, MODULE_LOAD_TIMEOUT_MS);

	it('a server copy that changed again leaves the conflict open', async () => {
		const { storage, syncManager, conflict } = await conflicted();
		serve({ 'PUT /expenses/exp-1': [{ method: 'PUT', status: 409 }] });

		expect(await syncManager.resolveConflict(conflict, 'keep_local')).toBe(false);

		expect(storage.getPendingExpenses()).toHaveLength(1);
	}, MODULE_LOAD_TIMEOUT_MS);
});
