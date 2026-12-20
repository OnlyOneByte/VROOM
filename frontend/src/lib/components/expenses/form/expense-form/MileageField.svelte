<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { formatDateWith, formatNumber } from '#lib/utils/formatters.ts';
	import Input from '#lib/components/ui/input/input.svelte';
	import Label from '#lib/components/ui/label/label.svelte';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { QUICK_FIGURE_INPUT } from './quick-classes';
	import type { VehicleType } from '#lib/types/vehicle.ts';

	interface Props {
		value?: string;
		required: boolean;
		error?: string;
		previousFuelMileage: number | null;
		previousFuelDate?: string | undefined;
		formDate?: string;
		noEarlierFill?: boolean;
		distanceLabel: string;
		vehicleType?: VehicleType | undefined;
		describedBy?: string;
		onInput: () => void;
		onBlur: () => void;
		quick?: boolean;
	}

	let {
		value = $bindable(''),
		required,
		error,
		previousFuelMileage,
		previousFuelDate,
		formDate,
		noEarlierFill = false,
		distanceLabel,
		vehicleType,
		describedBy,
		onInput,
		onBlur,
		quick = false
	}: Props = $props();

	const lastReading = $derived(previousFuelMileage ? formatNumber(previousFuelMileage, 0) : null);
	const previous = $derived(previousFuelDate ? new Date(previousFuelDate) : null);
	const sameYear = $derived(
		!!previous && String(previous.getFullYear()) === (formDate ?? '').slice(0, 4)
	);
	const fullDay = $derived(
		previous && formatDateWith(previous, { year: 'numeric', month: 'short', day: 'numeric' })
	);
	const shortDay = $derived(
		previous &&
			formatDateWith(
				previous,
				sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', year: 'numeric' }
			)
	);
	const entryKind = $derived(
		vehicleType === 'electric' ? 'charge' : vehicleType === 'hybrid' ? 'either' : 'fill'
	);
	const previousEntry = (reading: string) =>
		({ charge: m.expf_prev_charge, either: m.expf_prev_either, fill: m.expf_prev_fill })[entryKind](
			{ reading }
		);
	const noEarlier = $derived(
		{ charge: m.expf_none_charge, either: m.expf_none_either, fill: m.expf_none_fill }[entryKind]()
	);
</script>

<div class="min-w-0 space-y-2">
	<Label for="mileage">
		{required ? m.expf_odometer_required() : m.expf_odometer_optional()}
	</Label>
	<div class="relative">
		<Input
			id="mileage"
			type="number"
			inputmode="numeric"
			min="0"
			bind:value
			placeholder={lastReading ? undefined : '123456'}
			class={quick
				? QUICK_FIGURE_INPUT
				: `[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none ${lastReading ? 'pr-24' : ''}`}
			oninput={onInput}
			onblur={onBlur}
			aria-invalid={!!error}
			aria-describedby={[
				error ? 'mileage-error' : null,
				lastReading || noEarlierFill ? 'mileage-last' : null,
				describedBy
			]
				.filter(Boolean)
				.join(' ') || undefined}
		/>
		{#if lastReading}
			{#if !quick}
				<span
					class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground tabular-nums"
					aria-hidden="true"
				>
					{m.expf_last_reading({ reading: lastReading })}
				</span>
			{/if}
			<span id="mileage-last" class="sr-only">
				{previousEntry(lastReading)}
				{distanceLabel.toLowerCase()}{fullDay ? `, ${fullDay}` : ''}
			</span>
		{:else if noEarlierFill}
			<span id="mileage-last" class="sr-only">{noEarlier}</span>
		{/if}
	</div>
	{#if required || lastReading || noEarlierFill}
		<p class="min-h-4 truncate text-xs text-muted-foreground tabular-nums" aria-hidden="true">
			{#if quick && lastReading}
				{m.expf_previous({ reading: lastReading })}{shortDay ? ` · ${shortDay}` : ''}
			{:else if noEarlierFill && !lastReading}
				<span data-testid="no-earlier-fill">{noEarlier}</span>
			{/if}
		</p>
	{/if}
	{#if error}
		<FormFieldError id="mileage-error">{error}</FormFieldError>
	{/if}
</div>
