<script lang="ts">
	import { cn } from '#lib/utils.js';
	import type { HTMLAttributes } from 'svelte/elements';
	import { getTabsContext } from './tabs.svelte';

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: HTMLAttributes<HTMLDivElement> & { ref?: HTMLElement | null } = $props();

	const tabs = getTabsContext();
</script>

<div
	bind:this={ref}
	{...restProps}
	role="tablist"
	aria-orientation={tabs.orientation}
	data-orientation={tabs.orientation}
	data-disabled={tabs.disabled ? '' : undefined}
	data-slot="tabs-list"
	class={cn(
		'bg-sunk text-muted-foreground inline-flex h-auto w-fit gap-0.5 sm:h-10 items-center justify-center rounded-full p-[3px]',
		className
	)}
>
	{@render children?.()}
</div>
