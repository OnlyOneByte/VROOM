<script lang="ts">
	import { cn } from '#lib/utils.js';
	import type { HTMLAttributes } from 'svelte/elements';
	import { getTabsContext } from './tabs.svelte';

	const uid = $props.id();

	let {
		ref = $bindable(null),
		value,
		id: idProp,
		tabindex = 0,
		class: className,
		children,
		...restProps
	}: HTMLAttributes<HTMLDivElement> & { ref?: HTMLElement | null; value: string } = $props();

	const tabs = getTabsContext();
	let id = $derived(idProp ?? uid);
	let active = $derived(tabs.value === value);

	$effect.pre(() => {
		const key = value;
		const own = id;
		tabs.contentIds[key] = own;
		return () => {
			if (tabs.contentIds[key] === own) delete tabs.contentIds[key];
		};
	});
</script>

<div
	bind:this={ref}
	{...restProps}
	{id}
	role="tabpanel"
	hidden={!active}
	{tabindex}
	data-value={value}
	data-state={active ? 'active' : 'inactive'}
	aria-labelledby={tabs.triggerIds[value]}
	data-orientation={tabs.orientation}
	data-slot="tabs-content"
	class={cn(
		'flex-1 rounded-md outline-none focus-visible:ring-ring/50 focus-visible:ring-[3px]',
		className
	)}
>
	{@render children?.()}
</div>
