import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import { apiClient, UNSAVED_ON_EXPIRY_MESSAGE } from '../api-client';
import { trackPendingSave } from '../../utils/pending-saves';
import { authStore, pushReleaseSettled } from '../../stores/auth.svelte';
import { appStore } from '../../stores/app.svelte';
import { handleErrorWithNotification } from '../../utils/error-handling';
import {
	derivePushStatus,
	enablePush,
	getExistingSubscription,
	getNotificationPermission,
	isPushSupported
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
	{ holdUnsubscribe = false }: { holdUnsubscribe?: boolean } = {}
) {
	let current: FakeSubscription | null = null;
	let finishUnsubscribe = () => {};
	const fakeSubscription = (at: string): FakeSubscription => ({
		endpoint: at,
		toJSON: () => ({ endpoint: at, keys: { p256dh: 'p256dh', auth: 'auth' } }),
		unsubscribe
	});
	const unsubscribe = vi.fn(
		() =>
			new Promise<boolean>(resolve => {
				finishUnsubscribe = () => {
					heldUnsubscribes.delete(finishUnsubscribe);
					current = null;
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
	const registration = {
		pushManager: { getSubscription: () => Promise.resolve(current), subscribe }
	};
	vi.stubGlobal('Notification', { permission: 'granted' });
	vi.stubGlobal('PushManager', class {});
	sharedServiceWorker.getRegistration = () => Promise.resolve(registration);
	sharedServiceWorker.ready = Promise.resolve(registration);
	return {
		unsubscribe,
		subscribe,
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
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		appStore.reset();
		authStore.setUser(mockUser);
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
			expect(await devicePushStatus()).toBe('subscribed');

			await expect(apiClient.get('/expenses')).rejects.toThrow();

			expect(authStore.isAuthenticated).toBe(false);
			await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
			expect(await devicePushStatus()).toBe('off');
		});

		it('does not ask the server, so the expiry is handled once', async () => {
			const { unsubscribe } = installDevicePushSubscription('https://push.example/expired');

			await expect(apiClient.get('/expenses')).rejects.toThrow();
			await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
			vi.advanceTimersByTime(2000);

			const urls = mockFetch.mock.calls.map(([url]) => String(url));
			expect(urls).toEqual(['/api/v1/expenses']);
			expect(goto).toHaveBeenCalledTimes(1);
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

	function anotherTabTurnedPushOnFor(user: User, endpoint: string) {
		localStorage.setItem('vroom_push_owner', JSON.stringify({ endpoint, userId: user.id }));
	}

	beforeEach(async () => {
		vi.clearAllMocks();
		localStorage.clear();
		authStore.clearUser();
		await pushReleaseSettled();
		appStore.reset();
		authStore.setUser(mockUser);
		answerApi(accountB);
	});

	afterEach(async () => {
		cleanup();
		await removeDevicePush();
		vi.restoreAllMocks();
	});

	it("the next account's card settles on Off when it mounts while the previous account's push is still turning off", async () => {
		const device = installDevicePushSubscription('https://push.example/previous-account', {
			holdUnsubscribe: true
		});

		authStore.setUser(accountB);
		render(PushNotificationsCard);
		await vi.waitFor(() => expect(device.unsubscribe).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(requested('/push/vapid-public-key')).toBe(true));
		expect(screen.getByTestId('push-loading')).toBeInTheDocument();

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

		authStore.setUser(accountB);
		const enabling = enablePush();
		await vi.waitFor(() => expect(device.unsubscribe).toHaveBeenCalledTimes(1));
		expect(device.subscribe).not.toHaveBeenCalled();
		device.finishUnsubscribe();

		expect(await enabling).toEqual({ ok: true });
		expect(device.currentEndpoint()).toBe(NEXT_ENDPOINT);
		const posted = mockFetch.mock.calls
			.filter(([url, init]) => String(url).endsWith('/push/subscribe') && init?.method === 'POST')
			.map(([, init]) => (JSON.parse(String(init.body)) as { endpoint: string }).endpoint);
		expect(posted).toEqual([NEXT_ENDPOINT]);
	});

	it("a tab still showing the previous account leaves the next account's new subscription on", async () => {
		const device = installDevicePushSubscription(NEXT_ENDPOINT);
		anotherTabTurnedPushOnFor(accountB, NEXT_ENDPOINT);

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
