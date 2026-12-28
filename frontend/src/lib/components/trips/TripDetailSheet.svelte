<script lang="ts">
	import { Pencil, Trash } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { tripApi } from '#lib/services/trip-api.ts';
	import { expenseApi } from '#lib/services/expense-api.ts';
	import { metresIn } from '#lib/active-trip/geo.ts';
	import type { Expense, Trip, TripCheckin, TripRoute } from '#lib/types/index.ts';
	import { tripDistance } from '#lib/types/index.ts';
	import type { DistanceUnit } from '#lib/types/settings.ts';
	import { getCategoryLabel } from '#lib/utils/chart-colors.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import {
		capitalize,
		formatCurrency,
		formatDate,
		formatDateWith,
		formatNumber,
		formatNumberUpTo,
		toDateInputValue
	} from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { routeSketch, type SketchPoint } from './route-sketch.ts';

	interface Props {
		open: boolean;
		trip: Trip;
		vehicleName: string;
		distanceUnit: DistanceUnit;
		seesExpenses: boolean;
		side: 'bottom' | 'right';
		onEdit?: (() => void) | undefined;
		onDelete?: (() => void) | undefined;
	}

	let {
		open = $bindable(),
		trip,
		vehicleName,
		distanceUnit,
		seesExpenses,
		side,
		onEdit,
		onDelete
	}: Props = $props();

	function act(action: () => void) {
		open = false;
		action();
	}

	const WIDTH = 320;
	const HEIGHT = 180;
	const EXPENSE_LIMIT = 50;
	const KIND_LABELS: Record<TripCheckin['kind'], string> = {
		manual: 'Check-in',
		auto: 'Automatic',
		resume: 'Resumed',
		end: 'End'
	};

	let route = $state<TripRoute | null>(null);
	let expenses = $state<Expense[]>([]);
	let moreExpenses = $state(false);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let request = 0;

	let unit = $derived(getDistanceUnitLabel(distanceUnit, true));
	let title = $derived(
		trip.startLocation || trip.endLocation
			? `${trip.startLocation ?? '—'} → ${trip.endLocation ?? '—'}`
			: 'Trip'
	);
	let path = $derived.by((): SketchPoint[] => {
		if (!route || route.hidden) return [];
		const ends = (lat?: number | null, lng?: number | null) =>
			lat != null && lng != null ? [{ latE6: lat, lngE6: lng }] : [];
		return [
			...ends(trip.startLatE6, trip.startLngE6),
			...route.points,
			...ends(trip.endLatE6, trip.endLngE6)
		];
	});
	let sketch = $derived(routeSketch(path, WIDTH, HEIGHT));

	const clock = (iso: string) =>
		formatDateWith(new Date(iso), { hour: 'numeric', minute: '2-digit' });

	let tripWindow = $derived({
		startDate: toDateInputValue(trip.startedAt ?? trip.tripDate),
		endDate: toDateInputValue(trip.endedAt ?? trip.tripDate)
	});
	let overnight = $derived(tripWindow.endDate !== tripWindow.startDate);

	async function load() {
		const mine = ++request;
		loading = true;
		loadError = null;
		route = null;
		expenses = [];
		try {
			const [shown, spent] = await Promise.all([
				tripApi.route(trip.id, trip.vehicleId),
				seesExpenses
					? expenseApi.getExpensesByVehicle(trip.vehicleId, {
							...tripWindow,
							limit: EXPENSE_LIMIT,
							sortBy: 'date',
							sortDir: 'asc'
						})
					: null
			]);
			if (mine !== request) return;
			route = shown;
			expenses = spent?.data ?? [];
			moreExpenses = (spent?.pagination.totalCount ?? 0) > expenses.length;
		} catch (error) {
			if (mine === request) loadError = userFacingErrorMessage(error);
		} finally {
			if (mine === request) loading = false;
		}
	}

	$effect(() => {
		if (open) void load();
	});
</script>

