<script lang="ts">
	import { LoaderCircle, Sparkles } from '@lucide/svelte';
	import type { Snippet } from 'svelte';
	import type { DetectedImportFormat } from '#lib/types/import-mapping.ts';
	import type { Vehicle } from '#lib/types/index.ts';
	import TargetVehiclePicker from './TargetVehiclePicker.svelte';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		isDetecting: boolean;
		preset: DetectedImportFormat | null;
		vehicles: Vehicle[];
		targetVehicleId: string;
		onVehicleChange: (_id: string) => void;
		choices?: Snippet;
	}

	let { isDetecting, preset, vehicles, targetVehicleId, onVehicleChange, choices }: Props =
		$props();

	const SLOT = '\u0001';
	const mappedLead = $derived(
		preset?.defaults
			? m.expi_mapped_lead_preset({ source: preset.label })
			: m.expi_mapped_lead()
	);
	const detectedParts = $derived(m.expi_detected({ source: SLOT }).split(SLOT));
</script>

{#if isDetecting}
	<div class="flex items-center gap-2 py-1 text-sm text-muted-foreground">
		<LoaderCircle class="h-4 w-4 animate-spin" />
		{m.expi_detecting()}
	</div>
{:else if preset}
	<div class="space-y-3 rounded-lg border border-chart-2/40 bg-chart-2/5 p-4">
		<div class="flex items-center gap-2 text-sm font-medium text-foreground">
			<Sparkles class="h-4 w-4 text-chart-2" />
			<span>
				{detectedParts[0]}<span class="font-semibold">{preset.label}</span>{detectedParts[1]}
			</span>
		</div>
		{#if preset.vehicleColumn}
			<p class="text-xs text-muted-foreground" data-testid="per-car-import-note">
				{mappedLead}
				{m.expi_per_car_note({ column: preset.vehicleColumn })}
			</p>
		{:else}
			<p class="text-xs text-muted-foreground">
				{mappedLead}
				{m.expi_no_vehicle_column()}
			</p>
		{/if}
		{#if preset.defaults && choices}
			<div class="space-y-2" data-testid="preset-format-choices">
				{@render choices()}
			</div>
		{/if}
		<div class="space-y-1.5">
			<TargetVehiclePicker
				{vehicles}
				selectedId={targetVehicleId}
				triggerId="import-target-vehicle"
				emptyText={m.expi_no_vehicle_fuel_log()}
				onSelect={onVehicleChange}
			/>
		</div>
	</div>
{/if}
