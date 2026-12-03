<script lang="ts">
	import { Select as SelectPrimitive } from 'bits-ui';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import { cn, type WithoutChild } from '#lib/utils.js';

	import { selectPopup } from './select-content.svelte';

	let {
		ref = $bindable(null),
		class: className,
		children,
		size = 'default',
		onfocus,
		onpointerenter,
		onpointerdown,
		...restProps
	}: WithoutChild<SelectPrimitive.TriggerProps> & {
		size?: 'sm' | 'default';
	} = $props();
</script>

<SelectPrimitive.Trigger
	bind:ref
	data-slot="select-trigger"
	data-size={size}
	class={cn(
		"border-border-strong bg-surface data-[placeholder]:text-muted-foreground [&_svg:not([class*='text-'])]:text-muted-foreground focus-visible:border-foreground focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-2 aria-invalid:border-destructive flex w-fit select-none items-center justify-between gap-2 whitespace-nowrap rounded-[var(--r-md)] border-[1.5px] px-3.5 py-2 text-sm outline-none transition-[color,box-shadow,border-color] focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-11.5 data-[size=sm]:h-8 data-[size=sm]:px-3 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
		className
	)}
	{...restProps}
	onfocus={event => {
		selectPopup.load();
		onfocus?.(event);
	}}
	onpointerenter={event => {
		selectPopup.load();
		onpointerenter?.(event);
	}}
	onpointerdown={event => {
		selectPopup.load();
		onpointerdown?.(event);
	}}
>
	{@render children?.()}
	<ChevronDownIcon class="size-4 opacity-50" />
</SelectPrimitive.Trigger>
