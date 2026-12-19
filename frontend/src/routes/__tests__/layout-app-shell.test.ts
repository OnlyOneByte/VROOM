import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { toast } from 'svelte-sonner';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import type { User } from '#lib/types/index.ts';
import type { SyncConflict } from '#lib/utils/sync/sync-state.svelte.ts';

const location = vi.hoisted(() => ({ path: '/dashboard' }));
const goto = vi.hoisted(() => vi.fn());
const updated = vi.hoisted(() => ({ current: false, check: vi.fn() }));

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL(`http://localhost${location.path}`) };
	},
	updated
}));
vi.mock('$app/navigation', () => ({ goto, afterNavigate: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock('virtual:pwa-info', () => ({ pwaInfo: undefined }));
const maybeTriggerRecurringExpenses = vi.hoisted(() =>
	vi.fn((_options: { userId: string }) => Promise.resolve())
);
vi.mock('#lib/utils/reminder-helpers.ts', () => ({ maybeTriggerRecurringExpenses }));
vi.mock('#lib/utils/sync/sync-manager.ts', async () => {
	const { syncConflicts } = await import('#lib/utils/sync/sync-state.svelte.ts');
	const store = <T>(value: T) => ({
		get current() {
			return value;
		}
	});
	return {
		syncManager: { setupAutoSync: vi.fn(), syncAll: vi.fn(), retryParked: vi.fn() },
		fetchLastSyncTime: vi.fn(),
		syncConflicts,
		lastBackupTime: store<Date | null>(null),
		lastSheetsSync: store<Date | null>(null),
		lastDataChangeTime: store<Date | null>(null),
		backupEnabled: store(false),
		sheetsSyncEnabled: store(false),
		providerNeedsAttention: store(false)
	};
});

const mockFetch = vi.fn();
global.fetch = mockFetch;

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { offlineExpenseQueue } = await import('#lib/stores/offline.svelte.ts');
const { appStore } = await import('#lib/stores/app.svelte.ts');
const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
const { syncConflicts } = await import('#lib/utils/sync/sync-state.svelte.ts');
const Layout = (await import('../+layout.svelte')).default;

const alice: User = {
	id: 'alice',
	email: 'alice@example.com',
	displayName: 'Alice',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};
const bob: User = { ...alice, id: 'bob', email: 'bob@example.com', displayName: 'Bob' };

function meOk(user: User): Response {
	return new Response(
		JSON.stringify({ success: true, data: { user, session: { expiresAt: '2099-01-01' } } }),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	);
}

function meError(status: number): Response {
	return new Response(JSON.stringify({ error: { message: 'nope' } }), {
		status,
		headers: { 'content-type': 'application/json' }
	});
}

function queued(id: string): OfflineExpense {
	return {
		id,
		clientId: `cid-${id}`,
		vehicleId: 'v1',
		tags: [],
		category: 'misc',
		amount: 5,
		date: '2024-06-01',
		timestamp: 0,
		synced: false,
		version: '3.0'
	};
}

function deferredMe(): (response: Response) => void {
	let answer: (response: Response) => void = () => {};
	mockFetch.mockReturnValue(
		new Promise<Response>(resolve => {
			answer = resolve;
		})
	);
	return response => answer(response);
}

const pageContent = createRawSnippet(() => ({ render: () => '<p>Page content</p>' }));

beforeEach(() => {
	vi.clearAllMocks();
	mockFetch.mockReset();
	authStore.clearUser();
	ls.clear();
	offlineExpenseQueue.current = [];
	location.path = '/dashboard';
	updated.current = false;
});

describe('authStore.initialize from the remembered user', () => {
	it('signs the shell in at once and verifies the session in the background', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		const answer = deferredMe();

		const verified = authStore.initialize({ fromCache: true });

		expect(authStore.isAuthenticated).toBe(true);
		expect(authStore.isLoading).toBe(false);
		expect(authStore.user?.id).toBe('alice');
		expect(authStore.sessionUnverified).toBe(false);

		answer(meOk(alice));
		await verified;
		expect(authStore.isAuthenticated).toBe(true);
	});

	it('signs out and forgets the remembered user when the session has expired', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		mockFetch.mockResolvedValue(meError(401));

		await authStore.initialize({ fromCache: true });

		expect(authStore.isAuthenticated).toBe(false);
		expect(localStorage.getItem('vroom_last_user')).toBeNull();
	});

	it("never loads the remembered user's offline queue before the server names the user", async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([queued('alice-1')]));
		localStorage.setItem('vroom_offline_expenses:bob', JSON.stringify([queued('bob-1')]));
		const answer = deferredMe();

		const verified = authStore.initialize({ fromCache: true });
		expect(offlineExpenseQueue.current).toEqual([]);

		answer(meOk(bob));
		await verified;
		expect(authStore.user?.id).toBe('bob');
		await waitFor(() => expect(offlineExpenseQueue.current.map(e => e.id)).toEqual(['bob-1']));
	});

	it('forgets the remembered user on sign-out, so the next visit waits for the server', async () => {
		mockFetch.mockResolvedValueOnce(meOk(alice));
		await authStore.initialize();
		expect(authStore.remembersUser()).toBe(true);
		mockFetch.mockResolvedValueOnce(
			new Response(JSON.stringify({ success: true, data: null }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		await authStore.logout();

		expect(localStorage.getItem('vroom_last_user')).toBeNull();
		expect(authStore.remembersUser()).toBe(false);
	});

	it('waits for the server when not asked to use the remembered user', () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		deferredMe();

		void authStore.initialize();

		expect(authStore.isLoading).toBe(true);
		expect(authStore.isAuthenticated).toBe(false);
	});
});

describe('the root layout paints the app shell without waiting on /auth/me', () => {
	it('shows navigation and the page, not the splash, while a remembered session is checked', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		deferredMe();

		render(Layout, { children: pageContent });

		await waitFor(() => expect(screen.getByText('Page content')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'Skip to content' })).toBeInTheDocument();
		expect(screen.queryByText('Loading VROOM...')).toBeNull();
	});

	it('still runs the recurring-expense check once for the signed-in user, loaded after the shell', async () => {
		const carol: User = { ...alice, id: 'carol', email: 'carol@example.com', displayName: 'Carol' };
		localStorage.setItem('vroom_last_user', JSON.stringify(carol));
		mockFetch.mockImplementation(() => Promise.resolve(meOk(carol)));
		const forCarol = () =>
			maybeTriggerRecurringExpenses.mock.calls.filter(([options]) => options.userId === 'carol');

		render(Layout, { children: pageContent });

		await waitFor(() => expect(forCarol()).toHaveLength(1));
		expect(forCarol()[0]?.[0]).toEqual(
			expect.objectContaining({ isAuthed: true, trigger: expect.any(Function) })
		);
	});

	it('ends on /auth when the remembered session has expired', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		mockFetch.mockResolvedValue(meError(401));

		render(Layout, { children: pageContent });

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/auth'));
		expect(localStorage.getItem('vroom_last_user')).toBeNull();
	});

	it.each(['/', '/auth'])(
		'renders %s at once, without the splash or the app shell, when nobody signed in on this device',
		async path => {
			location.path = path;
			deferredMe();

			render(Layout, { children: pageContent });

			await waitFor(() => expect(screen.getByText('Page content')).toBeInTheDocument());
			expect(screen.queryByText('Loading VROOM...')).toBeNull();
			expect(screen.queryByRole('link', { name: 'Skip to content' })).toBeNull();
		}
	);

	it.each(['/', '/auth'])(
		'keeps the splash on %s for a remembered user until the server answers, so the page never flashes',
		async path => {
			location.path = path;
			localStorage.setItem('vroom_last_user', JSON.stringify(alice));
			deferredMe();

			render(Layout, { children: pageContent });

			await waitFor(() => expect(screen.getByText('Loading VROOM...')).toBeInTheDocument());
			expect(screen.queryByText('Page content')).toBeNull();
			expect(screen.queryByRole('link', { name: 'Skip to content' })).toBeNull();
			expect(authStore.isAuthenticated).toBe(false);
		}
	);

	it.each(['/privacypolicy', '/termsofservice'])('renders %s at once', path => {
		location.path = path;
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		deferredMe();

		render(Layout, { children: pageContent });

		expect(screen.getByText('Page content')).toBeInTheDocument();
		expect(screen.queryByText('Loading VROOM...')).toBeNull();
	});

	it('starts offline from the remembered user with its queue when the server is unreachable', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify(alice));
		localStorage.setItem('vroom_offline_expenses:alice', JSON.stringify([queued('alice-1')]));
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		render(Layout, { children: pageContent });

		await waitFor(() => expect(authStore.sessionUnverified).toBe(true));
		expect(screen.getByText('Page content')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Skip to content' })).toBeInTheDocument();
		expect(offlineExpenseQueue.current.map(e => e.id)).toEqual(['alice-1']);
		await waitFor(() => expect(settingsStore.error).not.toBeNull());
	});

	it.each([
		['/dashboard', false],
		['/privacypolicy', true]
	])('a waiting account on %s never gets the app shell', async (path, showsPage) => {
		location.path = path;
		mockFetch.mockResolvedValue(
			new Response(
				JSON.stringify({
					success: true,
					data: { user: alice, session: { expiresAt: '2099-01-01' }, pendingApproval: true }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
		);

		render(Layout, { children: pageContent });

		await waitFor(() => expect(authStore.user?.pendingApproval).toBe(true));
		if (showsPage) {
			expect(screen.getByText('Page content')).toBeInTheDocument();
		} else {
			expect(await screen.findByTestId('account-pending')).toBeInTheDocument();
			expect(screen.queryByText('Page content')).toBeNull();
		}
		expect(screen.queryByRole('link', { name: 'Skip to content' })).toBeNull();
		expect(screen.queryByTestId('account-pending') !== null).toBe(!showsPage);
		expect(mockFetch.mock.calls.map(([url]) => String(url))).not.toContainEqual(
			expect.stringContaining('/settings')
		);
	});

	it.each([
		[true, 'shows'],
		[false, 'does not show']
	])('a demo session (%s) %s the “changes aren’t saved” banner', async (demo, _label) => {
		mockFetch.mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						success: true,
						data: { user: alice, session: { expiresAt: '2099-01-01' }, demo }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
		);

		render(Layout, { children: pageContent });

		await waitFor(() => expect(authStore.user?.id).toBe('alice'));
		expect(await screen.findByText('Page content')).toBeInTheDocument();
		if (demo) {
			const banner = await screen.findByRole('complementary', { name: 'Demo garage' });
			expect(banner).toHaveTextContent('Demo garage. Look around: changes aren’t saved.');
		} else {
			expect(authStore.user?.demo).toBeUndefined();
			expect(screen.queryByTestId('demo-banner')).toBeNull();
		}
	});

	it('a remembered demo session keeps the banner offline, and signing out removes it', async () => {
		localStorage.setItem('vroom_last_user', JSON.stringify({ ...alice, demo: true }));
		mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

		render(Layout, { children: pageContent });

		await waitFor(() => expect(authStore.sessionUnverified).toBe(true));
		expect(await screen.findByTestId('demo-banner')).toBeInTheDocument();

		authStore.clearUser();

		await waitFor(() => expect(screen.queryByTestId('demo-banner')).toBeNull());
	});

	it('keeps the branded splash on a protected route when nobody signed in on this device', () => {
		deferredMe();

		render(Layout, { children: pageContent });

		expect(screen.getByText('Loading VROOM...')).toBeInTheDocument();
		expect(screen.queryByText('Page content')).toBeNull();
	});
});

