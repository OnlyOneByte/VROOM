import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';
import { onWideScreen } from './wide-screen.ts';

const { serverRules } = vi.hoisted(() => ({ serverRules: vi.fn<() => Promise<PackedRules>>() }));

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL('http://localhost/dashboard') };
	}
}));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({
	fetchLastSyncTime: vi.fn(),
	startAutoSync: () => () => {}
}));

const Navigation = (await import('../Navigation.svelte')).default;
await import('../nav-overlays.ts');

const rulesFor = (...actions: string[]) =>
	packRules(actions.map(action => ({ action, subject: 'all' }))) as PackedRules;

async function openMore() {
	render(Navigation);
	await fireEvent.click(screen.getByRole('button', { name: 'More' }));
	return screen.findByRole('dialog', { name: 'More' }, { timeout: 5000 });
}

beforeEach(() => serverRules.mockReset());
afterEach(cleanup);

describe('the Admin entry under More', () => {
	onWideScreen();

	it('asks for permissions only when More opens, then shows Admin to an admin', async () => {
		serverRules.mockResolvedValue(rulesFor('server.users.read'));
		render(Navigation);
		expect(serverRules).not.toHaveBeenCalled();
		cleanup();

		const menu = await openMore();
		const admin = await within(menu).findByRole('link', { name: 'Admin' });
		expect(admin).toHaveAttribute('href', '/admin');
		expect(serverRules).toHaveBeenCalledTimes(1);
	});

	it('stays hidden for someone with no admin page', async () => {
		serverRules.mockResolvedValue(rulesFor('server.private_network.use'));
		const menu = await openMore();
		await vi.waitFor(() => expect(serverRules).toHaveBeenCalled());
		expect(within(menu).queryByRole('link', { name: 'Admin' })).toBeNull();
	});
});
