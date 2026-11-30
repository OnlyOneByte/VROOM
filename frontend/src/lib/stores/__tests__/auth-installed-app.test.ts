import { afterEach, describe, expect, it, vi } from 'vitest';
import { authStore } from '../auth.svelte';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function meOk(): Response {
	return new Response(
		JSON.stringify({
			success: true,
			data: {
				user: {
					id: 'alice',
					email: 'alice@example.com',
					displayName: 'Alice',
					createdAt: '2024-01-01T00:00:00Z',
					updatedAt: '2024-01-01T00:00:00Z'
				},
				session: { expiresAt: '2099-01-01' }
			}
		}),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	);
}

function runningAsInstalledApp(installed: boolean) {
	vi.spyOn(window, 'matchMedia').mockImplementation(
		query =>
			({
				matches: installed && query === '(display-mode: standalone)',
				media: query,
				addEventListener: () => {},
				removeEventListener: () => {}
			}) as unknown as MediaQueryList
	);
}

async function headersOfMe(): Promise<Record<string, string>> {
	mockFetch.mockResolvedValueOnce(meOk());
	await authStore.initialize();
	const [, init] = mockFetch.mock.calls.at(-1) as [string, globalThis.RequestInit];
	return (init.headers ?? {}) as Record<string, string>;
}

afterEach(() => {
	vi.restoreAllMocks();
	mockFetch.mockReset();
	authStore.clearUser();
});

describe('authStore tells the server when it runs as the installed app', () => {
	it('sends the installed-app header from the installed app', async () => {
		runningAsInstalledApp(true);
		expect(await headersOfMe()).toMatchObject({ 'X-Vroom-App': 'installed' });
	});

	it('sends no such header from a browser tab', async () => {
		runningAsInstalledApp(false);
		expect(await headersOfMe()).not.toHaveProperty('X-Vroom-App');
	});
});
