import { describe, expect, it, vi } from 'vitest';
import { authStore } from '../auth.svelte';

vi.mock('#lib/utils/push.ts', () => {
	throw new Error('Failed to fetch dynamically imported module');
});

const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('logout when the push code cannot load', () => {
	it('still signs out, without a push endpoint, and says why', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		authStore.setUser(
			{
				id: '1',
				email: 'test@example.com',
				displayName: 'Test User',
				createdAt: '2024-01-01T00:00:00Z',
				updatedAt: '2024-01-01T00:00:00Z'
			},
			'test-token'
		);
		mockFetch.mockResolvedValueOnce({
			ok: true,
			status: 200,
			headers: new Headers({ 'content-type': 'application/json' }),
			json: () => Promise.resolve({ success: true, data: null })
		});

		await authStore.logout();

		expect(authStore.isAuthenticated).toBe(false);
		const [url, init] = mockFetch.mock.calls[0] as [string, { body?: unknown }];
		expect(url).toContain('/auth/logout');
		expect(init.body ?? null).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
		warn.mockRestore();
	});
});
