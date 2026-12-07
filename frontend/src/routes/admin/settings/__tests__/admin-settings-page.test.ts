import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';
import type { PendingAccount, ServerInvite, SignupSettings } from '#lib/services/signup-api.ts';

const api = vi.hoisted(() => ({
	serverRules: vi.fn<() => Promise<PackedRules>>(),
	getSettings: vi.fn<() => Promise<SignupSettings>>(),
	updateSettings: vi.fn<(c: Partial<SignupSettings>) => Promise<SignupSettings>>(),
	listInvites: vi.fn<() => Promise<ServerInvite[]>>(),
	createInvite: vi.fn<(email: string, days: number) => Promise<ServerInvite>>(),
	revokeInvite: vi.fn<(id: string) => Promise<ServerInvite>>(),
	listPending: vi.fn<() => Promise<PendingAccount[]>>(),
	approve: vi.fn<(id: string) => Promise<void>>(),
	reject: vi.fn<(id: string) => Promise<void>>()
}));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: api }));
vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: { roles: () => Promise.resolve([]), descriptors: () => Promise.resolve([]) }
}));
const environment = vi.hoisted(() =>
	vi.fn<() => Promise<{ name: string; state: 'set' | 'not_set' | 'on' | 'off' }[]>>()
);
const features = vi.hoisted(() => ({
	current: {
		communityStats: { mode: 'local' as 'off' | 'local', locked: false },
		communityCollector: { enabled: false, url: null as string | null },
		demoGarage: { enabled: false, locked: false }
	}
}));
const changeFeatures = vi.hoisted(() => vi.fn());
const network = vi.hoisted(() => ({
	current: { locked: false, narrowed: false } as {
		locked: boolean;
		lockedBy?: string | null;
		narrowed: boolean;
		entries?: string[];
	}
}));
const changePrivateNetwork = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/admin-api.ts', () => ({
	adminApi: {
		serverSettings: async () => ({
			environment: await environment(),
			features: features.current,
			privateNetwork: network.current
		}),
		changeFeatures,
		changePrivateNetwork
	}
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/settings') } }));
const showSuccess = vi.fn();
const showError = vi.fn();
const addNotification = vi.fn();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showSuccess, showError, addNotification }
}));

const ServerPage = (await import('../+page.svelte')).default;

const ADMIN = packRules([{ action: 'server.signup.manage', subject: 'all' }]) as PackedRules;
const SETTINGS: SignupSettings = {
	mode: 'invite',
	modeLocked: false,
	allowedDomains: [],
	domainsLocked: false
};
const INVITE: ServerInvite = {
	id: 'i1',
	email: 'sam@example.com',
	status: 'active',
	createdAt: '2026-11-20T12:00:00.000Z',
	expiresAt: '2026-11-27T12:00:00.000Z',
	usedAt: null,
	revokedAt: null
};

beforeEach(() => {
	vi.clearAllMocks();
	api.serverRules.mockResolvedValue(ADMIN);
	api.getSettings.mockResolvedValue(SETTINGS);
	api.updateSettings.mockImplementation(async c => ({ ...SETTINGS, ...c }));
	api.listInvites.mockResolvedValue([]);
	api.listPending.mockResolvedValue([]);
	environment.mockResolvedValue([]);
	features.current = {
		communityStats: { mode: 'local', locked: false },
		communityCollector: { enabled: false, url: null },
		demoGarage: { enabled: false, locked: false }
	};
	network.current = { locked: false, narrowed: false };
});
afterEach(cleanup);

