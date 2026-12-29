import { browser } from '$app/env';
import { PUBLIC_API_URL } from '$app/env/public';
import {
	ApiError,
	isSessionExpiryError,
	loadServerMessages,
	NetworkError
} from '#lib/utils/error-handling.ts';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import { cachedReads } from '#lib/stores/offline.svelte.ts';
import { endLocalSession } from '#lib/stores/session-end.ts';
import type { ApiDataEnvelope, ApiErrorEnvelope, PaginatedResponse } from '#lib/types/index.ts';
import { buildQueryString } from './api-utils';

const API_PREFIX = '/api/v1';

export function getApiBaseUrl(): string {
	return `${PUBLIC_API_URL}${API_PREFIX}`;
}

export function absoluteApiUrl(path: string): string {
	return new URL(`${getApiBaseUrl()}${path}`, window.location.origin).href;
}

const SELF_REPORTED_401_PATHS = [
	`${API_PREFIX}/auth/me`,
	`${API_PREFIX}/auth/refresh`,
	`${API_PREFIX}/auth/logout`
];
export const SESSION_EXPIRY_WINDOW_MS = 1000;
const SESSION_EXPIRED_MESSAGE = 'Your session has expired. Please sign in again.';
export const UNSAVED_ON_EXPIRY_MESSAGE =
	'Your session expired while your changes were saving, so they may not have been saved. Sign in again and check them.';

let sessionExpiry: Promise<void> | null = null;

function handleSessionExpiry(url: string, sentAs: string | null): Promise<void> {
	if (!browser) return Promise.resolve();
	if (SELF_REPORTED_401_PATHS.some(path => url.includes(path))) return Promise.resolve();

	if (!sessionExpiry) {
		sessionExpiry = endSession(sentAs);
		setTimeout(() => {
			sessionExpiry = null;
		}, SESSION_EXPIRY_WINDOW_MS);
	}
	return sessionExpiry;
}

async function endSession(sentAs: string | null): Promise<void> {
	const changesLost = hasPendingSave();
	try {
		const { appStore } = await import('#lib/stores/app.svelte.ts');
		endLocalSession(sentAs);
		appStore.addNotification(
			changesLost
				? { type: 'error', message: UNSAVED_ON_EXPIRY_MESSAGE, duration: 15000, urgent: true }
				: { type: 'warning', message: SESSION_EXPIRED_MESSAGE, duration: 5000 }
		);
		appStore.muteErrors(SESSION_EXPIRY_WINDOW_MS);

		const [{ goto }, { resolve }, { routes }] = await Promise.all([
			import('$app/navigation'),
			import('$app/paths'),
			import('#lib/routes.ts')
		]);
		// Not awaited: a stalled navigation must not block the ApiError.
		void goto(resolve(routes.auth)).catch((error: unknown) => {
			if (import.meta.env.DEV) console.error('Session-expiry redirect failed:', error);
		});
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to handle session expiry:', error);
	}
}

export interface ApiOptions {
	method?: string;
	headers?: Record<string, string>;
	body?: unknown;
	signal?: AbortSignal;
	keepalive?: boolean;
	fresh?: boolean;
	sessionEnding?: boolean;
}

function toFetchBody(body: unknown): globalThis.BodyInit | undefined {
	if (body instanceof FormData || body instanceof Blob) return body;
	if (body) return JSON.stringify(body);
	return undefined;
}

export const NETWORK_RETRY_DELAY_MS = 300;

function canRetry(method: string | undefined): boolean {
	const online = typeof navigator === 'undefined' || navigator.onLine !== false;
	return online && (method ?? 'GET').toUpperCase() === 'GET';
}

export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

async function fetchOrThrow(url: string, options: ApiOptions, retry = true): Promise<Response> {
	const { body, headers: customHeaders, method, signal, keepalive } = options;
	const fullUrl = url.startsWith('http') ? url : `${getApiBaseUrl()}${url}`;
	const headers: Record<string, string> = { ...(customHeaders || {}) };
	const sentAs = currentAccountId();

	if (body instanceof Blob) {
		headers['Content-Type'] = 'application/octet-stream';
	} else if (body && !(body instanceof FormData)) {
		headers['Content-Type'] = 'application/json';
	}

	const send = () =>
		fetch(fullUrl, {
			method,
			credentials: 'include',
			headers,
			signal,
			body: toFetchBody(body),
			...(keepalive && { keepalive })
		});
	let response: Response;
	try {
		response = await send();
	} catch (error) {
		if (signal?.aborted) throw signal.reason ?? error;
		if (!retry || !canRetry(method)) throw new NetworkError(error);
		await pause(NETWORK_RETRY_DELAY_MS, signal);
		try {
			response = await send();
		} catch (retryError) {
			if (signal?.aborted) throw signal.reason ?? retryError;
			throw new NetworkError(retryError);
		}
	}

	if (!response.ok) {
		let message = `Request failed with status ${response.status}`;
		let code: string | undefined;
		let details: Record<string, unknown> | undefined;
		try {
			const errorBody = (await response.json()) as Partial<ApiErrorEnvelope> & { message?: string };
			message = errorBody.error?.message || errorBody.message || message;
			code = errorBody.error?.code;
			if (errorBody.error?.details) {
				details = Array.isArray(errorBody.error.details)
					? { validationErrors: errorBody.error.details }
					: (errorBody.error.details as Record<string, unknown>);
			}
		} catch {
			// Non-JSON error body: keep the status-based message.
		}
		const error = new ApiError(message, response.status, details, code);
		if (isSessionExpiryError(error) && !options.sessionEnding) {
			await handleSessionExpiry(fullUrl, sentAs);
		}
		if (JSON.stringify(details ?? {}).includes('"messageCode"')) {
			await loadServerMessages().catch(() => undefined);
		}
		throw error;
	}

	return response;
}

