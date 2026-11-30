<script lang="ts">
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { TOAST_CLEARANCE } from '#lib/utils/toast-clearance.ts';
	import { Toaster as Sonner, type ToasterProps as SonnerProps } from 'svelte-sonner';

	let {
		offset = { bottom: TOAST_CLEARANCE },
		mobileOffset = { bottom: TOAST_CLEARANCE },
		...restProps
	}: SonnerProps = $props();
</script>

<!-- sonner takes its theme from the theme prop, not the .dark class. -->
<Sonner theme={themeStore.current} class="toaster group" {offset} {mobileOffset} {...restProps} />
