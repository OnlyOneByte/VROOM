/// <reference lib="webworker" />
import { clientsClaim } from '@vite-pwa/workbox-swkit/core';
import { precacheAndRoute } from '@vite-pwa/workbox-swkit/precaching';

interface PushServiceWorker extends ServiceWorkerGlobalScope {
	__WB_MANIFEST: Array<string | { url: string; revision: string | null }>;
}
const sw = self as unknown as PushServiceWorker;

precacheAndRoute((self as unknown as PushServiceWorker).__WB_MANIFEST);
sw.skipWaiting();
clientsClaim();

const PAGE_CACHE = 'vroom-pages';
const NETWORK_TIMEOUT_MS = 3000;
const MAX_CACHED_PAGES = 50;

const PAGE_NOT_OPENED_OFFLINE =
	"This page hasn't been opened on this device yet, so it can't load without a connection. Reconnect and try again, or go to your dashboard.";
const DOCUMENT_NEEDS_CONNECTION =
	'This document needs a connection to open. Reconnect and try again, or go to your dashboard.';

const offlinePage = (message: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Offline - VROOM Car Tracker</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
main { max-width: 22rem; padding: 1.5rem; text-align: center; }
h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
p { margin: 0 0 1.5rem; line-height: 1.5; }
a, button { display: inline-flex; align-items: center; justify-content: center; min-height: 2.5rem; padding: 0 1rem; margin: 0.25rem; border-radius: 0.375rem; font: inherit; }
button { border: 1px solid ButtonBorder; background: ButtonFace; color: ButtonText; }
a { color: LinkText; }
</style>
</head>
<body>
<main>
<h1>You're offline</h1>
<p>${message}</p>
<button type="button" onclick="location.reload()">Try again</button>
<a href="/dashboard">Go to Dashboard</a>
</main>
</body>
</html>`;

function offlineResponse(message = PAGE_NOT_OPENED_OFFLINE): Response {
	return new Response(offlinePage(message), {
		status: 503,
		headers: { 'Content-Type': 'text/html; charset=utf-8' }
	});
}

function pageKey(request: Request): string {
	const url = new URL(request.url);
	url.search = '';
	url.hash = '';
	return url.href;
}

const API_PATH = /^\/api(\/|$)/;
const UNSHAREABLE_CACHE_CONTROL = /(^|[\s,])(private|no-store)(?![\w-])/i;

function isApiNavigation(request: Request): boolean {
	return API_PATH.test(new URL(request.url).pathname);
}

function mayStore(response: Response): boolean {
	return !UNSHAREABLE_CACHE_CONTROL.test(response.headers.get('Cache-Control') ?? '');
}

async function rememberPage(key: string, response: Response): Promise<void> {
	if (!mayStore(response)) return;
	const cache = await caches.open(PAGE_CACHE);
	await cache.put(key, response);
	const keys = await cache.keys();
	const overflow = keys.slice(0, Math.max(0, keys.length - MAX_CACHED_PAGES));
	await Promise.all(overflow.map(entry => cache.delete(entry)));
}

function cachedPage(key: string): Promise<Response | undefined> {
	return caches.match(key, { cacheName: PAGE_CACHE }).catch(() => undefined);
}

async function networkFirstNavigation(key: string, network: Promise<Response>): Promise<Response> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cachedAfterTimeout = new Promise<Response | undefined>(resolve => {
		timer = setTimeout(() => resolve(cachedPage(key)), NETWORK_TIMEOUT_MS);
	});
	try {
		return (await Promise.race([network, cachedAfterTimeout])) ?? (await network);
	} catch {
		return (await cachedPage(key)) ?? offlineResponse();
	} finally {
		clearTimeout(timer);
	}
}

function networkOnlyNavigation(request: Request): Promise<Response> {
	return fetch(request, { cache: 'no-store' }).catch(() =>
		offlineResponse(DOCUMENT_NEEDS_CONNECTION)
	);
}

sw.addEventListener('fetch', (event: FetchEvent) => {
	if (event.request.mode !== 'navigate' || event.request.method !== 'GET') return;
	if (isApiNavigation(event.request)) {
		event.respondWith(networkOnlyNavigation(event.request));
		return;
	}
	const key = pageKey(event.request);
	const network = fetch(event.request);
	event.waitUntil(
		network
			.then(response => (response.ok ? rememberPage(key, response.clone()) : undefined))
			.catch(() => undefined)
	);
	event.respondWith(networkFirstNavigation(key, network));
});

const WARM_PAGES = ['/dashboard', '/expenses', '/expenses/new', '/trips', '/reminders'];
const VEHICLE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WARM_VEHICLES = 10;

async function warmPage(path: string): Promise<void> {
	const url = new URL(path, sw.location.href).href;
	const response = await fetch(url, {
		credentials: 'same-origin',
		signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS)
	});
	if (response.ok && !response.redirected) await rememberPage(url, response);
}

async function warmIfMissing(path: string): Promise<void> {
	if (!(await cachedPage(new URL(path, sw.location.href).href))) await warmPage(path);
}

function vehicleIdsToWarm(ids: unknown): string[] {
	if (!Array.isArray(ids)) return [];
	const valid = ids.filter((id): id is string => typeof id === 'string' && VEHICLE_ID.test(id));
	return [...new Set(valid)].slice(0, MAX_WARM_VEHICLES);
}

sw.addEventListener('message', (event: ExtendableMessageEvent) => {
	const data = event.data as { type?: unknown; ids?: unknown } | null;
	if (event.origin !== sw.location.origin || data?.type !== 'warm-vehicles') return;
	const paths = vehicleIdsToWarm(data.ids).map(id => `/vehicles/${id}`);
	event.waitUntil(Promise.allSettled(paths.map(warmIfMissing)));
});

sw.addEventListener('activate', (event: ExtendableEvent) => {
	event.waitUntil(
		caches
			.delete(PAGE_CACHE)
			.then(() => Promise.allSettled(WARM_PAGES.map(warmPage)))
			.catch(() => undefined)
	);
});

interface PushPayload {
	title?: string;
	body?: string;
	tag?: string;
	url?: string;
	dueOdometer?: number;
	distanceLabel?: string;
}

function pushBody(payload: PushPayload): string {
	const { dueOdometer, distanceLabel } = payload;
	if (typeof dueOdometer !== 'number' || typeof distanceLabel !== 'string') {
		return payload.body ?? '';
	}
	const reading = new Intl.NumberFormat(sw.navigator?.language).format(dueOdometer);
	return `Due at ${reading} ${distanceLabel}`;
}

const DEFAULT_TITLE = 'VROOM reminder';
const DEFAULT_URL = '/reminders';

function readPushPayload(event: PushEvent): PushPayload {
	try {
		return (event.data?.json() as PushPayload | undefined) ?? {};
	} catch {
		return {};
	}
}

sw.addEventListener('push', (event: PushEvent) => {
	const payload = readPushPayload(event);
	const title = payload.title ?? DEFAULT_TITLE;
	const url = payload.url ?? DEFAULT_URL;
	event.waitUntil(
		sw.registration.showNotification(title, {
			body: pushBody(payload),
			icon: '/pwa-192x192.png',
			tag: payload.tag,
			data: { url }
		})
	);
});

sw.addEventListener('notificationclick', (event: NotificationEvent) => {
	event.notification.close();
	const data = (event.notification.data ?? {}) as { url?: string };
	const targetUrl = data.url ?? DEFAULT_URL;
	event.waitUntil(
		sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async clientList => {
			for (const client of clientList) {
				const windowClient = client as WindowClient;
				if ('focus' in windowClient) {
					await windowClient.focus();
					if ('navigate' in windowClient) await windowClient.navigate(targetUrl);
					return;
				}
			}
			await sw.clients.openWindow(targetUrl);
		})
	);
});
