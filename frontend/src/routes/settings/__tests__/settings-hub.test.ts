import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { packRules } from '@casl/ability/extra';
import type { User, UserProviderInfo, UserSettings } from '#lib/types/index.ts';
import type { PackedRules } from '#lib/utils/permissions.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { fakeSettingsState, settingsStoreFake } from './settings-store-fake.svelte.ts';

type Nav = { type: string; from?: { url: URL } | null; to?: { url: URL } | null };

const { page, goto, replaceQuery, showError, getProviders, serverRules, navigated } = vi.hoisted(
	() => ({
		page: { url: new URL('https://app.example/settings') },
		goto: vi.fn(async () => {}),
		replaceQuery: vi.fn(async () => {}),
		showError: vi.fn<(message: string) => void>(),
		getProviders: vi.fn<(domain?: string) => Promise<UserProviderInfo[]>>(),
		serverRules: vi.fn<() => Promise<PackedRules>>(async () => []),
		navigated: { callbacks: [] as ((nav: Nav) => void)[] }
	})
);

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page }));
vi.mock('$app/navigation', () => ({
	goto,
	afterNavigate: (callback: (nav: Nav) => void) => navigated.callbacks.push(callback)
}));
vi.mock('#lib/utils/url-state.ts', () => ({ replaceQuery }));
vi.mock('#lib/stores/settings.svelte.ts', async () => ({
	settingsStore: (await import('./settings-store-fake.svelte.ts')).settingsStoreFake
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: vi.fn(),
		dismissToast: vi.fn()
	}
}));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: (domain?: string) => getProviders(domain) }
}));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));
vi.mock('#lib/components/settings/sections/LookAndUnitsSection.svelte', async () => ({
	default: (await import('./SettingsChildStub.svelte')).default
}));

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const SettingsLayout = (await import('../+layout.svelte')).default;
const HubPage = (await import('../+page.svelte')).default;
await Promise.all([
	import('#lib/components/settings/SettingsAside.svelte'),
	import('#lib/components/settings/SettingsNav.svelte'),
	import('#lib/components/settings/SettingsSearchResults.svelte'),
	import('#lib/components/settings/settings-anchor.ts')
]);

vi.setConfig({ testTimeout: 30_000 });

const USER: User = {
	id: 'u1',
	email: 'ada@example.com',
	displayName: 'Ada Lovelace',
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
};

const SETTINGS = {
	unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
	currencyUnit: 'EUR',
	syncInactivityMinutes: 15
} as UserSettings;

const child = createRawSnippet(() => ({ render: () => '<p data-testid="section">section</p>' }));

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount(path = '/settings') {
	page.url = new URL(`https://app.example${path}`);
	const result = render(SettingsLayout, { props: { children: child } });
	const lazy = { timeout: 15_000 };
	await waitFor(() => expect(screen.queryByTestId('settings-aside-loading')).toBeNull(), lazy);
	await waitFor(() => expect(screen.queryByTestId('settings-list-loading')).toBeNull(), lazy);
	await settle();
	return result;
}

const search = () => screen.getByRole('combobox', { name: 'Search settings' });
const nav = () => within(screen.getByRole('navigation', { name: 'Settings sections' }));

beforeEach(() => {
	vi.clearAllMocks();
	navigated.callbacks = [];
	fakeSettingsState.settings = null;
	fakeSettingsState.error = null;
	settingsStoreFake.load.mockImplementation(async () => {
		fakeSettingsState.settings = { ...SETTINGS };
	});
	authStore.setUser({ ...USER });
	getProviders.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
	history.replaceState(null, '', '/');
	vi.mocked(window.matchMedia).mockImplementation(
		() =>
			({
				matches: false,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn()
			}) as unknown as MediaQueryList
	);
});

