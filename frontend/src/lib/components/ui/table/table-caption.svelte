<script lang="ts">
	import { cn, type WithElementRef } from '#lib/utils.js';
	import { tableClasses } from './table-classes.ts';
	import type { HTMLAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLElement>> = $props();
</script>

<caption
	bind:this={ref}
	data-slot="table-caption"
	class={cn(tableClasses.caption, className)}
	{...restProps}
>
	{@render children?.()}
</caption>
