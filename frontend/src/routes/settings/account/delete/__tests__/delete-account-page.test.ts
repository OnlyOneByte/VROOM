import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { User } from '#lib/types/index.ts';

const getDeletionPreview = vi.hoisted(() => vi.fn(() => new Promise<never>(() => {})));

vi.mock('#lib/services/auth-api.ts', () => ({
	authApi: { getDeletionPreview },
	ACCOUNT_DELETION_CONFIRMATION: 'DELETE'
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: { url: new URL('https://app.example/settings/account/delete') }
}));
vi.mock('#lib/utils/push.ts', () => ({
	releasePushForSignOut: () => Promise.resolve(null),
	deviceSubscriptionEndpoint: () => Promise.resolve(null)
}));

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const DeleteAccountPage = (await import('../+page.svelte')).default;

const USER: User = {
	id: 'u1',
	email: 'ada@example.com',
	displayName: 'Ada Lovelace',
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
};

afterEach(() => {
	cleanup();
	authStore.clearUser();
	vi.clearAllMocks();
});

describe('Settings › Account › Delete account', () => {
	test('starts the three steps at step 1 inside the shared form layout, while its counts load', () => {
		authStore.setUser({ ...USER });
		const { container } = render(DeleteAccountPage);
		const layout = container.querySelector('.max-w-2xl');
		expect(layout).not.toBeNull();
		expect(layout).toContainElement(screen.getByTestId('delete-account-flow'));
		expect(screen.getByRole('heading', { level: 1, name: 'Delete account' })).toBeInTheDocument();
		expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
		expect(screen.getByTestId('delete-account-counts-loading')).toBeInTheDocument();
		expect(getDeletionPreview).toHaveBeenCalledTimes(1);
	});

	test('the demo garage gets a line instead of the steps, and asks for nothing', () => {
		authStore.setUser({ ...USER, id: 'demo-garage', demo: true });
		render(DeleteAccountPage);
		expect(screen.getByTestId('delete-account-demo')).toHaveTextContent(
			"The demo garage can't be deleted."
		);
		expect(screen.queryByText('Step 1 of 3')).toBeNull();
		expect(getDeletionPreview).not.toHaveBeenCalled();
	});
});
