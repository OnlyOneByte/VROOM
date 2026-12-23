import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import type { SignInSession } from '#lib/services/auth-api.ts';

const { authApi, showError, showSuccess } = vi.hoisted(() => ({
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>(),
	authApi: {
		getSessions: vi.fn<() => Promise<SignInSession[]>>(),
		endSession: vi.fn<(id: string) => Promise<void>>(),
		endOtherSessions: vi.fn<() => Promise<number>>()
	}
}));

vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: (message: string) => showSuccess(message)
	}
}));

const SessionsCard = (await import('../sessions-card.svelte')).default;

const NOW = new Date(2024, 5, 15, 8, 0, 0);
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const now = seconds(NOW);

function session(overrides: Partial<SignInSession> = {}): SignInSession {
	return {
		id: 'here',
		current: true,
		createdAt: seconds(new Date(2024, 5, 12, 8, 0, 0)),
		lastSeenAt: now,
		device: 'Chrome on macOS',
		network: '198.51.100.0/24',
		signInMethod: 'google',
		installedApp: false,
		...overrides
	};
}

const phone = session({
	id: 'phone',
	current: false,
	lastSeenAt: seconds(new Date(2024, 5, 15, 5, 0, 0)),
	device: 'Safari on iOS',
	signInMethod: 'github'
});

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount() {
	render(SessionsCard, {
		providers: [
			{ id: 'google', displayName: 'Google' },
			{ id: 'github', displayName: 'GitHub' }
		]
	});
	await settle();
}

