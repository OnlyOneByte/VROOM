import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import type { AccountEvent } from '#lib/services/auth-api.ts';

const { authApi, showError, showSuccess } = vi.hoisted(() => ({
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>(),
	authApi: {
		getAccountEvents: vi.fn<() => Promise<AccountEvent[]>>(),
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

const AccountActivityCard = (await import('../account-activity-card.svelte')).default;

const now = Math.floor(Date.now() / 1000);

function event(overrides: Partial<AccountEvent>): AccountEvent {
	return {
		id: 'e1',
		kind: 'session_ended',
		occurredAt: now - 3 * 3600,
		device: null,
		network: null,
		signInMethod: null,
		count: null,
		session: null,
		...overrides
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

async function mount() {
	render(AccountActivityCard, {
		providers: [
			{ id: 'google', displayName: 'Google' },
			{ id: 'github', displayName: 'GitHub' }
		]
	});
	await settle();
}

const rows = () =>
	within(screen.getByRole('list', { name: 'Recent activity' })).getAllByRole('listitem');

beforeEach(() => {
	vi.clearAllMocks();
	authApi.getAccountEvents.mockResolvedValue([]);
	authApi.endSession.mockResolvedValue();
	authApi.endOtherSessions.mockResolvedValue(2);
});

afterEach(cleanup);

describe('Recent activity card', () => {
	test('names each kind of change in plain words, with when and its details', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({
				id: 'a',
				kind: 'signed_in_new_browser',
				device: 'Firefox on macOS',
				network: '203.0.113.0/24',
				signInMethod: 'github'
			}),
			event({ id: 'b', kind: 'method_linked', signInMethod: 'google' }),
			event({ id: 'c', kind: 'method_unlinked', signInMethod: 'okta' }),
			event({ id: 'd', kind: 'session_ended', device: 'Safari on iOS' }),
			event({ id: 'e', kind: 'other_sessions_ended', count: 3 }),
			event({ id: 'f', kind: 'other_sessions_ended', count: 1 })
		]);
		await mount();
		const [signIn, linked, unlinked, ended, others, one] = rows();
		expect(signIn).toHaveTextContent('Signed in from a new browser');
		expect(signIn).toHaveTextContent('Firefox on macOS · with GitHub · Network 203.0.113.0/24');
		expect(signIn).toHaveTextContent('3h ago');
		expect(linked).toHaveTextContent('Linked Google');
		expect(unlinked).toHaveTextContent('Unlinked Okta');
		expect(ended).toHaveTextContent('Signed out a device');
		expect(ended).toHaveTextContent('Safari on iOS');
		expect(others).toHaveTextContent('Signed out everywhere else');
		expect(others).toHaveTextContent('3 other devices');
		expect(one).toHaveTextContent('1 other device');
	});

	test('an event with no recorded browser still reads clearly', async () => {
		authApi.getAccountEvents.mockResolvedValue([event({ kind: 'session_ended' })]);
		await mount();
		expect(rows()[0]).toHaveTextContent('Unrecognized browser');
	});

	test('says when an admin turned the account off or back on, with no "Wasn\'t you?"', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({ id: 'a', kind: 'account_disabled', count: 2 }),
			event({ id: 'b', kind: 'account_disabled', count: 1 }),
			event({ id: 'c', kind: 'account_enabled' })
		]);
		await mount();
		const [off, offOne, on] = rows();
		expect(off).toHaveTextContent('An admin turned this account off');
		expect(off).toHaveTextContent('Signed out 2 devices');
		expect(offOne).toHaveTextContent('Signed out 1 device');
		expect(on).toHaveTextContent('An admin turned this account back on');
		for (const row of rows()) expect(within(row).queryByRole('button')).toBeNull();
	});

	test('says when an admin signed the account out everywhere, with no "Wasn\'t you?"', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({ id: 'a', kind: 'signed_out_by_admin', count: 3 })
		]);
		await mount();
		expect(rows()[0]).toHaveTextContent('An admin signed this account out everywhere');
		expect(rows()[0]).toHaveTextContent('Signed out 3 devices');
		expect(within(rows()[0]!).queryByRole('button')).toBeNull();
	});

	test('a kind this screen does not know yet still shows a plain row', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({ kind: 'something_new' as AccountEvent['kind'], device: 'Firefox on macOS' })
		]);
		await mount();
		expect(rows()[0]).toHaveTextContent('Account change');
		expect(rows()[0]).not.toHaveTextContent('Firefox');
		expect(rows()[0]).not.toHaveTextContent('browser');
	});

	test('linking rows and a sign-out with no count carry no extra detail', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({ id: 'a', kind: 'method_linked', signInMethod: 'google', device: 'Firefox on macOS' }),
			event({
				id: 'b',
				kind: 'method_unlinked',
				signInMethod: 'google',
				device: 'Firefox on macOS'
			}),
			event({ id: 'c', kind: 'other_sessions_ended', count: null })
		]);
		await mount();
		for (const row of rows()) expect(row.querySelectorAll('p')).toHaveLength(2);
		expect(rows()[2]).not.toHaveTextContent('0 other');
	});

	test('each time is a machine-readable date with the full date on hand', async () => {
		authApi.getAccountEvents.mockResolvedValue([event({ occurredAt: 1_700_000_000 })]);
		await mount();
		const time = rows()[0]?.querySelector('time');
		expect(time?.getAttribute('datetime')).toBe(new Date(1_700_000_000_000).toISOString());
		expect(time?.textContent).toMatch(/2023/);
	});

	test('with nothing recorded yet it says what will show up', async () => {
		await mount();
		expect(screen.getByText(/^Nothing yet\./)).toBeInTheDocument();
		expect(screen.queryByRole('list')).toBeNull();
	});

	test('reloading shows new events', async () => {
		const { component } = render(AccountActivityCard, { providers: [] });
		await settle();
		authApi.getAccountEvents.mockResolvedValue([event({ kind: 'method_linked' })]);
		await (component as unknown as { load: () => Promise<void> }).load();
		await settle();
		expect(rows()[0]).toHaveTextContent('Linked a sign-in method');
	});

	test('a failed load says so, and Retry brings the list back with focus on it', async () => {
		authApi.getAccountEvents.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		authApi.getAccountEvents.mockResolvedValue([event({ kind: 'session_ended' })]);
		await mount();
		expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your recent activity");
		expect(screen.getByRole('alert')).toHaveTextContent(SERVER_FAILURE_MESSAGE);
		const retry = screen.getByRole('button', { name: 'Retry' });
		retry.focus();
		await fireEvent.click(retry);
		await settle();
		expect(screen.queryByRole('alert')).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole('list', { name: 'Recent activity' }));
	});

	test('shows placeholders and announces loading in a status that stays', async () => {
		let finish: (list: AccountEvent[]) => void = () => {};
		authApi.getAccountEvents.mockReturnValue(new Promise(r => (finish = r)));
		const { container } = render(AccountActivityCard, { providers: [] });
		await settle();
		const status = screen.getByRole('status');
		expect(status).toHaveTextContent('Loading recent activity');
		expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
		finish([]);
		await settle();
		expect(status).toHaveTextContent('');
	});

	test('each row shows its full date as text, not only on hover', async () => {
		authApi.getAccountEvents.mockResolvedValue([
			event({ kind: 'method_linked', signInMethod: 'google', occurredAt: 1_700_000_000 })
		]);
		await mount();
		const full = new Intl.DateTimeFormat(undefined, {
			dateStyle: 'medium',
			timeStyle: 'short'
		}).format(new Date(1_700_000_000_000));
		expect(rows()[0]).toHaveTextContent(full);
	});

	test('when Retry finds nothing, focus moves to the empty message', async () => {
		authApi.getAccountEvents.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		await mount();
		const retry = screen.getByRole('button', { name: 'Retry' });
		retry.focus();
		await fireEvent.click(retry);
		await settle();
		const empty = screen.getByText(/^Nothing yet\./);
		expect(empty).toHaveAttribute('tabindex', '-1');
		expect(document.activeElement).toBe(empty);
	});
});

