import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { LinkedAuthProvider, User } from '#lib/types/index.ts';
import type {
	AccountEvent,
	DeletionPreview,
	ScheduledDeletion,
	SignInSession
} from '#lib/services/auth-api.ts';

const { page, showError, showSuccess, authApi } = vi.hoisted(() => ({
	page: { url: new URL('https://app.example/profile') },
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>(),
	authApi: {
		getLinkedAccounts: vi.fn<() => Promise<LinkedAuthProvider[]>>(),
		getProviders: vi.fn<() => Promise<{ id: string; displayName: string }[]>>(),
		unlinkAccount: vi.fn<(id: string) => Promise<void>>(),
		updateProfile: vi.fn<(data: { displayName: string }) => Promise<{ user: User }>>(),
		getSessions: vi.fn<() => Promise<SignInSession[]>>(),
		getAccountEvents: vi.fn<() => Promise<AccountEvent[]>>(),
		endOtherSessions: vi.fn<() => Promise<number>>(),
		getDeletionPreview: vi.fn<() => Promise<DeletionPreview>>(),
		scheduleDeletion: vi.fn<() => Promise<ScheduledDeletion>>()
	}
}));

vi.mock('$app/state', () => ({ page }));
vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));
vi.mock('#lib/services/api-client.ts', () => ({
	apiClient: { get: vi.fn() },
	getApiBaseUrl: () => 'https://api.example/api/v1',
	setReadCacheOwner: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: (message: string) => showSuccess(message),
		reset: vi.fn()
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const ProfilePage = (await import('../+page.svelte')).default;

const USER: User = {
	id: 'u1',
	email: 'ada@example.com',
	displayName: 'Ada Lovelace',
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
};

function account(overrides: Partial<LinkedAuthProvider> = {}): LinkedAuthProvider {
	return {
		id: 'a1',
		providerType: 'google',
		displayName: 'Google',
		email: 'ada@gmail.invalid',
		createdAt: '2024-03-15T12:00:00.000Z',
		...overrides
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount() {
	const result = render(ProfilePage);
	await settle();
	return result;
}

const originalLocation = window.location;
let assignedHref = '';

beforeEach(() => {
	vi.clearAllMocks();
	page.url = new URL('https://app.example/profile');
	authStore.setUser({ ...USER });
	authApi.getLinkedAccounts.mockResolvedValue([account()]);
	authApi.getProviders.mockResolvedValue([
		{ id: 'google', displayName: 'Google' },
		{ id: 'github', displayName: 'GitHub' }
	]);
	authApi.unlinkAccount.mockResolvedValue();
	authApi.getSessions.mockResolvedValue([]);
	authApi.getAccountEvents.mockResolvedValue([]);
	authApi.updateProfile.mockImplementation(async ({ displayName }) => ({
		user: { ...USER, displayName }
	}));
	assignedHref = '';
	Object.defineProperty(window, 'location', {
		configurable: true,
		value: {
			get href() {
				return assignedHref;
			},
			set href(value: string) {
				assignedHref = value;
			}
		}
	});
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
	Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('Profile data', () => {
	test('has no Export of its own and links to the one on Settings', async () => {
		await mount();
		expect(screen.queryByRole('button', { name: 'Export' })).toBeNull();
		expect(screen.getByRole('link', { name: /Export everything/ })).toHaveAttribute(
			'href',
			'/settings/data#export'
		);
	});
});

describe('Profile identity', () => {
	test('shows the user name, email, initials and member-since month', async () => {
		await mount();
		expect(screen.getByText('AL')).toBeInTheDocument();
		expect(screen.getAllByText('Ada Lovelace').length).toBeGreaterThan(0);
		expect(screen.getAllByText('ada@example.com').length).toBeGreaterThan(0);
		expect(screen.getByText('March 2024')).toBeInTheDocument();
	});

	test('the demo garage shows no placeholder email anywhere', async () => {
		authStore.setUser({
			...USER,
			id: 'demo-garage',
			email: 'demo-garage@vroom.invalid',
			demo: true
		});
		await mount();
		expect(screen.getAllByText('Ada Lovelace').length).toBeGreaterThan(0);
		expect(screen.queryByText('demo-garage@vroom.invalid')).toBeNull();
		expect(screen.queryByText('Email')).toBeNull();
	});

	test('the demo garage has no Sign-in methods section and does not ask for linked accounts', async () => {
		authStore.setUser({ ...USER, id: 'demo-garage', demo: true });
		await mount();
		expect(screen.queryByRole('heading', { name: 'Sign-in methods' })).toBeNull();
		expect(screen.queryByText('Link another account')).toBeNull();
		expect(authApi.getLinkedAccounts).not.toHaveBeenCalled();
		expect(authApi.getProviders).not.toHaveBeenCalled();
	});

	test('sign-in methods that fail to load show an error with Retry, not an empty list', async () => {
		authApi.getLinkedAccounts.mockRejectedValueOnce(new Error('offline'));
		await mount();

		expect(screen.getByText("Couldn't load your sign-in methods")).toBeInTheDocument();
		expect(screen.queryByText('Link another account')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByText("Couldn't load your sign-in methods")).toBeNull();
		expect(screen.getByRole('button', { name: 'Unlink Google' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Link GitHub' })).toHaveFocus();
		expect(authApi.getLinkedAccounts).toHaveBeenCalledTimes(2);
	});

	test('with nothing left to press after Retry, focus lands on the Sign-in methods heading', async () => {
		authApi.getLinkedAccounts.mockRejectedValueOnce(new Error('offline'));
		authApi.getProviders.mockResolvedValue([{ id: 'google', displayName: 'Google' }]);
		await mount();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.getByRole('heading', { name: 'Sign-in methods' })).toHaveFocus();
	});

	test('the demo garage has no Sessions section and does not ask for sessions', async () => {
		authStore.setUser({ ...USER, id: 'demo-garage', demo: true });
		await mount();
		expect(screen.queryByRole('heading', { name: 'Sessions' })).toBeNull();
		expect(screen.queryByRole('heading', { name: 'Recent activity' })).toBeNull();
		expect(authApi.getSessions).not.toHaveBeenCalled();
		expect(authApi.getAccountEvents).not.toHaveBeenCalled();
	});

	test('the subtitle names how you sign in only when that section is there', async () => {
		await mount();
		expect(screen.getByText('Your name, how you sign in, and your data.')).toBeInTheDocument();
		cleanup();
		authStore.setUser({ ...USER, id: 'demo-garage', demo: true });
		await mount();
		expect(screen.getByText('Your name and your data.')).toBeInTheDocument();
		expect(screen.queryByText(/how you sign in/)).toBeNull();
	});

	test('falls back to placeholders when no user is signed in', async () => {
		authStore.clearUser();
		await mount();
		expect(screen.getByText('?')).toBeInTheDocument();
		expect(screen.getByText('Unknown')).toBeInTheDocument();
		expect(screen.queryByText('March 2024')).toBeNull();
		expect(screen.queryByText('ada@example.com')).toBeNull();
	});
});

describe('Profile display-name editing', () => {
	async function startEditing() {
		await fireEvent.click(screen.getByRole('button', { name: 'Edit display name' }));
		return screen.getByRole('textbox', { name: 'Display name' }) as HTMLInputElement;
	}

	test('editing starts from the current name', async () => {
		await mount();
		const input = await startEditing();
		expect(input).toHaveValue('Ada Lovelace');
	});

	test('saving a trimmed new name updates the profile and leaves edit mode', async () => {
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: '  Ada King  ' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();
		expect(authApi.updateProfile).toHaveBeenCalledWith({ displayName: 'Ada King' });
		expect(showSuccess).toHaveBeenCalledWith('Display name updated');
		expect(screen.queryByRole('textbox', { name: 'Display name' })).toBeNull();
		expect(screen.getAllByText('Ada King').length).toBeGreaterThan(0);
		expect(screen.getByText('AK')).toBeInTheDocument();
	});

	test('pressing Enter saves the name', async () => {
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: 'Countess' } });
		await fireEvent.keyDown(input, { key: 'Enter' });
		await settle();
		expect(authApi.updateProfile).toHaveBeenCalledWith({ displayName: 'Countess' });
	});

	test('pressing Escape cancels without saving', async () => {
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: 'Other' } });
		await fireEvent.keyDown(input, { key: 'Escape' });
		expect(screen.queryByRole('textbox', { name: 'Display name' })).toBeNull();
		expect(authApi.updateProfile).not.toHaveBeenCalled();
	});

	test('the cancel button leaves edit mode without saving', async () => {
		await mount();
		await startEditing();
		await fireEvent.click(screen.getByRole('button', { name: 'Cancel editing' }));
		expect(screen.queryByRole('textbox', { name: 'Display name' })).toBeNull();
		expect(authApi.updateProfile).not.toHaveBeenCalled();
	});

	test.each([
		['blank', '   '],
		['longer than 100 characters', 'x'.repeat(101)]
	])('rejects a %s name and stays in edit mode', async (_label, value) => {
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();
		expect(showError).toHaveBeenCalledWith('Display name must be between 1 and 100 characters');
		expect(authApi.updateProfile).not.toHaveBeenCalled();
		expect(screen.getByRole('textbox', { name: 'Display name' })).toBeInTheDocument();
	});

	test('an unchanged name closes the editor without a request', async () => {
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: ' Ada Lovelace ' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();
		expect(authApi.updateProfile).not.toHaveBeenCalled();
		expect(screen.queryByRole('textbox', { name: 'Display name' })).toBeNull();
	});

	test('a failed save reports the error and keeps the editor open', async () => {
		authApi.updateProfile.mockRejectedValue(new ApiError('Internal server error', 500));
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: 'New Name' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();
		expect(showError).toHaveBeenCalledWith(
			`Couldn't update your display name. ${SERVER_FAILURE_MESSAGE}`
		);
		expect(screen.getByRole('textbox', { name: 'Display name' })).not.toBeDisabled();
	});

	test('the editor is disabled while the save is pending', async () => {
		authApi.updateProfile.mockReturnValue(new Promise(() => {}));
		await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: 'New Name' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();
		expect(input).toBeDisabled();
		expect(screen.getByRole('button', { name: 'Cancel editing' })).toBeDisabled();
	});

	test('a name save in flight counts as unsaved changes until the page closes', async () => {
		authApi.updateProfile.mockReturnValue(new Promise(() => {}));
		const { unmount } = await mount();
		const input = await startEditing();
		await fireEvent.input(input, { target: { value: 'New Name' } });
		expect(hasPendingSave()).toBe(false);

		await fireEvent.click(screen.getByRole('button', { name: 'Save display name' }));
		await settle();

		expect(hasPendingSave()).toBe(true);
		unmount();
		expect(hasPendingSave()).toBe(false);
	});
});

describe('Profile connected accounts', () => {
	test('lists linked accounts and offers only the providers not yet linked', async () => {
		await mount();
		expect(screen.getByText('ada@gmail.invalid')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /Link GitHub/ })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Link Google/ })).toBeNull();
	});

	test('the only linked account cannot be unlinked', async () => {
		await mount();
		expect(screen.getByRole('button', { name: 'Unlink Google' })).toBeDisabled();
	});

	test('hides the link section when every provider is linked', async () => {
		authApi.getProviders.mockResolvedValue([{ id: 'google', displayName: 'Google' }]);
		await mount();
		expect(screen.queryByText('Link another account')).toBeNull();
	});

	test('an account with an unknown provider still renders', async () => {
		authApi.getLinkedAccounts.mockResolvedValue([
			account({ id: 'a9', providerType: 'okta', displayName: 'Okta', email: 'ada@okta.test' })
		]);
		authApi.getProviders.mockResolvedValue([{ id: 'okta2', displayName: 'Okta Two' }]);
		await mount();
		expect(screen.getByText('ada@okta.test')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /Link Okta Two/ })).toBeInTheDocument();
	});

	test('unlinking removes the account from the list', async () => {
		authApi.getLinkedAccounts.mockResolvedValue([
			account(),
			account({ id: 'a2', providerType: 'github', displayName: 'GitHub', email: 'ada@gh.test' })
		]);
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Unlink GitHub' }));
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Unlink' })
		);
		await settle();
		expect(authApi.unlinkAccount).toHaveBeenCalledWith('a2');
		expect(screen.queryByText('ada@gh.test')).toBeNull();
		expect(screen.getByRole('button', { name: /Link GitHub/ })).toBeInTheDocument();
		expect(authApi.getSessions).toHaveBeenCalledTimes(2);
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(2);
	});

	test('signing out from Recent activity reloads Sessions', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			{
				id: 'e',
				kind: 'method_linked',
				occurredAt: Math.floor(Date.now() / 1000),
				device: null,
				network: null,
				signInMethod: 'github',
				count: null,
				session: null
			}
		]);
		authApi.endOtherSessions.mockResolvedValue(1);
		await mount();
		expect(authApi.getSessions).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByRole('button', { name: /^More for Linked GitHub/ }));
		await fireEvent.click(await screen.findByRole('button', { name: "Wasn't you?" }));
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', {
				name: 'Sign out everywhere else'
			})
		);
		await settle();
		expect(authApi.getSessions).toHaveBeenCalledTimes(2);
	});

	test('signing out other devices from Sessions reloads Recent activity', async () => {
		const now = Math.floor(Date.now() / 1000);
		authApi.getSessions.mockResolvedValue([
			{
				id: 'here',
				current: true,
				createdAt: now,
				lastSeenAt: now,
				device: 'Chrome on macOS',
				network: null,
				signInMethod: 'google',
				installedApp: false
			},
			{
				id: 'phone',
				current: false,
				createdAt: now,
				lastSeenAt: now,
				device: 'Safari on iOS',
				network: null,
				signInMethod: 'google',
				installedApp: false
			}
		]);
		authApi.endOtherSessions.mockResolvedValue(1);
		await mount();
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere else' }));
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', {
				name: 'Sign out others'
			})
		);
		await settle();
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(2);
	});

	test.each([
		[
			'LAST_ACCOUNT',
			Object.assign(new Error('x'), { code: 'LAST_ACCOUNT' }),
			"You can't unlink your last sign-in method."
		],
		[
			'other',
			new ApiError('Internal server error', 500),
			`Couldn't unlink the account. ${SERVER_FAILURE_MESSAGE}`
		]
	])('an unlink failure with %s code shows its message', async (_label, failure, message) => {
		authApi.getLinkedAccounts.mockResolvedValue([
			account(),
			account({ id: 'a2', providerType: 'github', displayName: 'GitHub', email: 'ada@gh.test' })
		]);
		authApi.unlinkAccount.mockRejectedValue(failure);
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Unlink GitHub' }));
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Unlink' })
		);
		await settle();
		expect(screen.getByText(message)).toBeInTheDocument();
		expect(screen.getByText('ada@gh.test')).toBeInTheDocument();
	});

	test('linking a provider redirects to the API link endpoint', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: /Link GitHub/ }));
		expect(assignedHref).toBe('https://api.example/api/v1/auth/link/github');
		expect(screen.getByRole('button', { name: /Linking/ })).toBeDisabled();
	});

	test('a failed account load falls back to an empty list', async () => {
		authApi.getLinkedAccounts.mockRejectedValue(new Error('offline'));
		const { container } = await mount();
		await waitFor(() => expect(container.querySelector('[aria-label^="Unlink"]')).toBeNull());
		expect(screen.queryByText('Link another account')).toBeNull();
	});

	test('announces the sign-in methods while they load, in a status that stays', async () => {
		let finish: (list: LinkedAuthProvider[]) => void = () => {};
		authApi.getLinkedAccounts.mockReturnValue(new Promise(r => (finish = r)));
		await mount();
		const status = screen.getByText('Loading sign-in methods');
		expect(screen.queryByText('Link another account')).toBeNull();
		expect(status).toHaveTextContent('Loading sign-in methods');

		finish([account()]);
		await settle();

		expect(status).toBeInTheDocument();
		expect(status).toHaveTextContent('');
	});

	test('Sessions is a section, Sharing and Notifications are not, and nothing says Coming soon', async () => {
		await mount();
		const titles = screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent?.trim());
		expect(titles).toContain('Sessions');
		expect(titles).not.toContain('Sharing');
		expect(titles).not.toContain('Notifications');
		expect(screen.queryByText('Invite household member')).toBeNull();
		expect(screen.queryByText('Coming soon')).toBeNull();
		expect(screen.queryByText('Coming Soon')).toBeNull();
	});

	test('Delete account opens the three steps, starting with the export', async () => {
		authApi.getDeletionPreview.mockResolvedValue({
			graceDays: 7,
			sharedVehicles: [],
			sharedVehicleCount: 0,
			purgeAt: null,
			removes: { vehicles: 1, expenses: 2, photos: 0, trips: 0, insurancePolicies: 0 }
		});
		await mount();
		expect(authApi.getDeletionPreview).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByTestId('delete-account-start'));
		await waitFor(() => expect(authApi.getDeletionPreview).toHaveBeenCalledWith(undefined));
		expect(await screen.findByText('Step 1 of 3')).toBeInTheDocument();
		expect(screen.getByTestId('delete-account-export')).toHaveAttribute(
			'href',
			'/settings/data#export'
		);
		const flow = screen.getByTestId('delete-account-flow');
		await fireEvent.click(within(flow).getByRole('button', { name: 'Cancel' }));
		expect(screen.queryByTestId('delete-account-flow')).toBeNull();
	});
});

