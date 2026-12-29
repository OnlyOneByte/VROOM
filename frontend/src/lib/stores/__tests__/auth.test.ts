import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { authStore, pushReleaseSettled } from '../auth.svelte';
import { recentlySynced, rememberSynced } from '#lib/utils/sync/recently-synced.svelte.ts';
import { rememberSeenExpenses, seenExpense } from '#lib/utils/sync/queued-changes.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-owner.ts';
import type { Expense, User } from '../../types/index.js';

const releasePushForSignOut = vi.hoisted(() =>
	vi.fn(
		(_options?: {
			deviceOnly?: boolean;
			outgoingUserId?: string | null;
			incomingUserId?: string;
		}) => Promise.resolve<string | null>(null)
	)
);
const deviceSubscriptionEndpoint = vi.hoisted(() =>
	vi.fn(() => Promise.resolve<string | null>(null))
);
vi.mock('#lib/utils/push.ts', () => ({ releasePushForSignOut, deviceSubscriptionEndpoint }));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const onlineHandlers = vi
	.mocked(window.addEventListener)
	.mock.calls.filter(([type]) => type === 'online')
	.map(([, handler]) => handler as () => void);
const comeBackOnline = () => onlineHandlers.forEach(handler => handler());

const mockLocation = {
	href: ''
};
Object.defineProperty(window, 'location', {
	value: mockLocation,
	writable: true
});

