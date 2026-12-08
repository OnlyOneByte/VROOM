<script lang="ts">
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { canOnVehicle } from '#lib/utils/vehicle-rules.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { onDestroy, onMount } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import CachedDataNotice from '#lib/components/sync/CachedDataNotice.svelte';
	import { snapshot } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { loadBackTo } from '#lib/utils/scroll-restore.ts';
	import { MapPin, Navigation, Pencil, Plus, Trash2 } from '@lucide/svelte';
	import { loadActiveTrip, TRIP_SAVED_EVENT } from '#lib/active-trip/events.ts';
	import { routes } from '#lib/routes.ts';
	import { tripApi } from '#lib/services/trip-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import type { Trip, TripSummary, Vehicle } from '#lib/types/index.ts';
	import { tripDistance } from '#lib/types/index.ts';
	import {
		capitalize,
		formatCurrency,
		formatDate,
		formatNumber,
		formatNumberUpTo,
		formatRate
	} from '#lib/utils/formatters.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Card from '#lib/components/ui/card/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import HeroFigure from '#lib/components/common/hero-figure.svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';

	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let trips = $state<Trip[]>([]);
	let listedAt = $state(0);
	let vehicles = $state<Vehicle[]>([]);
	let summary = $state<TripSummary | null>(null);
	let totalCount = $state(0);
	let loadedBefore = 0;
	snapshot({ capture: () => trips.length, restore: count => (loadedBefore = count) });

	let cachedSince = $derived(isLoading || loadError ? null : cachedReads.since);
	onDestroy(cachedReads.show());

	let distLabel = $derived(getDistanceUnitLabel(settingsStore.unitPreferences.distanceUnit, true));
	let loggable = $derived(vehicles.filter(v => canOnVehicle(v, 'vehicle.trip.write')));
	let vehicleNames = $derived(new Map(vehicles.map(v => [v.id, getVehicleDisplayName(v)])));
	let vehicleDistLabels = $derived(
		new Map(
			vehicles.map(v => [
				v.id,
				getDistanceUnitLabel(
					(v.unitPreferences ?? settingsStore.unitPreferences).distanceUnit,
					true
				)
			])
		)
	);
	const tripDistLabel = (vehicleId: string): string =>
		vehicleDistLabels.get(vehicleId) ?? distLabel;

	function route(trip: Trip): string {
		if (!trip.startLocation && !trip.endLocation) return 'Trip';
		return `${trip.startLocation ?? '—'} → ${trip.endLocation ?? '—'}`;
	}

	let formOpen = $state(false);
	let editingTrip = $state<Trip | null>(null);
	let canStartTrip = $derived(loggable.length > 0 && authStore.user?.demo !== true);
	let opening = $state(false);

	async function openStartTrip() {
		if (opening) return;
		opening = true;
		try {
			const { activeTrip } = await loadActiveTrip();
			activeTrip.openStart(loggable);
		} catch (error) {
			appStore.showError(`Couldn't start a trip. ${userFacingErrorMessage(error)}`);
		} finally {
			opening = false;
		}
	}

	const tripForm = lazyChunk(
		() => import('#lib/components/trips/TripForm.svelte'),
		"Couldn't open the trip form"
	);
	let formLoaded = $state(false);

	function openForm(trip: Trip | null) {
		tripForm.open(() => {
			editingTrip = trip;
			formLoaded = true;
			formOpen = true;
		});
	}

	const tripDetail = lazyChunk(
		() => import('#lib/components/trips/TripDetailSheet.svelte'),
		"Couldn't open the trip"
	);
	const wide = new MediaQuery('min-width: 40rem');
	let detailTrip = $state<Trip | null>(null);
	let detailOpen = $state(false);

	function openDetail(trip: Trip) {
		tripDetail.open(() => {
			detailTrip = trip;
			detailOpen = true;
		});
	}

	const seesExpenses = (vehicleId: string): boolean => {
		const vehicle = vehicles.find(v => v.id === vehicleId);
		return vehicle ? canOnVehicle(vehicle, 'vehicle.expense.read') : false;
	};

	const openCreate = () => openForm(null);
	const openEdit = (trip: Trip) => openForm(trip);

	let deleteTarget = $state<Trip | null>(null);
	let deleteOpen = $state(false);
	let keepOdometer = $state(true);

	function openDelete(trip: Trip) {
		deleteTarget = trip;
		keepOdometer = true;
		deleteOpen = true;
	}

	async function confirmDelete() {
		const target = deleteTarget;
		if (!target) return;
		try {
			await tripApi.delete(target.id, keepOdometer);
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to delete trip:', error);
			appStore.showError(`Couldn't delete the trip. ${userFacingErrorMessage(error)}`);
			throw error;
		}
		appStore.addNotification({ type: 'success', message: 'Trip deleted' });
		deleteTarget = null;
		await load();
	}

	let loadingMore = $state(false);
	let generation = 0;

	async function loadMore() {
		loadingMore = true;
		const started = generation;
		try {
			const next = await tripApi.list({ limit: 100, offset: trips.length });
			if (started !== generation) return;
			const shown = new Set(trips.map(t => t.id));
			trips = [...trips, ...next.data.filter(t => !shown.has(t.id))];
			totalCount = next.pagination.totalCount;
		} catch (error) {
			appStore.showError(`Couldn't load more trips. ${userFacingErrorMessage(error)}`);
		} finally {
			loadingMore = false;
		}
	}

	async function load() {
		generation++;
		isLoading = true;
		loadError = null;
		cachedReads.reset();
		const startedAt = Date.now();
		try {
			const [tripPage, vehicleList, tripSummary] = await Promise.all([
				tripApi.list({ limit: 100 }),
				vehicleApi.getVehicles({ includeShared: true }),
				tripApi.getSummary()
			]);
			trips = tripPage.data;
			listedAt = startedAt;
			totalCount = tripPage.pagination.totalCount;
			vehicles = vehicleList;
			summary = tripSummary;
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to load trips:', error);
			loadError = userFacingErrorMessage(error);
			logLoadFailure(error, "Couldn't load trips");
		} finally {
			isLoading = false;
		}
	}

	onMount(() => {
		const reload = () => void load();
		window.addEventListener(TRIP_SAVED_EVENT, reload);
		return () => window.removeEventListener(TRIP_SAVED_EVENT, reload);
	});

	onMount(async () => {
		await load();
		const list = {
			get loaded() {
				return trips.length;
			},
			get total() {
				return totalCount;
			}
		};
		await loadBackTo(loadedBefore, list, loadMore);
	});
