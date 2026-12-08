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
	return { ...client, cachedReads, cache };
}

async function savedBody(owner: string, url: string): Promise<unknown> {
	const { loadRead } = await import('#lib/utils/read-cache.ts');
	await vi.waitFor(async () => expect(await loadRead(owner, url)).toBeDefined());
	return (await loadRead(owner, url))?.body;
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
		app.setReadCacheOwner('user-a');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'v1' }] }));
		await app.apiClient.get('/vehicles');
		await savedBody('user-a', '/vehicles');

		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));
		const offline = await app.apiClient.get('/vehicles');

		expect(offline).toEqual([{ id: 'v1' }]);
		expect(app.cachedReads.since).toBeTypeOf('number');
	});

	test('a paginated list keeps its pagination offline', async () => {
		const app = await openApp();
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
		app.setReadCacheOwner('user-a');
		await app.cache.saveRead('user-a', '/vehicles', { data: ['old'] });
		mockFetch.mockResolvedValue(jsonResponse({ error: { message: 'boom' } }, 500));

		await expect(app.apiClient.get('/vehicles')).rejects.toMatchObject({ statusCode: 500 });
		expect(app.cachedReads.since).toBeNull();
	});

	test('another account never gets the saved data', async () => {
		const app = await openApp();
		await app.cache.saveRead('user-a', '/vehicles', { data: ['a'] });
		app.setReadCacheOwner('user-b');
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toThrow();
	});

	test('nothing is served after sign-out', async () => {
		const app = await openApp();
		await app.cache.saveRead('user-a', '/vehicles', { data: ['a'] });
		app.setReadCacheOwner(null);
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		await expect(app.apiClient.get('/vehicles')).rejects.toThrow();
	});

	test('a read made before the session is confirmed is saved once it is', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a', false);
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: ['fresh'] }));
		await app.apiClient.get('/vehicles');
		await new Promise(resolve => setTimeout(resolve, 20));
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
		await new Promise(resolve => setTimeout(resolve, 20));

		expect(await app.cache.loadRead('user-a', '/vehicles')).toBeUndefined();
		expect(await app.cache.loadRead('user-b', '/vehicles')).toBeUndefined();
	});

	test('reads outside the list are never saved', async () => {
		const app = await openApp();
		app.setReadCacheOwner('user-a');
		mockFetch.mockResolvedValueOnce(jsonResponse({ data: { id: 'me' } }));
		await app.apiClient.get('/auth/me');
		await new Promise(resolve => setTimeout(resolve, 20));

		expect(await app.cache.loadRead('user-a', '/auth/me')).toBeUndefined();
	});
});
