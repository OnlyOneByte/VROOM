<script lang="ts">
	import { CalendarDate, type DateValue, parseDate } from '@internationalized/date';
	import { Button } from '#lib/components/ui/button/index.js';
	import { RangeCalendar } from '#lib/components/ui/range-calendar/index.js';
	import { MediaQuery } from 'svelte/reactivity';
	import { pickerYears } from '#lib/utils/date-entry.ts';

	interface Props {
		startValue?: string | undefined;
		endValue?: string | undefined;
		single?: boolean;
		onpicked: () => void;
	}

	let {
		startValue = $bindable(undefined),
		endValue = $bindable(undefined),
		single = false,
		onpicked
	}: Props = $props();

	const phone = new MediaQuery('width < 48rem');
	let rangeValue = $state<{ start: DateValue; end: DateValue } | undefined>(undefined);

	$effect(() => {
		if (startValue && endValue) {
			try {
				rangeValue = { start: parseDate(startValue), end: parseDate(endValue) };
			} catch {
				rangeValue = undefined;
			}
		} else {
			rangeValue = undefined;
		}
	});

	$effect(() => {
		if (rangeValue?.start && rangeValue?.end) {
			const newStart = rangeValue.start.toString();
			const newEnd = rangeValue.end.toString();
			if (newStart !== startValue || newEnd !== endValue) {
				startValue = newStart;
				endValue = newEnd;
				onpicked();
			}
		}
	});

	let shown = $state<DateValue>();
	let years = $derived(pickerYears([rangeValue?.start?.year, rangeValue?.end?.year, shown?.year]));
	let minValue = $derived(new CalendarDate(years[0]!, 1, 1));
	let maxValue = $derived(new CalendarDate(years.at(-1)!, 12, 31));
	let months = $derived(single || phone.current ? 1 : 2);
	let lastFirstMonth = $derived(maxValue.set({ day: 1 }).subtract({ months: months - 1 }));

	$effect(() => {
		if (shown && shown.compare(lastFirstMonth) > 0) shown = lastFirstMonth;
	});

	function clearRange() {
		rangeValue = undefined;
		startValue = undefined;
		endValue = undefined;
	}
</script>

<RangeCalendar
	bind:value={rangeValue}
	bind:placeholder={shown}
	numberOfMonths={months}
	captionLayout="dropdown"
	{years}
	{minValue}
	{maxValue}
	fixedWeeks
	class="max-sm:[--cell-size:min(--spacing(11),calc((100vw-3.5rem)/7))] [&_td:has([data-outside-month])]:p-0 [&_td:has([data-outside-month])]:bg-transparent [&_[data-outside-month]]:invisible"
/>
{#if rangeValue}
	<div class="border-t p-2 flex justify-end">
		<Button variant="ghost" size="sm" onclick={clearRange}>Clear</Button>
	</div>
{/if}