async function answerDialog(label: string) {
	await fireEvent.click(
		within(await screen.findByRole('alertdialog')).getByRole('button', { name: label })
	);
	await settle();
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	vi.clearAllMocks();
	authApi.getSessions.mockResolvedValue([session(), phone]);
	authApi.endSession.mockResolvedValue();
	authApi.endOtherSessions.mockResolvedValue(1);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('Sessions card', () => {
	test('lists each session with its device, activity, sign-in method and network', async () => {
		await mount();
		const items = within(screen.getByRole('list', { name: 'Sessions' })).getAllByRole('listitem');
		expect(items).toHaveLength(2);
		expect(items[0]).toHaveTextContent('Chrome on macOS');
		expect(items[0]).toHaveTextContent('This device');
		expect(items[0]).toHaveTextContent('Active now');
		expect(items[0]).toHaveTextContent(
			'Signed in 3 days ago with Google · Network 198.51.100.0/24'
		);
		expect(items[1]).toHaveTextContent('Last active 3h ago');
		expect(items[1]).toHaveTextContent('with GitHub');
		expect(items[1]).not.toHaveTextContent('This device');
	});

	test('a sign-in from late last night reads as yesterday, not today', async () => {
		authApi.getSessions.mockResolvedValue([
			session({ createdAt: seconds(new Date(2024, 5, 14, 23, 30, 0)) }),
			{ ...phone, createdAt: seconds(new Date(2024, 5, 15, 0, 10, 0)) }
		]);
		await mount();
		const item = (device: string) => screen.getByText(device).closest('li');
		expect(item('Chrome on macOS')).toHaveTextContent('Signed in yesterday with Google');
		expect(item('Safari on iOS')).toHaveTextContent('Signed in today with GitHub');
	});

	test('a session from the installed app says so', async () => {
		authApi.getSessions.mockResolvedValue([session(), { ...phone, installedApp: true }]);
		await mount();
		const [here, app] = screen.getAllByRole('listitem');
		expect(here).not.toHaveTextContent('VROOM app');
		expect(app).toHaveTextContent('VROOM app');
	});

	test('ending sessions tells the page something changed, and a failure does not', async () => {
		const onChange = vi.fn();
		render(SessionsCard, { providers: [], onChange });
		await settle();
		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Safari on iOS/ }));
		await answerDialog('Sign out');
		expect(onChange).toHaveBeenCalledOnce();

		authApi.endOtherSessions.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		authApi.getSessions.mockResolvedValue([session(), phone]);
		cleanup();
		render(SessionsCard, { providers: [], onChange });
		await settle();
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere else' }));
		await answerDialog('Sign out others');
		expect(onChange).toHaveBeenCalledOnce();
	});

	test('this device has no End button, the others do', async () => {
		await mount();
		expect(screen.getAllByRole('button', { name: /^Sign out (?!everywhere)/ })).toHaveLength(1);
		expect(screen.getByRole('button', { name: /^Sign out Safari on iOS/ })).toBeEnabled();
	});

	test('a session with no recorded details still reads clearly', async () => {
		authApi.getSessions.mockResolvedValue([
			session(),
			session({
				id: 'old',
				current: false,
				createdAt: null,
				lastSeenAt: null,
				device: null,
				network: null,
				signInMethod: null
			})
		]);
		await mount();
		const old = screen.getAllByRole('listitem')[1] as HTMLElement;
		expect(old).toHaveTextContent('Unrecognized browser');
		expect(old).toHaveTextContent('Last active not recorded');
		expect(old).not.toHaveTextContent('Signed in');
	});

	test('an unknown sign-in method is still named', async () => {
		authApi.getSessions.mockResolvedValue([session({ signInMethod: 'okta' })]);
		await mount();
		expect(screen.getByRole('listitem')).toHaveTextContent('with Okta');
	});

	test('ending a session asks first, then removes it', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Safari on iOS/ }));
		expect(screen.getByRole('alertdialog')).toHaveTextContent(
			'Safari on iOS will be signed out the next time it opens VROOM. You stay signed in here.'
		);
		await answerDialog('Sign out');
		expect(authApi.endSession).toHaveBeenCalledWith('phone');
		expect(screen.queryByText('Safari on iOS')).toBeNull();
		expect(showSuccess).toHaveBeenCalledWith('Device signed out');
	});

	test('cancelling keeps the session', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Safari on iOS/ }));
		await answerDialog('Cancel');
		expect(authApi.endSession).not.toHaveBeenCalled();
		expect(screen.getByText('Safari on iOS')).toBeInTheDocument();
	});

	test('a failed end keeps the session and says why', async () => {
		authApi.endSession.mockRejectedValue(new ApiError('Internal server error', 500));
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Safari on iOS/ }));
		await answerDialog('Sign out');
		expect(showError).toHaveBeenCalledWith(
			`Couldn't sign out that device. ${SERVER_FAILURE_MESSAGE}`
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(screen.getAllByText('Safari on iOS').length).toBeGreaterThan(0);
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('sign out everywhere else asks first, then leaves only this device', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere else' }));
		await answerDialog('Sign out others');
		expect(authApi.endOtherSessions).toHaveBeenCalledOnce();
		expect(screen.getAllByRole('listitem')).toHaveLength(1);
		expect(screen.getByText('Chrome on macOS')).toBeInTheDocument();
		expect(showSuccess).toHaveBeenCalledWith('Signed out 1 other device');
		expect(screen.getByRole('button', { name: 'Sign out everywhere else' })).toBeDisabled();
		expect(screen.getByText('You are signed in only here.')).toBeInTheDocument();
	});

	test('a failed sign out everywhere else keeps the list and its confirm step', async () => {
		authApi.endOtherSessions.mockRejectedValue(new ApiError('Internal server error', 500));
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere else' }));
		await answerDialog('Sign out others');
		expect(showError).toHaveBeenCalledWith(
			`Couldn't sign out your other devices. ${SERVER_FAILURE_MESSAGE}`
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(
			within(screen.getByRole('list', { name: 'Sessions' })).getAllByRole('listitem')
		).toHaveLength(2);
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('with only this device, sign out everywhere else is off', async () => {
		authApi.getSessions.mockResolvedValue([session()]);
		await mount();
		expect(screen.getByRole('button', { name: 'Sign out everywhere else' })).toBeDisabled();
	});

	test('a failed load says so and can try again', async () => {
		authApi.getSessions.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		await mount();
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your sessions");
		expect(screen.getByRole('alert')).toHaveTextContent(SERVER_FAILURE_MESSAGE);
		const retry = screen.getByRole('button', { name: 'Retry' });
		retry.focus();
		await fireEvent.click(retry);
		await settle();
		expect(screen.queryByRole('alert')).toBeNull();
		expect(screen.getAllByRole('listitem')).toHaveLength(2);
		expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Sessions' }));
	});

	test('while a retry is in flight it never claims you are signed in only here', async () => {
		authApi.getSessions.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		await mount();
		authApi.getSessions.mockReturnValue(new Promise(() => {}));
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByText('You are signed in only here.')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Sign out everywhere else' })).toBeNull();
		expect(screen.getByRole('alert')).toBeInTheDocument();
	});

	test('shows placeholders while loading', async () => {
		authApi.getSessions.mockReturnValue(new Promise(() => {}));
		const { container } = render(SessionsCard, { providers: [] });
		await settle();
		expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
		expect(screen.queryByRole('list')).toBeNull();
	});

	test('a session seen a moment ago reads naturally, and its End button says when', async () => {
		authApi.getSessions.mockResolvedValue([session(), { ...phone, lastSeenAt: now }]);
		await mount();
		expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('Last active just now');
		expect(
			screen.getByRole('button', { name: 'Sign out Safari on iOS, last active just now' })
		).toBeInTheDocument();
	});

	test('after ending a session, focus moves to the next End button, or to the list', async () => {
		const tablet = { ...phone, id: 'tablet', device: 'Firefox on Android' };
		authApi.getSessions.mockResolvedValue([session(), phone, tablet]);
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Safari on iOS/ }));
		await answerDialog('Sign out');
		await settle();
		expect(document.activeElement).toBe(
			screen.getByRole('button', { name: /^Sign out Firefox on Android/ })
		);

		await fireEvent.click(screen.getByRole('button', { name: /^Sign out Firefox on Android/ }));
		await answerDialog('Sign out');
		await settle();
		expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Sessions' }));
	});

	test('after signing out everywhere else, focus moves to the list', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere else' }));
		expect(screen.getByRole('alertdialog')).toHaveTextContent(
			'This signs out 1 other device. You stay signed in here.'
		);
		await answerDialog('Sign out others');
		await settle();
		expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Sessions' }));
	});

	test('announces loading in a status that stays', async () => {
		let finish: (list: SignInSession[]) => void = () => {};
		authApi.getSessions.mockReturnValue(new Promise(r => (finish = r)));
		await mount();
		const status = screen.getByRole('status');
		expect(status).toHaveTextContent('Loading sessions');
		finish([session()]);
		await settle();
		expect(status).toBeInTheDocument();
		expect(status).toHaveTextContent('');
	});
});