<Sheet.Root bind:open>
	<Sheet.Content
		{side}
		class={side === 'bottom' ? 'max-h-[90dvh] overflow-y-auto' : 'overflow-y-auto sm:max-w-md'}
		data-testid="trip-detail"
	>
		<Sheet.Header>
			<Sheet.Title class="wrap-break-word">{title}</Sheet.Title>
			<Sheet.Description>
				{formatDate(trip.tripDate)} · {vehicleName} · {capitalize(trip.purpose)}
			</Sheet.Description>
		</Sheet.Header>

		<div class="space-y-6 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
			<dl class="grid grid-cols-2 gap-4">
				<div>
					<dt class="text-xs text-muted-foreground">Odometer</dt>
					<dd class="font-(family-name:--font-fig) text-2xl leading-tight font-bold tabular-nums">
						{formatNumber(tripDistance(trip), 0)}
						<span class="text-sm font-semibold text-muted-foreground">{unit}</span>
					</dd>
					<dd class="text-xs text-muted-foreground tabular-nums">
						{formatNumber(trip.startOdometer, 0)} → {formatNumber(trip.endOdometer, 0)}
					</dd>
				</div>
				{#if trip.gpsDistanceM != null}
					<div>
						<dt class="text-xs text-muted-foreground">GPS</dt>
						<dd class="font-(family-name:--font-fig) text-2xl leading-tight font-bold tabular-nums">
							{formatNumberUpTo(metresIn(trip.gpsDistanceM, distanceUnit), 1)}
							<span class="text-sm font-semibold text-muted-foreground">{unit}</span>
						</dd>
						{#if trip.startedAt && trip.endedAt}
							<dd class="text-xs text-muted-foreground tabular-nums">
								{clock(trip.startedAt)} – {clock(trip.endedAt)}
							</dd>
						{/if}
					</div>
				{/if}
			</dl>

			{#if trip.note}
				<p class="text-sm wrap-break-word text-muted-foreground">{trip.note}</p>
			{/if}

			{#if loading && !route}
				<div class="space-y-3" aria-hidden="true">
					<Skeleton class="h-44 w-full" />
					<Skeleton class="h-12 w-full" />
				</div>
			{:else if loadError}
				<LoadErrorCard title="Couldn't load this trip" message={loadError} onRetry={load} />
			{:else if route}
				<section class="space-y-3" aria-labelledby="trip-route-heading">
					<h3 id="trip-route-heading" class="text-sm font-semibold">Route</h3>
					{#if route.hidden}
						<p class="text-sm text-muted-foreground" data-testid="trip-route-hidden">
							Locations on this car aren’t shared with you, so the route and check-ins are hidden.
						</p>
					{:else}
						{#if sketch}
							<svg
								viewBox="0 0 {WIDTH} {HEIGHT}"
								class="h-auto w-full rounded-md border border-border bg-muted/40"
								role="img"
								aria-labelledby="trip-route-sketch-title"
								data-testid="trip-route-sketch"
							>
								<title id="trip-route-sketch-title">
									Sketch of the route through {route.points.length} check-in{route.points.length ===
									1
										? ''
										: 's'}, listed below.{sketch.segments.some(s => s.dashed)
										? ' Dashed lines mark a gap in recording.'
										: ''}
								</title>
								{#each sketch.segments as segment, i (i)}
									<path
										d={segment.d}
										fill="none"
										stroke="currentColor"
										stroke-width="2.5"
										stroke-linecap="round"
										stroke-linejoin="round"
										stroke-dasharray={segment.dashed ? '4 5' : undefined}
										class="text-accent-ink"
									/>
								{/each}
								<circle
									cx={sketch.start.x}
									cy={sketch.start.y}
									r="5"
									class="fill-background stroke-foreground"
									stroke-width="2"
								/>
								<circle cx={sketch.end.x} cy={sketch.end.y} r="5" class="fill-foreground" />
							</svg>
						{/if}
						{#if route.points.length === 0}
							<p class="text-sm text-muted-foreground">No check-ins on this trip.</p>
						{:else}
							<ol class="divide-y divide-border" data-testid="trip-checkins">
								{#each route.points as point (point.id)}
									<li class="flex gap-3 py-2 text-sm">
										<span class="w-20 shrink-0 text-muted-foreground tabular-nums">
											{clock(point.recordedAt)}
										</span>
										<span class="min-w-0 flex-1">
											<span class="block font-medium wrap-break-word">
												{point.label || KIND_LABELS[point.kind]}
											</span>
											{#if point.note}
												<span class="block wrap-break-word text-muted-foreground">
													{point.note}
												</span>
											{/if}
										</span>
									</li>
								{/each}
							</ol>
						{/if}
					{/if}
				</section>

				{#if seesExpenses}
					<section class="space-y-3" aria-labelledby="trip-expenses-heading">
						<h3 id="trip-expenses-heading" class="text-sm font-semibold">
							{overnight ? 'Expenses on the days of this trip' : 'Expenses on the day of this trip'}
						</h3>
						{#if expenses.length === 0}
							<p class="text-sm text-muted-foreground">
								No expenses on this car {overnight ? 'on those days' : 'that day'}.
							</p>
						{:else}
							<ul class="divide-y divide-border" role="list" data-testid="trip-expenses">
								{#each expenses as expense (expense.id)}
									<li class="flex items-center justify-between gap-3 py-2 text-sm">
										<span class="min-w-0">
											<span class="block truncate font-medium">
												{expense.description || getCategoryLabel(expense.category)}
											</span>
											<span class="block text-muted-foreground">
												{getCategoryLabel(expense.category)} · {formatDate(expense.date)}
											</span>
										</span>
										<span class="shrink-0 font-semibold tabular-nums">
											{formatCurrency(expense.amount, expense.currency)}
										</span>
									</li>
								{/each}
							</ul>
							{#if moreExpenses}
								<p class="text-xs text-muted-foreground">
									Showing the first {EXPENSE_LIMIT}.
								</p>
							{/if}
						{/if}
					</section>
				{/if}
			{/if}
		</div>

		{#if onEdit || onDelete}
			<Sheet.Footer class="flex-row gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
				{#if onEdit}
					<Button variant="outline" size="lg" class="flex-1" onclick={() => act(onEdit)}>
						<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
						Edit trip
					</Button>
				{/if}
				{#if onDelete}
					<Button
						variant="ghost"
						size="lg"
						class="flex-1 text-destructive hover:text-destructive"
						onclick={() => act(onDelete)}
					>
						<Trash class="mr-2 h-4 w-4" aria-hidden="true" />
						Delete trip
					</Button>
				{/if}
			</Sheet.Footer>
		{/if}
	</Sheet.Content>
</Sheet.Root>
