<script lang="ts" module>
	import { lazyModule } from '../lazy-module.svelte.ts';

	export const popoverPopup = lazyModule(
		() => import('./popover-content-popup.svelte'),
		"Couldn't open this"
	);
</script>

<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import type PopoverContentPopup from './popover-content-popup.svelte';

	let props: ComponentProps<typeof PopoverContentPopup> = $props();

	const Popup = $derived(popoverPopup.current?.default);
</script>

{#if Popup}
	<Popup {...props} />
{/if}
