import { browser } from '$app/env';
import { pushApi, type PushSubscribeInput } from '#lib/services/push-api.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { currentAccountId } from '#lib/services/api-client.ts';
import { onSignOut } from '#lib/stores/sign-out-hooks.ts';
import { rememberPushEndpoint } from '#lib/stores/session-end.ts';

export type PushStatus = 'unsupported' | 'unconfigured' | 'denied' | 'subscribed' | 'off' | 'error';

export interface PushStatusInput {
	supported: boolean;
	configured: boolean;
	permission: 'default' | 'granted' | 'denied';
	subscribed: boolean;
}

export function derivePushStatus(i: PushStatusInput): PushStatus {
	if (!i.supported) return 'unsupported';
	if (!i.configured) return 'unconfigured';
	if (i.permission === 'denied') return 'denied';
	return i.subscribed ? 'subscribed' : 'off';
}

export function pushStatusLabel(status: PushStatus): string {
	switch (status) {
		case 'unsupported':
			return 'This browser does not support push notifications.';
		case 'unconfigured':
			return "Push notifications aren't set up on this server.";
		case 'denied':
			return 'Notifications are blocked. Allow them for this site in your browser settings, then try again.';
		case 'subscribed':
			return "On — you'll get a notification when VROOM next runs a reminder check and one is due.";
		case 'off':
			return 'Off — turn on to get a notification when a reminder comes due.';
		case 'error':
			return "Couldn't check notification status. Try again.";
	}
}

export type PushEnableOutcome =
	| { ok: true }
	| {
			ok: false;
			reason: 'unsupported' | 'unconfigured' | 'denied' | 'error';
			message?: string;
	  };

export function isPushSupported(): boolean {
	return (
		browser && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
	);
}

export function getNotificationPermission(): 'default' | 'granted' | 'denied' {
	if (!browser || !('Notification' in window)) return 'default';
	return Notification.permission;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
	const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
	const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
	const rawData = atob(base64);
	const outputArray = new Uint8Array(rawData.length);
	for (let i = 0; i < rawData.length; i++) {
		outputArray[i] = rawData.charCodeAt(i);
	}
	return outputArray;
}

const PUSH_OWNER_KEY = 'vroom_push_owner';
const PUSH_LOCK = 'vroom-push-subscription';

function recordPushOwner(userId: string | null, endpoint: string | null = null): void {
	rememberPushEndpoint(userId, endpoint);
	try {
		if (userId) localStorage.setItem(PUSH_OWNER_KEY, userId);
		else localStorage.removeItem(PUSH_OWNER_KEY);
	} catch (error) {
		console.warn('Could not record which account turned on push notifications:', error);
	}
}

function pushOwner(): string | null {
	try {
		return localStorage.getItem(PUSH_OWNER_KEY);
	} catch {
		return null;
	}
}

function ownedBy(userId: string | null): boolean {
	return pushOwner() === userId;
}

let inTabQueue: Promise<unknown> = Promise.resolve();

function exclusive<T>(task: () => Promise<T>): Promise<T> {
	const locks: LockManager | null = browser ? navigator.locks : null;
	if (locks) return locks.request(PUSH_LOCK, task);
	const run = inTabQueue.then(task);
	inTabQueue = run.catch(() => undefined);
	return run;
}

async function releaseSubscription(sub: PushSubscription): Promise<boolean> {
	const gone = await sub.unsubscribe();
	if (gone) recordPushOwner(null);
	return gone;
}

async function readSubscription(): Promise<PushSubscription | null> {
	if (!isPushSupported()) return null;
	const registration = await navigator.serviceWorker.getRegistration();
	if (!registration) return null;
	return registration.pushManager.getSubscription();
}

export function getExistingSubscription(): Promise<PushSubscription | null> {
	return exclusive(async () => {
		const sub = await readSubscription();
		return sub && ownedBy(currentAccountId()) ? sub : null;
	});
}

