<script lang="ts">
	import { CalendarDate, type DateValue, parseDate } from '@internationalized/date';
	import { Calendar } from '#lib/components/ui/calendar/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Label } from '#lib/components/ui/label/index.js';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { currentLocale } from '#lib/utils/formatters.ts';
	import { dateEntryHint, parseDateEntry, pickerYears } from '#lib/utils/date-entry.ts';

	interface Props {
		value?: string | undefined;
		onpick: () => void;
	}

	let { value = $bindable(undefined), onpick }: Props = $props();

	function toDateValue(text: string | undefined): DateValue | undefined {
		if (!text) return undefined;
		try {
			return parseDate(text);
		} catch {
			return undefined;
		}
	}

	let calendarValue = $derived(toDateValue(value));
	let shown = $state<DateValue>();
	let years = $derived(pickerYears([calendarValue?.year, shown?.year]));
	let minValue = $derived(new CalendarDate(years[0]!, 1, 1));
	let maxValue = $derived(new CalendarDate(years.at(-1)!, 12, 31));

	$effect(() => {
		if (calendarValue) {
			const newValue = calendarValue.toString();
			if (newValue !== value) {
				value = newValue;
				onpick();
			}
		} else if (value) {
			value = undefined;
		}
	});

	const locale = currentLocale();
	const hint = dateEntryHint(locale);
	const uid = $props.id();
	const inputId = `date-entry-${uid}`;
	let typed = $state('');
	let entryError = $state<string | null>(null);

	function checkTyped() {
		if (!typed.trim()) {
			entryError = null;
			return undefined;
		}
		const result = parseDateEntry(typed, locale);
		entryError = 'error' in result ? result.error : null;
		return 'value' in result ? result.value : undefined;
	}

	function onEntryKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			typed = '';
			entryError = null;
			return;
		}
		if (event.key !== 'Enter') return;
		event.preventDefault();
		event.stopPropagation();
		setTyped();
	}

	function setTyped() {
		const next = checkTyped();
		if (!next) return;
		typed = '';
		value = next;
		onpick();
	}
</script>

<div class="w-0 min-w-full space-y-2 border-b p-3">
	<Label for={inputId}>Type a date</Label>
	<div class="flex gap-2">
		<Input
			id={inputId}
			bind:value={typed}
			placeholder={hint}
			enterkeyhint="done"
			autocomplete="off"
			aria-invalid={entryError ? true : undefined}
			aria-describedby={entryError ? `${inputId}-error` : undefined}
			onkeydown={onEntryKeydown}
			oninput={() => (entryError = null)}
			onblur={checkTyped}
		/>
		<Button variant="outline" class="h-11.5 shrink-0" disabled={!typed.trim()} onclick={setTyped}>
			Set
		</Button>
	</div>
	{#if entryError}
		<FormFieldError id={`${inputId}-error`}>{entryError}</FormFieldError>
	{/if}
</div>
<Calendar
	type="single"
	bind:value={calendarValue as never}
	bind:placeholder={shown}
	captionLayout="dropdown"
	{years}
	{minValue}
	{maxValue}
	fixedWeeks
/>
