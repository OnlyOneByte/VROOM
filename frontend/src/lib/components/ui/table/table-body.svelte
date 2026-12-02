<script lang="ts">
	import { cn, type WithElementRef } from '#lib/utils.js';
	import { tableClasses } from './table-classes.ts';
	import type { HTMLAttributes } from 'svelte/elements';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLTableSectionElement>> = $props();
</script>

<tbody
	bind:this={ref}
	data-slot="table-body"
	class={cn(tableClasses.body, className)}
	{...restProps}
>
	{@render children?.()}
</tbody>
