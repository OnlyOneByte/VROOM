<script lang="ts" module>
	type RangeCalendarComponent = (typeof import('./date-range-calendar.svelte'))['default'];

	let calendarModule: Promise<RangeCalendarComponent> | undefined;
	let RangeCalendar = $state<RangeCalendarComponent>();

	function loadCalendar(): Promise<RangeCalendarComponent> {
		calendarModule ??= import('./date-range-calendar.svelte').then(
			module => (RangeCalendar = module.default),
			error => {
				calendarModule = undefined;
				throw error;
			}
		);
		return calendarModule;
	}

	function prefetchCalendar() {
		loadCalendar().catch(() => {});
	}
</script>

<script lang="ts">
	import { formatDateWith } from '#lib/utils/formatters.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import CalendarIcon from '@lucide/svelte/icons/calendar';
	import { cn } from '#lib/utils.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Popover from '#lib/components/ui/popover/index.js';

	interface Props {
		startValue?: string | undefined;
		endValue?: string | undefined;
		placeholder?: string;
		class?: string;
		disabled?: boolean;
		id?: string;
	}

	let {
		startValue = $bindable(undefined),
		endValue = $bindable(undefined),
		placeholder = 'Pick a date range',
		class: className,
		disabled = false,
		id
	}: Props = $props();

	function localDate(text: string | undefined): Date | undefined {
		const match = text?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
		if (!match) return undefined;
		const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
		const date = new Date(`${match[0]}T00:00:00`);
		return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
			? date
			: undefined;
	}

	let open = $state(false);
	let trigger = $state<HTMLElement | null>(null);
	let sheet = $derived(open ? (trigger?.closest('[role="dialog"]') ?? null) : null);
	let start = $derived(localDate(startValue));
	let end = $derived(localDate(endValue));

	$effect(() => {
		if (!open) return;
		loadCalendar().catch(error => {
			open = false;
			appStore.showError(`Couldn't open the calendar. ${userFacingErrorMessage(error)}`);
		});
	});

	let displayValue = $derived(
		start && end
			? `${formatDateWith(start, { dateStyle: 'medium' })} – ${formatDateWith(end, { dateStyle: 'medium' })}`
			: placeholder
	);
</script>

<Popover.Root bind:open>
	<Popover.Trigger {disabled} {id} onpointerenter={prefetchCalendar} onfocusin={prefetchCalendar}>
		{#snippet child({ props })}
			<Button
				variant="outline"
				class={cn(
					'h-11.5 w-full min-w-0 justify-start rounded-[var(--r-md)] border-[1.5px] bg-surface text-left font-normal',
					!(start && end) && 'text-muted-foreground',
					className
				)}
				{...props}
				bind:ref={trigger}
			>
				<CalendarIcon class="mr-2 size-4" />
				<span class="min-w-0 truncate">{displayValue}</span>
			</Button>
		{/snippet}
	</Popover.Trigger>
	{#if RangeCalendar}
		<Popover.Content
			class="max-h-[calc(var(--bits-floating-available-height)-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-auto max-w-[calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right))] overflow-y-auto overscroll-contain p-0 max-sm:w-[calc(100vw-2rem-env(safe-area-inset-left)-env(safe-area-inset-right))]"
			align="start"
			collisionPadding={16}
			collisionBoundary={sheet}
		>
			<RangeCalendar
				bind:startValue
				bind:endValue
				single={sheet !== null}
				onpicked={() => (open = false)}
			/>
		</Popover.Content>
	{/if}
</Popover.Root>
