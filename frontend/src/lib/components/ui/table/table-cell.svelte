<script lang="ts">
	import { cn, type WithElementRef } from '#lib/utils.js';
	import { tableClasses } from './table-classes.ts';
	import type { HTMLTdAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLTdAttributes> = $props();
</script>

<td
	bind:this={ref}
	data-slot="table-cell"
	class={cn(tableClasses.cell, className)}
	{...restProps}
>
	{@render children?.()}
</td>