describe('Server settings private network list', () => {
	const rulesWith = (...actions: string[]) =>
		packRules(actions.map(action => ({ action, subject: 'all' }))) as PackedRules;

	test('saving a list sends one entry per line and says so', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		changePrivateNetwork.mockResolvedValue({
			environment: [],
			features: features.current,
			privateNetwork: { locked: false, narrowed: true, entries: ['10.0.0.5', 'nas.lan:5000'] }
		});
		render(ServerPage);
		const field = await screen.findByLabelText('Allowed addresses');
		const save = screen.getByRole('button', { name: 'Save list' });
		expect(save).toBeDisabled();
		await fireEvent.input(field, { target: { value: ' 10.0.0.5\n\nnas.lan:5000 ' } });
		await fireEvent.click(save);
		await waitFor(() =>
			expect(changePrivateNetwork).toHaveBeenCalledWith(['10.0.0.5', 'nas.lan:5000'])
		);
		expect(showSuccess).toHaveBeenCalledWith('Private network list saved');
		expect(await screen.findByText('Limited to the list below.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Save list' })).toBeDisabled();
	});

	test('a saved list can go back to following the environment', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		network.current = { locked: false, narrowed: true, entries: ['10.0.0.5'] };
		changePrivateNetwork.mockResolvedValue({
			environment: [],
			features: features.current,
			privateNetwork: { locked: false, narrowed: false }
		});
		render(ServerPage);
		expect(await screen.findByLabelText('Allowed addresses')).toHaveValue('10.0.0.5');
		await fireEvent.click(screen.getByRole('button', { name: 'Follow the environment' }));
		await waitFor(() => expect(changePrivateNetwork).toHaveBeenCalledWith(null));
		expect(await screen.findByText('Follows the environment.')).toBeInTheDocument();
	});

	test('a list the environment sets is locked and says where', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		network.current = {
			locked: true,
			lockedBy: 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS',
			narrowed: false
		};
		render(ServerPage);
		const card = await screen.findByTestId('private-network');
		expect(
			within(card).getByText('Set by BLOCK_PRIVATE_PROVIDER_ENDPOINTS on the server.')
		).toBeInTheDocument();
		expect(within(card).queryByRole('textbox')).toBeNull();
	});

	test('while the list saves, its buttons keep focus and wait', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		network.current = { locked: false, narrowed: true, entries: ['10.0.0.5'] };
		let finish = (_: unknown) => {};
		changePrivateNetwork.mockImplementation(() => new Promise(resolve => (finish = resolve)));
		render(ServerPage);
		const follow = await screen.findByRole('button', { name: 'Follow the environment' });
		follow.focus();
		await fireEvent.click(follow);
		expect(follow).toHaveAttribute('aria-disabled', 'true');
		expect(follow).toHaveFocus();
		expect(screen.getByRole('status')).toHaveTextContent('Saving…');
		await fireEvent.click(follow);
		expect(changePrivateNetwork).toHaveBeenCalledTimes(1);
		finish({
			environment: [],
			features: features.current,
			privateNetwork: { locked: false, narrowed: false }
		});
		expect(await screen.findByText('Follows the environment.')).toBeInTheDocument();
		await waitFor(() => expect(screen.getByLabelText('Allowed addresses')).toHaveFocus());
		expect(screen.queryByRole('status')).toBeNull();
	});

	test('a role that cannot change server settings sees it read-only', async () => {
		api.serverRules.mockResolvedValue(
			rulesWith('server.settings.read', 'server.private_network.use')
		);
		network.current = { locked: false, narrowed: true };
		render(ServerPage);
		const card = await screen.findByTestId('private-network');
		expect(within(card).getByText('Limited to a saved list.')).toBeInTheDocument();
		expect(within(card).queryByRole('textbox')).toBeNull();
		expect(within(card).queryByRole('button')).toBeNull();
	});

	test('a saved list says when it cannot apply until ADMIN_EMAILS is set', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		network.current = { locked: false, narrowed: true, entries: ['10.0.0.5'] };
		render(ServerPage);
		const card = await screen.findByTestId('private-network');
		expect(within(card).getByTestId('private-network-blocked')).toHaveTextContent(
			'takes effect only once ADMIN_EMAILS is set'
		);
		cleanup();
		environment.mockResolvedValue([{ name: 'ADMIN_EMAILS', state: 'set' }]);
		render(ServerPage);
		const withAdmins = await screen.findByTestId('private-network');
		expect(within(withAdmins).queryByTestId('private-network-blocked')).toBeNull();
	});
});

