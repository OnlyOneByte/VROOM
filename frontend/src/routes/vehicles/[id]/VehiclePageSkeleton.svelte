<script lang="ts">
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { ArrowLeft } from '@lucide/svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import CostPerMileHero from '#lib/components/vehicles/CostPerMileHero.svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
</script>

<div class="space-y-6" data-testid="vehicle-page-skeleton">
	<PageHeader variant="display" title="Loading vehicle">
		{#snippet back()}
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0"
				aria-label="Back to garage"
				href={resolve(routes.vehicles)}
			>
				<ArrowLeft class="h-4 w-4" />
			</Button>
		{/snippet}
		{#snippet description()}
			<span class="block min-h-12 sm:min-h-6" aria-hidden="true"></span>
		{/snippet}
	</PageHeader>
	<Skeleton class="mb-8 h-[2.875rem] w-full sm:h-9" />
	<CostPerMileHero
		summary={null}
		distance={null}
		distanceUnit={settingsStore.unitPreferences.distanceUnit}
	/>
	<div class="divide-y rounded-xl border bg-card">
		{#each Array(3) as _, i (i)}
			<div class="flex items-center justify-between gap-3 p-4">
				<div class="space-y-1">
					<Skeleton class="h-4 w-32" />
					<Skeleton class="h-3 w-48" />
				</div>
				<Skeleton class="h-5 w-16" />
			</div>
		{/each}
	</div>
</div>
