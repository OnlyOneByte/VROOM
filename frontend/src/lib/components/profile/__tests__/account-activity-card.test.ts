import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import type { AccountEvent } from '#lib/services/auth-api.ts';

const { authApi } = vi.hoisted(() => ({
	authApi: { getAccountEvents: vi.fn<() => Promise<AccountEvent[]>>() }
}));

vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));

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
		expect(rows()[0]).toHaveTextContent('Unrecognised browser');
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
		for (const row of rows()) expect(row.querySelectorAll('p')).toHaveLength(1);
		expect(rows()[2]).not.toHaveTextContent('0 other');
	});

	test('each time is a machine-readable date with the full date on hand', async () => {
		authApi.getAccountEvents.mockResolvedValue([event({ occurredAt: 1_700_000_000 })]);
		await mount();
		const time = rows()[0]?.querySelector('time');
		expect(time?.getAttribute('datetime')).toBe(new Date(1_700_000_000_000).toISOString());
		expect(time?.getAttribute('title')).toMatch(/2023/);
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
});
