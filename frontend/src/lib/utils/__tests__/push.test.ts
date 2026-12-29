import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';
import { setReadCacheOwner } from '#lib/services/api-client.ts';
import { runSignOutHooks } from '#lib/stores/sign-out-hooks.ts';

const pushApiMock = vi.hoisted(() => ({
	getVapidPublicKey: vi.fn(),
	subscribe: vi.fn(),
	unsubscribe: vi.fn(),
	sessionUserId: vi.fn()
}));

vi.mock('#lib/services/push-api.ts', () => ({ pushApi: pushApiMock }));

const openedChannels = vi.hoisted(() => {
	const opened: BroadcastChannel[] = [];
	const NativeBroadcastChannel = globalThis.BroadcastChannel;
	globalThis.BroadcastChannel = class extends NativeBroadcastChannel {
		constructor(name: string) {
			super(name);
			opened.push(this);
		}
	};
	return opened;
});

const {
	derivePushStatus,
	disablePush,
	enablePush,
	getExistingSubscription,
	getNotificationPermission,
	isPushSupported,
	pushStatusLabel,
	releasePushForSignOut,
	urlBase64ToUint8Array
} = await import('../push');
type PushStatus = import('../push').PushStatus;
type PushStatusInput = import('../push').PushStatusInput;

const base: PushStatusInput = {
	supported: true,
	configured: true,
	permission: 'granted',
	subscribed: false
};

describe('derivePushStatus precedence', () => {
	test('unsupported wins over everything (even a live subscription)', () => {
		expect(
			derivePushStatus({ ...base, supported: false, subscribed: true, permission: 'granted' })
		).toBe('unsupported');
	});

	test('unconfigured (503) wins over a denied/subscribed state when supported', () => {
		expect(derivePushStatus({ ...base, configured: false, permission: 'denied' })).toBe(
			'unconfigured'
		);
		expect(derivePushStatus({ ...base, configured: false, subscribed: true })).toBe('unconfigured');
	});

	test('denied wins over subscribed once supported + configured', () => {
		expect(derivePushStatus({ ...base, permission: 'denied', subscribed: true })).toBe('denied');
	});

	test('subscribed when supported + configured + not blocked + an active subscription', () => {
		expect(derivePushStatus({ ...base, permission: 'granted', subscribed: true })).toBe(
			'subscribed'
		);
	});

	test("off when supported + configured + not blocked but not yet subscribed (permission 'default')", () => {
		expect(derivePushStatus({ ...base, permission: 'default', subscribed: false })).toBe('off');
		expect(derivePushStatus({ ...base, permission: 'granted', subscribed: false })).toBe('off');
	});
});

describe('pushStatusLabel', () => {
	const statuses: PushStatus[] = [
		'unsupported',
		'unconfigured',
		'denied',
		'subscribed',
		'off',
		'error'
	];

	test('every status has a non-empty label', () => {
		for (const s of statuses) {
			expect(pushStatusLabel(s).length).toBeGreaterThan(0);
		}
	});

	test('the subscribed label does not promise scheduled delivery', () => {
		const label = pushStatusLabel('subscribed').toLowerCase();
		expect(label).toContain('reminder check');
		expect(label).not.toContain('every day');
		expect(label).not.toContain('scheduled');
	});

	test('the denied label tells the user to un-block in browser settings', () => {
		expect(pushStatusLabel('denied').toLowerCase()).toContain('blocked');
	});
});

interface FakeSubscription {
	endpoint: string;
	toJSON: () => { keys?: Record<string, string> };
	unsubscribe: ReturnType<typeof vi.fn>;
}

function fakeSubscription(endpoint = 'https://push.example/abc'): FakeSubscription {
	return {
		endpoint,
		toJSON: () => ({ keys: { p256dh: 'p-key', auth: 'a-key' } }),
		unsubscribe: vi.fn(() => Promise.resolve(true))
	};
}

function writableNavigator(): { serviceWorker: unknown } {
	return navigator as unknown as { serviceWorker: unknown };
}

function installPushEnvironment(options: {
	permission?: 'default' | 'granted' | 'denied';
	requestResult?: 'default' | 'granted' | 'denied';
	existing?: FakeSubscription | null;
	registration?: boolean;
}) {
	const notification = {
		permission: options.permission ?? 'granted',
		requestPermission: vi.fn(() => Promise.resolve(options.requestResult ?? 'granted'))
	};
	const pushManager = {
		getSubscription: vi.fn(() => Promise.resolve(options.existing ?? null)),
		subscribe: vi.fn(() => Promise.resolve(fakeSubscription('https://push.example/new')))
	};
	const registration = { pushManager };
	const serviceWorker = {
		ready: Promise.resolve(registration),
		getRegistration: vi.fn(() =>
			Promise.resolve(options.registration === false ? undefined : registration)
		)
	};
	vi.stubGlobal('Notification', notification);
	vi.stubGlobal('PushManager', class {});
	writableNavigator().serviceWorker = serviceWorker;
	return { notification, pushManager, serviceWorker };
}