</script>

<svelte:head>
	<title>Trips - VROOM Car Tracker</title>
	<meta name="description" content="Track and manage your vehicle trips" />
</svelte:head>

{#snippet summarySection(s: TripSummary)}
	<Card.Root variant="section" data-testid="trip-summary-card">
		<Card.Header>
			<Card.Title level={2} class="sr-only">Mileage summary</Card.Title>
		</Card.Header>
		<Card.Content class="space-y-5">
			{#if s.rate > 0}
				<HeroFigure label="Business mileage value" value={formatCurrency(s.businessMileageValue)}>
					{#snippet meta()}
						<span class="tabular-nums">
							{formatNumberUpTo(s.businessDistance, 1)}
							{distLabel} business at {formatRate(s.rate)}/{distLabel}
						</span>
					{/snippet}
				</HeroFigure>
			{:else}
				<HeroFigure
					label="Business distance"
					value="{formatNumberUpTo(s.businessDistance, 1)} {distLabel}"
				>
					{#snippet meta()}
						<a
							href="{resolve(routes.settingsDisplay)}#business-mileage-rate"
							class="inline-flex min-h-10 items-center rounded-sm font-medium text-accent-ink underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-0"
						>
							Set a mileage rate to see what it’s worth
						</a>
					{/snippet}
				</HeroFigure>
			{/if}
			<dl class="grid grid-cols-3 gap-4">
				<div>
					<dt class="text-xs text-muted-foreground">Trips</dt>
					<dd class="font-(family-name:--font-fig) text-2xl leading-tight font-bold tabular-nums">
						{formatNumber(s.tripCount, 0)}
					</dd>
				</div>
				<div>
					<dt class="text-xs text-muted-foreground">Total</dt>
					<dd class="font-(family-name:--font-fig) text-2xl leading-tight font-bold tabular-nums">
						{formatNumberUpTo(s.totalDistance, 1)}
						<span class="text-sm font-semibold text-muted-foreground">{distLabel}</span>
					</dd>
				</div>
				<div>
					<dt class="text-xs text-muted-foreground">Avg / trip</dt>
					<dd class="font-(family-name:--font-fig) text-2xl leading-tight font-bold tabular-nums">
						{formatNumber(s.averageTripDistance, 0)}
						<span class="text-sm font-semibold text-muted-foreground">{distLabel}</span>
					</dd>
				</div>
			</dl>
		</Card.Content>
	</Card.Root>
{/snippet}

{#snippet startTripButton()}
	<Button
		size="lg"
		variant="outline"
		aria-disabled={opening}
		onpointerenter={() => void loadActiveTrip().catch(() => {})}
		onclick={openStartTrip}
	>
		<Navigation class="mr-2 h-4 w-4" aria-hidden="true" />
		Start trip
	</Button>
{/snippet}

{#snippet tripRow(trip: Trip)}
	<li class="flex items-center gap-3 py-3 sm:gap-4" data-testid="trip-card-{trip.id}">
		<div class="min-w-0 flex-1 space-y-1">
			<button
				type="button"
				class="-my-1 flex min-h-10 w-full items-center rounded-sm text-left font-semibold underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
				onclick={() => openDetail(trip)}
			>
				<span class="line-clamp-2 break-words">{route(trip)}</span>
			</button>
			<p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
				<Badge variant={trip.purpose === 'business' ? 'info' : 'secondary'}>
					{capitalize(trip.purpose)}
				</Badge>
				<span class="whitespace-nowrap">{formatDate(trip.tripDate)}</span>
				<span class="max-w-40 truncate">{vehicleNames.get(trip.vehicleId) ?? 'Vehicle'}</span>
			</p>
			{#if trip.note}
				<p class="line-clamp-2 text-sm break-words text-muted-foreground">{trip.note}</p>
			{/if}
		</div>
		<div class="shrink-0 text-right">
			<p class="font-(family-name:--font-fig) text-2xl leading-none font-bold tabular-nums">
				{formatNumber(tripDistance(trip), 0)}
				<span class="text-sm font-semibold text-muted-foreground">
					{tripDistLabel(trip.vehicleId)}
				</span>
			</p>
			<p class="mt-1 text-xs text-muted-foreground tabular-nums">
				{formatNumber(trip.startOdometer, 0)} → {formatNumber(trip.endOdometer, 0)}
			</p>
		</div>
		<div class="flex shrink-0 items-center gap-2">
			{#if trip.canEdit === true}
				<Button variant="ghost" size="icon" aria-label="Edit trip" onclick={() => openEdit(trip)}>
					<Pencil class="h-4 w-4" />
				</Button>
			{/if}
			{#if authStore.user?.demo !== true && trip.canDelete === true}
				<Button
					variant="ghost"
					size="icon"
					class="text-destructive hover:text-destructive"
					aria-label="Delete trip"
					onclick={() => openDelete(trip)}
				>
					<Trash2 class="h-4 w-4" />
				</Button>
			{/if}
		</div>
	</li>
{/snippet}

<div class="mx-auto max-w-5xl space-y-6">
	<PageHeader
		variant="display"
		title="Trips"
		description="Track mileage and trips across your vehicles"
	>
		{#snippet actions()}
			{#if !isLoading && !loadError && trips.length > 0 && loggable.length > 0}
				{#if canStartTrip}
					{@render startTripButton()}
				{/if}
				<Button size="lg" onclick={openCreate}>
					<Plus class="mr-2 h-4 w-4" />
					Log trip
				</Button>
			{:else if isLoading}
				<Skeleton class="h-10 w-full sm:w-36" />
			{/if}
		{/snippet}
	</PageHeader>

	{#if cachedSince !== null}
		<CachedDataNotice savedAt={cachedSince} onRetry={load} />
	{/if}

	{#if isLoading}
		<div class="space-y-3" aria-hidden="true">
			<Skeleton class="h-32 w-full" />
			{#each Array(3) as _, i (i)}
				<Skeleton class="h-16 w-full" />
			{/each}
		</div>
	{:else if loadError}
		<LoadErrorCard title="Couldn't load trips" message={loadError} onRetry={load} />
	{:else if trips.length === 0 && vehicles.length === 0}
		<NoVehiclesEmptyState
			description="Every trip belongs to a vehicle. Add one, then log trips with their start and end odometer."
		/>
	{:else if trips.length === 0}
		<EmptyState>
			{#snippet icon()}
				<MapPin class="mb-4 h-12 w-12 text-muted-foreground" />
			{/snippet}
			{#snippet title()}
				No trips yet
			{/snippet}
			{#snippet description()}
				Log trips with their start and end odometer and a purpose (business, personal, commute) to
				build a mileage-reimbursement report and feed your vehicle's odometer history.
			{/snippet}
			{#snippet action()}
				{#if loggable.length > 0}
					<div class="flex flex-wrap justify-center gap-2">
						{#if canStartTrip}
							{@render startTripButton()}
						{/if}
						<Button size="lg" onclick={openCreate}>
							<Plus class="mr-2 h-4 w-4" />
							Log trip
						</Button>
					</div>
				{/if}
			{/snippet}
		</EmptyState>
	{:else}
		{#if summary}
			{@render summarySection(summary)}
		{/if}

		<Card.Root variant="section">
			<Card.Header>
				<Card.Title level={2} class="text-base">
					{formatNumber(totalCount, 0)} trip{totalCount === 1 ? '' : 's'}
				</Card.Title>
			</Card.Header>
			<Card.Content>
				<ul class="divide-y divide-border" role="list">
					{#each trips as trip (trip.id)}
						{@render tripRow(trip)}
					{/each}
				</ul>
				{#if trips.length < totalCount}
					<p
						class="pt-3 text-center text-sm text-muted-foreground"
						data-testid="trip-list-truncation"
					>
						Showing {formatNumber(trips.length, 0)} of {formatNumber(totalCount, 0)} trips
					</p>
					<div class="flex justify-center pt-2">
						<Button variant="outline" size="lg" disabled={loadingMore} onclick={loadMore}>
							{loadingMore ? 'Loading…' : 'Load more trips'}
						</Button>
					</div>
				{/if}
			</Card.Content>
		</Card.Root>
	{/if}

	{#if formLoaded}
		{#await tripForm.promise then { default: TripForm }}
			<TripForm
				bind:open={formOpen}
				vehicles={loggable}
				trip={editingTrip}
				{listedAt}
				onSaved={load}
			/>
		{:catch}{/await}
	{/if}

	{#if detailTrip}
		{#await tripDetail.promise then { default: TripDetailSheet }}
			<TripDetailSheet
				bind:open={detailOpen}
				trip={detailTrip}
				vehicleName={vehicleNames.get(detailTrip.vehicleId) ?? 'Vehicle'}
				distanceUnit={(
					vehicles.find(v => v.id === detailTrip?.vehicleId)?.unitPreferences ??
					settingsStore.unitPreferences
				).distanceUnit}
				seesExpenses={seesExpenses(detailTrip.vehicleId)}
				side={wide.current ? 'right' : 'bottom'}
			/>
		{:catch}{/await}
	{/if}

	<ConfirmDialog
		bind:open={deleteOpen}
		title="Delete this trip?"
		description="This removes the trip from your mileage log. This cannot be undone."
		confirmLabel="Delete trip"
		onConfirm={confirmDelete}
	>
		<label class="flex items-start gap-3 rounded-md border border-border-strong p-3 text-sm">
			<Checkbox bind:checked={keepOdometer} aria-label="Keep the linked odometer reading" />
			<span>
				<span class="font-medium">Keep the linked odometer reading</span>
				<span class="block text-muted-foreground">
					This trip added a reading to the vehicle's odometer history. Leave this checked to keep
					it, or uncheck to remove that reading too.
				</span>
			</span>
		</label>
	</ConfirmDialog>
</div>
