import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

const { mocks, authApi } = vi.hoisted(() => ({
	mocks: { fails: true, requested: 0 },
	authApi: {
		getLinkedAccounts: vi.fn(() => Promise.resolve([])),
		getProviders: vi.fn(() => Promise.resolve([])),
		getSessions: vi.fn(() => Promise.resolve([])),
		getAccountEvents: vi.fn(() => Promise.resolve([]))
	}
}));

vi.mock('$app/state', () => ({ page: { url: new URL('https://app.example/profile') } }));
vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));
vi.mock('#lib/services/api-client.ts', () => ({
	apiClient: { get: vi.fn() },
	getApiBaseUrl: () => 'https://api.example/api/v1'
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: { settings: null, downloadBackup: vi.fn() }
}));
vi.mock('#lib/components/profile/account-activity-card.svelte', async importOriginal => {
	mocks.requested += 1;
	if (mocks.fails) throw new Error('chunk failed to load');
	return importOriginal();
});

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const ProfilePage = (await import('../+page.svelte')).default;

beforeEach(() => {
	mocks.fails = true;
	mocks.requested = 0;
	authStore.setUser({
		id: 'u1',
		email: 'ada@example.com',
		displayName: 'Ada Lovelace',
		createdAt: '2024-03-15T12:00:00.000Z',
		updatedAt: '2024-03-15T12:00:00.000Z'
	});
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
});

describe('Profile Recent activity', () => {
	test('a failed card load shows the load-error card, and Retry loads the card', async () => {
		render(ProfilePage);

		expect(await screen.findByText("Couldn't load Recent activity")).toBeInTheDocument();
		expect(screen.queryByRole('heading', { name: 'Recent activity' })).toBeNull();

		mocks.fails = false;
		await fireEvent.click(screen.getByRole('button', { name: /Retry/ }));

		expect(
			await screen.findByRole('heading', { name: 'Recent activity' }, { timeout: 3000 })
		).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load Recent activity")).toBeNull();
		expect(mocks.requested).toBe(2);
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(1);
	});
});
