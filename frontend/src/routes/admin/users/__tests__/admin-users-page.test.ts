import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';
import type { ServerAccount } from '#lib/services/admin-api.ts';
import { onWideScreen } from '#lib/components/layout/__tests__/wide-screen.ts';

const admin = vi.hoisted(() => ({
	listAccounts: vi.fn<() => Promise<ServerAccount[]>>(),
	disable: vi.fn<(id: string) => Promise<void>>(),
	enable: vi.fn<(id: string) => Promise<void>>(),
	endSessions: vi.fn<(id: string) => Promise<number>>(),
	addServerRole: vi.fn<(userId: string, roleId: string) => Promise<void>>(),
	removeServerRole: vi.fn<(userId: string, roleId: string) => Promise<void>>()
}));
const signup = vi.hoisted(() => ({
	serverRules: vi.fn<() => Promise<PackedRules>>(),
	approve: vi.fn<(id: string) => Promise<void>>(),
	reject: vi.fn<(id: string) => Promise<void>>()
}));
const roles = vi.hoisted(() => vi.fn());
const showSuccess = vi.hoisted(() => vi.fn());
const showError = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/admin-api.ts', () => ({ adminApi: admin }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: signup }));
vi.mock('#lib/services/permission-api.ts', () => ({ permissionApi: { roles } }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showSuccess, showError } }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'me' } } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const nav = vi.hoisted(() => ({
	url: new URL('http://localhost/admin/users'),
	goto: vi.fn((_url: string, _options?: object) => Promise.resolve())
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return nav.url;
		}
	}
}));
vi.mock('$app/navigation', () => ({ goto: nav.goto }));

const UsersPage = (await import('../+page.svelte')).default;

const ALL = packRules(
	['server.users.read', 'server.users.manage', 'server.roles.manage', 'server.signup.manage'].map(
		action => ({ action, subject: 'all' })
	)
) as PackedRules;

const NOW = new Date(2026, 10, 2, 8, 0, 0);
const LAST_NIGHT = new Date(2026, 10, 1, 23, 30, 0).toISOString();
const THIS_MORNING = new Date(2026, 10, 2, 0, 10, 0).toISOString();

function account(id: string, extra: Partial<ServerAccount> = {}): ServerAccount {
	return {
		id,
		email: `${id}@example.com`,
		displayName: id.charAt(0).toUpperCase() + id.slice(1),
		roles: ['Member'],
		admin: false,
		status: 'active',
		createdAt: new Date(2026, 9, 1, 12, 0, 0).toISOString(),
		lastSeenAt: null,
		vehicleCount: 1,
		expenseCount: 4,
		sharedVehicleCount: 0,
		sessionCount: 2,
		signInMethods: ['google'],
		...extra
	};
}

const ACCOUNTS = [
	account('me', { roles: ['Admin', 'Member'], admin: true }),
	account('sam', { signInMethods: ['github'], sharedVehicleCount: 1 }),
	account('riley', { status: 'waiting', signInMethods: ['oidc'] }),
	account('morgan', { status: 'disabled', sessionCount: 0 })
];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	vi.clearAllMocks();
	signup.reject.mockReset();
	admin.disable.mockReset();
	nav.url = new URL('http://localhost/admin/users');
	history.replaceState(null, '', '/admin/users');
	signup.serverRules.mockResolvedValue(ALL);
	admin.listAccounts.mockResolvedValue(ACCOUNTS);
	roles.mockResolvedValue([
		{ id: 'r-admin', key: 'admin', name: 'Admin', builtIn: true, permissions: [], holders: 1 },
		{ id: 'r-member', key: 'member', name: 'Member', builtIn: true, permissions: [], holders: 3 }
	]);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const row = (email: string) => screen.getByText(email).closest('tr') as HTMLElement;

