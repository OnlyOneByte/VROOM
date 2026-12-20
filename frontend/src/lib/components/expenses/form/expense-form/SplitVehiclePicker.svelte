<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	interface Props {
		vehicles: Vehicle[];
		selectedVehicleIds: string[];
		showRemove: boolean;
		onToggle: (_vehicleId: string) => void;
		onRemoveSplit: () => void;
	}

	let { vehicles, selectedVehicleIds, showRemove, onToggle, onRemoveSplit }: Props = $props();
</script>

<div class="space-y-2">
	<Label>{m.expf_vehicles_required()}</Label>
	<div class="rounded-md border border-input p-3 space-y-2">
		{#each vehicles as v (v.id)}
			<label class="flex min-h-10 items-center gap-2 cursor-pointer">
				<Checkbox
					checked={selectedVehicleIds.includes(v.id)}
					onCheckedChange={() => onToggle(v.id)}
				/>
				<span class="text-sm text-foreground">{getVehicleDisplayName(v)}</span>
			</label>
		{/each}
	</div>
	{#if showRemove}
		<button
			type="button"
			onclick={onRemoveSplit}
			class="inline-flex min-h-10 items-center text-xs text-muted-foreground underline hover:text-foreground sm:min-h-0"
		>
			{m.expf_remove_split()}
		</button>
	{/if}
</div>
