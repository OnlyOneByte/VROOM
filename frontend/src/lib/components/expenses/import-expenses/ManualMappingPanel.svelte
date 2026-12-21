<script lang="ts">
	import * as Select from '#lib/components/ui/select/index.ts';
	import { csvDelimiter, splitCsvLine } from '#lib/utils/import-mapping-helpers.ts';
	import type { NativeImportField, Vehicle } from '#lib/types/index.ts';
	import ImportFormatChoices from './ImportFormatChoices.svelte';
	import TargetVehiclePicker from './TargetVehiclePicker.svelte';
	import { categoryLabels } from '#lib/utils/expense-helpers.ts';
	import { m } from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import type { ImportExpensesForm } from './import-expenses-form.svelte';

	interface Props {
		form: ImportExpensesForm;
		vehicles: Vehicle[];
	}

	let { form, vehicles }: Props = $props();

	const SLOT = '\u0001';
	const MAPPABLE_FIELDS: { field: NativeImportField; label: string; required?: boolean }[] =
		$derived([
			{ field: 'date', label: m.expi_field_date(), required: true },
			{ field: 'amount', label: m.expi_field_amount(), required: true },
			{ field: 'category', label: m.expi_field_category() },
			{ field: 'vehicle', label: m.expi_field_vehicle() },
			{ field: 'mileage', label: m.expi_field_odometer() },
			{ field: 'volume', label: m.expi_field_volume() },
			{ field: 'fuelType', label: m.expi_field_fuel_type() },
			{ field: 'description', label: m.expi_field_description() },
			{ field: 'tags', label: m.expi_field_tags() }
		]);
	const SKIP = $derived(m.expi_skip());
	const introParts = $derived(m.expi_manual_intro({ date: SLOT, amount: SLOT }).split(SLOT));
	const miscParts = $derived(m.expi_misc_note({ misc: SLOT }).split(SLOT));

	const examples = $derived(
		splitCsvLine(
			form.csvText
				.split('\n')
				.slice(1)
				.find(line => line.trim())
				?.trim() ?? '',
			csvDelimiter(form.csvText)
		)
	);
	const missing = $derived(
		MAPPABLE_FIELDS.filter(f => f.required && !form.manualColumns[f.field]).map(f => f.label)
	);

	const columns = $derived(
		form.fileHeaders.map((header, i) => ({ header, i })).filter(({ header }) => header)
	);

	function fieldFor(header: string) {
		if (!header) return undefined;
		return MAPPABLE_FIELDS.find(f => form.manualColumns[f.field] === header);
	}
</script>

<div class="space-y-3">
	<p class="text-sm text-muted-foreground">
		{introParts[0]}<span class="text-foreground">{m.expi_field_date()}</span>{introParts[1]}<span
			class="text-foreground">{m.expi_field_amount()}</span
		>{introParts[2]}
	</p>

	<table class="w-full text-sm" data-testid="column-mapping">
		<thead>
			<tr class="border-b text-left text-xs text-muted-foreground">
				<th scope="col" class="py-2 pr-3 font-medium">{m.expi_col_file()}</th>
				<th scope="col" class="py-2 pr-3 font-medium">{m.expi_col_example()}</th>
				<th scope="col" class="py-2 font-medium">{m.expi_col_field()}</th>
			</tr>
		</thead>
		<tbody>
			{#each columns as { header, i } (i)}
				{@const mapped = fieldFor(header)}
				<tr class="border-b">
					<th scope="row" class="py-2 pr-3 text-left font-normal break-words">
						<label for="map-column-{i}">{header}</label>
					</th>
					<td class="py-2 pr-3 break-words text-muted-foreground tabular-nums">
						{examples[i] ?? ''}
					</td>
					<td class="w-[45%] py-2">
						<Select.Root
							type="single"
							value={mapped?.field ?? ''}
							onValueChange={v => form.setColumnField(header, v as NativeImportField | '')}
						>
							<Select.Trigger id="map-column-{i}" class="w-full" data-testid="map-column-{i}">
								{mapped ? `${mapped.label}${mapped.required ? ' *' : ''}` : SKIP}
							</Select.Trigger>
							<Select.Content>
								<Select.Item value="" label={SKIP}>{SKIP}</Select.Item>
								{#each MAPPABLE_FIELDS as f (f.field)}
									<Select.Item value={f.field} label={f.label}>
										{f.label}{f.required ? ' *' : ''}
									</Select.Item>
								{/each}
							</Select.Content>
						</Select.Root>
					</td>
				</tr>
			{/each}
		</tbody>
	</table>

	<p
		class="text-sm text-muted-foreground {missing.length > 0 ? '' : 'sr-only'}"
		role="status"
		data-testid="mapping-missing"
	>
		{missing.length > 0
			? m.expi_still_needed({
					fields: new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(missing)
				})
			: ''}
	</p>

	{#if !form.manualColumns.category}
		<p class="text-sm text-muted-foreground" data-testid="mapping-misc-note">
			{miscParts[0]}<span class="text-foreground">{categoryLabels.misc}</span>{miscParts[1]}
		</p>
	{/if}

	<ImportFormatChoices
		{form}
		idPrefix="manual"
		showDistance={!!form.manualColumns.mileage}
		showVolume={!!form.manualColumns.volume}
	/>

	{#if !form.manualColumns.vehicle}
		<div class="space-y-1.5">
			<TargetVehiclePicker
				{vehicles}
				selectedId={form.targetVehicleId}
				triggerId="manual-target-vehicle"
				emptyText={m.expi_no_vehicle_import()}
				onSelect={id => form.changeTargetVehicle(id)}
			/>
		</div>
	{/if}
</div>
