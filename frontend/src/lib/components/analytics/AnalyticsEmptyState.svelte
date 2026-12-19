<script lang="ts">
	import { resolve } from '$app/paths';
	import { Archive, ChartColumn, Plus } from '@lucide/svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { COMMON_MESSAGES } from '#lib/constants/messages.ts';
	import { routes } from '#lib/routes.ts';

	type Props =
		| { kind: 'archived'; archivedCount: number; onIncludeArchived: () => void }
		| { kind: 'no-vehicles' | 'nothing-logged' };

	let props: Props = $props();
</script>

{#if props.kind === 'archived'}
	{@const archivedCount = props.archivedCount}
	<EmptyState level={2}>
		{#snippet icon()}
			<Archive class="mb-4 h-12 w-12 text-muted-foreground" aria-hidden="true" />
		{/snippet}
		{#snippet title()}Every car is archived{/snippet}
		{#snippet description()}
			Analytics show active cars. Include your {archivedCount === 1
				? 'archived car to look back at what it'
				: 'archived cars to look back at what they'} cost.
		{/snippet}
		{#snippet action()}
			<Button size="lg" onclick={props.onIncludeArchived}>Include archived cars</Button>
		{/snippet}
	</EmptyState>
{:else if props.kind === 'no-vehicles'}
	<NoVehiclesEmptyState
		description="Analytics compare what your vehicles cost over time. Add one and log a few expenses to see them."
	/>
{:else}
	<EmptyState level={2}>
		{#snippet icon()}
			<ChartColumn class="mb-4 h-12 w-12 text-muted-foreground" aria-hidden="true" />
		{/snippet}
		{#snippet title()}Nothing to explore yet{/snippet}
		{#snippet description()}
			Log a fill-up or an expense and your costs show up here, by month, category and car.
		{/snippet}
		{#snippet action()}
			<Button size="lg" href={resolve(routes.expenseNew)}>
				<Plus class="mr-2 h-4 w-4" aria-hidden="true" />
				{COMMON_MESSAGES.ADD_FIRST_EXPENSE}
			</Button>
		{/snippet}
	</EmptyState>
{/if}