describe('Settings hub', () => {
	test('loads settings and storage once, and lists each section with a one-line summary', async () => {
		await mount();
		expect(settingsStoreFake.load).toHaveBeenCalledOnce();
		expect(getProviders).toHaveBeenCalledWith('storage');
		expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();

		const look = nav().getByRole('link', { name: /^Look and units/ });
		expect(look).toHaveAttribute('href', '/settings/display');
		expect(look).toHaveTextContent('Kilometers · EUR');
		expect(nav().getByRole('link', { name: /^Your data/ })).toHaveTextContent(
			'Export · Backups: not set up'
		);
		expect(nav().getByRole('link', { name: /^Connections/ })).toHaveAttribute(
			'href',
			'/settings/connections'
		);
		expect(nav().getByRole('link', { name: /^Community comparisons/ })).toHaveTextContent('Off');
		const place = nav().getByRole('link', { name: /^Location/ });
		expect(place).toHaveAttribute('href', '/settings/location');
		expect(place).toHaveTextContent('Off');
	});

	test('the Location row names the precision once tagging is on', async () => {
		settingsStoreFake.load.mockImplementation(async () => {
			fakeSettingsState.settings = {
				...SETTINGS,
				locationEnabled: true,
				locationPrecision: 'approx'
			};
		});
		await mount();
		expect(nav().getByRole('link', { name: /^Location/ })).toHaveTextContent(
			'Tagging on · About 1 km'
		);
	});

	test('the account row leads to Account with the name and email', async () => {
		await mount();
		const account = screen.getByTestId('settings-account-row');
		expect(account).toHaveAttribute('href', '/settings/account');
		expect(account).toHaveTextContent('Ada Lovelace');
		expect(account).toHaveTextContent('ada@example.com');
	});

	test('the storage summary names the storage, or says it could not check', async () => {
		getProviders.mockResolvedValue([
			{ id: 'p1', displayName: 'Family Drive' },
			{ id: 'p2', displayName: 'Office S3' }
		] as UserProviderInfo[]);
		await mount();
		expect(nav().getByRole('link', { name: /^Your data/ })).toHaveTextContent(
			'Backups: Family Drive · Office S3'
		);
		cleanup();

		getProviders.mockRejectedValue(new Error('offline'));
		await mount();
		await waitFor(() =>
			expect(nav().getByRole('link', { name: /^Your data/ })).toHaveTextContent(
				'Backups: couldn’t check'
			)
		);
	});

	test('in the demo garage nothing asks for storage, and there is no Sign out or placeholder email', async () => {
		authStore.setUser({ ...USER, demo: true, email: 'demo-garage@vroom.invalid' });
		await mount();
		expect(getProviders).not.toHaveBeenCalled();
		expect(nav().getByRole('link', { name: /^Your data/ })).toHaveTextContent(
			'not part of the demo'
		);
		expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
		expect(screen.queryByText(/@vroom\.invalid/)).toBeNull();
		expect(screen.getByText('Leave the demo from the banner above')).toBeInTheDocument();
	});

	test('hides Community comparisons when the server has them off', async () => {
		settingsStoreFake.load.mockImplementation(async () => {
			fakeSettingsState.settings = { ...SETTINGS, communityStatsMode: 'off' };
		});
		await mount();
		expect(nav().queryByRole('link', { name: /^Community comparisons/ })).toBeNull();
	});

	test('only someone with an admin page to open sees the Admin row', async () => {
		await mount();
		expect(screen.queryByTestId('settings-server-link')).toBeNull();
		cleanup();

		serverRules.mockResolvedValueOnce(
			packRules([{ action: 'server.users.read', subject: 'all' }]) as PackedRules
		);
		await mount();
		expect(screen.getByTestId('settings-server-link')).toHaveAttribute('href', '/admin');
	});

	test('Sign out signs out, a failure says so, and a sign-out in flight cannot be sent twice', async () => {
		let finish = () => {};
		const logout = vi
			.spyOn(authStore, 'logout')
			.mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)))
			.mockRejectedValueOnce(new ApiError('down', 500));
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
		await settle();
		const busy = screen.getByRole('button', { name: /Signing out/ });
		expect(busy).toBeDisabled();
		await vi.waitFor(() => expect(logout).toHaveBeenCalledOnce());
		await fireEvent.click(busy);
		expect(logout).toHaveBeenCalledOnce();
		finish();

		await fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
		await vi.waitFor(() =>
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("Couldn't sign out"))
		);
		logout.mockRestore();
	});

	test('on a phone a section page loads no list; it shows only the search and the section', async () => {
		await mount('/settings/data');
		expect(screen.queryByRole('heading', { level: 1, name: 'Settings' })).toBeNull();
		expect(screen.getByTestId('section')).toBeInTheDocument();
		expect(search()).toBeInTheDocument();
		expect(screen.queryByRole('navigation', { name: 'Settings sections' })).toBeNull();
		expect(getProviders).not.toHaveBeenCalled();
	});

	test('from lg a section page shows the list beside it and marks itself current', async () => {
		vi.mocked(window.matchMedia).mockImplementation(
			query =>
				({
					matches: query.includes('1024px'),
					addEventListener: vi.fn(),
					removeEventListener: vi.fn()
				}) as unknown as MediaQueryList
		);
		await mount('/settings/data');
		expect(nav().getByRole('link', { name: /^Your data/ })).toHaveAttribute('aria-current', 'page');
		expect(nav().getByRole('link', { name: /^Look and units/ })).not.toHaveAttribute(
			'aria-current'
		);
	});
});

