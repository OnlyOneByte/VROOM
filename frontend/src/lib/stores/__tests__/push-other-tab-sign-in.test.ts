import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../../types/index.js';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const mockFetch = vi.mocked(fetch);

const accountA: User = {
	id: 'u-a',
	email: 'a@example.com',
	displayName: 'Account A',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};
const accountB: User = { ...accountA, id: 'u-b', email: 'b@example.com' };
const ENDPOINT = 'https://push.example/account-a';
const OWNER_KEY = 'vroom_push_owner';

interface SharedServiceWorkerMock {
	ready: Promise<unknown>;
	getRegistration?: () => Promise<unknown>;
}

const sharedServiceWorker = (
	globalThis as unknown as { mockServiceWorker: SharedServiceWorkerMock }
).mockServiceWorker;
const sharedReady = sharedServiceWorker.ready;

function answer(data: unknown): Response {
	return new Response(JSON.stringify({ success: true, data }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
}

function answerApiWithHeldRegistration(sessionUser: User) {
	let finishRegistration = () => {};
	mockFetch.mockImplementation(input => {
		const url = String(input);
		const path = url.replace('/api/v1', '');
		if (path === '/auth/me') return Promise.resolve(answer({ user: sessionUser }));
		if (path === '/push/vapid-public-key') {
			return Promise.resolve(answer({ enabled: true, publicKey: 'AAAA' }));
		}
		if (path === '/push/subscribe') {
			return new Promise<Response>(resolve => {
				finishRegistration = () => resolve(answer({ id: 'sub-a' }));
			});
		}
		return Promise.resolve(answer(null));
	});
	return () => finishRegistration();
}

function recordedOwners(): string[] {
	return vi
		.mocked(localStorage.setItem)
		.mock.calls.filter(([key]) => key === OWNER_KEY)
		.map(([, value]) => value);
}

function registered(): boolean {
	return mockFetch.mock.calls.some(([url]) => String(url).endsWith('/push/subscribe'));
}

function installDevice() {
	let current: { endpoint: string } | null = null;
	const unsubscribe = vi.fn((at: string) => {
		if (current?.endpoint === at) current = null;
		return Promise.resolve(true);
	});
	const subscription = (at: string) => ({
		endpoint: at,
		toJSON: () => ({ endpoint: at, keys: { p256dh: 'p256dh', auth: 'auth' } }),
		unsubscribe: () => unsubscribe(at)
	});
	const registration = {
		pushManager: {
			getSubscription: () => Promise.resolve(current ? subscription(current.endpoint) : null),
			subscribe: () => {
				current = { endpoint: ENDPOINT };
				return Promise.resolve(subscription(ENDPOINT));
			}
		}
	};
	vi.stubGlobal('Notification', { permission: 'granted' });
	vi.stubGlobal('PushManager', class {});
	sharedServiceWorker.getRegistration = () => Promise.resolve(registration);
	sharedServiceWorker.ready = Promise.resolve(registration);
	return { unsubscribe, currentEndpoint: () => current?.endpoint ?? null };
}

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

async function openTab() {
	vi.resetModules();
	const [auth, push] = await Promise.all([
		import('../auth.svelte.ts'),
		import('../../utils/push.ts')
	]);
	return { auth, push };
}

describe('push when another tab signs the next account in', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorage.clear();
	});

	afterEach(() => {
		mockFetch.mockReset();
		Reflect.deleteProperty(navigator, 'locks');
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		delete sharedServiceWorker.getRegistration;
		sharedServiceWorker.ready = sharedReady;
		localStorage.clear();
	});

	function settleLate(): Promise<void> {
		return new Promise(resolve => setTimeout(resolve, 0));
	}

	async function enableInPreviousTab() {
		const previousTab = await openTab();
		previousTab.auth.authStore.setUser(accountA);
		await previousTab.auth.pushReleaseSettled();
		const enabling = previousTab.push.enablePush();
		await vi.waitFor(() => expect(registered()).toBe(true));
		return { enabling };
	}

	it("turns off the subscription the previous account's stalled enable made, without waiting for its server registration", async () => {
		installSharedPushLock();
		const device = installDevice();
		const finishRegistration = answerApiWithHeldRegistration(accountA);
		const { enabling } = await enableInPreviousTab();

		const nextTab = await openTab();
		nextTab.auth.authStore.setUser(accountB);
		expect(nextTab.auth.authStore.user?.id).toBe(accountB.id);
		expect(nextTab.auth.authStore.isAuthenticated).toBe(true);

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		await nextTab.auth.pushReleaseSettled();
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem(OWNER_KEY)).toBeNull();
		expect(await nextTab.push.getExistingSubscription()).toBeNull();

		finishRegistration();
		await settleLate();
		expect(recordedOwners()).toEqual([]);
		expect(localStorage.getItem(OWNER_KEY)).toBeNull();
		expect(device.currentEndpoint()).toBeNull();
	});

	it("turns off the subscription the previous account's enable recorded while the next account's sign-in waited on the push lock, when the previous tab never hears of the switch", async () => {
		vi.stubGlobal('BroadcastChannel', undefined);
		const lock = installSharedPushLock();
		const device = installDevice();
		const finishRegistration = answerApiWithHeldRegistration(accountA);
		const { enabling } = await enableInPreviousTab();

		const nextTab = await openTab();
		nextTab.auth.authStore.setUser(accountB);
		expect(nextTab.auth.authStore.user?.id).toBe(accountB.id);
		expect(nextTab.auth.authStore.isAuthenticated).toBe(true);
		await vi.waitFor(() => expect(lock.waiting()).toBe(1));

		finishRegistration();
		expect(await enabling).toEqual({ ok: true });
		await nextTab.auth.pushReleaseSettled();

		expect(recordedOwners()).toEqual([accountA.id]);
		expect(device.unsubscribe).toHaveBeenCalledTimes(1);
		expect(device.unsubscribe).toHaveBeenCalledWith(ENDPOINT);
		expect(device.currentEndpoint()).toBeNull();
		expect(localStorage.getItem(OWNER_KEY)).toBeNull();
		expect(await nextTab.push.getExistingSubscription()).toBeNull();
	});
});