describe('Server settings features', () => {
	const rulesWith = (...actions: string[]) =>
		packRules(actions.map(action => ({ action, subject: 'all' }))) as PackedRules;

	test('turning the demo garage on saves it and says so', async () => {
		api.serverRules.mockResolvedValue(
			rulesWith('server.signup.manage', 'server.settings.read', 'server.settings.write')
		);
		changeFeatures.mockResolvedValue({
			environment: [],
			features: { ...features.current, demoGarage: { enabled: true, locked: false } },
			privateNetwork: network.current
		});
		render(ServerPage);
		const demo = await screen.findByRole('switch', { name: 'Demo garage' });
		expect(demo).toHaveAttribute('aria-checked', 'false');
		await fireEvent.click(demo);
		await waitFor(() => expect(changeFeatures).toHaveBeenCalledWith({ demoGarage: true }));
		await waitFor(() => expect(demo).toHaveAttribute('aria-checked', 'true'));
		expect(showSuccess).toHaveBeenCalledWith('Demo garage turned on. It is ready in a moment.');
	});

	test('a failed change leaves the switch as it was', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		changeFeatures.mockRejectedValue(new Error('offline'));
		render(ServerPage);
		const stats = await screen.findByRole('switch', { name: 'Community stats' });
		expect(stats).toHaveAttribute('aria-checked', 'true');
		await fireEvent.click(stats);
		await waitFor(() => expect(changeFeatures).toHaveBeenCalledWith({ communityStats: 'off' }));
		await waitFor(() => expect(stats).toHaveAttribute('aria-checked', 'true'));
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('a setting the environment sets is locked and says where', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		features.current = {
			communityStats: { mode: 'off', locked: true },
			communityCollector: { enabled: false, url: null },
			demoGarage: { enabled: false, locked: false }
		};
		render(ServerPage);
		const stats = await screen.findByRole('switch', { name: 'Community stats' });
		expect(stats).toBeDisabled();
		expect(screen.getByText('Set by COMMUNITY_STATS on the server.')).toBeInTheDocument();
		expect(screen.getByRole('switch', { name: 'Demo garage' })).toBeEnabled();
	});

	test('a role that may only see settings sees the switches read-only', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read'));
		render(ServerPage);
		expect(await screen.findByRole('switch', { name: 'Demo garage' })).toBeDisabled();
		expect(
			screen.getByText('Your role can see these settings but not change them.')
		).toBeInTheDocument();
	});

	test('while a change saves, it says so and both switches wait', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		let finish = (_: unknown) => {};
		changeFeatures.mockImplementation(() => new Promise(resolve => (finish = resolve)));
		render(ServerPage);
		const demo = await screen.findByRole('switch', { name: 'Demo garage' });
		const stats = screen.getByRole('switch', { name: 'Community stats' });
		demo.focus();
		await fireEvent.click(demo);
		expect(await screen.findByRole('status')).toHaveTextContent('Saving…');
		expect(demo).toHaveAttribute('aria-disabled', 'true');
		expect(stats).toHaveAttribute('aria-disabled', 'true');
		expect(demo).toHaveFocus();
		await fireEvent.click(stats);
		expect(changeFeatures).toHaveBeenCalledTimes(1);
		finish({
			environment: [],
			features: { ...features.current, demoGarage: { enabled: true, locked: false } },
			privateNetwork: network.current
		});
		await waitFor(() => expect(demo).toHaveAttribute('aria-disabled', 'false'));
		expect(screen.queryByRole('status')).toBeNull();
	});

	test('features show a placeholder while loading, and stay when sign-up settings fail', async () => {
		api.serverRules.mockResolvedValue(
			rulesWith('server.signup.manage', 'server.settings.read', 'server.settings.write')
		);
		api.getSettings.mockRejectedValue(new Error('offline'));
		let respond = (_: { name: string; state: 'set' }[]) => {};
		environment.mockImplementation(() => new Promise(resolve => (respond = resolve)));
		render(ServerPage);
		expect(await screen.findByTestId('features-loading')).toBeInTheDocument();
		respond([]);
		expect(await screen.findByRole('switch', { name: 'Demo garage' })).toBeInTheDocument();
		expect(screen.getByText("Couldn't load the server settings")).toBeInTheDocument();
		expect(screen.queryByTestId('features-loading')).toBeNull();
	});

	const sharingSwitch = () =>
		screen.findByRole('switch', { name: 'Share with a community collector' });

	test('sharing with a collector is off, with no address, and waits for one', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		render(ServerPage);
		const sharing = await sharingSwitch();
		expect(sharing).toHaveAttribute('aria-checked', 'false');
		expect(sharing).toBeDisabled();
		const field = screen.getByLabelText('Collector address');
		expect(field).toHaveValue('');
		await fireEvent.input(field, { target: { value: 'https://stats.example.org' } });
		expect(sharing).toBeEnabled();
	});

	test('turning sharing on sends the typed address with it and says so', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		changeFeatures.mockResolvedValue({
			environment: [],
			features: {
				...features.current,
				communityCollector: { enabled: true, url: 'https://stats.example.org' }
			},
			privateNetwork: network.current
		});
		render(ServerPage);
		const sharing = await sharingSwitch();
		await fireEvent.input(screen.getByLabelText('Collector address'), {
			target: { value: ' https://stats.example.org ' }
		});
		await fireEvent.click(sharing);
		await waitFor(() =>
			expect(changeFeatures).toHaveBeenCalledWith({
				communityCollector: true,
				communityCollectorUrl: 'https://stats.example.org'
			})
		);
		await waitFor(() => expect(sharing).toHaveAttribute('aria-checked', 'true'));
		expect(showSuccess).toHaveBeenCalledWith(
			'Sharing with the community collector. The first upload goes out within the hour.'
		);
	});

	test('an address the server refuses is explained under the field', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		changeFeatures.mockRejectedValue(new Error('Community collector address must use https'));
		render(ServerPage);
		await sharingSwitch();
		const field = screen.getByLabelText('Collector address');
		await fireEvent.input(field, { target: { value: 'http://stats.example.org' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'Community collector address must use https'
		);
		expect(field).toHaveAttribute('aria-invalid', 'true');
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('turning sharing off says the collector was asked to delete the data', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		features.current = {
			...features.current,
			communityCollector: { enabled: true, url: 'https://stats.example.org' }
		};
		changeFeatures.mockResolvedValue({
			environment: [],
			features: {
				...features.current,
				communityCollector: { enabled: false, url: 'https://stats.example.org' }
			},
			privateNetwork: network.current
		});
		render(ServerPage);
		const sharing = await sharingSwitch();
		expect(sharing).toHaveAttribute('aria-checked', 'true');
		await fireEvent.click(sharing);
		await waitFor(() => expect(changeFeatures).toHaveBeenCalledWith({ communityCollector: false }));
		expect(showSuccess).toHaveBeenCalledWith(
			'Stopped sharing. This server asked the collector to delete its data.'
		);
	});

	test('sharing needs community stats on, and is read-only without write access', async () => {
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read', 'server.settings.write'));
		features.current = { ...features.current, communityStats: { mode: 'off', locked: false } };
		render(ServerPage);
		expect(await sharingSwitch()).toBeDisabled();
		expect(screen.getByTestId('community-collector-needs-stats')).toHaveTextContent(
			'Turn on community stats first.'
		);
		cleanup();
		api.serverRules.mockResolvedValue(rulesWith('server.settings.read'));
		features.current = {
			...features.current,
			communityStats: { mode: 'local', locked: false },
			communityCollector: { enabled: false, url: 'https://stats.example.org' }
		};
		render(ServerPage);
		expect(await sharingSwitch()).toBeDisabled();
		expect(screen.getByLabelText('Collector address')).toBeDisabled();
	});
});

