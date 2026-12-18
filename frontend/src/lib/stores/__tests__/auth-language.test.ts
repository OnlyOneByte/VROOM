import { afterEach, describe, expect, it, vi } from 'vitest';

const { applyLanguage } = vi.hoisted(() => ({
	applyLanguage: vi.fn<(choice: string | null | undefined) => string>(() => 'unchanged')
}));

vi.mock('#lib/utils/language.ts', () => ({ applyLanguage }));

const { authStore } = await import('../auth.svelte');

const mockFetch = vi.fn();
global.fetch = mockFetch;

function me(extra: Record<string, unknown>): Response {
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
				session: { expiresAt: '2099-01-01' },
				...extra
			}
		}),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	);
}

afterEach(() => {
	mockFetch.mockReset();
	applyLanguage.mockClear();
	authStore.clearUser();
});

describe('authStore applies the account language', () => {
	it.each([['es'], [null]])('applies %s from the session check', async language => {
		mockFetch.mockResolvedValueOnce(me({ language }));
		await authStore.initialize();
		expect(applyLanguage).toHaveBeenCalledWith(language);
	});

	it('puts the demo on the browser language', async () => {
		mockFetch.mockResolvedValueOnce(me({ demo: true, language: 'es' }));
		await authStore.initialize();
		expect(applyLanguage).toHaveBeenCalledWith(null);
	});

	it('puts a signed-out visitor on the browser language', async () => {
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ success: false, message: 'No session found' }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			})
		);
		await authStore.initialize();
		expect(applyLanguage).toHaveBeenCalledWith(null);
	});

	it('leaves the language alone when the server cannot be reached', async () => {
		mockFetch.mockRejectedValueOnce(new TypeError('offline'));
		await authStore.initialize();
		expect(applyLanguage).not.toHaveBeenCalled();
	});
});
