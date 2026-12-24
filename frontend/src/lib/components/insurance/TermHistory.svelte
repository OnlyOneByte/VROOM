<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { paramRoutes } from '#lib/routes.ts';
	import InsuranceTermCard from './PolicyTermCard.svelte';
	import { sortTermsByEndDateDesc } from '#lib/utils/insurance.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type {
		InsuranceTerm,
		PremiumRecalculationView,
		Vehicle,
		TermCoverageRow
	} from '#lib/types/index.ts';

	interface Props {
		terms: InsuranceTerm[];
		policyId: string;
		vehicles?: Vehicle[];
		termVehicleCoverage?: TermCoverageRow[];
		onRefresh?: () => Promise<void>;
		onDeleteTerm?: (_term: InsuranceTerm) => void;
		onEditTerm?: (_term: InsuranceTerm) => void;
		readOnly?: boolean;
		level?: 4 | 5;
		recalculationFor?: (_termId: string) => PremiumRecalculationView | undefined;
		onRecalculate?: (_termId: string) => Promise<void>;
	}

	let {
		terms,
		policyId,
		vehicles = [],
		termVehicleCoverage = [],
		onRefresh: _onRefresh,
		onDeleteTerm,
		onEditTerm,
		readOnly = false,
		level = 4,
		recalculationFor,
		onRecalculate
	}: Props = $props();

	let sortedTerms = $derived(sortTermsByEndDateDesc(terms));

	function handleEdit(term: InsuranceTerm) {
		if (onEditTerm) return onEditTerm(term);
		goto(resolve(paramRoutes.insuranceTermEdit, { id: policyId, termId: term.id }));
	}

	function getTermVehicleNames(termId: string): string[] {
		if (!termVehicleCoverage || vehicles.length === 0) return [];
		return termVehicleCoverage
			.filter(tc => tc.termId === termId)
			.map(tv => {
				const v = vehicles.find(vh => vh.id === tv.vehicleId);
				return v ? getVehicleDisplayName(v) : tv.vehicleId;
			});
	}
</script>

<div class="space-y-3">
	<svelte:element this={`h${level}`} class="text-sm font-medium text-foreground">
		Past terms
	</svelte:element>

	{#if sortedTerms.length === 0}
		<p class="text-sm text-muted-foreground">No past terms.</p>
	{:else}
		<div class="space-y-3">
			{#each sortedTerms as t (t.id)}
				<InsuranceTermCard
					term={t}
					isCurrent={false}
					vehicleNames={getTermVehicleNames(t.id)}
					onEdit={readOnly ? undefined : handleEdit}
					onDelete={readOnly ? undefined : onDeleteTerm}
					recalculation={recalculationFor?.(t.id)}
					onRecalculate={onRecalculate ? () => onRecalculate(t.id) : undefined}
				/>
			{/each}
		</div>
	{/if}
</div>
