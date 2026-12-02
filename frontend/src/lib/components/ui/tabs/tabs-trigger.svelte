<script lang="ts">
	import { cn } from '#lib/utils.js';
	import type { HTMLButtonAttributes } from 'svelte/elements';
	import { getTabsContext } from './tabs.svelte';

	const uid = $props.id();

	let {
		ref = $bindable(null),
		value,
		id: idProp,
		disabled = false,
		type = 'button',
		class: className,
		children,
		onclick,
		onfocus,
		onkeydown,
		...restProps
	}: HTMLButtonAttributes & { ref?: HTMLElement | null; value: string } = $props();

	const tabs = getTabsContext();
	let id = $derived(idProp ?? uid);
	let active = $derived(tabs.value === value);
	let isDisabled = $derived(!!disabled || tabs.disabled);

	$effect.pre(() => {
		const key = value;
		const own = id;
		tabs.triggerIds[key] = own;
		return () => {
			if (tabs.triggerIds[key] === own) delete tabs.triggerIds[key];
		};
	});

	function activate() {
		if (!isDisabled) tabs.select(value);
	}

	function siblingTabs(from: HTMLElement): HTMLElement[] {
		const root = from.closest('[data-slot="tabs"]');
		if (!root) return [];
		return [...root.querySelectorAll<HTMLElement>('[role="tab"]:not([data-disabled])')].filter(
			tab => tab.closest('[data-slot="tabs"]') === root
		);
	}

	function moveFocus(event: KeyboardEvent & { currentTarget: HTMLButtonElement }) {
		const items = siblingTabs(event.currentTarget);
		const current = items.indexOf(event.currentTarget);
		const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
		const horizontal = tabs.orientation === 'horizontal';
		const next = horizontal ? (rtl ? 'ArrowLeft' : 'ArrowRight') : 'ArrowDown';
		const prev = horizontal ? (rtl ? 'ArrowRight' : 'ArrowLeft') : 'ArrowUp';
		const targets: Record<string, number> = {
			[next]: current + 1,
			[prev]: current - 1,
			Home: 0,
			End: items.length - 1
		};
		let index = targets[event.key];
		if (index === undefined || items.length === 0) return;
		event.preventDefault();
		if (index < 0 && tabs.loop) index = items.length - 1;
		else if (index === items.length && tabs.loop) index = 0;
		items[index]?.focus();
	}
</script>

<button
	bind:this={ref}
	{...restProps}
	{id}
	{type}
	role="tab"
	data-state={active ? 'active' : 'inactive'}
	data-value={value}
	data-orientation={tabs.orientation}
	data-disabled={isDisabled ? '' : undefined}
	aria-selected={active ? 'true' : 'false'}
	aria-controls={tabs.contentIds[value]}
	disabled={isDisabled || undefined}
	tabindex={active || !tabs.value ? 0 : -1}
	data-slot="tabs-trigger"
	class={cn(
		"data-[state=active]:bg-surface data-[state=active]:text-foreground focus-visible:ring-ring/50 focus-visible:outline-ring text-muted-foreground hover:text-foreground inline-flex snap-start min-h-10 sm:min-h-0 sm:h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-transparent px-3.5 py-1 text-sm font-[550] transition-[color,box-shadow] focus-visible:outline-1 focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-50 data-[state=active]:shadow-[0_1px_2px_oklch(0_0_0/10%),0_0_0_1px_var(--border-strong)] [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
		className
	)}
	onclick={event => {
		onclick?.(event);
		if (!event.defaultPrevented) activate();
	}}
	onfocus={event => {
		onfocus?.(event);
		if (!event.defaultPrevented && tabs.activationMode === 'automatic') activate();
	}}
	onkeydown={event => {
		onkeydown?.(event);
		if (event.defaultPrevented || isDisabled) return;
		if (event.key === ' ' || event.key === 'Enter') {
			event.preventDefault();
			activate();
			return;
		}
		moveFocus(event);
	}}
>
	{@render children?.()}
</button>
