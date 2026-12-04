import { appStore } from '#lib/stores/app.svelte.ts';

export function lazyModule<T>(load: () => Promise<T>) {
	const state = $state<{ module: T | null; failures: number }>({ module: null, failures: 0 });
	let loading: Promise<void> | null = null;
	return {
		load(): Promise<void> {
			return (loading ??= load().then(
				module => {
					state.module = module;
				},
				() => {
					loading = null;
					state.failures += 1;
				}
			));
		},
		get current(): T | null {
			return state.module;
		},
		get failures(): number {
			return state.failures;
		}
	};
}

export const POPUP_LOAD_ERROR = "Couldn't open this. Check your connection and try again.";

export function closeWhenLoadFails(
	lazy: { readonly failures: number },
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
		appStore.showError(POPUP_LOAD_ERROR);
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