describe('Settings search', () => {
	test('finds a setting by a word it does not show, and hides the list meanwhile', async () => {
		await mount();
		await fireEvent.input(search(), { target: { value: 'gallons' } });
		const results = await screen.findByRole(
			'listbox',
			{ name: 'Matching settings' },
			{ timeout: 15_000 }
		);
		expect(
			within(results)
				.getAllByRole('option')
				.map(o => o.textContent?.trim())
		).toEqual(['Distance and fuel units Look and units']);
		expect(search()).toHaveAttribute('aria-expanded', 'true');
		expect(screen.queryByRole('navigation', { name: 'Settings sections' })).toBeNull();
	});

	test('arrow keys move through results, Enter opens one at its setting, and Escape clears', async () => {
		await mount();
		await fireEvent.input(search(), { target: { value: 'backup' } });
		const options = await screen.findAllByRole('option', {}, { timeout: 15_000 });
		expect(options.length).toBeGreaterThan(1);
		expect(options[0]).toHaveAttribute('aria-selected', 'true');
		expect(search()).toHaveAttribute('aria-activedescendant', options[0]?.id);

		await fireEvent.keyDown(search(), { key: 'ArrowDown' });
		expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
		await fireEvent.keyDown(search(), { key: 'ArrowUp' });
		await fireEvent.keyDown(search(), { key: 'Enter' });
		await settle();
		expect(goto).toHaveBeenCalledWith('/settings/data#export');

		await fireEvent.keyDown(search(), { key: 'Escape' });
		expect(search()).toHaveValue('');
		expect(screen.queryByRole('listbox')).toBeNull();
	});

	test('Enter on the setting the page is already at still moves focus to it', async () => {
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = vi.fn();
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				disconnect() {}
			}
		);
		history.replaceState(null, '', '/settings/display#currency');
		const target = document.createElement('input');
		target.id = 'currency';
		document.body.append(target);
		try {
			await mount('/settings/display');
			await fireEvent.input(search(), { target: { value: 'currency' } });
			await screen.findByRole('option', { name: /Currency/ }, { timeout: 15_000 });
			await fireEvent.keyDown(search(), { key: 'Enter' });
			await waitFor(() => expect(target).toHaveFocus());
			expect(goto).toHaveBeenCalledWith('/settings/display#currency');
		} finally {
			target.remove();
			vi.unstubAllGlobals();
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('Enter on another setting of the same page leaves landing to the layout', async () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		history.replaceState(null, '', '/settings/display#currency');
		const target = document.createElement('div');
		target.id = 'units';
		target.tabIndex = -1;
		document.body.append(target);
		try {
			await mount('/settings/display');
			await fireEvent.input(search(), { target: { value: 'gallons' } });
			await screen.findByRole('option', { name: /Distance and fuel units/ }, { timeout: 15_000 });
			await fireEvent.keyDown(search(), { key: 'Enter' });
			await settle();
			expect(goto).toHaveBeenCalledWith('/settings/display#units');
			expect(target).not.toHaveFocus();
			expect(scrollIntoView).not.toHaveBeenCalled();
		} finally {
			target.remove();
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('a malformed anchor in the URL does not stop a result from opening', async () => {
		history.replaceState(null, '', '/settings/display#%');
		await mount('/settings/display');
		for (const callback of navigated.callbacks) callback({ type: 'link' });
		await fireEvent.input(search(), { target: { value: 'currency' } });
		await screen.findByRole('option', { name: /Currency/ }, { timeout: 15_000 });
		await fireEvent.keyDown(search(), { key: 'Enter' });
		await settle();
		expect(goto).toHaveBeenCalledWith('/settings/display#currency');
	});

	test('a click opens the result, and the search stays in the URL so Back finds it again', async () => {
		await mount();
		await fireEvent.input(search(), { target: { value: 'calendar' } });
		await fireEvent.click(
			await screen.findByRole('option', { name: /Calendar link/ }, { timeout: 15_000 })
		);
		await settle();
		expect(replaceQuery).toHaveBeenCalledWith({ q: 'calendar' }, page.url);
		expect(goto).toHaveBeenCalledWith('/settings/connections#calendar-feed');
	});

	test('typing writes the search to the URL after a pause, without a history entry per key', async () => {
		await mount();
		vi.useFakeTimers();
		try {
			await fireEvent.input(search(), { target: { value: 'curr' } });
			await fireEvent.input(search(), { target: { value: 'currency' } });
			expect(replaceQuery).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(400);
			expect(replaceQuery).toHaveBeenCalledExactlyOnceWith({ q: 'currency' }, page.url);
		} finally {
			vi.useRealTimers();
		}
	});

	test('coming back to ?q= shows the same results', async () => {
		await mount('/settings?q=currency');
		expect(search()).toHaveValue('currency');
		expect(
			await screen.findByRole('option', { name: /Currency/ }, { timeout: 15_000 })
		).toBeInTheDocument();
	});

	test('says what to try when nothing matches, and offers Admin only to admins', async () => {
		await mount();
		await fireEvent.input(search(), { target: { value: 'zzz' } });
		expect(await screen.findByRole('status', {}, { timeout: 15_000 })).toHaveTextContent(
			'No settings match “zzz”.'
		);
		await fireEvent.input(search(), { target: { value: 'roles' } });
		expect(screen.getByRole('status')).toHaveTextContent('No settings match “roles”.');
	});
});

describe('Settings anchors', () => {
	test('a link with an anchor lands on that setting once it appears', async () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				disconnect() {}
			}
		);
		history.replaceState(null, '', '/settings/connections#install');
		try {
			await mount('/settings/connections');
			for (const callback of navigated.callbacks) callback({ type: 'link' });
			const target = document.createElement('div');
			target.id = 'install';
			target.tabIndex = -1;
			document.body.append(target);
			await waitFor(() => expect(target).toHaveFocus());
			expect(scrollIntoView.mock.contexts[0]).toBe(target);
			target.remove();
		} finally {
			vi.unstubAllGlobals();
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('Back does not pull the page to the anchor, so the restored scroll stays', async () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		history.replaceState(null, '', '/settings/connections#install');
		try {
			await mount('/settings/connections');
			for (const callback of navigated.callbacks) callback({ type: 'popstate' });
			const target = document.createElement('div');
			target.id = 'install';
			document.body.append(target);
			await settle();
			expect(scrollIntoView).not.toHaveBeenCalled();
			target.remove();
		} finally {
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('typing in the search (only ?q= changes) never pulls focus back to the page anchor', async () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		history.replaceState(null, '', '/settings/display?q=curr#currency');
		const target = document.createElement('input');
		target.id = 'currency';
		document.body.append(target);
		try {
			await mount('/settings/display');
			const from = { url: new URL('https://app.example/settings/display#currency') };
			const to = { url: new URL('https://app.example/settings/display?q=curr#currency') };
			for (const callback of navigated.callbacks) callback({ type: 'goto', from, to });
			await settle();
			expect(scrollIntoView).not.toHaveBeenCalled();
			expect(target).not.toHaveFocus();
		} finally {
			target.remove();
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test.each([
		['#settings-account', '/settings/account'],
		['#settings-storage', '/settings/storage'],
		['#settings-app', '/settings/connections'],
		['#settings-ai-helpers', '/settings/ai']
	])('an old section link /settings%s forwards to its page', async (hash, target) => {
		history.replaceState(null, '', `/settings${hash}`);
		render(HubPage);
		await settle();
		expect(goto).toHaveBeenCalledWith(target, { replace: true });
	});

	test.each([
		['#settings-connections', '/settings/storage'],
		['#settings-ai', '/settings/ai'],
		['#receipt-scanning', '/settings/ai#receipt-scanning'],
		['#settings-data', '/settings/data#export'],
		['#business-mileage-rate', '/settings/display#business-mileage-rate'],
		['#community-comparisons', '/settings/community#community-comparisons'],
		['#calendar-feed', '/settings/connections#calendar-feed']
	])('an old link to /settings%s goes to its new page', async (hash, target) => {
		history.replaceState(null, '', `/settings${hash}`);
		render(HubPage);
		await settle();
		expect(goto).toHaveBeenCalledWith(target, { replace: true });
	});
});
