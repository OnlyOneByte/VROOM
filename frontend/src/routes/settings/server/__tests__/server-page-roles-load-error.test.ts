import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';

vi.mock('#lib/services/signup-api.ts', () => ({
	signupApi: {
		serverRules: () =>
			Promise.resolve(
				packRules(
					['server.signup.manage', 'server.roles.manage'].map(action => ({
						action,
						subject: 'all'
					}))
				)
			),
		getSettings: () =>
			Promise.resolve({
				mode: 'invite',
				modeLocked: false,
				allowedDomains: [],
				domainsLocked: false
			}),
		listInvites: () => Promise.resolve([]),
		listPending: () => Promise.resolve([])
	}
}));
vi.mock('#lib/components/settings/roles/ServerRolesCard.svelte', () => {
	throw new Error('chunk failed to load');
});
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const ServerPage = (await import('../+page.svelte')).default;

afterEach(cleanup);

describe('Server settings page', () => {
	test('a role editor that fails to load says so and offers Retry', async () => {
		render(ServerPage);

		expect(await screen.findByText("Couldn't load the role editor")).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
	});
});
