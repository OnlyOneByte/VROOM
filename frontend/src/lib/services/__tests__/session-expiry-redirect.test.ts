import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { apiClient, SESSION_EXPIRY_WINDOW_MS, UNSAVED_ON_EXPIRY_MESSAGE } from '../api-client';
import { trackPendingSave } from '../../utils/pending-saves';
import { authStore, pushReleaseSettled } from '../../stores/auth.svelte';
import { appStore } from '../../stores/app.svelte';
import { handleErrorWithNotification } from '../../utils/error-handling';
import {
	derivePushStatus,
	disablePush,
	enablePush,
	getExistingSubscription,
	getNotificationPermission,
	isPushSupported,
	releasePushForSignOut
} from '../../utils/push';
import PushNotificationsCard from '../../components/settings/cards/PushNotificationsCard.svelte';
import type { User } from '../../types/index.js';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockUser: User = {
	id: 'u1',
	email: 'test@example.com',
	displayName: 'Test User',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

function unauthorized(code = 'AuthenticationError'): Response {
	return new Response(JSON.stringify({ error: { code, message: 'Invalid or expired session' } }), {
		status: 401,
		headers: { 'content-type': 'application/json' }
	});
}

interface SharedServiceWorkerMock {
	ready: Promise<unknown>;
	getRegistration?: () => Promise<unknown>;
}

const sharedServiceWorker = (
	globalThis as unknown as { mockServiceWorker: SharedServiceWorkerMock }
).mockServiceWorker;
const sharedReady = sharedServiceWorker.ready;

const heldUnsubscribes = new Set<() => void>();

interface FakeSubscription {
	endpoint: string;
	toJSON: () => { endpoint: string; keys: Record<string, string> };
	unsubscribe: () => Promise<boolean>;
}

function installDevicePushSubscription(
	endpoint: string | null,
	{
		holdUnsubscribe = false,
		refuseUnsubscribe = false,
		refuseFirstUnsubscribe = false
	}: {
		holdUnsubscribe?: boolean;
		refuseUnsubscribe?: boolean;
		refuseFirstUnsubscribe?: boolean;
	} = {}
) {
	let current: FakeSubscription | null = null;
	let refusalsLeft = refuseUnsubscribe ? Infinity : Number(refuseFirstUnsubscribe);
	let finishUnsubscribe = () => {};
	const fakeSubscription = (at: string): FakeSubscription => ({
		endpoint: at,
		toJSON: () => ({ endpoint: at, keys: { p256dh: 'p256dh', auth: 'auth' } }),
		unsubscribe: () => unsubscribe(at)
	});
	const unsubscribe = vi.fn((at: string) =>
		refusalsLeft-- > 0
			? Promise.reject(new Error('push service unreachable'))
			: new Promise<boolean>(resolve => {
					finishUnsubscribe = () => {
						heldUnsubscribes.delete(finishUnsubscribe);
						if (current?.endpoint === at) current = null;
						resolve(true);
					};
					if (holdUnsubscribe) heldUnsubscribes.add(finishUnsubscribe);
					else finishUnsubscribe();
				})
	);
	const subscribe = vi.fn(() => {
		current = fakeSubscription('https://push.example/next-account');
		return Promise.resolve(current);
	});
	current = endpoint ? fakeSubscription(endpoint) : null;
	const getSubscription = vi.fn(() => Promise.resolve(current));
	const registration = { pushManager: { getSubscription, subscribe } };
	vi.stubGlobal('Notification', { permission: 'granted' });
	vi.stubGlobal('PushManager', class {});
	sharedServiceWorker.getRegistration = () => Promise.resolve(registration);
	sharedServiceWorker.ready = Promise.resolve(registration);
	return {
		unsubscribe,
		subscribe,
		getSubscription,
		finishUnsubscribe: () => finishUnsubscribe(),
		currentEndpoint: () => current?.endpoint ?? null
	};
}

async function removeDevicePush() {
	for (const finish of heldUnsubscribes) finish();
	await pushReleaseSettled();
	vi.unstubAllGlobals();
	delete sharedServiceWorker.getRegistration;
	sharedServiceWorker.ready = sharedReady;
}

function pushTurnedOnBy(user: User) {
	localStorage.setItem('vroom_push_owner', user.id);
}

async function devicePushStatus() {
	const subscription = await getExistingSubscription();
	return derivePushStatus({
		supported: isPushSupported(),
		configured: true,
		permission: getNotificationPermission(),
		subscribed: subscription !== null
	});
}

function expiryWarningShown(): boolean {
	return appStore.notifications.some(n => n.message.includes('session has expired'));
}

describe('api client — global session expiry on 401', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		appStore.reset();
		authStore.setUser(mockUser);
		await pushReleaseSettled();
		mockFetch.mockImplementation(() => Promise.resolve(unauthorized()));
	});

	afterEach(() => {
		vi.advanceTimersByTime(2000);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('clears the session, warns the user, and redirects on a 401 from an app request', async () => {
		await expect(apiClient.get('/expenses')).rejects.toThrow();

		expect(authStore.isAuthenticated).toBe(false);
		expect(expiryWarningShown()).toBe(true);
		expect(goto).toHaveBeenCalledWith('/auth');
	});

	describe("with this device subscribed to the expired account's reminders", () => {
		afterEach(removeDevicePush);

		it('turns push off on this device, so the next account starts with it off', async () => {
			const { unsubscribe } = installDevicePushSubscription('https://push.example/expired');
			pushTurnedOnBy(mockUser);
			expect(await devicePushStatus()).toBe('subscribed');

			await expect(apiClient.get('/expenses')).rejects.toThrow();

			expect(authStore.isAuthenticated).toBe(false);
			await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
			expect(await devicePushStatus()).toBe('off');
		});

		it('does not ask the server, so the expiry is handled once', async () => {
			const { unsubscribe } = installDevicePushSubscription('https://push.example/expired');
			pushTurnedOnBy(mockUser);

			await expect(apiClient.get('/expenses')).rejects.toThrow();
			await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
			vi.advanceTimersByTime(2000);

			const urls = mockFetch.mock.calls.map(([url]) => String(url));
			expect(urls).toEqual(['/api/v1/expenses']);
			expect(goto).toHaveBeenCalledTimes(1);
		});

		it('leaves a subscription another account turned on since, when a stale tab sees the 401', async () => {
			const nextAccount: User = { ...mockUser, id: 'u2' };
			const device = installDevicePushSubscription('https://push.example/next-account');
			pushTurnedOnBy(nextAccount);

			await expect(apiClient.get('/expenses')).rejects.toThrow();
			await pushReleaseSettled();

			expect(authStore.isAuthenticated).toBe(false);
			expect(device.unsubscribe).not.toHaveBeenCalled();
			expect(device.currentEndpoint()).toBe('https://push.example/next-account');
			expect(localStorage.getItem('vroom_push_owner')).toBe(nextAccount.id);
		});
	});

	it('signs the user out before it warns, so the app store reset keeps only the expiry notice', async () => {
		appStore.addNotification({ type: 'info', message: 'shown before the expiry' });
		const clearUser = vi.spyOn(authStore, 'clearUser');
		const addNotification = vi.spyOn(appStore, 'addNotification');

		await expect(apiClient.get('/expenses')).rejects.toThrow();

		expect(clearUser).toHaveBeenCalledTimes(1);
		expect(clearUser.mock.invocationCallOrder[0]).toBeLessThan(
			addNotification.mock.invocationCallOrder[0] ?? 0
		);
		expect(appStore.notifications.map(n => n.message)).toEqual([
			expect.stringContaining('session has expired')
		]);
	});

	it('handles a 401 on a raw download the same way', async () => {
		await expect(apiClient.raw('/sync/backups/download')).rejects.toThrow();

		expect(authStore.isAuthenticated).toBe(false);
		expect(expiryWarningShown()).toBe(true);
		expect(goto).toHaveBeenCalledWith('/auth');
	});

	it('leaves the startup auth probe to report its own 401', async () => {
		await expect(apiClient.get('/auth/me')).rejects.toThrow();

		expect(mockFetch.mock.calls[0]?.[0]).toBe('/api/v1/auth/me');
		expect(authStore.isAuthenticated).toBe(true);
		expect(expiryWarningShown()).toBe(false);
		expect(goto).not.toHaveBeenCalled();
	});

	it('a late sign-out that finds the session already gone shows no expiry notice', async () => {
		await expect(apiClient.post('/auth/logout')).rejects.toThrow();

		expect(expiryWarningShown()).toBe(false);
		expect(goto).not.toHaveBeenCalled();
	});

	it('reacts once when several requests all see the same expiry', async () => {
		await expect(apiClient.get('/expenses')).rejects.toThrow();
		await expect(apiClient.get('/vehicles')).rejects.toThrow();

		expect(goto).toHaveBeenCalledTimes(1);
		expect(
			appStore.notifications.filter(n => n.message.includes('session has expired'))
		).toHaveLength(1);
	});

	it('keeps the user signed in when a storage provider rejects its credentials', async () => {
		mockFetch.mockResolvedValue(unauthorized('AUTH_INVALID'));

		const error = await apiClient.get('/providers/p1/photos').catch((e: unknown) => e);
		handleErrorWithNotification(error, "Couldn't load the photos");

		expect(authStore.isAuthenticated).toBe(true);
		expect(expiryWarningShown()).toBe(false);
		expect(goto).not.toHaveBeenCalled();
		expect(appStore.notifications.map(n => n.message)).toEqual([
			"Couldn't load the photos. Your storage account needs to be reconnected. Reconnect it in Settings → Backups and storage."
		]);
	});

	it('shows only the expiry notice when the failed requests also report their errors', async () => {
		await Promise.all(
			['/expenses', '/vehicles'].map(url =>
				apiClient.get(url).catch((error: unknown) => {
					handleErrorWithNotification(error, "Couldn't load the page");
				})
			)
		);

		expect(appStore.notifications).toHaveLength(1);
		expect(expiryWarningShown()).toBe(true);
	});

	it('shows error toasts again once the expiry has been handled', async () => {
		await expect(apiClient.get('/expenses')).rejects.toThrow();
		vi.advanceTimersByTime(1000);

		appStore.showError("Couldn't save the trip.");

		expect(appStore.notifications.map(n => n.message)).toContain("Couldn't save the trip.");
	});

	it('lets an urgent error through while the expiry mutes the others', async () => {
		await expect(apiClient.get('/expenses')).rejects.toThrow();

		appStore.addNotification({ type: 'error', message: 'cascade' });
		appStore.addNotification({
			type: 'error',
			message: 'The expense was not saved.',
			urgent: true
		});

		const messages = appStore.notifications.map(n => n.message);
		expect(messages).toContain('The expense was not saved.');
		expect(messages).not.toContain('cascade');
	});

	it('says the changes were not kept when a save was in flight', async () => {
		const stop = trackPendingSave(() => true);
		try {
			await expect(apiClient.put('/vehicles/v1', {})).rejects.toThrow();
		} finally {
			stop();
		}

		const shown = appStore.notifications;
		expect(shown).toHaveLength(1);
		expect(shown[0]).toMatchObject({ message: UNSAVED_ON_EXPIRY_MESSAGE, urgent: true });
		expect(expiryWarningShown()).toBe(false);
	});
});

