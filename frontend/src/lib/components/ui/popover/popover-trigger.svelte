<script lang="ts">
	import { Popover as PopoverPrimitive } from 'bits-ui';
	import type { Snippet } from 'svelte';
	import { popoverPopup } from './popover-content.svelte';

	interface Props extends PopoverPrimitive.TriggerProps {
		child?: Snippet<[{ props: Record<string, unknown> }]>;
		children?: Snippet;
	}

	let { child, children, onfocus, onpointerenter, onpointerdown, ...restProps }: Props = $props();

	const loading = {
		onfocus: (event: FocusEvent & { currentTarget: HTMLButtonElement }) => {
			popoverPopup.load();
			onfocus?.(event);
		},
		onpointerenter: (event: PointerEvent & { currentTarget: HTMLButtonElement }) => {
			popoverPopup.load();
			onpointerenter?.(event);
		},
		onpointerdown: (event: PointerEvent & { currentTarget: HTMLButtonElement }) => {
			popoverPopup.load();
			onpointerdown?.(event);
		}
	};
</script>

{#if child}
	<!-- Pass child to the primitive's own prop; a button nested in the bits-ui trigger breaks accessible names. -->
	<PopoverPrimitive.Trigger {...restProps} {...loading} {child} />
{:else}
	<PopoverPrimitive.Trigger {...restProps} {...loading}>
		{@render children?.()}
	</PopoverPrimitive.Trigger>
{/if}
