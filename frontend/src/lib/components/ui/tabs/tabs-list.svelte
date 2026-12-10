<script lang="ts">
	import { tick } from 'svelte';
	import { cn } from '#lib/utils.js';
	import type { HTMLAttributes } from 'svelte/elements';
	import { getTabsContext } from './tabs.svelte';

	let {
		ref = $bindable(null),
		sticky = false,
		class: className,
		style,
		children,
		onscroll,
		...restProps
	}: HTMLAttributes<HTMLDivElement> & { ref?: HTMLElement | null; sticky?: boolean } = $props();

	const tabs = getTabsContext();
	const EDGE = 24;

	let fade = $state({ start: false, end: false });
	let anchor = $state<HTMLElement | null>(null);
	let bar = $state<HTMLElement | null>(null);

	let mask = $derived(
		fade.start || fade.end
			? `mask-image: linear-gradient(to right, ${fade.start ? `transparent, black ${EDGE}px` : 'black'}, ${fade.end ? `black calc(100% - ${EDGE + 8}px), transparent` : 'black'})`
			: undefined
	);

	function updateFade() {
		if (!ref) return;
		const { scrollLeft, scrollWidth, clientWidth } = ref;
		fade = { start: scrollLeft > 4, end: scrollLeft + clientWidth < scrollWidth - 4 };
	}

	function motion(): 'instant' | 'smooth' {
		return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
	}

	function revealActive(behavior: 'instant' | 'smooth') {
		const active = ref?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
		if (!ref || !active || ref.scrollWidth <= ref.clientWidth) return;
		const list = ref.getBoundingClientRect();
		const tab = active.getBoundingClientRect();
		let delta = 0;
		if (tab.left < list.left + EDGE) delta = tab.left - list.left - EDGE;
		else if (tab.right > list.right - EDGE) delta = tab.right - list.right + EDGE;
		if (delta) ref.scrollBy({ left: delta, behavior });
	}

	function returnToTabs() {
		if (!anchor || !bar) return;
		const placed = getComputedStyle(bar);
		if (placed.position !== 'sticky') return;
		const top = anchor.getBoundingClientRect().top;
		const offset = parseFloat(placed.top) || 0;
		if (top < offset) window.scrollBy({ top: top - offset, behavior: 'instant' });
	}

	$effect(() => {
		if (!ref) return;
		const list = ref;
		const observer = new ResizeObserver(updateFade);
		const watch = () => {
			observer.disconnect();
			observer.observe(list);
			for (const tab of list.children) observer.observe(tab);
		};
		const added = new MutationObserver(watch);
		added.observe(list, { childList: true });
		watch();
		return () => {
			added.disconnect();
			observer.disconnect();
		};
	});

	let painted = false;
	$effect(() => {
		void tabs.value;
		const first = !painted;
		painted = true;
		void tick().then(() => {
			if (!first) returnToTabs();
			revealActive(first ? 'instant' : motion());
			updateFade();
		});
	});
</script>

{#snippet list()}
	<div
		bind:this={ref}
		{...restProps}
		style={[style, mask].filter(Boolean).join('; ') || undefined}
		onscroll={event => {
			onscroll?.(event);
			updateFade();
		}}
		role="tablist"
		aria-orientation={tabs.orientation}
		data-orientation={tabs.orientation}
		data-disabled={tabs.disabled ? '' : undefined}
		data-slot="tabs-list"
		class={cn(
			'bg-sunk text-muted-foreground inline-flex h-auto w-fit snap-x snap-proximity scroll-px-6 gap-0.5 sm:h-10 items-center justify-center rounded-full p-[3px]',
			className
		)}
	>
		{@render children?.()}
	</div>
{/snippet}

{#if sticky}
	<div bind:this={anchor} class="pointer-events-none absolute h-0 w-0" aria-hidden="true"></div>
	<div
		bind:this={bar}
		data-slot="tabs-bar"
		class="max-lg:sticky max-lg:top-[calc(4rem+env(safe-area-inset-top))] short:static z-30 -mx-4 -mt-2 bg-background px-4 pt-2 sm:-mx-6 sm:px-6 lg:mx-0 lg:mt-0 lg:p-0"
	>
		{@render list()}
	</div>
{:else}
	{@render list()}
{/if}