describe('push browser integration', () => {
	const originalServiceWorker = navigator.serviceWorker;

	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		writableNavigator().serviceWorker = originalServiceWorker;
		setReadCacheOwner(null);
		localStorage.clear();
	});

	const TAB_USER = 'u1';

	function signInTab(sessionUser: string | Error = TAB_USER) {
		setReadCacheOwner(TAB_USER);
		if (sessionUser instanceof Error) pushApiMock.sessionUserId.mockRejectedValue(sessionUser);
		else pushApiMock.sessionUserId.mockResolvedValue(sessionUser);
	}

	test('urlBase64ToUint8Array decodes url-safe base64 without padding', () => {
		expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([251, 255]);
		expect(Array.from(urlBase64ToUint8Array('AQID'))).toEqual([1, 2, 3]);
	});

	test('push is unsupported without the PushManager and Notification APIs', async () => {
		expect(isPushSupported()).toBe(false);
		expect(getNotificationPermission()).toBe('default');
		expect(await getExistingSubscription()).toBeNull();
		expect(await enablePush()).toEqual({ ok: false, reason: 'unsupported' });
	});

	test('disablePush is a no-op when push is unsupported', async () => {
		await disablePush();
		expect(pushApiMock.unsubscribe).not.toHaveBeenCalled();
	});

	test('reports support and the current permission once the APIs exist', () => {
		installPushEnvironment({ permission: 'denied' });
		expect(isPushSupported()).toBe(true);
		expect(getNotificationPermission()).toBe('denied');
	});

	test('getExistingSubscription returns null without a service worker registration', async () => {
		installPushEnvironment({ registration: false });
		expect(await getExistingSubscription()).toBeNull();
	});

	test('getExistingSubscription returns the active subscription', async () => {
		const existing = fakeSubscription();
		installPushEnvironment({ existing });
		expect(await getExistingSubscription()).toBe(existing);
	});

	test('enablePush reports denied when permission is already blocked', async () => {
		const env = installPushEnvironment({ permission: 'denied' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'denied' });
		expect(env.notification.requestPermission).not.toHaveBeenCalled();
		expect(pushApiMock.getVapidPublicKey).not.toHaveBeenCalled();
	});

	test('enablePush asks for permission and stops when the user declines', async () => {
		const env = installPushEnvironment({ permission: 'default', requestResult: 'denied' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'denied' });
		expect(env.notification.requestPermission).toHaveBeenCalledTimes(1);
	});

	test('enablePush subscribes with the VAPID key and registers the subscription', async () => {
		const env = installPushEnvironment({ permission: 'default', requestResult: 'granted' });
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: true });
		expect(localStorage.getItem('vroom_push_owner')).toBe(TAB_USER);
		const subscribeCall = env.pushManager.subscribe.mock.calls[0] as unknown as [
			{ userVisibleOnly: boolean; applicationServerKey: Uint8Array }
		];
		expect(subscribeCall[0].userVisibleOnly).toBe(true);
		expect(Array.from(subscribeCall[0].applicationServerKey)).toEqual([1, 2, 3]);
		expect(pushApiMock.subscribe).toHaveBeenCalledWith(
			{
				endpoint: 'https://push.example/new',
				keys: { p256dh: 'p-key', auth: 'a-key' },
				userAgent: navigator.userAgent
			},
			expect.any(AbortSignal)
		);
		expect(pushApiMock.getVapidPublicKey).toHaveBeenCalledWith(expect.any(AbortSignal));
		expect(pushApiMock.sessionUserId).toHaveBeenCalledWith(expect.any(AbortSignal));
	});

	test('enablePush turns the subscription off and records no owner when the session is another account', async () => {
		const env = installPushEnvironment({});
		signInTab('u2');
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(pushApiMock.subscribe).not.toHaveBeenCalled();
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test("enablePush turns the subscription off and records no owner when the session can't be checked", async () => {
		const env = installPushEnvironment({});
		signInTab(new TypeError('Failed to fetch'));
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test('enablePush turns the subscription off when the session changes to another account during the registration', async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.sessionUserId.mockResolvedValueOnce(TAB_USER).mockResolvedValueOnce('u2');
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1);
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test("enablePush turns the subscription off when the session can't be checked after the registration", async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.sessionUserId
			.mockResolvedValueOnce(TAB_USER)
			.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1);
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test('enablePush turns the subscription off and still reports the failure when the registration response is lost', async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockRejectedValue(new ApiError('Server exploded', 500));
		expect(await enablePush()).toEqual({
			ok: false,
			reason: 'error',
			message: SERVER_FAILURE_MESSAGE
		});
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		env.pushManager.getSubscription.mockResolvedValue(created);
		expect(await getExistingSubscription()).toBeNull();
	});

	test("enablePush stops trusting this account's earlier subscription when the session is another account, even if the browser can't turn it off", async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
		const existing = fakeSubscription('https://push.example/reused');
		existing.unsubscribe.mockRejectedValue(new Error('push service unreachable'));
		const env = installPushEnvironment({ existing });
		signInTab('u2');
		localStorage.setItem('vroom_push_owner', TAB_USER);
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		expect(env.pushManager.subscribe).not.toHaveBeenCalled();
		expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		expect(await getExistingSubscription()).toBeNull();
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.any(Error));
		warn.mockRestore();
	});

	test('a sign-out in this tab aborts every enable still running here', async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockImplementation(() => new Promise(() => {}));
		const enabling = enablePush();
		await vi.waitFor(() => expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1));
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;

		runSignOutHooks();

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test('a sign-in or sign-out in another tab aborts the enable it outlives here', async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		let registrationSignal: AbortSignal | undefined;
		pushApiMock.subscribe.mockImplementation((_input: unknown, signal: AbortSignal) => {
			registrationSignal = signal;
			return new Promise(() => {});
		});
		const enabling = enablePush();
		await vi.waitFor(() => expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1));
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		const pushChannel = openedChannels.find(c => c.name === 'vroom_push_account_switch');
		expect(pushChannel).toBeDefined();
		let delivered = 0;
		let bothIgnoredDelivered = () => {};
		const ignoredDelivered = new Promise<void>(resolve => (bothIgnoredDelivered = resolve));
		const countDelivery = () => {
			if (++delivered === 2) bothIgnoredDelivered();
		};
		pushChannel?.addEventListener('message', countDelivery);
		const otherTab = new BroadcastChannel('vroom_push_account_switch');

		otherTab.postMessage({ incomingUserId: TAB_USER });
		otherTab.postMessage({ incomingUserId: 7 });
		await ignoredDelivered;
		expect(registrationSignal?.aborted).toBe(false);
		pushChannel?.removeEventListener('message', countDelivery);
		otherTab.postMessage({ incomingUserId: 'u2' });

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
		otherTab.close();
	});

	test('enablePush records no owner without a signed-in account, whoever the session is', async () => {
		installPushEnvironment({});
		pushApiMock.sessionUserId.mockResolvedValue(TAB_USER);
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-1' });
		expect(await enablePush()).toEqual({ ok: false, reason: 'error' });
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test('a sign-out aborts the enable it outlives and frees the device without waiting on the stalled request', async () => {
		const env = installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		let registrationSignal: AbortSignal | undefined;
		pushApiMock.subscribe.mockImplementation((_input: unknown, signal: AbortSignal) => {
			registrationSignal = signal;
			return new Promise(() => {});
		});
		const enabling = enablePush();
		await vi.waitFor(() => expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1));
		const created = (await env.pushManager.subscribe.mock.results[0]?.value) as FakeSubscription;
		env.pushManager.getSubscription.mockResolvedValue(null);
		setReadCacheOwner(null);

		await releasePushForSignOut({ deviceOnly: true, outgoingUserId: TAB_USER });

		expect(await enabling).toEqual({ ok: false, reason: 'error' });
		expect(registrationSignal?.aborted).toBe(true);
		expect(created.unsubscribe).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('vroom_push_owner')).toBeNull();
	});

	test("the next account's reconcile leaves its own in-flight enable running", async () => {
		installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		let finishRegistration = () => {};
		pushApiMock.subscribe.mockImplementation(
			() => new Promise(resolve => (finishRegistration = () => resolve({ id: 'sub-1' })))
		);
		const enabling = enablePush();
		await vi.waitFor(() => expect(pushApiMock.subscribe).toHaveBeenCalledTimes(1));

		const reconcile = releasePushForSignOut({ deviceOnly: true, incomingUserId: TAB_USER });
		finishRegistration();

		expect(await enabling).toEqual({ ok: true });
		expect(await reconcile).toBeNull();
		expect(localStorage.getItem('vroom_push_owner')).toBe(TAB_USER);
	});

	test('enablePush reuses an existing subscription instead of subscribing again', async () => {
		const existing = fakeSubscription('https://push.example/old');
		existing.toJSON = () => ({});
		const env = installPushEnvironment({ existing });
		signInTab();
		localStorage.setItem('vroom_push_owner', TAB_USER);
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockResolvedValue({ id: 'sub-2' });
		expect(await enablePush()).toEqual({ ok: true });
		expect(env.pushManager.subscribe).not.toHaveBeenCalled();
		expect(pushApiMock.subscribe).toHaveBeenCalledWith(
			expect.objectContaining({
				endpoint: 'https://push.example/old',
				keys: { p256dh: '', auth: '' }
			}),
			expect.any(AbortSignal)
		);
		expect(localStorage.getItem('vroom_push_owner')).toBe(TAB_USER);
	});

	test('enablePush reports unconfigured without subscribing when the server has push off', async () => {
		const env = installPushEnvironment({});
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: false, publicKey: null });
		expect(await enablePush()).toEqual({ ok: false, reason: 'unconfigured' });
		expect(env.pushManager.subscribe).not.toHaveBeenCalled();
		expect(pushApiMock.subscribe).not.toHaveBeenCalled();
	});

	test('enablePush maps a PUSH_NOT_CONFIGURED subscribe failure to unconfigured', async () => {
		installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockRejectedValue(
			new ApiError('Not configured', 503, undefined, 'PUSH_NOT_CONFIGURED')
		);
		expect(await enablePush()).toEqual({ ok: false, reason: 'unconfigured' });
	});

	test('enablePush reports a server failure as a plain sentence, not its raw text', async () => {
		installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockRejectedValue(new ApiError('Server exploded', 500));
		expect(await enablePush()).toEqual({
			ok: false,
			reason: 'error',
			message: SERVER_FAILURE_MESSAGE
		});
	});

	test('enablePush reports a browser that blocks the subscription as denied', async () => {
		const env = installPushEnvironment({});
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		env.pushManager.subscribe.mockRejectedValue(
			new DOMException('Registration failed - permission denied', 'NotAllowedError')
		);
		expect(await enablePush()).toEqual({ ok: false, reason: 'denied' });
	});

	test('enablePush passes an API reason through', async () => {
		installPushEnvironment({});
		signInTab();
		pushApiMock.getVapidPublicKey.mockResolvedValue({ enabled: true, publicKey: 'AQID' });
		pushApiMock.subscribe.mockRejectedValue(new ApiError('Endpoint must be https', 400));
		expect(await enablePush()).toEqual({
			ok: false,
			reason: 'error',
			message: 'Endpoint must be https.'
		});
	});

	test('enablePush reports a non-Error rejection with the generic sentence', async () => {
		installPushEnvironment({});
		pushApiMock.getVapidPublicKey.mockRejectedValue('nope');
		expect(await enablePush()).toEqual({
			ok: false,
			reason: 'error',
			message: UNEXPECTED_FAILURE_MESSAGE
		});
	});

	test('disablePush does nothing when there is no subscription', async () => {
		installPushEnvironment({ existing: null });
		await disablePush();
		expect(pushApiMock.unsubscribe).not.toHaveBeenCalled();
	});

	test('disablePush unsubscribes locally and on the server', async () => {
		const existing = fakeSubscription('https://push.example/bye');
		installPushEnvironment({ existing });
		pushApiMock.unsubscribe.mockResolvedValue({ removed: true });
		await disablePush();
		expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
		expect(pushApiMock.unsubscribe).toHaveBeenCalledWith('https://push.example/bye');
	});

	test('disablePush still removes the server record when the local unsubscribe fails', async () => {
		const existing = fakeSubscription('https://push.example/stuck');
		existing.unsubscribe.mockRejectedValue(new Error('browser refused'));
		installPushEnvironment({ existing });
		pushApiMock.unsubscribe.mockResolvedValue({ removed: true });
		await expect(disablePush()).rejects.toThrow('browser refused');
		expect(pushApiMock.unsubscribe).toHaveBeenCalledWith('https://push.example/stuck');
	});

	test('releasePushForSignOut turns push off and hands back the endpoint', async () => {
		const existing = fakeSubscription('https://push.example/leaving');
		installPushEnvironment({ existing });
		pushApiMock.unsubscribe.mockResolvedValue({ removed: true });
		expect(await releasePushForSignOut()).toBe('https://push.example/leaving');
		expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
		expect(pushApiMock.unsubscribe).toHaveBeenCalledWith('https://push.example/leaving');
	});

	test('releasePushForSignOut still hands back the endpoint when offline', async () => {
		const existing = fakeSubscription('https://push.example/offline');
		installPushEnvironment({ existing });
		pushApiMock.unsubscribe.mockRejectedValue(new TypeError('Failed to fetch'));
		expect(await releasePushForSignOut()).toBe('https://push.example/offline');
		expect(existing.unsubscribe).toHaveBeenCalledTimes(1);
	});

	test('releasePushForSignOut is null without a subscription or push support', async () => {
		expect(await releasePushForSignOut()).toBeNull();
		installPushEnvironment({ existing: null });
		expect(await releasePushForSignOut()).toBeNull();
		expect(pushApiMock.unsubscribe).not.toHaveBeenCalled();
	});
});
