<script lang="ts">
	import { cn, type WithElementRef, type WithoutChildren } from '#lib/utils.js';
	import type { HTMLTextareaAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		value = $bindable(),
		class: className,
		'data-slot': dataSlot = 'textarea',
		...restProps
	}: WithoutChildren<WithElementRef<HTMLTextareaAttributes>> = $props();
</script>

<textarea
	bind:this={ref}
	data-slot={dataSlot}
	class={cn(
		'border-border-strong bg-surface placeholder:text-muted-foreground field-sizing-content flex min-h-16 w-full rounded-[var(--r-md)] border-[1.5px] px-3.5 py-2.5 text-base outline-none md:text-sm transition-[color,box-shadow,border-color] disabled:cursor-not-allowed disabled:opacity-50',
		'focus-visible:border-foreground focus-visible:ring-ring/50 focus-visible:ring-[3px]',
		'aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-2 aria-invalid:border-destructive',
		className
	)}
	bind:value
	{...restProps}></textarea>