const mockUser: User = {
	id: '1',
	email: 'test@example.com',
	displayName: 'Test User',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

function mockApiResponse(data: unknown, ok = true, status = 200) {
	return {
		ok,
		status,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve({ success: ok, data })
	};
}

function mockApiError(status: number, message = 'Error') {
	return {
		ok: false,
		status,
		headers: new Headers({ 'content-type': 'application/json' }),
		json: () => Promise.resolve({ error: { message } })
	};
}

const PENDING_SIGN_OUT = 'vroom_pending_sign_out';

const otherUser: User = { ...mockUser, id: '2', email: 'other@example.com' };

async function devicePushReleases(expected: number): Promise<void> {
	await vi.waitFor(() => expect(releasePushForSignOut).toHaveBeenCalledTimes(expected));
}

function holdNextRelease(): () => void {
	let finish = () => {};
	releasePushForSignOut.mockImplementationOnce(
		() =>
			new Promise<string | null>(resolve => {
				finish = () => resolve(null);
			})
	);
	return () => finish();
}

async function signedInAs(signedIn: User, token?: string): Promise<void> {
	authStore.setUser(signedIn, token);
	await pushReleaseSettled();
	vi.clearAllMocks();
}

const queuedRow = {
	id: 'q1',
	clientId: 'c-q1',
	vehicleId: 'v1',
	tags: [],
	category: 'misc',
	amount: 5,
	date: '2024-01-01',
	timestamp: 1,
	synced: false,
	version: '3.0'
};

describe('Auth Store', () => {
	beforeEach(async () => {
		localStorage.removeItem(PENDING_SIGN_OUT);
		sessionStorage.clear();
		vi.clearAllMocks();
		mockLocation.href = '';
		authStore.clearUser();
		await pushReleaseSettled();
		vi.clearAllMocks();
		authStore.setLoading(true);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('Initial State', () => {
		it('has correct initial state', () => {
			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.isLoading).toBe(true);
			expect(authStore.error).toBe(null);
			expect(authStore.token).toBe(null);
		});
	});

	describe('setUser', () => {
		it('sets user and updates authentication state', () => {
			authStore.setUser(mockUser, 'test-token');
			expect(authStore.user).toEqual(mockUser);
			expect(authStore.isAuthenticated).toBe(true);
			expect(authStore.isLoading).toBe(false);
			expect(authStore.error).toBe(null);
			expect(authStore.token).toBe('test-token');
		});

		it('sets user without token', () => {
			authStore.setUser(mockUser);
			expect(authStore.user).toEqual(mockUser);
			expect(authStore.isAuthenticated).toBe(true);
			expect(authStore.token).toBe(null);
		});
	});

	describe('clearUser', () => {
		it('clears user and resets authentication state', () => {
			authStore.setUser(mockUser, 'test-token');
			authStore.clearUser();
			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.isLoading).toBe(false);
			expect(authStore.error).toBe(null);
			expect(authStore.token).toBe(null);
		});

		it('forgets the expenses kept in memory for offline use', () => {
			authStore.setUser(mockUser, 'test-token');
			rememberSeenExpenses([{ id: 'e1' } as Expense]);
			authStore.clearUser();
			expect(seenExpense('e1')).toBeUndefined();
		});

		it("turns this device's push off without asking the server, whose session is gone", async () => {
			await signedInAs(mockUser, 'test-token');
			authStore.clearUser();

			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, outgoingUserId: '1' });
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('releases the push of the account whose session ended, not the one signed in now', async () => {
			await signedInAs(otherUser);

			authStore.clearUser(mockUser.id);

			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, outgoingUserId: '1' });
			expect(authStore.isAuthenticated).toBe(false);
		});

		it('leaves push alone in a tab that holds no account, whatever another tab remembers', async () => {
			localStorage.setItem('vroom_last_user', JSON.stringify(otherUser));

			authStore.clearUser();
			await pushReleaseSettled();

			expect(releasePushForSignOut).not.toHaveBeenCalled();
			expect(authStore.isAuthenticated).toBe(false);
		});

		it('still signs out, and says why, when turning push off fails', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
			const failure = new Error('push service unreachable');
			await signedInAs(mockUser, 'test-token');
			releasePushForSignOut.mockRejectedValueOnce(failure);

			authStore.clearUser();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), failure));
			warn.mockRestore();
		});
	});

	describe('signing in on a device another account used', () => {
		it("releases the previous account's push through the sign-out release when a different user signs in", async () => {
			await signedInAs(mockUser);

			authStore.setUser(otherUser);

			expect(authStore.user).toEqual(otherUser);
			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, incomingUserId: '2' });
		});

		it('does not release push when the same user signs in again', async () => {
			await signedInAs(mockUser);
			mockFetch.mockResolvedValueOnce(mockApiResponse({ user: mockUser }));

			authStore.setUser({ ...mockUser, displayName: 'Renamed' });
			await authStore.recheckSession();
			await pushReleaseSettled();

			expect(authStore.user?.id).toBe(mockUser.id);
			expect(releasePushForSignOut).not.toHaveBeenCalled();
		});

		it('sets the new user before the release it starts has finished', async () => {
			await signedInAs(mockUser);
			const finishRelease = holdNextRelease();

			authStore.setUser(otherUser);

			expect(authStore.user).toEqual(otherUser);
			expect(authStore.isAuthenticated).toBe(true);
			await devicePushReleases(1);
			finishRelease();
		});

		it('releases push another account turned on, on a cold start the server signs a different user into', async () => {
			localStorage.setItem('vroom_last_user', JSON.stringify(mockUser));
			mockFetch.mockResolvedValueOnce(mockApiResponse({ user: otherUser }));

			await authStore.initialize({ fromCache: false });

			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, incomingUserId: '2' });
			expect(authStore.user).toEqual(otherUser);
		});

		it('still signs the new user in when releasing the previous push throws', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
			const failure = new Error('no service worker');
			await signedInAs(mockUser);
			releasePushForSignOut.mockRejectedValueOnce(failure);

			authStore.setUser(otherUser);

			expect(authStore.user).toEqual(otherUser);
			expect(authStore.isAuthenticated).toBe(true);
			await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.any(String), failure));
			warn.mockRestore();
		});
	});

	describe('setLoading', () => {
		it('updates loading state', () => {
			authStore.setLoading(false);
			expect(authStore.isLoading).toBe(false);
			authStore.setLoading(true);
			expect(authStore.isLoading).toBe(true);
		});
	});

	describe('setError', () => {
		it('sets error and stops loading', () => {
			authStore.setError('Test error');
			expect(authStore.error).toBe('Test error');
			expect(authStore.isLoading).toBe(false);
		});

		it('clears error when set to null', () => {
			authStore.setError('Test error');
			authStore.setError(null);
			expect(authStore.error).toBe(null);
		});
	});

	describe('initialize', () => {
		it('successfully initializes with valid session', async () => {
			mockFetch.mockResolvedValueOnce(
				mockApiResponse({
					user: mockUser,
					session: { expiresAt: '2026-04-07T00:00:00Z' }
				})
			);

			await authStore.initialize();

			expect(authStore.user).toEqual(mockUser);
			expect(authStore.isAuthenticated).toBe(true);
			expect(authStore.isLoading).toBe(false);
			expect(authStore.error).toBe(null);
		});

		it('handles invalid session gracefully', async () => {
			mockFetch.mockResolvedValueOnce(mockApiError(401, 'Unauthorized'));

			await authStore.initialize();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.isLoading).toBe(false);
		});

		it("turns this device's push off when the session turns out to have ended", async () => {
			await signedInAs(mockUser);
			mockFetch.mockResolvedValueOnce(mockApiError(401, 'Unauthorized'));

			await authStore.initialize();

			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, outgoingUserId: '1' });
			expect(authStore.isAuthenticated).toBe(false);
		});

		it('handles network errors', async () => {
			mockFetch.mockRejectedValueOnce(new Error('Network error'));

			await authStore.initialize();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.isLoading).toBe(false);
		});
	});

	describe('loginWith', () => {
		it('redirects to provider OAuth endpoint', async () => {
			await authStore.loginWith('google');
			expect(mockLocation.href).toBe('/api/v1/auth/login/google');
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('redirects to GitHub OAuth endpoint', async () => {
			await authStore.loginWith('github');
			expect(mockLocation.href).toBe('/api/v1/auth/login/github');
		});
	});

	describe('refreshToken', () => {
		it('successfully refreshes token', async () => {
			const newToken = 'new-test-token';
			mockFetch.mockResolvedValueOnce(mockApiResponse({ token: newToken }));

			const result = await authStore.refreshToken();

			expect(result).toBe(newToken);
			expect(authStore.token).toBe(newToken);
			expect(authStore.error).toBe(null);
		});

		it('handles refresh failure', async () => {
			mockFetch.mockResolvedValueOnce(mockApiError(401, 'Token refresh failed'));

			await expect(authStore.refreshToken()).rejects.toThrow();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.token).toBe(null);
		});
	});

	describe('logout', () => {
		it('successfully logs out user', async () => {
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.isLoading).toBe(false);
			expect(authStore.error).toBe(null);
			expect(authStore.token).toBe(null);
		});

		it('a second sign-out while one is in flight joins it, so the server gets one request', async () => {
			authStore.setUser(mockUser, 'test-token');
			let release: (value: unknown) => void = () => {};
			mockFetch.mockReturnValueOnce(new Promise(resolve => (release = resolve)));

			const first = authStore.logout();
			const second = authStore.logout();
			expect(second).toBe(first);
			release(mockApiResponse(null));
			await Promise.all([first, second]);

			const logoutCalls = mockFetch.mock.calls.filter(([url]) =>
				String(url).includes('/auth/logout')
			);
			expect(logoutCalls).toHaveLength(1);
			expect(authStore.isAuthenticated).toBe(false);
		});

		it('offline, signs out on this device and ends the server session on the next start', async () => {
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

			await authStore.logout();

			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.error).toBe(null);
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');

			mockFetch.mockClear();
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));
			await authStore.initialize({ fromCache: true });

			const urls = mockFetch.mock.calls.map(([url]) => String(url));
			expect(urls).toHaveLength(1);
			expect(urls[0]).toContain('/auth/logout');
			expect(authStore.isAuthenticated).toBe(false);
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBeNull();
		});

		it('stays signed out on a start that is still offline, and tries again next time', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

			await authStore.initialize({ fromCache: true });

			expect(authStore.isAuthenticated).toBe(false);
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');
		});

		it('a server that already ended the session counts as signed out', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockResolvedValueOnce(mockApiError(401, 'Not signed in'));

			await authStore.initialize();

			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBeNull();
		});

		it('signing in again first ends the old session, then goes to the provider', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			expect(await authStore.loginWith('google')).toBe(true);

			expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/auth/logout');
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBeNull();
			expect(mockLocation.href).toBe('/api/v1/auth/login/google');
		});

		it('does not go to the provider while the old session cannot be ended, and keeps trying', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockResolvedValueOnce(mockApiError(503, 'Unavailable'));

			expect(await authStore.loginWith('google')).toBe(false);

			expect(mockLocation.href).toBe('');
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');
		});

		it('a start that gets a server error keeps the sign-out waiting for next time', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockResolvedValueOnce(mockApiError(500, 'Server error'));

			await authStore.initialize();

			expect(authStore.isAuthenticated).toBe(false);
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');
		});

		describe('when the device comes back online', () => {
			const logoutCalls = () =>
				mockFetch.mock.calls.filter(([url]) => String(url).includes('/auth/logout'));

			beforeEach(() => {
				mockFetch.mockImplementation(async (url: unknown) =>
					String(url).includes('/auth/logout')
						? mockApiResponse(null)
						: mockApiError(404, 'Not found')
				);
			});

			afterEach(() => {
				mockFetch.mockReset();
			});

			it('sends a waiting sign-out', async () => {
				localStorage.setItem(PENDING_SIGN_OUT, '1');

				comeBackOnline();

				await vi.waitFor(() => expect(logoutCalls()).toHaveLength(1));
				await vi.waitFor(() => expect(localStorage.getItem(PENDING_SIGN_OUT)).toBeNull());
			});

			it.each([
				[503, '1', false],
				[401, null, true]
			])('after a %i answer, the waiting sign-out is %s', async (status, flag, finished) => {
				localStorage.setItem(PENDING_SIGN_OUT, '1');
				mockFetch.mockImplementation(async () => mockApiError(status, 'No'));

				comeBackOnline();

				expect(await authStore.finishPendingSignOut()).toBe(finished);
				expect(logoutCalls()).toHaveLength(1);
				expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe(flag);
			});

			it('keeps the waiting sign-out when the network is still down', async () => {
				localStorage.setItem(PENDING_SIGN_OUT, '1');
				mockFetch.mockImplementation(async () => {
					throw new TypeError('Failed to fetch');
				});

				comeBackOnline();

				expect(await authStore.finishPendingSignOut()).toBe(false);
				expect(logoutCalls()).toHaveLength(1);
				expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');
			});

			it('shares one request when sign-in starts while the retry is still out', async () => {
				localStorage.setItem(PENDING_SIGN_OUT, '1');

				comeBackOnline();
				const signedIn = await authStore.loginWith('google');

				expect(signedIn).toBe(true);
				expect(logoutCalls()).toHaveLength(1);
			});

			it('sends nothing when no sign-out is waiting', async () => {
				comeBackOnline();
				await new Promise(resolve => setTimeout(resolve, 0));

				expect(logoutCalls()).toEqual([]);
			});
		});

		it('a new session started after the old one is ended is not signed out on start', async () => {
			localStorage.setItem(PENDING_SIGN_OUT, '1');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));
			await authStore.finishPendingSignOut();

			mockFetch.mockClear();
			mockFetch.mockResolvedValueOnce(
				mockApiResponse({ user: mockUser, session: { expiresAt: '2099-01-01T00:00:00Z' } })
			);
			await authStore.initialize();

			expect(authStore.isAuthenticated).toBe(true);
			const urls = mockFetch.mock.calls.map(([url]) => String(url));
			expect(urls.filter(url => url.includes('/auth/logout'))).toEqual([]);
		});

		it("names this device's endpoint in the logout request and turns its push off", async () => {
			await signedInAs(mockUser, 'test-token');
			deviceSubscriptionEndpoint.mockResolvedValueOnce('https://push.example/device');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();

			await devicePushReleases(1);
			expect(releasePushForSignOut).toHaveBeenCalledWith({ deviceOnly: true, outgoingUserId: '1' });
			const [url, init] = mockFetch.mock.calls[0] as [string, { body?: unknown }];
			expect(url).toContain('/auth/logout');
			expect(JSON.parse(String(init.body))).toEqual({
				pushEndpoint: 'https://push.example/device'
			});
		});

		it('still signs out, without a push endpoint, and says why when turning push off fails', async () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
			const failure = new Error('push service unreachable');
			await signedInAs(mockUser, 'test-token');
			deviceSubscriptionEndpoint.mockRejectedValueOnce(failure);
			releasePushForSignOut.mockRejectedValueOnce(failure);
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();
			await pushReleaseSettled();

			expect(authStore.isAuthenticated).toBe(false);
			expect(authStore.user).toBe(null);
			expect(warn).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
			const [url, init] = mockFetch.mock.calls[0] as [string, { body?: unknown }];
			expect(url).toContain('/auth/logout');
			expect(init.body ?? null).toBeNull();
			warn.mockRestore();
		});

		it('signs out locally and on the server while turning push off is still waiting', async () => {
			await signedInAs(mockUser, 'test-token');
			const finishRelease = holdNextRelease();
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();

			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
			expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/auth/logout');
			await devicePushReleases(1);
			finishRelease();
		});

		it('forgets rows that were just synced, so the next person on the device never sees them', async () => {
			authStore.setUser(mockUser, 'test-token');
			rememberSynced({
				id: 'e1',
				clientId: 'c1',
				vehicleId: 'v1',
				tags: [],
				category: 'misc',
				amount: 5,
				date: '2026-11-26T12:00:00.000Z',
				timestamp: 1,
				synced: true,
				version: '3.0'
			});
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();

			expect(recentlySynced()).toEqual([]);
		});

		it("clears the user's cached vehicles, history and unsynced queue, and no one else's", async () => {
			localStorage.setItem('vroom_offline_vehicles:1', '[]');
			localStorage.setItem('vroom_offline_vehicle_history:v1:1', '[]');
			localStorage.setItem('vroom_offline_vehicles:2', '[]');
			localStorage.setItem('vroom_offline_expenses:1', JSON.stringify([queuedRow]));
			localStorage.setItem('vroom_offline_expenses:2', JSON.stringify([queuedRow]));
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout();

			expect(localStorage.getItem('vroom_offline_vehicles:1')).toBeNull();
			expect(localStorage.getItem('vroom_offline_vehicle_history:v1:1')).toBeNull();
			expect(localStorage.getItem('vroom_offline_expenses:1')).toBeNull();
			expect(localStorage.getItem('vroom_offline_vehicles:2')).toBe('[]');
			expect(localStorage.getItem('vroom_offline_expenses:2')).not.toBeNull();
		});

		it('keeps only the unsynced queue when asked to', async () => {
			localStorage.setItem('vroom_offline_vehicles:1', '[]');
			localStorage.setItem('vroom_offline_expenses:1', JSON.stringify([queuedRow]));
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout({ keepUnsynced: true });

			expect(localStorage.getItem('vroom_offline_vehicles:1')).toBeNull();
			expect(JSON.parse(localStorage.getItem('vroom_offline_expenses:1') ?? '[]')).toHaveLength(1);
		});

		it('leaves no Back draft behind, even when kept items stay', async () => {
			sessionStorage.setItem(BACK_DRAFTS_KEY, JSON.stringify({ k1: ['1', '{"amount":"5"}'] }));
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(mockApiResponse(null));

			await authStore.logout({ keepUnsynced: true });

			expect(sessionStorage.getItem(BACK_DRAFTS_KEY)).toBeNull();
		});

		it("clears this device's data even when the server can't be reached", async () => {
			localStorage.setItem('vroom_offline_vehicles:1', '[]');
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(mockApiError(500, 'Logout failed'));

			await authStore.logout();

			expect(localStorage.getItem('vroom_offline_vehicles:1')).toBeNull();
			expect(authStore.isAuthenticated).toBe(false);
			expect(localStorage.getItem(PENDING_SIGN_OUT)).toBe('1');
		});
	});

	describe('updateDisplayName', () => {
		it('merges the new displayName into the existing user, preserving other fields', async () => {
			authStore.setUser(mockUser, 'test-token');
			mockFetch.mockResolvedValueOnce(
				mockApiResponse({ user: { ...mockUser, displayName: 'Renamed' } })
			);

			const returned = await authStore.updateDisplayName('Renamed');

			expect(authStore.user?.displayName).toBe('Renamed');
			expect(authStore.user?.email).toBe(mockUser.email);
			expect(authStore.user?.id).toBe(mockUser.id);
			expect(returned.displayName).toBe('Renamed');
		});

		it('is a no-op on local state when there is no current user (the if (user) guard)', async () => {
			authStore.clearUser();
			mockFetch.mockResolvedValueOnce(
				mockApiResponse({ user: { ...mockUser, displayName: 'Ghost' } })
			);

			const returned = await authStore.updateDisplayName('Ghost');
			expect(returned.displayName).toBe('Ghost');
			expect(authStore.user).toBe(null);
		});
	});

	describe('Store Reactivity', () => {
		it('reflects state changes immediately', () => {
			authStore.setUser(mockUser);
			expect(authStore.user).toEqual(mockUser);
			expect(authStore.isAuthenticated).toBe(true);

			authStore.setError('Test error');
			expect(authStore.error).toBe('Test error');

			authStore.clearUser();
			expect(authStore.user).toBe(null);
			expect(authStore.isAuthenticated).toBe(false);
		});
	});
});