describe('Server settings page', () => {
	const withSettingsRead = () =>
		packRules(
			['server.signup.manage', 'server.settings.read'].map(action => ({ action, subject: 'all' }))
		) as PackedRules;

	test('shows which settings the environment sets, as set or on, never their values', async () => {
		api.serverRules.mockResolvedValue(withSettingsRead());
		environment.mockResolvedValue([
			{ name: 'PROVIDER_ENCRYPTION_KEY', state: 'set' },
			{ name: 'DEMO_MODE', state: 'off' },
			{ name: 'SOMETHING_NEW', state: 'not_set' }
		]);
		render(ServerPage);
		const panel = await screen.findByRole('region', { name: "Set by the server's environment" });
		const list = await within(panel).findByTestId('environment-list');
		expect(within(list).getByText('Encryption key for provider secrets')).toBeInTheDocument();
		expect(within(list).getByText('PROVIDER_ENCRYPTION_KEY')).toBeInTheDocument();
		expect(within(list).getByText('Set')).toBeInTheDocument();
		expect(within(list).getByText('Off')).toBeInTheDocument();
		expect(within(list).getAllByText('SOMETHING_NEW')).toHaveLength(2);
		expect(panel.querySelector('details')).not.toHaveAttribute('open');
	});

	test('a role that may only see server settings gets the tab and the panel, not sign-up', async () => {
		api.serverRules.mockResolvedValue(
			packRules([{ action: 'server.settings.read', subject: 'all' }]) as PackedRules
		);
		environment.mockResolvedValue([{ name: 'DEMO_MODE', state: 'on' }]);
		render(ServerPage);
		const panel = await screen.findByRole('region', { name: "Set by the server's environment" });
		expect(await within(panel).findByText('On')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Server settings' })).toHaveAttribute(
			'aria-current',
			'page'
		);
		expect(screen.queryByTestId('not-admin')).toBeNull();
		expect(panel.querySelector('details')).toHaveAttribute('open');
		expect(screen.queryByRole('heading', { name: 'Who can join' })).toBeNull();
		expect(api.getSettings).not.toHaveBeenCalled();
	});

	test('the environment panel needs permission to see server settings', async () => {
		render(ServerPage);
		await screen.findByTestId('signup-mode-approval');
		expect(screen.queryByRole('region', { name: "Set by the server's environment" })).toBeNull();
		expect(environment).not.toHaveBeenCalled();
	});

	test('an environment list that fails to load offers Retry in its own panel', async () => {
		api.serverRules.mockResolvedValue(withSettingsRead());
		environment
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce([{ name: 'DEMO_MODE', state: 'on' }]);
		render(ServerPage);
		const panel = await screen.findByRole('region', { name: "Set by the server's environment" });
		await fireEvent.click(await within(panel).findByRole('button', { name: 'Retry' }));
		expect(await within(panel).findByText('On')).toBeInTheDocument();
		expect(screen.getByTestId('signup-mode-approval')).toBeInTheDocument();
	});

	test('a link to #server-invites scrolls to the invites once the page has loaded', async () => {
		const original = Element.prototype.scrollIntoView;
		const scrolled = vi.fn();
		Element.prototype.scrollIntoView = scrolled;
		location.hash = '#server-invites';
		try {
			render(ServerPage);
			await waitFor(() => expect(scrolled).toHaveBeenCalled());
			expect(scrolled.mock.contexts[0]).toBe(document.getElementById('server-invites'));
		} finally {
			location.hash = '';
			Element.prototype.scrollIntoView = original;
		}
	});

	test('someone who does not manage sign-up is told so and nothing else loads', async () => {
		api.serverRules.mockResolvedValue([]);
		render(ServerPage);
		expect(await screen.findByTestId('not-admin')).toBeInTheDocument();
		expect(api.getSettings).not.toHaveBeenCalled();
	});

	test('the three parts are ruled sections with plain headings, like the other Settings pages', async () => {
		api.getSettings.mockResolvedValue({ ...SETTINGS, mode: 'approval' });
		render(ServerPage);
		await screen.findByTestId('signup-mode-approval');
		await screen.findByRole('region', { name: 'Waiting for approval' });
		for (const name of ['Who can join', 'Waiting for approval', 'Invites']) {
			const region = screen.getByRole('region', { name });
			expect(region).toHaveAttribute('data-variant', 'section');
			const heading = within(region).getByRole('heading', { level: 2, name });
			expect(heading.parentElement?.querySelector('svg')).toBeNull();
		}
	});

	test('Waiting for approval shows only in approval mode or while someone is waiting', async () => {
		render(ServerPage);
		await screen.findByRole('region', { name: 'Invites' });
		await waitFor(() => expect(api.listPending).toHaveBeenCalled());
		expect(screen.queryByRole('region', { name: 'Waiting for approval' })).toBeNull();
		cleanup();

		api.listPending.mockResolvedValue([
			{ id: 'p1', email: 'kim@example.com', displayName: 'Kim', pendingSince: null }
		]);
		render(ServerPage);
		const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
		expect(within(waiting).getByText('kim@example.com')).toBeInTheDocument();
	});

	test('roles live on their own tab, and the tabs follow what the role may do', async () => {
		api.getSettings.mockResolvedValue({ ...SETTINGS, mode: 'approval' });
		api.serverRules.mockResolvedValue(
			packRules(
				['server.signup.manage', 'server.roles.manage'].map(action => ({ action, subject: 'all' }))
			) as PackedRules
		);
		render(ServerPage);
		await screen.findByRole('region', { name: 'Waiting for approval' });
		const names = screen
			.getAllByRole('heading', { level: 2 })
			.map(heading => heading.textContent?.trim());
		expect(names).toEqual(['Who can join', 'Waiting for approval', 'Invites']);
		const tabs = within(screen.getByRole('navigation', { name: 'Admin' })).getAllByRole('link');
		expect(tabs.map(tab => tab.textContent?.trim())).toEqual(['Roles', 'Server settings']);
		expect(screen.getByRole('link', { name: 'Server settings' })).toHaveAttribute(
			'aria-current',
			'page'
		);
	});

	test('Save mode shows only once a new mode is chosen, and saves nothing until pressed', async () => {
		render(ServerPage);
		await screen.findByTestId('signup-mode-approval');
		expect(screen.getByRole('heading', { name: 'Who can join' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Save mode' })).toBeNull();
		await fireEvent.click(screen.getByTestId('signup-mode-approval'));
		expect(api.updateSettings).not.toHaveBeenCalled();
		await fireEvent.click(await screen.findByRole('button', { name: 'Save mode' }));
		await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ mode: 'approval' }));
		expect(showSuccess).toHaveBeenCalledWith('Sign-up mode saved');
	});

	test('Save domains shows only while the list differs, and Enter on an unchanged list saves nothing', async () => {
		render(ServerPage);
		const input = await screen.findByLabelText('Allowed email domains (optional)');
		expect(screen.queryByRole('button', { name: 'Save domains' })).toBeNull();
		await fireEvent.submit(input.closest('form') as HTMLFormElement);
		expect(api.updateSettings).not.toHaveBeenCalled();
		await fireEvent.input(input, { target: { value: 'example.com' } });
		expect(screen.getByRole('button', { name: 'Save domains' })).toBeInTheDocument();
	});

	test('a list that fails to load offers Retry', async () => {
		api.listInvites.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([INVITE]);
		render(ServerPage);
		const card = (await screen.findByText("Couldn't load invites")).closest('[role="alert"]');
		expect(card).not.toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('invite-list')).toBeInTheDocument();
	});

	test('outside approval mode, a failed waiting list stays on screen through Retry', async () => {
		let finish = (_: PendingAccount[]) => {};
		api.listPending
			.mockRejectedValueOnce(new Error('offline'))
			.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
		render(ServerPage);
		const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
		const retry = within(waiting).getByRole('button', { name: 'Retry' });
		await fireEvent.click(retry);
		expect(retry).toBeInTheDocument();
		finish([]);
		expect(await screen.findByTestId('pending-empty')).toBeInTheDocument();
	});

	test('an out-of-range expiry is refused on the days field', async () => {
		render(ServerPage);
		await fireEvent.input(await screen.findByLabelText(/^Email/), {
			target: { value: 'sam@example.com' }
		});
		await fireEvent.input(screen.getByLabelText('Expires in (days)'), { target: { value: '91' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Invite' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('from 1 to 90');
		expect(screen.getByLabelText('Expires in (days)')).toHaveFocus();
		expect(api.createInvite).not.toHaveBeenCalled();
	});

	test('a mode set by SIGNUP_MODE is locked', async () => {
		api.getSettings.mockResolvedValue({ ...SETTINGS, mode: 'closed', modeLocked: true });
		render(ServerPage);
		expect(await screen.findByTestId('signup-mode-locked')).toHaveTextContent('SIGNUP_MODE');
		expect(screen.getByTestId('signup-mode-open')).toBeDisabled();
		expect(screen.getByTestId('invites-closed')).toBeInTheDocument();
	});

	test('an empty invite is refused in place, and a valid one joins the list', async () => {
		api.createInvite.mockResolvedValue(INVITE);
		render(ServerPage);
		const invite = await screen.findByRole('button', { name: 'Invite' });
		await fireEvent.click(invite);
		expect(await screen.findByRole('alert')).toHaveTextContent('Enter the email to invite.');
		expect(screen.getByLabelText(/^Email/)).toHaveFocus();

		await fireEvent.input(screen.getByLabelText(/^Email/), {
			target: { value: 'sam@example.com' }
		});
		await fireEvent.click(invite);
		const list = await screen.findByTestId('invite-list');
		expect(within(list).getByText('sam@example.com')).toBeInTheDocument();
		expect(api.createInvite).toHaveBeenCalledWith('sam@example.com', 7);
	});

	test('revoking an open invite asks first', async () => {
		api.listInvites.mockResolvedValue([INVITE]);
		api.revokeInvite.mockResolvedValue({
			...INVITE,
			status: 'revoked',
			revokedAt: INVITE.expiresAt
		});
		render(ServerPage);
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Revoke the invite for sam@example.com' })
		);
		await fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
		await waitFor(() => expect(api.revokeInvite).toHaveBeenCalledWith('i1'));
		expect(await screen.findByText('Revoked')).toBeInTheDocument();
	});

	test('approving a waiting account takes it off the list', async () => {
		api.getSettings.mockResolvedValue({ ...SETTINGS, mode: 'approval' });
		api.listPending.mockResolvedValue([
			{ id: 'p1', email: 'kim@example.com', displayName: 'Kim', pendingSince: null }
		]);
		api.approve.mockResolvedValue();
		render(ServerPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Approve kim@example.com' }));
		const empty = await screen.findByTestId('pending-empty');
		expect(
			within(empty).getByRole('heading', { level: 3, name: 'Nobody is waiting' })
		).toBeInTheDocument();
		expect(empty.querySelector('[data-slot="card"]')).not.toBeNull();
		expect(api.approve).toHaveBeenCalledWith('p1');
	});
});
