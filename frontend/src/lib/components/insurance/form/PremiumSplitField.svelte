<script lang="ts">
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import SplitConfigEditor from '#lib/components/expenses/split/SplitConfigEditor.svelte';
	import type { SplitAllocationDraft } from '#lib/utils/split-allocations.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	type SplitMethod = 'even' | 'absolute' | 'percentage';

	interface Props {
		vehicles: Vehicle[];
		premiumTotal: number;
		fromMonthlyCost: boolean;
		splitMethod: SplitMethod;
		allocations: SplitAllocationDraft[];
		savedPremium?: boolean;
		savedShares?: Array<{ vehicleId: string; amount: number }>;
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
		savedPremium = false,
		savedShares,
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
	<SplitConfigEditor
		{vehicles}
		totalAmount={premiumTotal}
		{splitMethod}
		{allocations}
		shares={savedShares}
		totalLabel={savedPremium ? 'Premium (saved)' : undefined}
		{onMethodChange}
		{onAllocationsChange}
	/>
	{#if replacesExisting}
		<p class="text-xs text-muted-foreground">
			Saving replaces this term's premium expenses with the new split. Other terms keep theirs.
		</p>
	{/if}
	{#if error}
		<FormFieldError id="split-error">{error}</FormFieldError>
	{/if}
</div>
