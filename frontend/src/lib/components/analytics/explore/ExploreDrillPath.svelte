<script lang="ts">
	interface Props {
		carsText: string;
		rangeText: string;
		selected: boolean;
		selectionTitle: string;
		onAllCars?: (() => void) | undefined;
	}

	let { carsText, rangeText, selected, selectionTitle, onAllCars }: Props = $props();
</script>

<nav aria-label="Drill path" class="flex flex-wrap items-center gap-x-1 text-sm">
	{#if onAllCars && carsText !== 'All cars'}
		{#if selected}
			<span class="inline-flex min-h-10 items-center px-1">All cars</span>
		{:else}
			<button
				type="button"
				class="inline-flex min-h-10 items-center px-1 underline underline-offset-2"
				onclick={onAllCars}
			>
				All cars
			</button>
		{/if}
		<span aria-hidden="true" class="text-muted-foreground">›</span>
	{/if}
	<span class="px-1">{carsText}</span>
	<span aria-hidden="true" class="text-muted-foreground">›</span>
	{#if selected}
		<span class="inline-flex min-h-10 items-center px-1">{rangeText}</span>
		<span aria-hidden="true" class="text-muted-foreground">›</span>
		<span aria-current="page" class="px-1 font-medium">{selectionTitle}</span>
	{:else}
		<span aria-current="page" class="inline-flex min-h-10 items-center px-1 font-medium">
			{rangeText}
		</span>
		<span class="basis-full px-1 text-muted-foreground sm:basis-auto">
			Select a bar or point to see its expenses
		</span>
	{/if}
</nav>