describe('push on a device the next account signs in on', () => {
	const accountB: User = { ...mockUser, id: 'u2', email: 'next@example.com' };
	const NEXT_ENDPOINT = 'https://push.example/next-account';

	function answer(data: unknown): Response {
		return new Response(JSON.stringify({ success: true, data }), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	}

	function answerApi(signedIn: User) {
		mockFetch.mockImplementation((url: string) => {
			const path = String(url).replace('/api/v1', '');
			if (path === '/auth/me') return Promise.resolve(answer({ user: signedIn }));
			if (path === '/push/vapid-public-key') {
				return Promise.resolve(answer({ enabled: true, publicKey: 'AAAA' }));
			}
			if (path === '/push/subscribe') return Promise.resolve(answer({ id: 'sub-1' }));
			return Promise.resolve(answer(null));
		});
	}

	function requested(path: string): boolean {
		return mockFetch.mock.calls.some(([url]) => String(url) === `/api/v1${path}`);
	}

	function postedEndpoints(): string[] {
		return mockFetch.mock.calls
			.filter(([url, init]) => String(url).endsWith('/push/subscribe') && init?.method === 'POST')
			.map(([, init]) => (JSON.parse(String(init.body)) as { endpoint: string }).endpoint);
	}

	beforeEach(async () => {
		vi.clearAllMocks();
		localStorage.clear();
		authStore.clearUser();
		await pushReleaseSettled();
		appStore.reset();
		authStore.setUser(mockUser);
		await pushReleaseSettled();
		answerApi(accountB);
	});

	afterEach(async () => {
		vi.useRealTimers();
		cleanup();
		await removeDevicePush();
		vi.restoreAllMocks();
	});

	it("the next account's card settles on Off when it mounts while the previous account's push is still turning off", async () => {
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			holdUnsubscribe: true
		});
		pushTurnedOnBy(mockUser);

		authStore.setUser(accountB);
		render(PushNotificationsCard);
		await vi.waitFor(() => expect(device.unsubscribe).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(requested('/push/vapid-public-key')).toBe(true));
		expect(screen.queryByTestId('push-toggle')?.getAttribute('aria-checked') ?? 'false').toBe(
			'false'
		);

		device.finishUnsubscribe();

		await vi.waitFor(() =>
			expect(screen.getByTestId('push-toggle')).toHaveAttribute('aria-checked', 'false')
		);
		expect(screen.getByTestId('push-status')).toHaveTextContent(/^Off/);
	});

	it("turning push on for the next account waits until the previous account's is off", async () => {
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			holdUnsubscribe: true
		});
		pushTurnedOnBy(mockUser);

		authStore.setUser(accountB);
		const enabling = enablePush();
		await vi.waitFor(() => expect(device.unsubscribe).toHaveBeenCalledTimes(1));
		expect(device.subscribe).not.toHaveBeenCalled();
		device.finishUnsubscribe();

		expect(await enabling).toEqual({ ok: true });
		expect(device.currentEndpoint()).toBe(NEXT_ENDPOINT);
		expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]);
		expect(localStorage.getItem('vroom_push_owner')).toBe(accountB.id);
	});

	it("a tab still showing the previous account leaves the next account's new subscription on", async () => {
		const device = installDevicePushSubscription(NEXT_ENDPOINT);
		pushTurnedOnBy(accountB);

		await authStore.recheckSession();
		await pushReleaseSettled();

		expect(authStore.user?.id).toBe(accountB.id);
		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(await devicePushStatus()).toBe('subscribed');
	});

	it('turns off a subscription the previous account turned on when the next account signs in', async () => {
		answerApi(mockUser);
		const device = installDevicePushSubscription(null);
		expect(await enablePush()).toEqual({ ok: true });
		answerApi(accountB);

		await authStore.recheckSession();
		await pushReleaseSettled();

		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(await devicePushStatus()).toBe('off');
	});

	it('signing in as a different user turns off the push the previous account turned on', async () => {
		const device = installDevicePushSubscription('https://push.example/previous-account');
		pushTurnedOnBy(mockUser);

		authStore.setUser(accountB);
		await pushReleaseSettled();

		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it('signing in again as the same user keeps their push on', async () => {
		const device = installDevicePushSubscription('https://push.example/previous-account');
		pushTurnedOnBy(mockUser);
		answerApi(mockUser);

		authStore.setUser({ ...mockUser, displayName: 'Renamed' });
		await authStore.recheckSession();
		await pushReleaseSettled();

		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(await devicePushStatus()).toBe('subscribed');
	});

	it('a cold start turns off the push of an account that signed in before the page reloaded', async () => {
		authStore.clearUser();
		await pushReleaseSettled();
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			holdUnsubscribe: true
		});
		pushTurnedOnBy(mockUser);
		localStorage.setItem('vroom_last_user', JSON.stringify(accountB));

		await authStore.initialize({ fromCache: true });
		expect(authStore.user?.id).toBe(accountB.id);
		await vi.waitFor(() => expect(device.unsubscribe).toHaveBeenCalledTimes(1));
		device.finishUnsubscribe();
		await pushReleaseSettled();

		expect(device.currentEndpoint()).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	it("the card shows Off for a subscription another account owns before it's released", async () => {
		authStore.clearUser();
		await pushReleaseSettled();
		const device = installDevicePushSubscription('https://push.example/previous-account');
		pushTurnedOnBy(mockUser);
		localStorage.setItem('vroom_last_user', JSON.stringify(accountB));
		mockFetch.mockImplementation(() => new Promise(() => {}));

		void authStore.initialize({ fromCache: true });

		expect(authStore.user?.id).toBe(accountB.id);
		expect(await devicePushStatus()).toBe('off');
		expect(device.unsubscribe).not.toHaveBeenCalled();
	});

	function holdRequest(heldPath: string, respond?: () => Response) {
		let release = () => {};
		const answerNormally = mockFetch.getMockImplementation();
		let held = false;
		mockFetch.mockImplementation((url: string, init?: globalThis.RequestInit) => {
			const path = String(url).replace('/api/v1', '');
			if (path !== heldPath || held) return answerNormally?.(url, init);
			held = true;
			return new Promise<Response>(resolve => {
				release = () => resolve(respond ? respond() : answerNormally?.(url, init));
			});
		});
		return () => release();
	}

	function removedEndpoints(): string[] {
		return mockFetch.mock.calls
			.filter(([url, init]) => String(url).endsWith('/push/subscribe') && init?.method === 'DELETE')
			.map(([, init]) => (JSON.parse(String(init.body)) as { endpoint: string }).endpoint);
	}

	function logoutBody(): unknown {
		const call = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/auth/logout'));
		return call?.[1]?.body ? JSON.parse(String(call[1].body)) : null;
	}

	it("an enable whose server key arrives after the account switched doesn't subscribe", async () => {
		const device = installDevicePushSubscription(null);
		const sendVapidKey = holdRequest('/push/vapid-public-key');

		const enabling = enablePush();
		await vi.waitFor(() => expect(requested('/push/vapid-public-key')).toBe(true));
		authStore.setUser(accountB);
		await pushReleaseSettled();
		sendVapidKey();

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(device.subscribe).not.toHaveBeenCalled();
		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(postedEndpoints()).toEqual([]);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	it("an enable resumed after the next account turned its own push on leaves the next account's subscription on", async () => {
		const device = installDevicePushSubscription(null);
		const sendVapidKey = holdRequest('/push/vapid-public-key');
		const enablingAsPrevious = enablePush();
		await vi.waitFor(() => expect(requested('/push/vapid-public-key')).toBe(true));

		authStore.setUser(accountB);
		await pushReleaseSettled();
		expect(await enablePush()).toEqual({ ok: true });
		expect(localStorage.getItem('vroom_push_owner')).toBe(accountB.id);
		sendVapidKey();

		expect(await enablingAsPrevious).toEqual({ ok: false, reason: 'error' });
		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(device.currentEndpoint()).toBe(NEXT_ENDPOINT);
		expect(localStorage.getItem('vroom_push_owner')).toBe(accountB.id);
		expect(await devicePushStatus()).toBe('subscribed');
	});

	it('an enable whose server registration finishes after the account switched releases the subscription it made', async () => {
		answerApi(mockUser);
		const device = installDevicePushSubscription(null);
		const finishRegistration = holdRequest('/push/subscribe');

		const enabling = enablePush();
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));
		authStore.setUser(accountB);
		finishRegistration();

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.unsubscribe).toHaveBeenCalledWith(NEXT_ENDPOINT);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	function expireRequests(path: string) {
		const answerNormally = mockFetch.getMockImplementation();
		mockFetch.mockImplementation((url: string, init?: globalThis.RequestInit) =>
			String(url).endsWith(path) ? Promise.resolve(unauthorized()) : answerNormally?.(url, init)
		);
	}

	async function inExpiryWindow<T>(expire: () => Promise<T>): Promise<T> {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			return await expire();
		} finally {
			vi.advanceTimersByTime(SESSION_EXPIRY_WINDOW_MS);
			vi.useRealTimers();
		}
	}

	function settleLate(): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, 0));
	}

	function stallRegistrationAs(user: User) {
		answerApi(user);
		const device = installDevicePushSubscription(null);
		const finishRegistration = holdRequest('/push/subscribe');
		const enabling = enablePush();
		return { device, finishRegistration, enabling };
	}

	it("the next account ends with push off when it signs in while the previous account's enable is stalled on its server registration, even after that settles", async () => {
		const { device, finishRegistration, enabling } = stallRegistrationAs(mockUser);
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));

		authStore.setUser(accountB);
		answerApi(accountB);

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(authStore.user?.id).toBe(accountB.id);
		expect(device.unsubscribe).toHaveBeenCalledWith(NEXT_ENDPOINT);
		expect(device.currentEndpoint()).toBeNull();
		expect(await devicePushStatus()).toBe('off');

		finishRegistration();
		await settleLate();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(device.currentEndpoint()).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	it('an enable stalled on the server key when the next account signs in never subscribes, even after the key arrives', async () => {
		answerApi(mockUser);
		const device = installDevicePushSubscription(null);
		const sendVapidKey = holdRequest('/push/vapid-public-key');
		const enabling = enablePush();
		await vi.waitFor(() => expect(requested('/push/vapid-public-key')).toBe(true));

		authStore.setUser(accountB);

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		sendVapidKey();
		await settleLate();
		await pushReleaseSettled();
		expect(device.subscribe).not.toHaveBeenCalled();
		expect(postedEndpoints()).toEqual([]);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it('signing out while an enable is stalled on its server registration turns that subscription off', async () => {
		const { device, finishRegistration, enabling } = stallRegistrationAs(mockUser);
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));

		await authStore.logout();

		expect(authStore.isAuthenticated).toBe(false);
		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(logoutBody()).toEqual({ pushEndpoint: NEXT_ENDPOINT });
		expect(device.currentEndpoint()).toBeNull();
		finishRegistration();
		await settleLate();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it('a 401 while an enable is stalled on its server registration turns that subscription off', async () => {
		const { device, finishRegistration, enabling } = stallRegistrationAs(mockUser);
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));
		expireRequests('/expenses');

		await inExpiryWindow(() => apiClient.get('/expenses').catch(() => undefined));

		expect(authStore.isAuthenticated).toBe(false);
		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(device.currentEndpoint()).toBeNull();
		finishRegistration();
		await settleLate();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it("a 401 turns off a stalled enable's subscription even when the device couldn't turn it off the first time", async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		answerApi(mockUser);
		const device = installDevicePushSubscription(null, { refuseFirstUnsubscribe: true });
		const finishRegistration = holdRequest('/push/subscribe');
		const enabling = enablePush();
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));
		expireRequests('/expenses');

		await inExpiryWindow(() => apiClient.get('/expenses').catch(() => undefined));

		expect(authStore.isAuthenticated).toBe(false);
		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(device.unsubscribe).toHaveBeenCalledTimes(2);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
		finishRegistration();
		await settleLate();
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it("a 401 after the account switch couldn't turn off the previous account's push tries again and turns it off", async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			refuseFirstUnsubscribe: true
		});
		pushTurnedOnBy(mockUser);

		authStore.setUser(accountB);
		await pushReleaseSettled();
		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.currentEndpoint()).toBe('https://push.example/previous-account');
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
		expireRequests('/expenses');

		await inExpiryWindow(() => apiClient.get('/expenses').catch(() => undefined));
		await pushReleaseSettled();

		expect(authStore.isAuthenticated).toBe(false);
		expect(device.unsubscribe).toHaveBeenCalledTimes(2);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
	});

	it('an enable whose session belongs to another account than the tab shows turns its subscription off and records no owner', async () => {
		answerApi(accountB);
		const device = installDevicePushSubscription(null);

		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });

		expect(authStore.user?.id).toBe(mockUser.id);
		expect(requested('/auth/me')).toBe(true);
		expect(postedEndpoints()).toEqual([]);
		expect(device.unsubscribe).toHaveBeenCalledWith(NEXT_ENDPOINT);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	it("an enable sent with another account's session records no owner, even when the session is back to the tab's account by the time the registration answers", async () => {
		const sessions = [accountB, mockUser];
		const answerNormally = mockFetch.getMockImplementation();
		mockFetch.mockImplementation((url: string, init?: globalThis.RequestInit) =>
			String(url).endsWith('/auth/me')
				? Promise.resolve(answer({ user: sessions.shift() ?? mockUser }))
				: answerNormally?.(url, init)
		);
		const device = installDevicePushSubscription(null);

		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });

		expect(postedEndpoints()).toEqual([]);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
	});

	it("a 401 for the previous account's request cancels the enable the next account has stalled on its server registration", async () => {
		const deliverExpiry = holdRequest('/expenses', () => unauthorized());
		const failing = apiClient.get('/expenses').catch((error: unknown) => error);
		await vi.waitFor(() => expect(requested('/expenses')).toBe(true));
		await authStore.recheckSession();
		await pushReleaseSettled();
		expect(authStore.user?.id).toBe(accountB.id);
		const device = installDevicePushSubscription(null);
		const finishRegistration = holdRequest('/push/subscribe');
		const enabling = enablePush();
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));

		await inExpiryWindow(() => {
			deliverExpiry();
			return failing;
		});

		expect(authStore.isAuthenticated).toBe(false);
		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await pushReleaseSettled();
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		finishRegistration();
		await settleLate();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(device.currentEndpoint()).toBeNull();
	});

	it("signing out sends the logout and tells other tabs while the browser push lookup hasn't answered", async () => {
		const { device, enabling } = stallRegistrationAs(mockUser);
		await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));
		const answerSubscription = device.getSubscription.getMockImplementation();
		let answerLookups = () => {};
		const lookupsHeld = new Promise<void>(resolve => (answerLookups = resolve));
		device.getSubscription.mockImplementation(() =>
			lookupsHeld.then(() => answerSubscription?.() ?? null)
		);
		const otherTab = new BroadcastChannel('vroom_push_account_switch');
		const toldOtherTabs = new Promise<unknown>(resolve => {
			otherTab.onmessage = event => resolve(event.data);
		});
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

		await authStore.logout();

		expect(authStore.isAuthenticated).toBe(false);
		expect(requested('/auth/logout')).toBe(true);
		expect(logoutBody()).toBeNull();
		expect(await toldOtherTabs).toEqual({ outgoingUserId: mockUser.id });
		vi.useRealTimers();
		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		otherTab.close();
		answerLookups();
	});

	it("a 401 for a request this tab sent before it switched accounts leaves the next account's push on", async () => {
		const deliverExpiry = holdRequest('/expenses', () => unauthorized());
		const failing = apiClient.get('/expenses').catch((error: unknown) => error);
		await vi.waitFor(() => expect(requested('/expenses')).toBe(true));
		const device = installDevicePushSubscription(NEXT_ENDPOINT);
		pushTurnedOnBy(accountB);

		await authStore.recheckSession();
		expect(authStore.user?.id).toBe(accountB.id);
		await inExpiryWindow(() => {
			deliverExpiry();
			return failing;
		});
		await pushReleaseSettled();

		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(device.currentEndpoint()).toBe(NEXT_ENDPOINT);
		expect(localStorage.getItem('vroom_push_owner')).toBe(accountB.id);
	});

	it("signing out names this device's endpoint to the server and turns the subscription off on the device", async () => {
		const device = installDevicePushSubscription('https://push.example/signing-out');
		pushTurnedOnBy(mockUser);

		await authStore.logout();
		await pushReleaseSettled();

		expect(logoutBody()).toEqual({ pushEndpoint: 'https://push.example/signing-out' });
		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.unsubscribe).toHaveBeenCalledWith('https://push.example/signing-out');
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(removedEndpoints()).toEqual([]);
	});

	function holdBrowserLookups(device: ReturnType<typeof installDevicePushSubscription>) {
		const answerSubscription = device.getSubscription.getMockImplementation();
		let answerLookups = () => {};
		const lookupsHeld = new Promise<void>(resolve => (answerLookups = resolve));
		device.getSubscription.mockImplementation(() =>
			lookupsHeld.then(() => answerSubscription?.() ?? null)
		);
		return () => answerLookups();
	}

	function endSessionOnLogout(): string[] {
		const answerNormally = mockFetch.getMockImplementation();
		let sessionOpen = true;
		const sentWhileSignedIn: string[] = [];
		mockFetch.mockImplementation((url: string, init?: globalThis.RequestInit) => {
			const path = String(url).replace('/api/v1', '');
			if (!sessionOpen) return Promise.resolve(unauthorized());
			sentWhileSignedIn.push(`${init?.method ?? 'GET'} ${path}`);
			if (path === '/auth/logout') sessionOpen = false;
			return answerNormally?.(url, init);
		});
		return sentWhileSignedIn;
	}

	it("signing out removes this device's push from the server before the session ends, while the browser lookup hangs and unsubscribe fails", async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		answerApi(mockUser);
		const device = installDevicePushSubscription(null, { refuseUnsubscribe: true });
		expect(await enablePush()).toEqual({ ok: true });
		const answerLookups = holdBrowserLookups(device);
		const sentWhileSignedIn = endSessionOnLogout();

		await authStore.logout();

		expect(authStore.isAuthenticated).toBe(false);
		expect(removedEndpoints()).toEqual([NEXT_ENDPOINT]);
		expect(sentWhileSignedIn).toContain('DELETE /push/subscribe');
		expect(sentWhileSignedIn).toContain('POST /auth/logout');
		expect(logoutBody()).toEqual({ pushEndpoint: NEXT_ENDPOINT });
		answerLookups();
		await pushReleaseSettled();
		expect(device.unsubscribe).toHaveBeenCalledWith(NEXT_ENDPOINT);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it('signing out removes the push the sign-in check found this account owns from the server, without waiting on the browser', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const device = installDevicePushSubscription(NEXT_ENDPOINT, { refuseUnsubscribe: true });
		pushTurnedOnBy(accountB);
		await authStore.recheckSession();
		await pushReleaseSettled();
		const answerLookups = holdBrowserLookups(device);
		const sentWhileSignedIn = endSessionOnLogout();

		await authStore.logout();

		expect(authStore.isAuthenticated).toBe(false);
		expect(removedEndpoints()).toEqual([NEXT_ENDPOINT]);
		expect(sentWhileSignedIn).toContain('DELETE /push/subscribe');
		expect(logoutBody()).toEqual({ pushEndpoint: NEXT_ENDPOINT });
		answerLookups();
	});

	it('signing out names the endpoint the browser holds when another tab replaced the one this tab turned on, and still removes the old one', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		answerApi(mockUser);
		const device = installDevicePushSubscription(null, { refuseUnsubscribe: true });
		expect(await enablePush()).toEqual({ ok: true });
		const replacedEndpoint = 'https://push.example/replaced-in-another-tab';
		device.getSubscription.mockResolvedValue({
			endpoint: replacedEndpoint,
			toJSON: () => ({ endpoint: replacedEndpoint, keys: { p256dh: 'p256dh', auth: 'auth' } }),
			unsubscribe: () => device.unsubscribe(replacedEndpoint)
		});
		const sentWhileSignedIn = endSessionOnLogout();

		await authStore.logout();
		await pushReleaseSettled();

		expect(logoutBody()).toEqual({ pushEndpoint: replacedEndpoint });
		expect(removedEndpoints()).toEqual([NEXT_ENDPOINT]);
		expect(sentWhileSignedIn).toContain('DELETE /push/subscribe');
		expect(device.unsubscribe).toHaveBeenCalledWith(replacedEndpoint);
	});

	it("a push removal the server answers after the logout ended the session doesn't report an expired session", async () => {
		answerApi(mockUser);
		installDevicePushSubscription(null);
		expect(await enablePush()).toEqual({ ok: true });
		const answerNormally = mockFetch.getMockImplementation();
		mockFetch.mockImplementation((url: string, init?: globalThis.RequestInit) =>
			String(url).endsWith('/push/subscribe') && init?.method === 'DELETE'
				? Promise.resolve(unauthorized())
				: answerNormally?.(url, init)
		);

		await inExpiryWindow(async () => {
			await authStore.logout();
			await pushReleaseSettled();
		});

		expect(removedEndpoints()).toEqual([NEXT_ENDPOINT]);
		expect(expiryWarningShown()).toBe(false);
		expect(goto).not.toHaveBeenCalled();
	});

	it('signing out finishes while turning push off in Settings is still waiting on the server', async () => {
		const device = installDevicePushSubscription('https://push.example/turning-off');
		pushTurnedOnBy(mockUser);
		const finishRemoval = holdRequest('/push/subscribe');
		const disabling = disablePush();
		await vi.waitFor(() =>
			expect(removedEndpoints()).toEqual(['https://push.example/turning-off'])
		);

		await authStore.logout();

		expect(authStore.user).toBeNull();
		expect(authStore.isAuthenticated).toBe(false);
		expect(requested('/auth/logout')).toBe(true);
		expect(device.currentEndpoint()).toBeNull();
		finishRemoval();
		await disabling;
	});

	it('signing in as the next account finishes while the push lock is held by a stalled request', async () => {
		installDevicePushSubscription('https://push.example/turning-off');
		pushTurnedOnBy(mockUser);
		const finishRemoval = holdRequest('/push/subscribe');
		const disabling = disablePush();
		await vi.waitFor(() =>
			expect(removedEndpoints()).toEqual(['https://push.example/turning-off'])
		);

		authStore.setUser(accountB);

		expect(authStore.user?.id).toBe(accountB.id);
		expect(authStore.isAuthenticated).toBe(true);
		finishRemoval();
		await disabling;
	});

	function installSharedPushLock() {
		let tail: Promise<unknown> = Promise.resolve();
		let waiting = 0;
		const request = vi.fn((_name: string, task: () => Promise<unknown>) => {
			waiting++;
			const run = tail.then(() => {
				waiting--;
				return task();
			});
			tail = run.catch(() => undefined);
			return run;
		});
		Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
		return { waiting: () => waiting };
	}

	it("another tab's sign-in as the account whose enable it waited on keeps that subscription on", async () => {
		answerApi(mockUser);
		const lock = installSharedPushLock();
		try {
			const device = installDevicePushSubscription(null);
			const finishRegistration = holdRequest('/push/subscribe');
			const enabling = enablePush();
			await vi.waitFor(() => expect(postedEndpoints()).toEqual([NEXT_ENDPOINT]));

			const sameAccountSignIn = releasePushForSignOut({
				deviceOnly: true,
				incomingUserId: mockUser.id
			});
			await vi.waitFor(() => expect(lock.waiting()).toBe(1));
			finishRegistration();

			expect(await enabling).toEqual({ ok: true });
			expect(await sameAccountSignIn).toBeNull();
			expect(device.unsubscribe).not.toHaveBeenCalled();
			expect(localStorage.getItem('vroom_push_owner')).toBe(mockUser.id);
			expect(await devicePushStatus()).toBe('subscribed');
		} finally {
			Reflect.deleteProperty(navigator, 'locks');
		}
	});

	it("takes the browser's push lock for every change, so another tab's sign-in or enable can't interleave", async () => {
		const request = vi.fn((_name: string, task: () => Promise<unknown>) => task());
		answerApi(mockUser);
		Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
		try {
			const device = installDevicePushSubscription(null);
			expect(await enablePush()).toEqual({ ok: true });
			authStore.setUser(accountB);
			await pushReleaseSettled();

			expect(device.unsubscribe).toHaveBeenCalledWith(NEXT_ENDPOINT);
			expect(request).toHaveBeenCalledTimes(2);
			expect(new Set(request.mock.calls.map(([name]) => name))).toEqual(
				new Set(['vroom-push-subscription'])
			);
		} finally {
			Reflect.deleteProperty(navigator, 'locks');
		}
	});

	it('a cold start that finds the session ended turns off the push of the account it last knew', async () => {
		authStore.clearUser();
		await pushReleaseSettled();
		const device = installDevicePushSubscription('https://push.example/expired');
		pushTurnedOnBy(mockUser);
		localStorage.setItem('vroom_last_user', JSON.stringify(mockUser));
		mockFetch.mockImplementation(() => Promise.resolve(unauthorized()));

		await authStore.initialize({ fromCache: false });
		await pushReleaseSettled();

		expect(authStore.isAuthenticated).toBe(false);
		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	it('a start-up check that ends after another tab signed the next account in leaves its push on', async () => {
		authStore.clearUser();
		await pushReleaseSettled();
		localStorage.setItem('vroom_last_user', JSON.stringify(mockUser));
		let answerSessionCheck = () => {};
		mockFetch.mockImplementation(
			() =>
				new Promise<Response>(resolve => {
					answerSessionCheck = () => resolve(unauthorized());
				})
		);

		const starting = authStore.initialize({ fromCache: false });
		await vi.waitFor(() => expect(requested('/auth/me')).toBe(true));
		const device = installDevicePushSubscription(NEXT_ENDPOINT);
		pushTurnedOnBy(accountB);
		localStorage.setItem('vroom_last_user', JSON.stringify(accountB));
		answerSessionCheck();
		await starting;
		await pushReleaseSettled();

		expect(authStore.isAuthenticated).toBe(false);
		expect(device.unsubscribe).not.toHaveBeenCalled();
		expect(device.currentEndpoint()).toBe(NEXT_ENDPOINT);
		expect(localStorage.getItem('vroom_push_owner')).toBe(accountB.id);
	});

	it("leaves a push it couldn't turn off owned by no account, so the next account sees Off and its sign-in tries again", async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			refuseUnsubscribe: true
		});
		pushTurnedOnBy(mockUser);

		authStore.clearUser();
		await pushReleaseSettled();
		expect(authStore.isAuthenticated).toBe(false);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();

		authStore.setUser(accountB);
		await pushReleaseSettled();

		expect(device.unsubscribe).toHaveBeenCalledTimes(2);
		expect(device.currentEndpoint()).toBe('https://push.example/previous-account');
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await devicePushStatus()).toBe('off');
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
	});

	it("an enable whose permission prompt is open when the account switches doesn't turn push on for the next account", async () => {
		const device = installDevicePushSubscription(null);
		let answerPrompt = (_answer: 'default' | 'granted' | 'denied') => {};
		vi.stubGlobal('Notification', {
			permission: 'default',
			requestPermission: () =>
				new Promise(resolve => {
					answerPrompt = resolve;
				})
		});

		const enabling = enablePush();
		authStore.setUser(accountB);
		await pushReleaseSettled();
		answerPrompt('granted');

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(device.subscribe).not.toHaveBeenCalled();
		expect(postedEndpoints()).toEqual([]);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await getExistingSubscription()).toBeNull();
	});

	it("says why when this device's subscription can't be read, and still signs out", async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const failure = new Error('service worker unavailable');
		installDevicePushSubscription(null);
		sharedServiceWorker.getRegistration = () => Promise.reject(failure);

		authStore.clearUser();

		expect(authStore.isAuthenticated).toBe(false);
		await pushReleaseSettled();
		expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
	});
});
