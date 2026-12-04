<script lang="ts">
	import { Popover as PopoverPrimitive } from 'bits-ui';
	import type { Snippet } from 'svelte';
	import { closeWhenLoadFails } from '../lazy-module.svelte.ts';
	import { popoverPopup } from './popover-content.svelte';

	interface Props {
		open?: boolean;
		children?: Snippet;
	}

	let { open = $bindable(false), children, ...restProps }: Props = $props();

	closeWhenLoadFails(
		popoverPopup,
		() => open,
		() => (open = false)
	);
</script>

<PopoverPrimitive.Root bind:open {...restProps}>
	{@render children?.()}
</PopoverPrimitive.Root>
