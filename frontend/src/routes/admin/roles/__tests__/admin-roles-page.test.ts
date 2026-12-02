import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';

const serverRules = vi.hoisted(() => vi.fn<() => Promise<PackedRules>>());
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));
vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: { roles: () => Promise.resolve([]), descriptors: () => Promise.resolve([]) }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/roles') } }));

const RolesPage = (await import('../+page.svelte')).default;

afterEach(cleanup);

describe('Roles page', () => {
	test('someone who manages roles gets the role editor', async () => {
		serverRules.mockResolvedValue(
			packRules([{ action: 'server.roles.manage', subject: 'all' }]) as PackedRules
		);
		render(RolesPage);
		expect(await screen.findByRole('region', { name: 'Roles' })).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Roles' })).toHaveAttribute('aria-current', 'page');
	});

	test('someone with another admin page is told this one is not theirs', async () => {
		serverRules.mockResolvedValue(
			packRules([{ action: 'server.users.read', subject: 'all' }]) as PackedRules
		);
		render(RolesPage);
		expect(await screen.findByTestId('not-admin')).toHaveTextContent(
			"Your role on this server doesn't include this page."
		);
		expect(screen.queryByRole('region', { name: 'Roles' })).toBeNull();
	});
});