describe('Profile link callback banners', () => {
	test.each([
		['account_conflict', 'This account is already linked to a different user.'],
		['already_linked', 'This account is already linked to your profile.'],
		['cancelled', 'Linking was cancelled.'],
		['invalid_state', 'The linking session expired. Please try again.'],
		[
			'session_mismatch',
			'You were signed in as someone else when linking finished. Sign in again and retry.'
		],
		['unknown_provider', 'This sign-in method is not supported.'],
		[
			'no_email',
			"We couldn't retrieve your email from this provider. Please check your provider's privacy settings."
		],
		['provider_unavailable', 'The sign-in provider is temporarily unavailable. Please try again.'],
		[
			'provider_error',
			'The sign-in provider refused the request. Try again later, or ask the admin to check the sign-in settings.'
		]
	])('link_error=%s shows its message', async (code, message) => {
		page.url = new URL(`https://app.example/profile?link_error=${code}`);
		await mount();
		expect(screen.getByRole('alert')).toHaveTextContent(message);
	});

	test('an unknown link_error shows no banner', async () => {
		page.url = new URL('https://app.example/profile?link_error=weird&success=weird');
		await mount();
		expect(screen.queryByText(/already linked|cancelled|linked successfully/)).toBeNull();
	});

	test('success=linked confirms the link', async () => {
		page.url = new URL('https://app.example/profile?success=linked');
		await mount();
		expect(
			screen.getByText('Account linked successfully.').closest('[role="status"]')
		).not.toBeNull();
	});
});
