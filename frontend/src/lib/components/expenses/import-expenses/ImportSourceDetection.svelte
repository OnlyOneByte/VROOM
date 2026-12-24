<script lang="ts">
	import { LoaderCircle, Sparkles } from '@lucide/svelte';
	import type { Snippet } from 'svelte';
	import type { DetectedImportFormat } from '#lib/types/import-mapping.ts';
	import type { Vehicle } from '#lib/types/index.ts';
	import TargetVehiclePicker from './TargetVehiclePicker.svelte';
	import { addVehicleFirstTo } from '#lib/components/common/NoVehiclesEmptyState.svelte';

	interface Props {
		isDetecting: boolean;
		preset: DetectedImportFormat | null;
		vehicles: Vehicle[];
		targetVehicleId: string;
		onVehicleChange: (_id: string) => void;
		choices?: Snippet;
		rememberedNote?: string;
	}

	let {
		isDetecting,
		preset,
		vehicles,
		targetVehicleId,
		onVehicleChange,
		choices,
		rememberedNote = ''
	}: Props = $props();

	const mappedLead = $derived(
		preset?.defaults
			? `Columns are mapped automatically. Units come from the column headers and the date order from the dates. When your file's date order or units differ from what ${preset.label} uses, can't be told apart, or may have been read another way by an earlier import, they show Choose… below, and the preview waits until you pick them.`
			: 'Columns, units, and date format are mapped automatically.'
	);
</script>

{#if isDetecting}
	<div class="flex items-center gap-2 py-1 text-sm text-muted-foreground">
		<LoaderCircle class="h-4 w-4 animate-spin" />
		Detecting format…
	</div>
{:else if preset}
	<div class="space-y-3 rounded-lg border border-chart-2/40 bg-chart-2/5 p-4">
		<div class="flex items-center gap-2 text-sm font-medium text-foreground">
			<Sparkles class="h-4 w-4 text-chart-2" />
			Detected a <span class="font-semibold">{preset.label}</span> fuel log
		</div>
		{#if preset.vehicleColumn}
			<p class="text-xs text-muted-foreground" data-testid="per-car-import-note">
				{mappedLead} If the file has more than one car, each row goes to the car whose nickname, or year,
				make and model, matches its
				{preset.vehicleColumn}, and rows with no match are listed in the preview. For a file with
				one car, choose which vehicle its entries belong to.
			</p>
		{:else}
			<p class="text-xs text-muted-foreground">
				{mappedLead} This file has no vehicle column, so choose which vehicle these entries belong to.
			</p>
		{/if}
		{#if rememberedNote}
			<p class="text-xs text-muted-foreground" data-testid="preset-remembered-choices">
				{rememberedNote}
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
				emptyText={addVehicleFirstTo('import a fuel log')}
				onSelect={onVehicleChange}
			/>
		</div>
	</div>
{/if}
