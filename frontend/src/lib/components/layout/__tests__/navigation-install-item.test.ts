import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { onWideScreen } from './wide-screen.ts';

const { location, pwa, gotoDynamic } = vi.hoisted(() => ({
	location: { path: '/dashboard' },
	pwa: {
		installed: false,
		state: { canInstall: false, isInstalled: false, isStandalone: false },
		promptInstall: vi.fn<() => Promise<boolean>>()
	},
	gotoDynamic: vi.fn<(path: string) => Promise<void>>()
}));

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL(`http://localhost${location.path}`) };
	}
}));
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({
	fetchLastSyncTime: vi.fn(),
	startAutoSync: () => () => {}
}));
vi.mock('#lib/utils/pwa.ts', () => ({
	isInstalledApp: () => pwa.installed,
	promptInstall: () => pwa.promptInstall(),
	pwaInstallState: pwa.state
}));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic }));

const Navigation = (await import('../Navigation.svelte')).default;
await import('../nav-overlays.ts');

async function openMore() {
	render(Navigation);
	await fireEvent.click(screen.getByRole('button', { name: 'More' }));
	return screen.findByRole('dialog', { name: 'More' }, { timeout: 5000 });
}

beforeEach(() => {
	location.path = '/dashboard';
	pwa.installed = false;
	Object.assign(pwa.state, { canInstall: false, isInstalled: false, isStandalone: false });
	pwa.promptInstall.mockReset();
	gotoDynamic.mockReset().mockResolvedValue();
});
afterEach(cleanup);

describe('Install app under More', () => {
	onWideScreen();

	it('opens the browser install dialog when the browser offers one', async () => {
		pwa.state.canInstall = true;
		pwa.promptInstall.mockResolvedValue(true);
		const menu = await openMore();
		await fireEvent.click(within(menu).getByRole('button', { name: 'Install app' }));
		await vi.waitFor(() => expect(pwa.promptInstall).toHaveBeenCalledTimes(1));
		expect(gotoDynamic).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'More' }));
		const reopened = await screen.findByRole('dialog', { name: 'More' });
		expect(within(reopened).queryByRole('button', { name: 'Install app' })).toBeNull();
	});

	it('otherwise goes to the install steps in Settings', async () => {
		const menu = await openMore();
		await fireEvent.click(within(menu).getByRole('button', { name: 'Install app' }));
		await vi.waitFor(() =>
			expect(gotoDynamic).toHaveBeenCalledWith('/settings/connections#install')
		);
		expect(pwa.promptInstall).not.toHaveBeenCalled();
	});

	it('is hidden when VROOM already runs installed', async () => {
		pwa.installed = true;
		const menu = await openMore();
		expect(within(menu).getByRole('link', { name: 'Settings' })).toBeInTheDocument();
		expect(within(menu).queryByRole('button', { name: 'Install app' })).toBeNull();
	});

	it('is hidden once the browser reports the install', async () => {
		pwa.state.isInstalled = true;
		const menu = await openMore();
		expect(within(menu).queryByRole('button', { name: 'Install app' })).toBeNull();
	});
});

describe('one current page in the menu', () => {
	onWideScreen();

	const current = (menu: HTMLElement) =>
		[...menu.querySelectorAll('[aria-current="page"]')].map(item => item.textContent?.trim());

	it('the install steps page marks only Settings', async () => {
		location.path = '/settings/connections';
		expect(current(await openMore())).toEqual(['Settings']);
	});

	it('the account page marks only Account, not Settings too', async () => {
		location.path = '/settings/account';
		expect(current(await openMore())).toEqual(['Account']);
	});

	it('a page that only shares a prefix marks nothing', async () => {
		location.path = '/tripsheet';
		expect(current(await openMore())).toEqual([]);
	});
});
