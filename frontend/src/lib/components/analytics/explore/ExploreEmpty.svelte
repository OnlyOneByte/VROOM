<script lang="ts">
	import { RotateCcw, SearchX } from '@lucide/svelte';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';

	interface Props {
		chartTitle: string;
		filterLabel?: string | undefined;
		onClearFilters?: (() => void) | undefined;
		onReset: () => void;
	}

	let { chartTitle, filterLabel, onClearFilters, onReset }: Props = $props();
</script>

<EmptyState level={3}>
	{#snippet icon()}
		<div class="mb-4 rounded-full bg-muted p-4">
			<SearchX class="h-8 w-8 text-muted-foreground" aria-hidden="true" />
		</div>
	{/snippet}
	{#snippet title()}Not enough data yet{/snippet}
	{#snippet description()}
		No data for {chartTitle.toLowerCase()}{filterLabel ? `, ${filterLabel}` : ''}. Try another
		measure, a longer date range or more cars.
	{/snippet}
	{#snippet action()}
		<div class="flex flex-col gap-3 sm:flex-row">
			{#if onClearFilters}
				<Button variant="outline" onclick={onClearFilters}>Clear filters</Button>
			{/if}
			<Button variant="outline" onclick={onReset}>
				<RotateCcw class="mr-1 h-4 w-4" aria-hidden="true" />
				Reset chart
			</Button>
		</div>
	{/snippet}
</EmptyState>
