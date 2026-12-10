<script lang="ts">
	import { Popover as PopoverPrimitive } from 'bits-ui';
	import type { Snippet } from 'svelte';
	import { loadOnIntent } from '../lazy-module.svelte.ts';
	import { popoverPopup } from './popover-content.svelte';

	interface Props extends PopoverPrimitive.TriggerProps {
		child?: Snippet<[{ props: Record<string, unknown> }]>;
		children?: Snippet;
	}

	let { child, children, ...restProps }: Props = $props();

	const triggerProps = $derived(loadOnIntent(restProps, popoverPopup.load));
</script>

{#if child}
	<!-- Pass child to the primitive's own prop; a button nested in the bits-ui trigger breaks accessible names. -->
	<PopoverPrimitive.Trigger {...triggerProps} {child} />
{:else}
	<PopoverPrimitive.Trigger {...triggerProps}>
		{@render children?.()}
	</PopoverPrimitive.Trigger>
{/if}
