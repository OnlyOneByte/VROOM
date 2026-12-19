<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Sheet, SheetContent, SheetHeader, SheetTitle } from '#lib/components/ui/sheet/index.ts';
	import { m } from '#lib/paraglide/messages.js';

	let { open = $bindable(false), children }: { open: boolean; children: Snippet } = $props();
</script>

<Sheet bind:open>
	<SheetContent
		side="bottom"
		class="max-h-[86vh] rounded-t-[var(--r-xl)] bg-surface px-4 pt-6 pb-[max(1rem,env(safe-area-inset-bottom))]"
	>
		<SheetHeader class="p-0">
			<SheetTitle
				class="font-(family-name:--font-fig) text-[30px] leading-none font-bold uppercase tracking-[0.02em]"
			>
				{m.nav_more()}
			</SheetTitle>
		</SheetHeader>
		{@render children()}
	</SheetContent>
</Sheet>
