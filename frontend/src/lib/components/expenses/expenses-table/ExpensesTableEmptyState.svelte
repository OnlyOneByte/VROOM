<script lang="ts">
	import { DollarSign, Search } from '@lucide/svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		Empty,
		EmptyContent,
		EmptyDescription,
		EmptyHeader,
		EmptyMedia,
		EmptyTitle
	} from '#lib/components/ui/empty/index.ts';

	interface Props {
		hasActiveFilters: boolean;
		emptyTitle: string;
		emptyDescription: string;
		emptyActionLabel: string;
		emptyActionHref: string;
		onClearFilters?: () => void;
	}

	let {
		hasActiveFilters,
		emptyTitle,
		emptyDescription,
		emptyActionLabel,
		emptyActionHref,
		onClearFilters
	}: Props = $props();
</script>

<Empty>
	<EmptyHeader>
		<EmptyMedia>
			{#if hasActiveFilters}
				<Search class="h-12 w-12 text-muted-foreground" />
			{:else}
				<DollarSign class="h-12 w-12 text-muted-foreground" />
			{/if}
		</EmptyMedia>
		<EmptyTitle>
			{hasActiveFilters ? m.exp_no_matching() : emptyTitle}
		</EmptyTitle>
		<EmptyDescription>
			{hasActiveFilters
				? m.exp_no_matching_body()
				: emptyDescription}
		</EmptyDescription>
	</EmptyHeader>
	<EmptyContent>
		{#if hasActiveFilters && onClearFilters}
			<Button onclick={onClearFilters} variant="outline">{m.exp_clear_filters()}</Button>
		{:else}
			<Button href={emptyActionHref} class="inline-flex items-center gap-2">
				{emptyActionLabel}
			</Button>
		{/if}
	</EmptyContent>
</Empty>
