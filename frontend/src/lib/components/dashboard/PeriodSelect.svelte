<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount } from 'svelte';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { PERIOD_OPTIONS, isValidPeriod, type TimePeriod } from '#lib/constants/time-periods.ts';
	import { PERIOD_PHRASES } from './dashboard-data';

	interface Props {
		period: TimePeriod;
		disabled: boolean;
		initiallyOpen?: boolean;
		focus?: boolean;
		onPeriodChange: (_period: TimePeriod) => void;
	}

	let { period, disabled, initiallyOpen = false, focus = false, onPeriodChange }: Props = $props();

	let open = $state(false);
	let trigger = $state<HTMLElement | null>(null);

	onMount(() => {
		if (focus || initiallyOpen) trigger?.focus();
		if (initiallyOpen) open = true;
	});
</script>

<Select.Root
	type="single"
	value={period}
	bind:open
	onValueChange={value => {
		if (value && isValidPeriod(value)) onPeriodChange(value);
	}}
>
	<Select.Trigger
		bind:ref={trigger}
		class="h-10 gap-1.5 rounded-full px-3.5"
		aria-label={m.dash_period_label({ period: PERIOD_PHRASES[period].chip })}
		{disabled}
	>
		{PERIOD_PHRASES[period].chip}
	</Select.Trigger>
	<Select.Content>
		{#each PERIOD_OPTIONS as option (option.value)}
			<Select.Item value={option.value} label={PERIOD_PHRASES[option.value].chip}>
				{PERIOD_PHRASES[option.value].chip}
			</Select.Item>
		{/each}
	</Select.Content>
</Select.Root>
