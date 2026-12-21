<script lang="ts" module>
	import type { ImportDateFormat } from '#lib/types/index.ts';
	import { m } from '#lib/paraglide/messages.js';

	export const DATE_FORMATS: { value: ImportDateFormat; readonly label: string }[] = [
		{
			value: 'iso',
			get label() {
				return m.expi_date_iso();
			}
		},
		{
			value: 'mdy',
			get label() {
				return m.expi_date_mdy();
			}
		},
		{
			value: 'dmy',
			get label() {
				return m.expi_date_dmy();
			}
		},
		{
			value: 'epoch',
			get label() {
				return m.expi_date_epoch();
			}
		}
	];
</script>

<script lang="ts">
	import * as Select from '#lib/components/ui/select/index.ts';
	import type { DistanceUnit, VolumeUnit } from '#lib/types/index.ts';
	import { getDistanceUnitLabel, getVolumeUnitLabel } from '#lib/utils/units.ts';
	import type { ImportExpensesForm } from './import-expenses-form.svelte';

	interface Props {
		form: ImportExpensesForm;
		idPrefix: string;
		dateFormats?: ImportDateFormat[];
		showDate?: boolean;
		showDistance?: boolean;
		showVolume?: boolean;
	}

	let {
		form,
		idPrefix,
		dateFormats,
		showDate = true,
		showDistance = false,
		showVolume = false
	}: Props = $props();

	const DISTANCE_UNITS: DistanceUnit[] = ['miles', 'kilometers'];
	const VOLUME_UNITS: VolumeUnit[] = ['gallons_us', 'gallons_uk', 'liters'];

	const dateOptions = $derived(
		dateFormats ? DATE_FORMATS.filter(d => dateFormats.includes(d.value)) : DATE_FORMATS
	);
</script>

{#if showDate}
	<div class="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
		<label
			for="{idPrefix}-date-format"
			class="shrink-0 text-xs font-medium text-foreground sm:w-32"
		>
			{m.expi_date_format()}
		</label>
		<Select.Root
			type="single"
			value={form.manualDateFormat}
			onValueChange={v => form.setManualDateFormat(v as ImportDateFormat)}
		>
			<Select.Trigger
				id="{idPrefix}-date-format"
				class="w-full min-w-0 sm:flex-1"
				data-testid="{idPrefix}-date-format"
			>
				{DATE_FORMATS.find(d => d.value === form.manualDateFormat)?.label ?? form.manualDateFormat}
			</Select.Trigger>
			<Select.Content>
				{#each dateOptions as d (d.value)}
					<Select.Item value={d.value} label={d.label}>{d.label}</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>
{/if}

{#if showDistance}
	<div class="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
		<label
			for="{idPrefix}-distance-unit"
			class="shrink-0 text-xs font-medium text-foreground sm:w-32"
		>
			{m.expi_odometer_unit()}
		</label>
		<Select.Root
			type="single"
			value={form.manualDistanceUnit}
			onValueChange={v => form.setManualDistanceUnit(v as DistanceUnit)}
		>
			<Select.Trigger
				id="{idPrefix}-distance-unit"
				class="w-full min-w-0 sm:flex-1"
				data-testid="{idPrefix}-distance-unit"
			>
				{getDistanceUnitLabel(form.manualDistanceUnit)}
			</Select.Trigger>
			<Select.Content>
				{#each DISTANCE_UNITS as u (u)}
					<Select.Item value={u} label={getDistanceUnitLabel(u)}>
						{getDistanceUnitLabel(u)}
					</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>
{/if}

{#if showVolume}
	<div class="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
		<label
			for="{idPrefix}-volume-unit"
			class="shrink-0 text-xs font-medium text-foreground sm:w-32"
		>
			{m.expi_volume_unit()}
		</label>
		<Select.Root
			type="single"
			value={form.manualVolumeUnit}
			onValueChange={v => form.setManualVolumeUnit(v as VolumeUnit)}
		>
			<Select.Trigger
				id="{idPrefix}-volume-unit"
				class="w-full min-w-0 sm:flex-1"
				data-testid="{idPrefix}-volume-unit"
			>
				{getVolumeUnitLabel(form.manualVolumeUnit)}
			</Select.Trigger>
			<Select.Content>
				{#each VOLUME_UNITS as u (u)}
					<Select.Item value={u} label={getVolumeUnitLabel(u)}>
						{getVolumeUnitLabel(u)}
					</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>
{/if}