describe("Wasn't you?", () => {
	const fromHere = event({
		id: 'here',
		kind: 'other_sessions_ended',
		count: 1,
		session: { id: 'h-here', current: true }
	});
	const fromElsewhere = event({
		id: 'there',
		kind: 'signed_in_new_browser',
		device: 'Safari on iOS',
		session: { id: 'h-there', current: false }
	});
	const alreadyGone = event({
		id: 'gone',
		kind: 'method_linked',
		signInMethod: 'github',
		session: null
	});

	async function open(name: RegExp) {
		await fireEvent.click(screen.getByRole('button', { name }));
		await fireEvent.click(await screen.findByRole('button', { name: "Wasn't you?" }));
		return within(await screen.findByRole('alertdialog'));
	}

	test('is offered on changes made elsewhere, never on ones made from this browser', async () => {
		authApi.getAccountEvents.mockResolvedValue([fromHere, fromElsewhere, alreadyGone]);
		await mount();
		const [here, there, gone] = rows();
		expect(within(here as HTMLElement).queryByRole('button')).toBeNull();
		expect(
			within(there as HTMLElement).getByRole('button', { name: /^More for/ })
		).toBeInTheDocument();
		expect(
			within(gone as HTMLElement).getByRole('button', { name: /^More for/ })
		).toBeInTheDocument();
	});

	test('signs out the browser that did it, then refreshes and tells the page', async () => {
		const onChange = vi.fn();
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere]);
		render(AccountActivityCard, { providers: [], onChange });
		await settle();
		const dialog = await open(/^More for Signed in from a new browser/);
		await fireEvent.click(dialog.getByRole('button', { name: 'Sign out that browser' }));
		await settle();
		expect(authApi.endSession).toHaveBeenCalledWith('h-there');
		expect(authApi.endOtherSessions).not.toHaveBeenCalled();
		expect(showSuccess).toHaveBeenCalledWith('That browser is signed out');
		expect(onChange).toHaveBeenCalledOnce();
		expect(authApi.getAccountEvents).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	test('the dialog explains itself, and only signing out that browser looks destructive', async () => {
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere]);
		await mount();
		const dialog = await open(/^More for/);
		expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
			/Sign out the browser that did this/
		);
		expect(dialog.getByRole('button', { name: 'Sign out that browser' }).className).toContain(
			'bg-destructive'
		);
		expect(
			dialog.getByRole('button', { name: 'Sign out everywhere else' }).className
		).not.toContain('bg-destructive');
	});

	test('while a sign-out runs, both actions are off so it cannot be sent twice', async () => {
		authApi.endSession.mockReturnValue(new Promise(() => {}));
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere]);
		await mount();
		const dialog = await open(/^More for/);
		await fireEvent.click(dialog.getByRole('button', { name: 'Sign out that browser' }));
		await settle();
		expect(dialog.getByRole('button', { name: 'Sign out that browser' })).toBeDisabled();
		expect(dialog.getByRole('button', { name: 'Sign out everywhere else' })).toBeDisabled();
		expect(authApi.endSession).toHaveBeenCalledOnce();
	});

	test('can sign out everywhere else instead', async () => {
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere]);
		await mount();
		const dialog = await open(/^More for/);
		await fireEvent.click(dialog.getByRole('button', { name: 'Sign out everywhere else' }));
		await settle();
		expect(authApi.endOtherSessions).toHaveBeenCalledOnce();
		expect(authApi.endSession).not.toHaveBeenCalled();
		expect(showSuccess).toHaveBeenCalledWith('Signed out everywhere else');
	});

	test('sits in a row menu, not as a button on every row, and Escape goes back to that menu button', async () => {
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere, alreadyGone]);
		await mount();
		expect(screen.queryByRole('button', { name: "Wasn't you?" })).toBeNull();
		const trigger = screen.getByRole('button', { name: /^More for Signed in from a new browser/ });
		await open(/^More for Signed in from a new browser/);
		await fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
		await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	test('a method the server no longer offers still has its proper name', async () => {
		authApi.getAccountEvents.mockResolvedValue([alreadyGone]);
		render(AccountActivityCard, { providers: [] });
		await settle();
		expect(rows()[0]).toHaveTextContent('Linked GitHub');
	});

	test('when that browser is already signed out, it only offers signing out everywhere else', async () => {
		authApi.getAccountEvents.mockResolvedValue([alreadyGone]);
		await mount();
		const dialog = await open(/^More for Linked GitHub/);
		expect(dialog.queryByRole('button', { name: 'Sign out that browser' })).toBeNull();
		expect(dialog.getByText(/signed out now, or this change is older/)).toBeInTheDocument();
		expect(dialog.getByRole('button', { name: 'Sign out everywhere else' })).toBeInTheDocument();
	});

	test('a failure says why and keeps the dialog open', async () => {
		authApi.endSession.mockRejectedValue(new ApiError('Internal server error', 500));
		authApi.getAccountEvents.mockResolvedValue([fromElsewhere]);
		await mount();
		const dialog = await open(/^More for/);
		await fireEvent.click(dialog.getByRole('button', { name: 'Sign out that browser' }));
		await settle();
		expect(showError).toHaveBeenCalledWith(
			`Couldn't sign out that browser. ${SERVER_FAILURE_MESSAGE}`
		);
		expect(showSuccess).not.toHaveBeenCalled();
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
	});
});
