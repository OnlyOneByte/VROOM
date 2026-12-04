<script lang="ts" module>
	import { lazyModule } from '../lazy-module.svelte.ts';

	export const selectPopup = lazyModule(
		() => import('./select-content-popup.svelte'),
		"Couldn't open the list"
	);
</script>

<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import type SelectContentPopup from './select-content-popup.svelte';

	let { ref = $bindable(null), ...restProps }: ComponentProps<typeof SelectContentPopup> = $props();

	const Popup = $derived(selectPopup.current?.default);
</script>

{#if Popup}
	<Popup bind:ref {...restProps} />
{/if}
