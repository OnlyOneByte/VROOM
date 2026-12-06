<script lang="ts">
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import type { SplitAllocationDraft } from '#lib/utils/expense-helpers.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	type SplitMethod = 'even' | 'absolute' | 'percentage';

	interface Props {
		vehicles: Vehicle[];
		premiumTotal: number;
		fromMonthlyCost: boolean;
		splitMethod: SplitMethod;
		allocations: SplitAllocationDraft[];
		error?: string;
		replacesExisting?: boolean;
		onMethodChange: (_method: SplitMethod) => void;
		onAllocationsChange: (_allocations: SplitAllocationDraft[]) => void;
	}

	let {
		vehicles,
		premiumTotal,
		fromMonthlyCost,
		splitMethod,
		allocations,
		error,
		replacesExisting = false,
		onMethodChange,
		onAllocationsChange
	}: Props = $props();
</script>

<div class="space-y-2" id="premium-split">
	<h3 class="text-sm font-medium text-foreground">Premium per vehicle</h3>
	<p class="text-xs text-muted-foreground">
		{fromMonthlyCost
			? "The premium is the monthly cost for each billed month of the term. Choose Fixed $ or % to set each vehicle's share."
			: 'If your insurer quotes each vehicle separately, choose Fixed $ and enter each amount.'}
	</p>
	{#await import('#lib/components/expenses/split/SplitConfigEditor.svelte')}
		<Skeleton class="h-44 w-full" data-testid="premium-split-loading" />
	{:then { default: SplitConfigEditor }}
		<SplitConfigEditor
			{vehicles}
			totalAmount={premiumTotal}
			{splitMethod}
			{allocations}
			{onMethodChange}
			{onAllocationsChange}
		/>
	{:catch}
		<LoadErrorCard
			compact
			title="Couldn't load the split editor"
			message="Check your connection, then reload the page."
			onRetry={() => location.reload()}
		/>
	{/await}
	{#if replacesExisting}
		<p class="text-xs text-muted-foreground">
			Saving replaces this term's premium expenses with the new split. Other terms keep theirs.
		</p>
	{/if}
	{#if error}
		<FormFieldError id="split-error">{error}</FormFieldError>
	{/if}
</div>
