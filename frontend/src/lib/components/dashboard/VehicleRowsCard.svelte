<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import { buildVehicleColorMap } from '#lib/utils/chart-colors.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import type { VehicleRow } from './dashboard-data';
	import NoPerDistanceNote from './NoPerDistanceNote.svelte';

	interface Props {
		rows: VehicleRow[];
		pendingSpend?: string[];
		periodLabel: string;
		distanceLabel: string;
		explainNoPerDistance?: boolean;
		loading?: boolean;
	}

	let {
		rows,
		pendingSpend = [],
		periodLabel,
		distanceLabel,
		explainNoPerDistance = false,
		loading = false
	}: Props = $props();

	let colors = $derived(buildVehicleColorMap(rows.map(row => row.id)));
</script>

<Card.Root variant="section" data-testid="vehicle-rows">
	<Card.Header class="flex flex-row items-center justify-between gap-3">
		<div class="flex items-baseline gap-1.5">
			<Card.Title level={2} class="text-base">{m.dash_your_garage()}</Card.Title>
			<span class="text-sm text-muted-foreground">· {periodLabel}</span>
		</div>
		<a
			href={resolve(routes.vehicles)}
			class="-my-2 -mr-2 inline-flex min-h-10 min-w-10 items-center justify-center rounded-sm px-2 text-sm font-semibold text-accent-ink outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
		>
			{m.dash_all()}<span class="sr-only">{m.dash_all_vehicles()}</span>
		</a>
	</Card.Header>
	<Card.Content>
		<ul class="divide-y divide-border" role="list" aria-busy={loading || undefined}>
			{#if loading}
				{#each [0, 1, 2] as i (i)}
					<li class="flex items-center gap-4 py-3" aria-hidden="true">
						<Skeleton class="h-9 w-1.5 shrink-0 rounded-full" />
						<div class="min-w-0 flex-1 space-y-1.5">
							<Skeleton class="h-5 w-32" />
							<Skeleton class="h-4 w-44" />
						</div>
						<div class="flex shrink-0 flex-col items-end gap-1.5">
							<Skeleton class="h-5 w-16" />
							<Skeleton class="h-4 w-24" />
						</div>
					</li>
				{/each}
			{/if}
			{#each rows as row (row.id)}
				<li class="relative flex items-center gap-4 py-3">
					<span
						class="h-9 w-1.5 shrink-0 rounded-full"
						style:background={colors[row.id]}
						aria-hidden="true"
					></span>
					<div class="min-w-0 flex-1">
						<a
							href={resolve(paramRoutes.vehicle, { id: row.id })}
							class="block truncate rounded-sm font-semibold text-foreground outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-[3px] focus-visible:ring-ring"
						>
							{row.name}
						</a>
						<p class="truncate text-sm text-muted-foreground">{row.detail}</p>
					</div>
					<div class="shrink-0 text-right">
						{#if pendingSpend.includes(row.id)}
							<div class="flex h-6 items-center justify-end" data-testid="vehicle-spend-pending">
								<Skeleton class="h-5 w-16" aria-hidden="true" />
								<span class="sr-only">{m.dash_spend_loading()}</span>
							</div>
						{:else}
							<p class="font-semibold tabular-nums text-foreground">
								{formatCurrency(row.spend, row.currency)}
							</p>
						{/if}
						<p class="text-xs font-semibold tabular-nums text-muted-foreground">
							{#if row.runningPerDistance === null}
								<span aria-hidden="true">—</span>
								<span class="sr-only">{m.dash_no_per_distance_row({ unit: distanceLabel })}</span>
							{:else}
								{formatCurrency(row.runningPerDistance, row.runningCurrency)}/{distanceLabel}, {periodLabel}
							{/if}
						</p>
					</div>
				</li>
			{/each}
		</ul>
		{#if explainNoPerDistance}
			<NoPerDistanceNote class="mt-2" {distanceLabel} periodChip={periodLabel} />
		{/if}
	</Card.Content>
</Card.Root>
