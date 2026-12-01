<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ChevronRight } from '@lucide/svelte';
	import {
		Collapsible,
		CollapsibleContent,
		CollapsibleTrigger
	} from '#lib/components/ui/collapsible/index.ts';

	let { children }: { children: Snippet } = $props();

	let open = $state(false);
	let hasOpened = $state(false);
</script>

<Collapsible
	bind:open
	onOpenChange={next => {
		if (next) hasOpened = true;
	}}
	class="rounded-xl border bg-card"
>
	<CollapsibleTrigger
		class="flex min-h-12 w-full items-center gap-2 rounded-xl px-4 text-left text-sm font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:px-6"
	>
		<ChevronRight
			class="h-4 w-4 shrink-0 transition-transform {open ? 'rotate-90' : ''}"
			aria-hidden="true"
		/>
		Details and photos
	</CollapsibleTrigger>
	<CollapsibleContent class="space-y-6 border-t p-4 sm:p-6">
		{#if hasOpened}
			{@render children()}
		{/if}
	</CollapsibleContent>
</Collapsible>
