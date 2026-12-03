export function lazyModule<T>(load: () => Promise<T>) {
	const state = $state<{ module: T | null }>({ module: null });
	let loading: Promise<void> | null = null;
	return {
		load(): void {
			loading ??= load().then(
				module => {
					state.module = module;
				},
				() => {
					loading = null;
				}
			);
		},
		get current(): T | null {
			return state.module;
		}
	};
}

const INTENT_EVENTS = ['onfocus', 'onpointerenter', 'onpointerdown', 'onclick', 'onkeydown'] as const;

type Handler = ((event: Event) => void) | null | undefined;

export function loadOnIntent<P extends object>(props: P, load: () => void): P {
	const merged: Record<string, unknown> = { ...props };
	for (const name of INTENT_EVENTS) {
		const own = (props as Record<string, unknown>)[name] as Handler;
		merged[name] = (event: Event) => {
			load();
			own?.(event);
		};
	}
	return merged as P;
}
