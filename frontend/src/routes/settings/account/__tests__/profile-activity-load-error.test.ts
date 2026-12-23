import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { chunkLoadOrder } from '../../../../test-utils/chunk-load-order.ts';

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
	getApiBaseUrl: () => 'https://api.example/api/v1',
	setReadCacheOwner: vi.fn()
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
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

async function pressRetry() {
	const retry = await screen.findByRole('button', { name: /Retry/ });
	retry.focus();
	await fireEvent.click(retry);
}

describe('Profile Recent activity', chunkLoadOrder, () => {
	test('a Retry that fails again keeps the error card and focus on Retry', async () => {
		render(ProfilePage);
		expect(await screen.findByText("Couldn't load Recent activity")).toBeInTheDocument();
		expect(screen.queryByRole('heading', { name: 'Recent activity' })).toBeNull();

		await pressRetry();

		await vi.waitFor(() => expect(mocks.requested).toBe(2));
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(screen.getByRole('button', { name: /Retry/ }))
		);
		expect(screen.getByText("Couldn't load Recent activity")).toBeInTheDocument();
	});

	test('a Retry that works shows the card and focuses its heading, even with Sessions failed too', async () => {
		authApi.getSessions.mockRejectedValueOnce(new Error('offline'));
		const main = document.body.appendChild(document.createElement('main'));
		render(ProfilePage, { target: main });
		await screen.findByText("Couldn't load Recent activity");
		await screen.findByText("Couldn't load your sessions");

		mocks.fails = false;
		const retries = screen.getAllByRole('button', { name: /Retry/ });
		const retry = retries[retries.length - 1]!;
		retry.focus();
		await fireEvent.click(retry);

		const heading = await screen.findByRole(
			'heading',
			{ name: 'Recent activity' },
			{ timeout: 3000 }
		);
		expect(screen.queryByText("Couldn't load Recent activity")).toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(heading));
		expect(mocks.requested).toBe(2);
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(1);
		main.remove();
	});
});
