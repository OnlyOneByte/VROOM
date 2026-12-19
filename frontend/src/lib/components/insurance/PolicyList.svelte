<script lang="ts">
	import PolicySummaryCard from './PolicySummaryCard.svelte';
	import { groupPoliciesByActive } from '#lib/utils/insurance.ts';
	import type { InsurancePolicy } from '#lib/types/index.ts';

	interface Props {
		policies: InsurancePolicy[];
		vehicleNameMap?: Map<string, string>;
		level?: 2 | 3;
	}

	let { policies, vehicleNameMap = new Map(), level = 2 }: Props = $props();

	let grouped = $derived(groupPoliciesByActive(policies));

	function getVehicleNames(policy: InsurancePolicy): string[] {
		const ids = policy.vehicleIds ?? [
			...new Set(policy.termVehicleCoverage?.map(tc => tc.vehicleId) ?? [])
		];
		return ids.map(id => vehicleNameMap.get(id)).filter((name): name is string => !!name);
	}
</script>

<div class="space-y-6">
	{#each [{ label: 'Active policies', items: grouped.active }, { label: 'Inactive policies', items: grouped.inactive }] as group (group.label)}
		{#if group.items.length > 0}
			<div class="space-y-3">
				<svelte:element this={`h${level}`} class="text-sm font-medium text-muted-foreground">
					{group.label}
				</svelte:element>
				{#each group.items as policy (policy.id)}
					<PolicySummaryCard
						{policy}
						vehicleNames={getVehicleNames(policy)}
						level={level === 2 ? 3 : 4}
					/>
				{/each}
			</div>
		{/if}
	{/each}
</div>
