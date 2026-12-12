declare module 'svelte/elements' {
	interface SvelteWindowAttributes {
		onreminderssynced?: (event: Event) => void;
		onvehiclessynced?: (event: Event) => void;
	}
}

export {};
