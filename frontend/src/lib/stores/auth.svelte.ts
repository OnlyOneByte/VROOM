import type { AuthMeResponse, User } from '../types/index.js';
import { apiClient, getApiBaseUrl, setReadCacheOwner } from '#lib/services/api-client.ts';
import { ApiError, extractErrorMessage } from '#lib/utils/error-handling.ts';
import {
	clearOfflineCaches,
	forgetTabDrafts,
	setOfflineQueueOwner
} from '#lib/utils/offline-owner.ts';
import { forgetRecentlySynced } from '#lib/utils/sync/recently-synced.svelte.ts';
import { forgetSeenExpenses } from '#lib/utils/sync/queued-changes.ts';
import { isInstalledApp } from '#lib/utils/pwa.ts';
import { browser } from '$app/env';
import { appStore } from '#lib/stores/app.svelte.ts';
import { applyLanguage } from '#lib/utils/language.ts';

import { runSignOutHooks } from '#lib/stores/sign-out-hooks.ts';
import { knownPushEndpoint, provideSessionEnd } from '#lib/stores/session-end.ts';
import type { PushReleaseOptions } from '#lib/utils/push.ts';

export { onSignOut } from '#lib/stores/sign-out-hooks.ts';

const LAST_USER_KEY = 'vroom_last_user';

function rememberUser(user: User | null): void {
	if (!browser) return;
	try {
		if (user) localStorage.setItem(LAST_USER_KEY, JSON.stringify(user));
		else localStorage.removeItem(LAST_USER_KEY);
	} catch (error) {
		if (import.meta.env.DEV) console.warn('Failed to remember the signed-in user:', error);
	}
}

function lastKnownUser(): User | null {
	if (!browser) return null;
	try {
		const stored = localStorage.getItem(LAST_USER_KEY);
		return stored ? (JSON.parse(stored) as User) : null;
	} catch {
		return null;
	}
}

const PENDING_SIGN_OUT_KEY = 'vroom_pending_sign_out';

function pendingSignOut(next?: boolean): boolean {
	try {
		if (next) localStorage.setItem(PENDING_SIGN_OUT_KEY, '1');
		else if (next === false) localStorage.removeItem(PENDING_SIGN_OUT_KEY);
		return localStorage.getItem(PENDING_SIGN_OUT_KEY) !== null;
	} catch {
		return false;
	}
}

function isSignedOutResponse(error: unknown): boolean {
	return error instanceof ApiError && error.statusCode === 401;
}

async function endServerSession(pushEndpoint: string | null): Promise<boolean> {
	pendingSignOut(true);
	try {
		await apiClient.post('/auth/logout', pushEndpoint ? { pushEndpoint } : undefined);
	} catch (error) {
		if (!isSignedOutResponse(error)) return false;
	}
	pendingSignOut(false);
	return true;
}

let finishing: Promise<boolean> | null = null;

function finishPendingSignOut(): Promise<boolean> {
	if (!pendingSignOut()) return Promise.resolve(true);
	finishing ??= endServerSession(null).finally(() => (finishing = null));
	return finishing;
}

if (browser) window.addEventListener('online', () => void finishPendingSignOut());

function warnPushReleaseFailed(error: unknown): null {
	console.warn('Could not turn off push notifications on this device:', error);
	return null;
}

let pushReleases: Promise<unknown>[] = [];

export function pushReleaseSettled(): Promise<unknown> {
	return Promise.allSettled(pushReleases);
}

function trackPushRelease(work: Promise<unknown>): void {
	const release: Promise<unknown> = work.catch(warnPushReleaseFailed).finally(() => {
		pushReleases = pushReleases.filter(pending => pending !== release);
	});
	pushReleases.push(release);
}

function releaseDevicePushInBackground(target: PushReleaseOptions): void {
	trackPushRelease(
		import('#lib/utils/push.ts').then(push =>
			push.releasePushForSignOut({ ...target, deviceOnly: true })
		)
	);
}

function removeServerPush(endpoint: string): void {
	trackPushRelease(
		import('#lib/utils/push.ts').then(push => push.removeServerSubscription(endpoint))
	);
}

function releaseDevicePush(outgoingUserId: string | null | undefined): void {
	if (outgoingUserId) releaseDevicePushInBackground({ outgoingUserId });
}

function lookUpPushEndpoint(): () => string | null {
	let found: string | null = null;
	void import('#lib/utils/push.ts')
		.then(push => push.deviceSubscriptionEndpoint())
		.then(endpoint => (found = endpoint))
		.catch(warnPushReleaseFailed);
	return () => found;
}

