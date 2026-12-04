import { handleErrorWithNotification, logLoadFailure } from '#lib/utils/error-handling.ts';

export interface LazyChunk<T> {
	readonly promise: Promise<T>;
	retry(): Promise<void>;
	open(onLoaded: (module: T) => void): void;
}

export function lazyChunk<T>(load: () => Promise<T>, context: string): LazyChunk<T> {
	let attempt = $state(0);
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
		retry() {
			attempt += 1;
			return current().then(
				() => {},
				() => {}
			);
		},
		open(onLoaded) {
			current().then(onLoaded, error => handleErrorWithNotification(error, context));
		}
	};
}