let readCacheOwner: { id: string; verified: boolean } | null = null;
let awaitingConfirmation: ((confirmedId: string | null) => void)[] = [];

export function setReadCacheOwner(id: string | null, verified = true): void {
	readCacheOwner = id ? { id, verified } : null;
	if (id && !verified) return;
	for (const settle of awaitingConfirmation) settle(id);
	awaitingConfirmation = [];
}

const MAX_AWAITING_CONFIRMATION = 50;

function confirmedAs(id: string): Promise<boolean> {
	if (readCacheOwner?.verified) return Promise.resolve(readCacheOwner.id === id);
	if (awaitingConfirmation.length >= MAX_AWAITING_CONFIRMATION) return Promise.resolve(false);
	return new Promise(resolve => awaitingConfirmation.push(confirmed => resolve(confirmed === id)));
}

export function currentAccountId(): string | null {
	return readCacheOwner?.id ?? null;
}

const stillOwnedBy = (id: string) => readCacheOwner?.verified === true && readCacheOwner.id === id;

const readCache = () => import('#lib/utils/read-cache.ts');

type ReadResult = { json: unknown } | { response: Response };

async function read(url: string, options: ApiOptions): Promise<ReadResult> {
	const owner = readCacheOwner;
	const cacheable = browser && !!owner && options.method === 'GET' && !url.startsWith('http');
	let response: Response;
	try {
		response = await fetchOrThrow(url, options);
	} catch (error) {
		const saved =
			cacheable && !options.fresh && cachedReads.shown && error instanceof NetworkError
				? await readCache()
						.then(cache => cache.savedRead(owner.id, url))
						.catch(() => undefined)
				: undefined;
		if (!saved || readCacheOwner?.id !== owner?.id) throw error;
		cachedReads.note(saved.savedAt);
		return { json: saved.body };
	}
	const contentType = response.headers.get('content-type');
	if (!contentType?.includes('application/json')) return { response };
	const json: unknown = await response.json();
	if (cacheable) {
		void confirmedAs(owner.id)
			.then(async confirmed => {
				if (!confirmed) return;
				const cache = await readCache();
				await cache.keepRead(owner.id, url, json, () => stillOwnedBy(owner.id));
			})
			.catch(() => undefined);
	}
	return { json };
}

async function request<T>(url: string, options: ApiOptions = {}): Promise<T> {
	const result = await read(url, options);
	if ('response' in result) return result.response as unknown as T;
	const body = result.json as Partial<ApiDataEnvelope<T>> & T;
	return body.data !== undefined ? body.data : body;
}

async function requestFull<T>(url: string, options: ApiOptions = {}): Promise<T> {
	const result = await read(url, options);
	return ('response' in result ? await result.response.json() : result.json) as T;
}

export function withPagination(url: string, params?: { limit?: number; offset?: number }): string {
	return `${url}${buildQueryString({ limit: params?.limit, offset: params?.offset })}`;
}

export const apiClient = {
	get: <T>(url: string, options?: ApiOptions) => request<T>(url, { ...options, method: 'GET' }),

	post: <T>(url: string, body?: unknown, options?: ApiOptions) =>
		request<T>(url, { ...options, method: 'POST', body }),

	put: <T>(url: string, body?: unknown, options?: ApiOptions) =>
		request<T>(url, { ...options, method: 'PUT', body }),

	patch: <T>(url: string, body?: unknown, options?: ApiOptions) =>
		request<T>(url, { ...options, method: 'PATCH', body }),

	delete: <T>(url: string, options?: ApiOptions) =>
		request<T>(url, { ...options, method: 'DELETE' }),

	raw: (url: string, options: Omit<ApiOptions, 'body'> = {}) => fetchOrThrow(url, options, false),

	getPaginated: <T>(url: string, options?: ApiOptions) =>
		requestFull<PaginatedResponse<T>>(url, { ...options, method: 'GET' })
};
