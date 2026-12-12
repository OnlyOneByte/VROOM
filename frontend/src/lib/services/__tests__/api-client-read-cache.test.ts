import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockFetch = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
	return {
		ok: status < 400,
		status,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve(body)
	} as unknown as Response;
}

async function openApp() {
	vi.resetModules();
	const client = await import('../api-client');
	const { cachedReads } = await import('#lib/stores/offline.svelte.ts');
	const cache = await import('#lib/utils/read-cache.ts');
	const { NetworkError: ClientNetworkError } = await import('#lib/utils/error-handling.ts');
	return { ...client, cachedReads, cache, ClientNetworkError };
}

type App = Awaited<ReturnType<typeof openApp>>;

async function savedBody(owner: string, url: string): Promise<unknown> {
	const { loadRead } = await import('#lib/utils/read-cache.ts');
	await vi.waitFor(async () => expect(await loadRead(owner, url)).toBeDefined());
	return (await loadRead(owner, url))?.body;
}

async function afterPendingSaves(app: App, owner: string): Promise<void> {
	mockFetch.mockResolvedValueOnce(jsonResponse({ data: 'sentinel' }));
	await app.apiClient.get('/settings');
	await savedBody(owner, '/settings');
}

beforeEach(() => {
	vi.stubGlobal('indexedDB', new IDBFactory());
	vi.stubGlobal('IDBKeyRange', IDBKeyRange);
	vi.stubGlobal('fetch', mockFetch);
	mockFetch.mockReset();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('reads saved for offline use', () => {
	test('a listed read comes back from the device when the network is down', async () => {
		const app = await openApp();
		app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'v1' }] }));
		await app.apiClient.get('/vehicles');
		await savedBody('user-a', '/vehicles');

		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
		const offline = await app.apiClient.get('/vehicles');

		expect(offline).toEqual([{ id: 'v1' }]);
		expect(app.cachedReads.since).toBeTypeOf('number');
	});

	test('a page that does not show the saved-data notice gets the network error', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a');
		await app.cache.saveRead('user-a', '/reminders', { data: ['old'] });
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/reminders')).rejects.toBeInstanceOf(app.ClientNetworkError);
		expect(app.cachedReads.since).toBeNull();
	});

	test('a read that must be current gets the network error even on a page showing saved data', async () => {
		const app = await openApp();
		app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		await app.cache.saveRead('user-a', '/reminders', { data: ['old'] });
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/reminders', { fresh: true })).rejects.toBeInstanceOf(
			app.ClientNetworkError
		);
		expect(app.cachedReads.since).toBeNull();
		expect(await app.apiClient.get('/reminders')).toEqual(['old']);
	});

	test('saved data stops being served once the page showing the notice closes', async () => {
		const app = await openApp();
		const release = app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		await app.cache.saveRead('user-a', '/vehicles', { data: ['old'] });
		release();
		release();
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toBeInstanceOf(app.ClientNetworkError);
	});

	test('a device that cannot open storage still reports the network error', async () => {
		const app = await openApp();
		app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		vi.stubGlobal('indexedDB', {
			open: () => {
				const request = {} as IDBOpenDBRequest;
				queueMicrotask(() => request.onerror?.(new Event('error')));
				return request;
			}
		});
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toBeInstanceOf(app.ClientNetworkError);
	});

	test('a paginated list keeps its pagination offline', async () => {
		const app = await openApp();
		app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		const page = { data: [{ id: 'e1' }], pagination: { totalCount: 1 } };
		mockFetch.mockResolvedValueOnce(jsonResponse(page));
		await app.apiClient.getPaginated('/expenses?limit=20');
		await savedBody('user-a', '/expenses?limit=20');

		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		expect(await app.apiClient.getPaginated('/expenses?limit=20')).toEqual(page);
	});

	test('a server error is reported, not hidden behind saved data', async () => {
		const app = await openApp();
		app.cachedReads.show();
		app.setReadCacheOwner('user-a');
		await app.cache.saveRead('user-a', '/vehicles', { data: ['old'] });
		mockFetch.mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 500));

		await expect(app.apiClient.get('/vehicles')).rejects.toMatchObject({ statusCode: 500 });
		expect(app.cachedReads.since).toBeNull();
	});

	test('another account never gets the saved data', async () => {
		const app = await openApp();
		app.cachedReads.show();
		await app.cache.saveRead('user-a', '/vehicles', { data: ['a'] });
		app.setReadCacheOwner('user-b');
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toBeInstanceOf(app.ClientNetworkError);
	});

	test('nothing is served after sign-out', async () => {
		const app = await openApp();
		app.cachedReads.show();
		await app.cache.saveRead('user-a', '/vehicles', { data: ['a'] });
		app.setReadCacheOwner(null);
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toBeInstanceOf(app.ClientNetworkError);
	});

	test('a read that finishes as the account signs out is not saved', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: ['late'] }));
		await app.apiClient.get('/vehicles');
		app.setReadCacheOwner(null);
		await app.cache.clearReadCache('user-a');

		app.setReadCacheOwner('user-c');
		await afterPendingSaves(app, 'user-c');

		expect(await app.cache.loadRead('user-a', '/vehicles')).toBeUndefined();
	});

	test('a read made before the session is confirmed is saved once it is', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a', false);
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: ['fresh'] }));
		await app.apiClient.get('/vehicles');
		await new Promise(resolve => setTimeout(resolve, 50));
		await app.cache.saveRead('user-z', '/settings', { data: 'barrier' });
		expect(await app.cache.loadRead('user-a', '/vehicles')).toBeUndefined();

		app.setReadCacheOwner('user-a');

		expect(await savedBody('user-a', '/vehicles')).toEqual({ data: ['fresh'] });
	});

	test('a read made before the session turned out to be someone else is never saved', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a', false);
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: ['theirs'] }));
		await app.apiClient.get('/vehicles');

		app.setReadCacheOwner('user-b');
		await afterPendingSaves(app, 'user-b');

		expect(await app.cache.loadRead('user-a', '/vehicles')).toBeUndefined();
		expect(await app.cache.loadRead('user-b', '/vehicles')).toBeUndefined();
	});

	test('reads outside the list, and writes, are never saved', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'me' } }));
		await app.apiClient.get('/auth/me');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'v2' } }));
		await app.apiClient.post('/vehicles', { make: 'Mazda' });
		await afterPendingSaves(app, 'user-a');

		expect(await app.cache.loadRead('user-a', '/auth/me')).toBeUndefined();
		expect(await app.cache.loadRead('user-a', '/vehicles')).toBeUndefined();
	});

	test('a non-JSON response is passed through and not saved', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a');
		const csv = {
			ok: true,
			status: 200,
			headers: new Headers({ 'content-type': 'text/csv' })
		} as unknown as Response;
		mockFetch.mockResolvedValueOnce(csv);

		expect(await app.apiClient.get('/expenses')).toBe(csv);
		await afterPendingSaves(app, 'user-a');
		expect(await app.cache.loadRead('user-a', '/expenses')).toBeUndefined();
	});
});
