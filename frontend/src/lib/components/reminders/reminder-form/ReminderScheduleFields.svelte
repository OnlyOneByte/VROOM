<script lang="ts">
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import { capitalize, toDateInputValue } from '#lib/utils/formatters.ts';
	import type { ReminderFormState } from './reminder-form-state.svelte';
	import { FREQUENCIES, INTERVAL_UNITS } from './reminder-form-model';

	interface Props {
		form: ReminderFormState;
	}

	let { form }: Props = $props();

	let pluralSuffix = $derived(
		form.values.intervalValue && parseInt(form.values.intervalValue, 10) > 1 ? 's' : ''
	);

	const EVERY: Record<string, string> = {
		weekly: 'every week',
		monthly: 'every month',
		yearly: 'every year'
	};
	let every = $derived.by(() => {
		if (EVERY[form.values.frequency]) return EVERY[form.values.frequency];
		const count = parseInt(form.values.intervalValue, 10);
		if (!(count > 0)) return null;
		return count === 1
			? `every ${form.values.intervalUnit}`
			: `every ${count} ${form.values.intervalUnit}s`;
	});
	// A new reminder's start date is its first due date (the backend sets nextDueDate to it), so a
	// date of today or earlier is due as soon as it's saved. A recurring expense isn't added on save:
	// due reminders run on the next app open or "Run due reminders", one expense per missed period.
	let startHint = $derived.by(() => {
		if (!form.isNew || !form.values.startDate) return null;
		const isExpense = form.values.kind === 'expense';
		const then = every ? `, then ${every}` : '';
		const today = toDateInputValue(new Date());
		const start = form.values.startDate;
		if (start > today) {
			return `${isExpense ? 'The first expense is due' : 'It’s first due'} on this date${then}.`;
		}
		if (start === today) {
			return isExpense
				? `The first expense is due today${then}. Pick a later date if it isn’t due yet.`
				: `It’s first due today${then}, so it’s due as soon as you save. Pick a later date if it isn’t due yet.`;
		}
		return isExpense
			? 'This date has passed, so expenses are added for the periods since then. Pick today or a later date if you only want new ones.'
			: 'This date has passed, so it’s due as soon as you save. Pick a later date if it isn’t due yet.';
	});
</script>

<div class="space-y-2">
	<Label for="reminder-frequency">Frequency *</Label>
	<Select.Root type="single" bind:value={form.values.frequency}>
		<Select.Trigger id="reminder-frequency" class="w-full">
			{capitalize(form.values.frequency)}
		</Select.Trigger>
		<Select.Content>
			{#each FREQUENCIES as f (f)}
				<Select.Item value={f} label={capitalize(f)}>
					{capitalize(f)}
				</Select.Item>
			{/each}
		</Select.Content>
	</Select.Root>
</div>

{#if form.values.frequency === 'custom'}
	<div class="grid grid-cols-2 gap-3">
		<div class="space-y-2">
			<Label for="reminder-interval-value">Every</Label>
			<Input
				id="reminder-interval-value"
				type="number"
				min="1"
				bind:value={form.values.intervalValue}
				placeholder="3"
				aria-invalid={!!form.errors['intervalValue']}
				aria-describedby={form.errors['intervalValue'] ? 'reminder-intervalValue-error' : undefined}
			/>
			{#if form.errors['intervalValue']}<FormFieldError id="reminder-intervalValue-error">
					{form.errors['intervalValue']}
				</FormFieldError>{/if}
		</div>
		<div class="space-y-2">
			<Label for="reminder-interval-unit">Unit</Label>
			<Select.Root type="single" bind:value={form.values.intervalUnit}>
				<Select.Trigger id="reminder-interval-unit" class="w-full">
					{form.values.intervalUnit}{pluralSuffix}
				</Select.Trigger>
				<Select.Content>
					{#each INTERVAL_UNITS as u (u)}
						<Select.Item value={u} label={u}>{u}</Select.Item>
					{/each}
				</Select.Content>
			</Select.Root>
		</div>
	</div>
{/if}

<div class="space-y-2">
	<Label for="reminder-start">Start date *</Label>
	<DatePicker
		id="reminder-start"
		bind:value={form.values.startDate}
		placeholder="Select start date"
		aria-describedby={startHint ? 'reminder-start-hint' : undefined}
	/>
	{#if startHint}
		<p id="reminder-start-hint" class="text-xs text-muted-foreground">{startHint}</p>
	{/if}
</div>

<div class="space-y-2">
	<Label for="reminder-end">End date (optional)</Label>
	<DatePicker
		id="reminder-end"
		bind:value={form.values.endDate}
		placeholder="No end date"
		aria-invalid={!!form.errors['endDate']}
		aria-describedby={form.errors['endDate'] ? 'reminder-end-error' : undefined}
	/>
	{#if form.errors['endDate']}<FormFieldError id="reminder-end-error">
			{form.errors['endDate']}
		</FormFieldError>{/if}
</div>