function createAuthStore() {
	let user = $state<User | null>(null);
	let isAuthenticated = $state(false);
	let isLoading = $state(true);
	let error = $state<string | null>(null);
	let pendingLogout: Promise<void> | null = null;
	let token = $state<string | null>(null);
	let sessionUnverified = $state(false);
	let recheckingSession = $state(false);
	let accountKey = $state(0);
	let pushReconciledFor: string | null = null;

	function signIn(nextUser: User): void {
		if (user && user.id !== nextUser.id) {
			signOut();
			accountKey++;
		}
		user = nextUser;
		isAuthenticated = true;
		isLoading = false;
		error = null;
		sessionUnverified = false;
		rememberUser(nextUser);
		setOfflineQueueOwner(nextUser.id);
		setReadCacheOwner(nextUser.id);
		if (pushReconciledFor !== nextUser.id) {
			pushReconciledFor = nextUser.id;
			releaseDevicePushInBackground({ incomingUserId: nextUser.id });
		}
	}

	function signOut(): void {
		if (user) appStore.reset();
		user = null;
		pushReconciledFor = null;
		isAuthenticated = false;
		isLoading = false;
		error = null;
		token = null;
		sessionUnverified = false;
		rememberUser(null);
		setOfflineQueueOwner(null);
		setReadCacheOwner(null);
		forgetRecentlySynced();
		forgetSeenExpenses();
		forgetTabDrafts();
		runSignOutHooks();
	}

	return {
		get user() {
			return user;
		},
		get isAuthenticated() {
			return isAuthenticated;
		},
		get isLoading() {
			return isLoading;
		},
		get error() {
			return error;
		},
		get token() {
			return token;
		},
		get sessionUnverified() {
			return sessionUnverified;
		},
		get recheckingSession() {
			return recheckingSession;
		},
		get accountKey() {
			return accountKey;
		},

		remembersUser() {
			return lastKnownUser() !== null;
		},

		async recheckSession() {
			if (recheckingSession) return;
			recheckingSession = true;
			try {
				await this.initialize();
			} finally {
				recheckingSession = false;
			}
		},

		setUser(newUser: User, newToken?: string) {
			signIn(newUser);
			if (newToken) token = newToken;
		},

		clearUser(endedUserId: string | null = user?.id ?? null) {
			releaseDevicePush(endedUserId);
			signOut();
		},

		setLoading(loading: boolean) {
			isLoading = loading;
		},

		setError(err: string | null) {
			error = err;
			isLoading = false;
		},

		async initialize({ fromCache = false }: { fromCache?: boolean } = {}) {
			if (pendingSignOut()) {
				await endServerSession(null);
				signOut();
				return;
			}
			const outgoingUserId = (user ?? lastKnownUser())?.id;
			if (!user) {
				user = fromCache ? lastKnownUser() : null;
				setReadCacheOwner(user?.id ?? null, false);
				if (user) setOfflineQueueOwner(user.id);
				isAuthenticated = user !== null;
				isLoading = user === null;
			}
			try {
				const result = await apiClient.get<AuthMeResponse>(
					'/auth/me',
					isInstalledApp() ? { headers: { 'X-Vroom-App': 'installed' } } : {}
				);
				signIn({
					...result.user,
					...(result.pendingApproval ? { pendingApproval: true } : {}),
					...(result.setupPending ? { setupPending: true } : {}),
					...(result.demo ? { demo: true } : {})
				});
				applyLanguage(result.demo ? null : result.language);
			} catch (err) {
				const signedOut = isSignedOutResponse(err);
				if (signedOut) {
					releaseDevicePush(outgoingUserId);
					applyLanguage(null);
				}
				const cached = signedOut ? null : (user ?? lastKnownUser());
				if (!cached) {
					signOut();
					return;
				}
				user = cached;
				isAuthenticated = true;
				isLoading = false;
				error = null;
				sessionUnverified = true;
				setOfflineQueueOwner(cached.id);
				setReadCacheOwner(cached.id, false);
			}
		},

		async updateDisplayName(displayName: string) {
			const { authApi } = await import('#lib/services/auth-api.ts');
			const result = await authApi.updateProfile({ displayName });
			if (user) {
				user = { ...user, displayName: result.user.displayName };
				rememberUser(user);
			}
			return result.user;
		},

		finishPendingSignOut,

		async loginWith(providerId: string): Promise<boolean> {
			if (!browser || !(await finishPendingSignOut())) return false;
			window.location.href = `${getApiBaseUrl()}/auth/login/${providerId}`;
			return true;
		},

		async refreshToken() {
			try {
				const data = await apiClient.post<{ token: string }>('/auth/refresh');
				token = data.token;
				error = null;
				return data.token;
			} catch (err) {
				signOut();
				error = extractErrorMessage(err, 'Token refresh failed');
				throw err;
			}
		},

		logout({ keepUnsynced = false }: { keepUnsynced?: boolean } = {}): Promise<void> {
			pendingLogout ??= runLogout(keepUnsynced).finally(() => {
				pendingLogout = null;
			});
			return pendingLogout;
		}
	};

	async function runLogout(keepUnsynced: boolean): Promise<void> {
		setReadCacheOwner(null);
		const signedOutUserId = user?.id ?? null;
		const ownedPushEndpoint = signedOutUserId ? knownPushEndpoint(signedOutUserId) : null;
		if (ownedPushEndpoint) removeServerPush(ownedPushEndpoint);
		const pushEndpointFound = signedOutUserId ? lookUpPushEndpoint() : () => null;
		if (signedOutUserId) {
			await import('#lib/utils/device-data.ts')
				.then(m => m.removeDeviceData(signedOutUserId, { keepUnsynced }))
				.catch(() => clearOfflineCaches(signedOutUserId));
		}
		signOut();
		if (signedOutUserId) clearOfflineCaches(signedOutUserId);
		releaseDevicePush(signedOutUserId);
		await endServerSession(ownedPushEndpoint ?? pushEndpointFound());
	}
}

export const authStore = createAuthStore();

provideSessionEnd(endedUserId => authStore.clearUser(endedUserId));