function toSubscribePayload(sub: PushSubscription): PushSubscribeInput {
	const json = sub.toJSON();
	return {
		endpoint: sub.endpoint,
		keys: { p256dh: json.keys?.['p256dh'] ?? '', auth: json.keys?.['auth'] ?? '' },
		userAgent: browser ? navigator.userAgent : undefined
	};
}

const NOT_ENABLED: PushEnableOutcome = { ok: false, reason: 'error' };

interface PendingEnable {
	startedBy: string | null;
	signal: AbortSignal;
	abort: () => void;
}

const pendingEnables = new Set<PendingEnable>();

onSignOut(() => {
	for (const enable of pendingEnables) enable.abort();
});

function untilAborted<T>(
	signal: AbortSignal,
	start: (signal: AbortSignal) => Promise<T>
): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener('abort', onAbort, { once: true });
		start(signal)
			.then(resolve, reject)
			.finally(() => signal.removeEventListener('abort', onAbort));
	});
}

async function sessionConfirms(userId: string, signal: AbortSignal): Promise<boolean> {
	const sessionUserId = await untilAborted(signal, s => pushApi.sessionUserId(s)).catch(() => null);
	return sessionUserId === userId;
}

async function registeredAs(sub: PushSubscription, enable: PendingEnable): Promise<boolean> {
	const { startedBy, signal } = enable;
	const stopped = () => signal.aborted || currentAccountId() !== startedBy;
	if (!startedBy || stopped() || !(await sessionConfirms(startedBy, signal))) return false;
	if (stopped()) return false;
	await untilAborted(signal, s => pushApi.subscribe(toSubscribePayload(sub), s));
	return !stopped() && (await sessionConfirms(startedBy, signal)) && !stopped();
}

async function disown(sub: PushSubscription): Promise<void> {
	recordPushOwner(null);
	await sub.unsubscribe().catch(warnReleaseFailed);
}

async function subscribeDevice(
	registration: ServiceWorkerRegistration,
	publicKey: string,
	enable: PendingEnable
): Promise<PushEnableOutcome> {
	const { startedBy, signal } = enable;
	if (signal.aborted || currentAccountId() !== startedBy) return NOT_ENABLED;
	const existing = await registration.pushManager.getSubscription();
	const reusable = existing && ownedBy(startedBy) ? existing : null;
	if (existing && !reusable && !(await releaseSubscription(existing))) return NOT_ENABLED;
	const sub =
		reusable ??
		(await registration.pushManager.subscribe({
			userVisibleOnly: true,
			applicationServerKey: urlBase64ToUint8Array(publicKey)
		}));
	let confirmed: boolean;
	try {
		confirmed = await registeredAs(sub, enable);
	} catch (error) {
		await disown(sub);
		throw error;
	}
	if (!confirmed) {
		await disown(sub);
		return NOT_ENABLED;
	}
	recordPushOwner(startedBy, sub.endpoint);
	return { ok: true };
}

export async function enablePush(): Promise<PushEnableOutcome> {
	if (!isPushSupported()) return { ok: false, reason: 'unsupported' };

	const controller = new AbortController();
	const enable: PendingEnable = {
		startedBy: currentAccountId(),
		signal: controller.signal,
		abort: () => controller.abort()
	};
	pendingEnables.add(enable);
	try {
		return await enableAs(enable);
	} finally {
		pendingEnables.delete(enable);
	}
}

async function enableAs(enable: PendingEnable): Promise<PushEnableOutcome> {
	let permission = getNotificationPermission();
	if (permission === 'default') {
		permission = await Notification.requestPermission();
	}
	if (permission !== 'granted') return { ok: false, reason: 'denied' };

	try {
		const vapid = await untilAborted(enable.signal, s => pushApi.getVapidPublicKey(s));
		if (!vapid.enabled) return { ok: false, reason: 'unconfigured' };
		const registration = await navigator.serviceWorker.ready;
		return await exclusive(() => subscribeDevice(registration, vapid.publicKey, enable));
	} catch (e) {
		if (enable.signal.aborted) return NOT_ENABLED;
		if (e instanceof ApiError && e.code === 'PUSH_NOT_CONFIGURED') {
			return { ok: false, reason: 'unconfigured' };
		}
		if (e instanceof DOMException && e.name === 'NotAllowedError') {
			return { ok: false, reason: 'denied' };
		}
		return { ok: false, reason: 'error', message: userFacingErrorMessage(e) };
	}
}

