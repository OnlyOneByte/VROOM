export function lazyModule<T>(load: () => Promise<T>) {
	const state = $state<{ module: T | null }>({ module: null });
	let loading: Promise<void> | null = null;
	return {
		load(): Promise<void> {
			return (loading ??= load().then(
				module => {
					state.module = module;
				},
				() => {
					loading = null;
				}
			));
		},
		get current(): T | null {
			return state.module;
		}
	};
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
