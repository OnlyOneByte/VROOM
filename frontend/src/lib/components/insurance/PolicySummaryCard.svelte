<script lang="ts">
	import { resolve } from '$app/paths';
	import { BuildingComplex, ChevronRight } from '@lucide/svelte';
	import { Card, CardContent } from '#lib/components/ui/card/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import ExpirationAlert from './ExpirationAlert.svelte';
	import { paramRoutes } from '#lib/routes.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import { getLatestTerm, isPolicyInForce, termFigures } from '#lib/utils/insurance.ts';
	import type { InsurancePolicy } from '#lib/types/index.ts';

	interface Props {
		policy: InsurancePolicy;
		vehicleNames?: string[];
		level?: 3 | 4;
	}

	let { policy, vehicleNames = [], level = 3 }: Props = $props();

	let latestTerm = $derived(getLatestTerm(policy.terms));
	let policyNumber = $derived(policy.policyNumber ?? latestTerm?.policyNumber ?? null);
	let storedTotal = $derived((latestTerm?.totalCost ?? 0) > 0 ? latestTerm?.totalCost : null);
	let monthly = $derived(latestTerm ? termFigures(latestTerm).monthly : null);
</script>

<Card class="py-0 transition-colors hover:bg-accent/40" data-in-force={isPolicyInForce(policy)}>
	<CardContent class="p-0">
		<a
			href={resolve(paramRoutes.insurancePolicy, { id: policy.id })}
			class="flex min-h-11 items-center gap-3 rounded-xl p-4 focus-visible:outline-2"
		>
			<BuildingComplex class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
			<div class="min-w-0 flex-1">
				<svelte:element this={`h${level}`} class="truncate text-base font-semibold text-foreground">
					{policy.company}
				</svelte:element>
				<p class="truncate text-sm text-muted-foreground">
					{[policyNumber ? `Policy #${policyNumber}` : null, vehicleNames.join(', ') || null]
						.filter(Boolean)
						.join(' · ')}
				</p>
			</div>
			<div class="flex shrink-0 flex-col items-end gap-1">
				{#if !policy.isActive}
					<Badge variant="secondary">Inactive</Badge>
				{:else if latestTerm?.endDate}
					<ExpirationAlert latestTermEnd={latestTerm.endDate} />
				{/if}
				{#if storedTotal || monthly}
					<p
						class="max-w-40 text-right text-sm font-medium tabular-nums text-foreground sm:max-w-none"
					>
						{#if storedTotal}
							<span class="whitespace-nowrap">{formatCurrency(storedTotal)} per term</span>
						{/if}
						{#if storedTotal && monthly}·{/if}
						{#if monthly}
							<span class="whitespace-nowrap">{formatCurrency(monthly)}/mo</span>
						{/if}
					</p>
				{/if}
			</div>
			<ChevronRight class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
		</a>
	</CardContent>
</Card>
