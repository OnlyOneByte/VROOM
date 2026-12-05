const errorHandling = () => import('#lib/utils/error-handling.ts');

export function lazyModule<T>(load: () => Promise<T>, context: string) {
	const state = $state<{ module: T | null; failures: number }>({ module: null, failures: 0 });
	let loading: Promise<void> | null = null;
	let lastError: unknown = null;
	return {
		context,
		load(): Promise<void> {
			return (loading ??= load().then(
				module => {
					state.module = module;
				},
				error => {
					loading = null;
					lastError = error;
					void errorHandling().then(m => m.logLoadFailure(error, context));
					state.failures += 1;
				}
			));
		},
		get current(): T | null {
			return state.module;
		},
		get failures(): number {
			return state.failures;
		},
		get lastError(): unknown {
			return lastError;
		}
	};
}

export function closeWhenLoadFails(
	lazy: { readonly failures: number; readonly lastError: unknown; readonly context: string },
	isOpen: () => boolean,
	close: () => void
): void {
	let seen = lazy.failures;
	$effect(() => {
		const failures = lazy.failures;
		if (failures === seen) return;
		seen = failures;
		if (!isOpen()) return;
		close();
		const error = lazy.lastError;
		void errorHandling().then(m => m.handleErrorWithNotification(error, lazy.context));
	});
}

const INTENT_EVENTS = [
	'onfocus',
	'onpointerenter',
	'onpointerdown',
	'onclick',
	'onkeydown'
] as const;

type Handler = ((event: Event) => void) | null | undefined;

export function loadOnIntent<P extends object>(props: P, load: () => void): P {
	const own = Object.assign({}, props) as Record<string, unknown>;
	const merged = Object.assign({}, props) as Record<string, unknown>;
	for (const name of INTENT_EVENTS) {
		const handler = own[name] as Handler;
		merged[name] = (event: Event) => {
			load();
			handler?.(event);
		};
	}
	return merged as unknown as P;
}
