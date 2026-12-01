<script lang="ts">
	import { type DateValue, parseDate } from '@internationalized/date';
	import { Button } from '#lib/components/ui/button/index.js';
	import { RangeCalendar } from '#lib/components/ui/range-calendar/index.js';

	interface Props {
		startValue?: string | undefined;
		endValue?: string | undefined;
		onpicked: () => void;
	}

	let {
		startValue = $bindable(undefined),
		endValue = $bindable(undefined),
		onpicked
	}: Props = $props();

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

	function clearRange() {
		rangeValue = undefined;
		startValue = undefined;
		endValue = undefined;
	}
</script>

<RangeCalendar
	bind:value={rangeValue}
	numberOfMonths={2}
	captionLayout="dropdown"
	class="[&_td:has([data-outside-month])]:p-0 [&_td:has([data-outside-month])]:bg-transparent [&_[data-outside-month]]:invisible"
/>
{#if rangeValue}
	<div class="border-t p-2 flex justify-end">
		<Button variant="ghost" size="sm" onclick={clearRange}>Clear</Button>
	</div>
{/if}
