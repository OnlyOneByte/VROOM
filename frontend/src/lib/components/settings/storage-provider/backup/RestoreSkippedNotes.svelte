<script lang="ts">
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import type { RestoreResult } from '#lib/types/index.ts';

	let { skipped }: { skipped: RestoreResult['skipped'] | null } = $props();

	let photos = $derived(skipped?.photos ?? 0);
	let cars = $derived(skipped?.handedOverCars ?? []);
</script>

{#if photos > 0}
	<Alert role="status" data-testid="restore-skipped-photos">
		<AlertDescription>
			{photos === 1
				? "1 photo won't be restored because the trip, expense or other item it belonged to was deleted before this backup was made. Everything else in the backup will still be restored."
				: `${photos} photos won't be restored because the trips, expenses or other items they belonged to were deleted before this backup was made. Everything else in the backup will still be restored.`}
		</AlertDescription>
	</Alert>
{/if}
{#if cars.length > 0}
	<Alert role="status" data-testid="restore-skipped-cars">
		<AlertDescription class="space-y-2">
			<p>
				{cars.length === 1
					? "This car has a new owner since the backup was made, so it and its records won't be restored:"
					: "These cars have a new owner since the backup was made, so they and their records won't be restored:"}
			</p>
			<ul class="list-disc ps-4">
				{#each cars as car (car.id)}
					<li class="font-medium wrap-break-word">{car.name}</li>
				{/each}
			</ul>
		</AlertDescription>
	</Alert>
{/if}
