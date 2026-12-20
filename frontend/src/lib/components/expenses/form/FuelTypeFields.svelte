<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Input from '#lib/components/ui/input/input.svelte';
	import Label from '#lib/components/ui/label/label.svelte';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { CHARGER_TYPE_LABELS, CHARGER_TYPES, type ChargerType } from '#lib/types/index.ts';
	import type { EnergyMode } from './FuelFieldsSection.svelte';

	interface Props {
		energyMode: EnergyMode;
		fuelType: string;
		chargerType?: ChargerType | '';
		missedFillup: boolean;
		onBlur: (_field: string) => void;
	}

	let {
		energyMode,
		fuelType = $bindable(),
		chargerType = $bindable(''),
		missedFillup = $bindable(),
		onBlur
	}: Props = $props();

	const NO_CHARGER = 'none';

	let hinted = $state(false);

	function chooseChargingType(value: string) {
		fuelType = value;
		if (value === 'DC Fast Charging' && !chargerType) {
			chargerType = 'dc_fast';
			hinted = true;
		} else if (value !== 'DC Fast Charging' && hinted) {
			chargerType = '';
			hinted = false;
		}
	}

	let showCustomFuelType = $state(false);

	const FUEL_TYPE_OPTIONS = [
		{ value: '87 (Regular)', label: m.expf_fuel_87() },
		{ value: '89 (Mid-Grade)', label: m.expf_fuel_89() },
		{ value: '91 (Premium)', label: m.expf_fuel_91() },
		{ value: '93 (Super Premium)', label: m.expf_fuel_93() },
		{ value: 'Diesel', label: m.expf_fuel_diesel() },
		{ value: 'Ethanol-Free', label: m.expf_fuel_ethanol_free() },
		{ value: 'other', label: m.expf_fuel_other() }
	];

	const CHARGING_TYPE_OPTIONS = [
		{ value: 'Level 1 (Home)', label: m.expf_charging_level1() },
		{ value: 'Level 2 (AC)', label: m.expf_charging_level2() },
		{ value: 'DC Fast Charging', label: m.expf_charging_dc_fast() },
		{ value: 'Electric', label: m.expf_charging_electric() }
	];
	const optionLabel = (options: { value: string; label: string }[], value: string) =>
		options.find(option => option.value === value)?.label ?? value;
</script>

{#if energyMode === 'fuel'}
	<div class="space-y-2">
		<Label for="fuelType">{m.expf_fuel_type_label()}</Label>
		<Select.Root
			type="single"
			value={showCustomFuelType ? 'other' : fuelType || ''}
			onValueChange={v => {
				if (v === 'other') {
					showCustomFuelType = true;
					fuelType = '';
				} else {
					showCustomFuelType = false;
					fuelType = v || '';
				}
			}}
		>
			<Select.Trigger id="fuelType" class="w-full">
				{#if showCustomFuelType}
					{m.expf_fuel_other()}
				{:else if fuelType}
					{optionLabel(FUEL_TYPE_OPTIONS, fuelType)}
				{:else}
					{m.expf_select_fuel_type()}
				{/if}
			</Select.Trigger>
			<Select.Content>
				{#each FUEL_TYPE_OPTIONS as option (option.value)}
					<Select.Item value={option.value} label={option.label}>{option.label}</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>

	{#if showCustomFuelType}
		<div class="space-y-2">
			<Label for="customFuelType">{m.expf_custom_fuel_type()}</Label>
			<Input
				id="customFuelType"
				type="text"
				placeholder={m.expf_custom_fuel_placeholder()}
				bind:value={fuelType}
				onblur={() => onBlur('fuelType')}
			/>
		</div>
	{/if}
{:else}
	<div class="space-y-2">
		<Label for="fuelType">{m.expf_sum_charging_type()}</Label>
		<Select.Root
			type="single"
			value={fuelType || ''}
			onValueChange={v => chooseChargingType(v || '')}
		>
			<Select.Trigger id="fuelType" class="w-full">
				{#if fuelType}
					{optionLabel(CHARGING_TYPE_OPTIONS, fuelType)}
				{:else}
					{m.expf_select_charging_type()}
				{/if}
			</Select.Trigger>
			<Select.Content>
				{#each CHARGING_TYPE_OPTIONS as option (option.value)}
					<Select.Item value={option.value} label={option.label}>{option.label}</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>

	<div class="space-y-2">
		<Label for="chargerType">{m.expf_where_charged()}</Label>
		<Select.Root
			type="single"
			value={chargerType || NO_CHARGER}
			onValueChange={v => {
				chargerType = v && v !== NO_CHARGER ? (v as ChargerType) : '';
				hinted = false;
			}}
		>
			<Select.Trigger id="chargerType" class="w-full">
				{chargerType ? CHARGER_TYPE_LABELS[chargerType] : m.expf_not_set()}
			</Select.Trigger>
			<Select.Content>
				<Select.Item value={NO_CHARGER} label={m.expf_not_set()}>{m.expf_not_set()}</Select.Item>
				{#each CHARGER_TYPES as type (type)}
					<Select.Item value={type} label={CHARGER_TYPE_LABELS[type]}>
						{CHARGER_TYPE_LABELS[type]}
					</Select.Item>
				{/each}
			</Select.Content>
		</Select.Root>
	</div>
{/if}

<label
	for="missedFillup"
	class="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border bg-muted/50 p-3"
	data-testid="missed-fillup-row"
>
	<Checkbox
		id="missedFillup"
		bind:checked={missedFillup}
		aria-labelledby="missedFillup-title"
		aria-describedby="missedFillup-note"
	/>
	<span>
		<span id="missedFillup-title" class="block text-sm font-medium leading-none">
			{m.expf_missed_fillup()}
		</span>
		<span id="missedFillup-note" class="mt-1 block text-xs text-muted-foreground">
			{m.expf_missed_fillup_note()}
		</span>
	</span>
</label>