describe('the root layout when another account signs in within the tab', () => {
	function serve(user: () => User, currency: () => string) {
		mockFetch.mockImplementation((url: string) => {
			const body = String(url).includes('/settings')
				? {
						success: true,
						data: {
							id: `s-${user().id}`,
							userId: user().id,
							unitPreferences: {
								distanceUnit: 'miles',
								volumeUnit: 'gallons_us',
								chargeUnit: 'kwh'
							},
							currencyUnit: currency(),
							autoBackupEnabled: false,
							backupFrequency: 'daily',
							createdAt: '2024-01-01T00:00:00Z',
							updatedAt: '2024-01-01T00:00:00Z'
						}
					}
				: { success: true, data: { user: user(), session: { expiresAt: '2099-01-01' } } };
			return Promise.resolve(
				new Response(JSON.stringify(body), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			);
		});
	}

	it('draws the page again and loads that account settings after a session recheck', async () => {
		let signedIn = alice;
		serve(
			() => signedIn,
			() => (signedIn.id === 'alice' ? 'EUR' : 'JPY')
		);
		let mounts = 0;
		const countedPage = createRawSnippet(() => ({
			render: () => '<p>Page content</p>',
			setup: () => {
				mounts++;
			}
		}));
		render(Layout, { children: countedPage });
		await waitFor(() => expect(settingsStore.settings?.currencyUnit).toBe('EUR'));
		const before = mounts;

		signedIn = bob;
		await authStore.recheckSession();

		await waitFor(() => expect(settingsStore.settings?.currencyUnit).toBe('JPY'));
		expect(authStore.user?.id).toBe('bob');
		expect(mounts).toBe(before + 1);
		expect(screen.getByText('Page content')).toBeInTheDocument();
	});

	it('closes a conflict that was open for the previous account', async () => {
		let signedIn = alice;
		serve(
			() => signedIn,
			() => 'EUR'
		);
		const conflict: SyncConflict = {
			id: 'c1',
			owner: 'alice',
			localExpense: {
				id: 'c1',
				vehicleId: 'v1',
				category: 'fuel',
				amount: 40,
				date: '2024-05-01',
				description: 'Corner station fill-up',
				tags: [],
				timestamp: 0,
				synced: false
			},
			serverExpense: { id: 's1', amount: 41, date: '2024-05-01', tags: [] }
		};
		syncConflicts.current = [conflict];
		try {
			render(Layout, { children: pageContent });
			expect(await screen.findByText('Corner station fill-up')).toBeInTheDocument();

			signedIn = bob;
			await authStore.recheckSession();

			await waitFor(() => expect(authStore.user?.id).toBe('bob'));
			await waitFor(() =>
				expect(screen.queryByText('Corner station fill-up')).not.toBeInTheDocument()
			);
		} finally {
			syncConflicts.current = [];
		}
	});
});

describe('the root layout shows the setup page on its own', () => {
	it('renders /setup without the app navigation', async () => {
		location.path = '/setup';
		mockFetch.mockImplementation(async () => meOk(alice));
		render(Layout, { children: pageContent });
		await authStore.initialize();

		expect(await screen.findByText('Page content')).toBeVisible();
		expect(screen.queryByRole('navigation')).toBeNull();
	});
});

describe('the root layout hands toasts to the toaster', () => {
	it('a toast posted right after its old one is dismissed is shown, not dismissed with it', async () => {
		deferredMe();
		const shown = vi.spyOn(toast, 'success');
		const dismissed = vi.spyOn(toast, 'dismiss');
		render(Layout, { children: pageContent });

		appStore.dismissToast('expense-delete-e1');
		appStore.addNotification({
			type: 'success',
			message: 'Deleted “Fuel”',
			toastId: 'expense-delete-e1'
		});

		await waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(dismissed).toHaveBeenCalledWith('expense-delete-e1'));
		expect(dismissed.mock.invocationCallOrder[0]!).toBeLessThan(shown.mock.invocationCallOrder[0]!);
		shown.mockRestore();
		dismissed.mockRestore();
	});

	it('signing out takes down every toast on screen', async () => {
		deferredMe();
		const dismissed = vi.spyOn(toast, 'dismiss');
		authStore.setUser(alice);
		render(Layout, { children: pageContent });
		await waitFor(() => expect(appStore.toastDismissals).toEqual([]));
		dismissed.mockClear();

		authStore.clearUser();

		await waitFor(() => expect(dismissed).toHaveBeenCalledWith(undefined));
		dismissed.mockRestore();
	});

	it('a notice posted as the session ends is shown after the old ones are taken down', async () => {
		deferredMe();
		const shown = vi.spyOn(toast, 'warning');
		const dismissed = vi.spyOn(toast, 'dismiss');
		authStore.setUser(alice);
		render(Layout, { children: pageContent });
		await waitFor(() => expect(appStore.toastDismissals).toEqual([]));
		dismissed.mockClear();

		authStore.clearUser();
		appStore.addNotification({ type: 'warning', message: 'Your session has ended.' });

		await waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
		expect(dismissed).toHaveBeenCalledWith(undefined);
		expect(dismissed.mock.invocationCallOrder[0]!).toBeLessThan(shown.mock.invocationCallOrder[0]!);
		shown.mockRestore();
		dismissed.mockRestore();
	});

	it('offers a reload, without reloading, when a new version is deployed', async () => {
		deferredMe();
		const shown = vi.spyOn(toast, 'info');
		const reload = vi.spyOn(window.location, 'reload');
		updated.current = true;

		render(Layout, { children: pageContent });

		await waitFor(() =>
			expect(shown).toHaveBeenCalledWith(
				'A new version of VROOM is ready.',
				expect.objectContaining({
					id: 'sync-code-reload',
					duration: Number.POSITIVE_INFINITY,
					action: expect.objectContaining({ label: 'Reload' })
				})
			)
		);
		expect(reload).not.toHaveBeenCalled();
		shown.mockRestore();
		reload.mockRestore();
	});
});
