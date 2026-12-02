<script lang="ts">
	import type { HTMLTableAttributes } from 'svelte/elements';
	import { cn, type WithElementRef } from '#lib/utils.js';
	import { tableClasses } from './table-classes.ts';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLTableAttributes> = $props();
</script>

<div data-slot="table-container" class={tableClasses.container}>
	<table
		bind:this={ref}
		data-slot="table"
		class={cn(tableClasses.table, className)}
		{...restProps}
	>
		{@render children?.()}
	</table>
</div>
