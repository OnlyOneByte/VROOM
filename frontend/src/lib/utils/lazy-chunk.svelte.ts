import { handleErrorWithNotification, logLoadFailure } from '#lib/utils/error-handling.ts';
import { importUrl } from '#lib/utils/import-url.ts';

const TRY_AGAIN = 'Check your connection and try again.';
const RELOAD = 'Still not loading. Reload the page to get the latest version.';
const FAILED_MODULE_URL = /https?:\/\/[^\s'"()<>]*[^\s'"()<>.,;:!?]/;

function freshChunkUrl(error: unknown, reload: number): string | undefined {
	const match = error instanceof Error ? FAILED_MODULE_URL.exec(error.message) : null;
	if (!match || typeof location === 'undefined') return undefined;
	const url = new URL(match[0]);
	if (url.origin !== location.origin) return undefined;
	url.searchParams.set('retry', String(reload));
	return url.href;
}

export interface LazyChunk<T> {
	readonly promise: Promise<T>;
	readonly message: string;
	retry(): Promise<void>;
	open(onLoaded: (module: T) => void): void;
}

export function lazyChunk<T>(load: () => Promise<T>, context: string): LazyChunk<T> {
	let attempt = $state(0);
	let failedRetries = $state(0);
	let chunk: Promise<T> | undefined;
	let chunkAttempt = -1;
	let failure: { error: unknown } | null = null;
	let reloads = 0;

	function fetchChunk(): Promise<T> {
		if (!failure) return load();
		reloads += 1;
		const fresh = freshChunkUrl(failure.error, reloads);
		return fresh ? importUrl<T>(fresh) : load();
	}

	function current(): Promise<T> {
		if (!chunk || chunkAttempt !== attempt) {
			chunkAttempt = attempt;
			const next = fetchChunk();
			chunk = next;
			next.then(
				() => {
					failure = null;
				},
				error => {
					if (chunk === next) chunk = undefined;
					failure = { error };
					logLoadFailure(error, context);
				}
			);
		}
		return chunk;
	}

	return {
		get promise() {
			return current();
		},
		get message() {
			return failedRetries >= 2 ? RELOAD : TRY_AGAIN;
		},
		retry() {
			attempt += 1;
			return current().then(
				() => {
					failedRetries = 0;
				},
				() => {
					failedRetries += 1;
				}
			);
		},
		open(onLoaded) {
			current().then(onLoaded, error => handleErrorWithNotification(error, context));
		}
	};
}