describe('Users page', () => {
	onWideScreen();

	test('lists every account with role, sign-in and vehicle counts, and Manage only for others', async () => {
		render(UsersPage);
		const table = await screen.findByTestId('users-table');
		expect(within(table).getAllByRole('row')).toHaveLength(ACCOUNTS.length + 1);
		expect(within(row('me@example.com')).getByText('(you)')).toBeInTheDocument();
		expect(within(row('me@example.com')).queryByRole('button')).toBeNull();
		expect(within(row('sam@example.com')).getByText('GitHub')).toBeInTheDocument();
		expect(within(row('sam@example.com')).getByText('1 own · 1 shared')).toBeInTheDocument();
		expect(within(row('riley@example.com')).getByText('Waiting for approval')).toBeInTheDocument();
		expect(within(row('morgan@example.com')).getByText('Turned off')).toBeInTheDocument();
		expect(screen.getByText(/4 accounts on this server/)).toBeInTheDocument();
	});

	test('sign-up and last-seen times count calendar days, so late last night reads as yesterday', async () => {
		admin.listAccounts.mockResolvedValue([
			account('me', { roles: ['Admin', 'Member'], admin: true, lastSeenAt: THIS_MORNING }),
			account('sam', { lastSeenAt: LAST_NIGHT }),
			account('riley', { status: 'waiting', createdAt: LAST_NIGHT }),
			account('kim', { status: 'waiting', createdAt: THIS_MORNING }),
			account('lee', { lastSeenAt: new Date(2026, 9, 31, 0, 30).toISOString() })
		]);
		render(UsersPage);
		await screen.findByTestId('users-table');
		const seen = (email: string, label: string) =>
			expect(within(row(email)).getByText(label)).toBeInTheDocument();
		seen('me@example.com', 'Today');
		seen('sam@example.com', 'Yesterday');
		seen('riley@example.com', 'Signed up yesterday');
		seen('kim@example.com', 'Signed up today');
		seen('lee@example.com', '2 days ago');
	});

	test('filters and search narrow the list, and each filter shows its count', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: /^Waiting 1/ }));
		expect(screen.getByRole('button', { name: /^Waiting 1/ })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		expect(screen.queryByText('sam@example.com')).toBeNull();
		expect(screen.getByText('riley@example.com')).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: /^All 4/ }));
		await fireEvent.input(screen.getByLabelText('Search name or email'), {
			target: { value: 'SAM' }
		});
		expect(screen.getByText('sam@example.com')).toBeInTheDocument();
		expect(screen.queryByText('riley@example.com')).toBeNull();

		await fireEvent.input(screen.getByLabelText('Search name or email'), {
			target: { value: 'nobody' }
		});
		expect(screen.getByTestId('users-none')).toHaveTextContent('No account matches that search.');
		expect(screen.getByRole('button', { name: /^Admins 1/ })).toBeInTheDocument();
	});

	test('the filter and search go into the URL without a history entry, and come back from it', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: /^Waiting 1/ }));
		await fireEvent.input(screen.getByLabelText('Search name or email'), {
			target: { value: 'riley' }
		});
		await waitFor(() =>
			expect(nav.goto).toHaveBeenLastCalledWith('/admin/users?q=riley&show=waiting', {
				replace: true,
				reset: false
			})
		);
		cleanup();

		nav.url = new URL('http://localhost/admin/users?q=sam&show=all');
		render(UsersPage);
		await screen.findByTestId('users-table');
		expect(screen.getByLabelText('Search name or email')).toHaveValue('sam');
		expect(screen.getByText('sam@example.com')).toBeInTheDocument();
		expect(screen.queryByText('riley@example.com')).toBeNull();
	});

	test('a waiting account is approved at once and rejected only after asking', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Approve riley@example.com' }));
		await waitFor(() => expect(signup.approve).toHaveBeenCalledWith('riley'));
		expect(admin.listAccounts).toHaveBeenCalledTimes(2);
		expect(showSuccess).toHaveBeenCalledWith('Riley can now use VROOM');

		await fireEvent.click(screen.getByRole('button', { name: 'Reject riley@example.com' }));
		const confirm = await screen.findByRole('alertdialog');
		expect(signup.reject).not.toHaveBeenCalled();
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Reject' }));
		await waitFor(() => expect(signup.reject).toHaveBeenCalledWith('riley'));
		expect(showSuccess).toHaveBeenCalledWith('Removed riley@example.com');
	});

	test('Manage turns an account off only after confirming', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		expect(within(sheet).getByText('2 active')).toBeInTheDocument();
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Turn off' }));
		expect(admin.disable).not.toHaveBeenCalled();
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Turn off' }));
		await waitFor(() => expect(admin.disable).toHaveBeenCalledWith('sam'));
		expect(showSuccess).toHaveBeenCalledWith('Sam is turned off');
	});

	test('Manage turns a turned-off account back on, and offers no sign-out when nothing is active', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage morgan@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		expect(within(sheet).getByRole('button', { name: 'Sign out everywhere' })).toBeDisabled();
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Turn on' }));
		await waitFor(() => expect(admin.enable).toHaveBeenCalledWith('morgan'));
	});

	test('Manage signs an account out everywhere after confirming', async () => {
		admin.endSessions.mockResolvedValue(2);
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Sign out everywhere' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Sign out everywhere' }));
		await waitFor(() => expect(admin.endSessions).toHaveBeenCalledWith('sam'));
	});

	test('making someone admin asks first; removing admin does not', async () => {
		admin.listAccounts.mockResolvedValue([
			...ACCOUNTS,
			account('jordan', { roles: ['Admin', 'Member'], admin: true })
		]);
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		let sheet = await screen.findByTestId('manage-account');
		await fireEvent.click(await within(sheet).findByRole('radio', { name: 'Admin' }));
		expect(admin.addServerRole).not.toHaveBeenCalled();
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Make admin' }));
		await waitFor(() => expect(admin.addServerRole).toHaveBeenCalledWith('sam', 'r-admin'));
		cleanup();

		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage jordan@example.com' }));
		sheet = await screen.findByTestId('manage-account');
		await fireEvent.click(await within(sheet).findByRole('radio', { name: 'Member' }));
		await waitFor(() => expect(admin.removeServerRole).toHaveBeenCalledWith('jordan', 'r-admin'));
	});

	test('without role management the role is read-only, Admins follows the server flag and roles are never fetched', async () => {
		signup.serverRules.mockResolvedValue(
			packRules(
				['server.users.read', 'server.users.manage'].map(action => ({ action, subject: 'all' }))
			) as PackedRules
		);
		admin.listAccounts.mockResolvedValue([
			account('me', { roles: ['Boss', 'Member'], admin: true }),
			account('lee', { roles: ['Boss', 'Member'], admin: true }),
			account('sam')
		]);
		render(UsersPage);
		await screen.findByTestId('users-table');
		expect(await screen.findByRole('button', { name: /^Admins 2/ })).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /Invite people/ })).toBeNull();
		expect(screen.queryByRole('button', { name: /^Approve/ })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Manage lee@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		expect(within(sheet).queryByRole('radio')).toBeNull();
		expect(roles).not.toHaveBeenCalled();
	});

	test('server.users.delete alone opens Manage with Delete account and no manage-only actions', async () => {
		signup.serverRules.mockResolvedValue(
			packRules(
				['server.users.read', 'server.users.delete'].map(action => ({ action, subject: 'all' }))
			) as PackedRules
		);
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		expect(within(sheet).getByRole('button', { name: 'Delete account' })).toBeInTheDocument();
		expect(within(sheet).queryByRole('button', { name: 'Turn off' })).toBeNull();
		expect(within(sheet).queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();
	});

	test('without server.users.delete the Manage sheet offers no Delete account', async () => {
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		expect(within(sheet).getByRole('button', { name: 'Turn off' })).toBeInTheDocument();
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
	});

	test('a failed reject says so and keeps the question open', async () => {
		signup.reject.mockRejectedValue(new Error('offline'));
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Reject riley@example.com' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Reject' }));
		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't remove riley@/))
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('a failed turn-off keeps the question open for another try', async () => {
		admin.disable.mockRejectedValue(new Error('offline'));
		render(UsersPage);
		await screen.findByTestId('users-table');
		await fireEvent.click(screen.getByRole('button', { name: 'Manage sam@example.com' }));
		const sheet = await screen.findByTestId('manage-account');
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Turn off' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Turn off' }));
		await waitFor(() => expect(admin.disable).toHaveBeenCalled());
		await waitFor(() =>
			expect(within(confirm).getByRole('button', { name: 'Turn off' })).toBeEnabled()
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('someone who may only see accounts gets no actions', async () => {
		signup.serverRules.mockResolvedValue(
			packRules([{ action: 'server.users.read', subject: 'all' }]) as PackedRules
		);
		render(UsersPage);
		await screen.findByTestId('users-table');
		expect(screen.queryByRole('button', { name: /^Manage/ })).toBeNull();
	});

	test('someone with no admin access is told so and accounts never load', async () => {
		signup.serverRules.mockResolvedValue([]);
		render(UsersPage);
		expect(await screen.findByTestId('not-admin')).toHaveTextContent(
			'Only a server admin can see this page.'
		);
		expect(admin.listAccounts).not.toHaveBeenCalled();
		expect(screen.queryByRole('navigation', { name: 'Admin' })).toBeNull();
	});

	test('a list that fails to load offers Retry', async () => {
		admin.listAccounts.mockRejectedValueOnce(new Error('offline'));
		render(UsersPage);
		expect(await screen.findByText("Couldn't load the accounts")).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('users-table')).toBeInTheDocument();
	});
});

describe('Users page on a phone', () => {
	test('shows a list of rows with the same actions', async () => {
		render(UsersPage);
		const list = await screen.findByTestId('users-list');
		expect(within(list).getAllByRole('listitem')).toHaveLength(ACCOUNTS.length);
		expect(within(list).getByRole('button', { name: 'Manage sam@example.com' })).toBeVisible();
	});
});
