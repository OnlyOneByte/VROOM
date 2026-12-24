import { handleErrorWithNotification, logLoadFailure } from '#lib/utils/error-handling.ts';

const TRY_AGAIN = 'Check your connection and try again.';
export const CHUNK_RELOAD_HINT = 'Still not loading. Reload the page to get the latest version.';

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

	function current(): Promise<T> {
		if (!chunk || chunkAttempt !== attempt) {
			chunkAttempt = attempt;
			const next = load();
			chunk = next;
			next.catch(error => {
				if (chunk === next) chunk = undefined;
				logLoadFailure(error, context);
			});
		}
		return chunk;
	}

	return {
		get promise() {
			return current();
		},
		get message() {
			return failedRetries >= 2 ? CHUNK_RELOAD_HINT : TRY_AGAIN;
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
