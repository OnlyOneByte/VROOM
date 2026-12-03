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
