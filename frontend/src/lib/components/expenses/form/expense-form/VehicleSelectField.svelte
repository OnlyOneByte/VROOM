<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { getVehicleDisplayName, getVehicleMetaName } from '#lib/utils/vehicle-helpers.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	interface Props {
		vehicles: Vehicle[];
		value: string;
		error?: string;
		describedBy?: string;
		field?: boolean;
		onSelect: (_vehicleId: string) => void;
	}

	let { vehicles, value, error, describedBy, field = false, onSelect }: Props = $props();

	const selectedVehicle = $derived(vehicles.find(v => v.id === value));
	const ariaDescribedBy = $derived(
		[error ? 'vehicleId-error' : undefined, describedBy].filter(Boolean).join(' ') || undefined
	);
</script>

<Label id="vehicle-label" for="vehicle" class={field ? '' : 'sr-only'}>
	{m.expf_vehicle_required()}
</Label>
<Select.Root
	type="single"
	{value}
	onValueChange={v => {
		if (v) onSelect(v);
	}}
>
	<Select.Trigger
		id="vehicle"
		aria-labelledby="vehicle-label vehicle"
		class={field
			? 'w-full'
			: `max-w-[14rem] min-w-0 gap-1.5 rounded-full data-[size=default]:h-10 px-3.5 font-medium ${error ? 'border-destructive' : ''}`}
		aria-invalid={!!error}
		aria-describedby={ariaDescribedBy}
	>
		<span class="truncate">
			{selectedVehicle ? getVehicleDisplayName(selectedVehicle) : m.expf_select_vehicle()}
		</span>
	</Select.Trigger>
	<Select.Content>
		{#each vehicles as v (v.id)}
			{@const name = getVehicleDisplayName(v)}
			{@const metaName = getVehicleMetaName(v)}
			<Select.Item value={v.id} label={name}>
				{name}
				{#if metaName}({metaName}){/if}
			</Select.Item>
		{/each}
	</Select.Content>
</Select.Root>
