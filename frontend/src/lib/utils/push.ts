import { browser } from '$app/env';
import { pushApi, type PushSubscribeInput } from '#lib/services/push-api.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { authStore, pushReleaseSettled } from '#lib/stores/auth.svelte.ts';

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

function recordPushOwner(userId: string | null): void {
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

async function unsubscribeDevice(sub: PushSubscription): Promise<boolean> {
	const owner = pushOwner();
	const gone = await sub.unsubscribe();
	if (gone && pushOwner() === owner) recordPushOwner(null);
	return gone;
}

async function readSubscription(): Promise<PushSubscription | null> {
	if (!isPushSupported()) return null;
	const registration = await navigator.serviceWorker.getRegistration();
	if (!registration) return null;
	return registration.pushManager.getSubscription();
}

export async function getExistingSubscription(): Promise<PushSubscription | null> {
	await pushReleaseSettled();
	const sub = await readSubscription();
	return sub && ownedBy(authStore.user?.id ?? null) ? sub : null;
}

function toSubscribePayload(sub: PushSubscription): PushSubscribeInput {
	const json = sub.toJSON();
	return {
		endpoint: sub.endpoint,
		keys: { p256dh: json.keys?.['p256dh'] ?? '', auth: json.keys?.['auth'] ?? '' },
		userAgent: browser ? navigator.userAgent : undefined
	};
}

export async function enablePush(): Promise<PushEnableOutcome> {
	if (!isPushSupported()) return { ok: false, reason: 'unsupported' };

	const startedBy = authStore.user?.id ?? null;
	const accountSwitched = () => (authStore.user?.id ?? null) !== startedBy;
	let permission = getNotificationPermission();
	if (permission === 'default') {
		permission = await Notification.requestPermission();
	}
	if (permission !== 'granted') return { ok: false, reason: 'denied' };
	if (accountSwitched()) return { ok: false, reason: 'error' };

	try {
		await pushReleaseSettled();
		const vapid = await pushApi.getVapidPublicKey();
		if (!vapid.enabled) return { ok: false, reason: 'unconfigured' };
		const registration = await navigator.serviceWorker.ready;
		const existing = await registration.pushManager.getSubscription();
		const reusable = existing !== null && ownedBy(startedBy);
		if (existing && !reusable && !(await unsubscribeDevice(existing))) {
			return { ok: false, reason: 'error' };
		}

		const sub =
			(reusable ? existing : null) ??
			(await registration.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: urlBase64ToUint8Array(vapid.publicKey)
			}));
		if (!accountSwitched()) await pushApi.subscribe(toSubscribePayload(sub));
		if (accountSwitched()) {
			await unsubscribeDevice(sub).catch(warnReleaseFailed);
			return { ok: false, reason: 'error' };
		}
		recordPushOwner(startedBy);
		return { ok: true };
	} catch (e) {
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

export async function releasePushForSignOut({
	deviceOnly = false,
	outgoingUserId = null
}: { deviceOnly?: boolean; outgoingUserId?: string | null } = {}): Promise<string | null> {
	const sub = await readSubscription().catch(warnReleaseFailed);
	if (!sub || !ownedBy(outgoingUserId)) return null;
	await (deviceOnly ? unsubscribeDevice(sub) : disablePush()).catch(warnReleaseFailed);
	return sub.endpoint;
}

export async function reconcilePushOwner(currentUserId: string): Promise<void> {
	const sub = await readSubscription().catch(warnReleaseFailed);
	if (sub && !ownedBy(currentUserId)) await unsubscribeDevice(sub).catch(warnReleaseFailed);
}

export async function disablePush(): Promise<void> {
	const sub = await readSubscription();
	if (!sub) return;
	const { endpoint } = sub;
	try {
		await unsubscribeDevice(sub);
	} finally {
		await pushApi.unsubscribe(endpoint);
	}
}