function warnReleaseFailed(error: unknown): null {
	console.warn('Could not turn off push notifications on this device:', error);
	return null;
}

export interface PushReleaseOptions {
	deviceOnly?: boolean;
	outgoingUserId?: string | null;
	incomingUserId?: string;
}

function releasable(
	userId: string | null,
	{ outgoingUserId = null, incomingUserId }: PushReleaseOptions
): boolean {
	return incomingUserId === undefined ? userId === outgoingUserId : userId !== incomingUserId;
}

function heldForRelease(options: PushReleaseOptions): boolean {
	const owner = pushOwner();
	return owner === null || releasable(owner, options);
}

function abortEnablesFor(options: PushReleaseOptions): void {
	for (const enable of pendingEnables) {
		if (releasable(enable.startedBy, options)) enable.abort();
	}
}

function optionalId(value: unknown): value is string | null | undefined {
	return value === undefined || value === null || typeof value === 'string';
}

function asAccountSwitch(data: unknown): PushReleaseOptions | null {
	if (typeof data !== 'object' || data === null) return null;
	const { outgoingUserId, incomingUserId } = data as Record<string, unknown>;
	if (!optionalId(outgoingUserId) || !optionalId(incomingUserId) || incomingUserId === null) {
		return null;
	}
	return { outgoingUserId, incomingUserId };
}

const accountSwitchChannel =
	browser && typeof BroadcastChannel !== 'undefined'
		? new BroadcastChannel('vroom_push_account_switch')
		: null;

if (accountSwitchChannel) {
	accountSwitchChannel.onmessage = event => {
		const target = asAccountSwitch(event.data);
		if (target) abortEnablesFor(target);
	};
}

function announceAccountSwitch({ outgoingUserId, incomingUserId }: PushReleaseOptions): void {
	try {
		accountSwitchChannel?.postMessage({ outgoingUserId, incomingUserId });
	} catch (error) {
		console.warn('Could not tell other tabs to stop turning push notifications on:', error);
	}
}

async function rememberEndpointOwnedBy(userId: string): Promise<void> {
	const sub = await readSubscription();
	if (sub && ownedBy(userId)) rememberPushEndpoint(userId, sub.endpoint);
}

export async function releasePushForSignOut(
	options: PushReleaseOptions = {}
): Promise<string | null> {
	abortEnablesFor(options);
	announceAccountSwitch(options);
	const endpoint = await exclusive(async () => {
		if (!heldForRelease(options)) {
			if (options.incomingUserId) await rememberEndpointOwnedBy(options.incomingUserId);
			return null;
		}
		recordPushOwner(null);
		const sub = await readSubscription();
		if (!sub) return null;
		await disown(sub);
		return sub.endpoint;
	}).catch(warnReleaseFailed);
	if (endpoint && !options.deviceOnly) {
		await pushApi.unsubscribe(endpoint).catch(warnReleaseFailed);
	}
	return endpoint;
}

export async function deviceSubscriptionEndpoint(): Promise<string | null> {
	const sub = await readSubscription();
	return sub?.endpoint ?? null;
}

export function disablePush(): Promise<void> {
	return exclusive(async () => {
		const sub = await readSubscription();
		if (!sub) return;
		try {
			await releaseSubscription(sub);
		} finally {
			await pushApi.unsubscribe(sub.endpoint);
		}
	});
}

export function removeServerSubscription(endpoint: string): Promise<unknown> {
	return pushApi.unsubscribe(endpoint, { sessionEnding: true });
}
