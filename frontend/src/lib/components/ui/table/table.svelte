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

	const EDGE = 24;

	let container = $state<HTMLDivElement | null>(null);
	let fade = $state({ start: false, end: false });

	let mask = $derived(
		fade.start || fade.end
			? `mask-image: linear-gradient(to right, ${fade.start ? `transparent, black ${EDGE}px` : 'black'}, ${fade.end ? `black calc(100% - ${EDGE}px), transparent` : 'black'})`
			: undefined
	);

	function updateFade() {
		if (!container) return;
		const { scrollLeft, scrollWidth, clientWidth } = container;
		fade = { start: scrollLeft > 4, end: scrollLeft + clientWidth < scrollWidth - 4 };
	}

	$effect(() => {
		if (!container) return;
		const observer = new ResizeObserver(updateFade);
		observer.observe(container);
		if (ref) observer.observe(ref);
		updateFade();
		return () => observer.disconnect();
	});
</script>

<div
	bind:this={container}
	data-slot="table-container"
	class={tableClasses.container}
	style={mask}
	onscroll={updateFade}
>
	<table bind:this={ref} data-slot="table" class={cn(tableClasses.table, className)} {...restProps}>
		{@render children?.()}
	</table>
</div>
