<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { snapshot } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { ChevronRight, Plus } from '@lucide/svelte';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import SharedWithMeCard from '#lib/components/dashboard/SharedWithMeCard.svelte';
	import NoPerDistanceNote from '#lib/components/dashboard/NoPerDistanceNote.svelte';
	import { periodSpendIn, PERIOD_PHRASES } from '#lib/components/dashboard/period-data.ts';
	import { loadPeriodSpend, type PeriodData } from '#lib/components/dashboard/period-spend.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { warmVehiclePages } from '#lib/utils/warm-vehicle-pages.ts';
	import { shareApi } from '#lib/services/share-api.ts';
	import { pendingInvitations } from '#lib/utils/share-helpers.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { buildVehicleColorMap } from '#lib/utils/chart-colors.ts';
	import { formatCurrency, formatDate, formatNumber } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
	import { getVehicleDisplayName, getVehicleMetaName } from '#lib/utils/vehicle-helpers.ts';
	import { latest } from '#lib/utils/latest-request.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import type { ReceivedShare, Vehicle } from '#lib/types/index.ts';

	const OFFERS_FAILED = "Couldn't load ownership offers";
	const transferNotices = lazyChunk(
		() => import('#lib/components/vehicles/TransferNotices.svelte'),
		OFFERS_FAILED
	);
	type TransferNoticesModule = Awaited<typeof transferNotices.promise>;
	let recoveredOffers = $state<Promise<TransferNoticesModule>>();
	const offersPanel = $derived(recoveredOffers ?? untrack(() => transferNotices.promise));

	async function retryOffers() {
		const retried = transferNotices.retry();
		const attempt = transferNotices.promise;
		await retried;
		await attempt.then(
			() => (recoveredOffers = attempt),
			() => undefined
		);
	}

	let vehicles = $state<Vehicle[]>([]);
	let archivedOpen = $state(false);
	snapshot({
		id: 'garage-archived',
		capture: () => archivedOpen,
		restore: wasOpen => (archivedOpen = wasOpen)
	});
	let periodData = $state<PeriodData>({ summaries: [], shared: [], perDistance: null });
	let odometers = $state(new Map<string, number>());
	let invitations = $state<ReceivedShare[]>([]);
	let invitationsError = $state<string | null>(null);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);

	let owned = $derived(vehicles.filter(v => !v.sharedAccess && !v.archivedAt));
	let shared = $derived(vehicles.filter(v => v.sharedAccess && !v.archivedAt));
	let archived = $derived(vehicles.filter(v => v.archivedAt));
	let hasOwnArchived = $derived(archived.some(v => !v.sharedAccess));
	let spend = $derived(periodSpendIn(periodData, settingsStore.settings?.currencyUnit ?? 'USD'));
	let perDistance = $derived(
		new Map(
			(periodData.perDistance?.series ?? []).map(series => [series.key, series.values[0] ?? null])
		)
	);
	let colors = $derived(buildVehicleColorMap(vehicles.map(v => v.id)));
	let distanceLabel = $derived(
		getDistanceUnitLabel(settingsStore.unitPreferences.distanceUnit, true)
	);
	let perUnitWord = $derived(
		settingsStore.unitPreferences.distanceUnit === 'kilometers' ? 'km' : 'mile'
	);
	let countLine = $derived(
		isLoading || loadError ? '' : `${owned.length} vehicle${owned.length === 1 ? '' : 's'} · `
	);

	async function fetchInvitations() {
		try {
			invitations = await shareApi.listReceived();
			invitationsError = null;
		} catch (error) {
			invitationsError = userFacingErrorMessage(error);
		}
	}

	const nextOdometerRequest = latest();

	async function loadOdometers(list: Vehicle[]) {
		const isCurrent = nextOdometerRequest();
		const readings = await Promise.all(
			list.map(v =>
				vehicleApi
					.getVehicleStats(v.id, '30d')
					.then(
						stats =>
							[
								v.id,
								resolveCurrentOdometer(
									stats.currentOdometer,
									stats.currentMileage,
									v.initialMileage
								)
							] as const
					)
					.catch(() => [v.id, v.initialMileage ?? null] as const)
			)
		);
		if (!isCurrent()) return;
		odometers = new Map(
			readings.filter((r): r is readonly [string, number] => typeof r[1] === 'number')
		);
	}

	async function load() {
		isLoading = true;
		loadError = null;
		try {
			const list = await vehicleApi.getVehicles({ includeShared: true, includeArchived: true });
			const live = list.filter(v => !v.archivedAt);
			const [data] = await Promise.all([
				loadPeriodSpend(
					'30d',
					live.filter(v => v.sharedAccess)
				),
				fetchInvitations()
			]);
			vehicles = list;
			warmVehiclePages(list);
			periodData = data;
			void loadOdometers(live);
		} catch (error) {
			loadError = userFacingErrorMessage(error);
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	function odometerUnit(v: Vehicle): string {
		return getDistanceUnitLabel(
			v.unitPreferences?.distanceUnit ?? settingsStore.unitPreferences.distanceUnit,
			true
		);
	}

	function meta(v: Vehicle): string {
		const odometer = odometers.get(v.id);
		return [
			getVehicleMetaName(v),
			v.vehicleType === 'electric' ? 'electric' : null,
			v.licensePlate || null,
			odometer !== undefined ? `${formatNumber(odometer, 0)} ${odometerUnit(v)}` : null,
			v.sharedAccess ? `Shared by ${v.sharedAccess.sharedBy}` : null
		]
			.filter(Boolean)
			.join(' · ');
	}

	function archivedMeta(v: Vehicle): string {
		const when = v.soldAt
			? `Sold ${formatDate(v.soldAt)}`
			: `Archived ${formatDate(v.archivedAt ?? '')}`;
		return [
			getVehicleMetaName(v),
			when,
			v.sharedAccess ? `Shared by ${v.sharedAccess.sharedBy}` : null
		]
			.filter(Boolean)
			.join(' · ');
	}

	function running(v: Vehicle): number | null {
		const value = perDistance.get(v.id);
		return typeof value === 'number' ? value : null;
	}
</script>

<svelte:head>
	<title>Garage - VROOM Car Tracker</title>
	<meta name="description" content="Your vehicles and what each costs to run" />
</svelte:head>

{#snippet vehicleRow(v: Vehicle)}
	<li class="relative flex items-center gap-4 py-4 sm:gap-6" data-testid="garage-row">
		<span
			class="h-13 w-1.5 shrink-0 self-center rounded-full"
			style:background={colors[v.id]}
			aria-hidden="true"
		></span>
		<div class="min-w-0 flex-1">
			<a
				href={resolve(paramRoutes.vehicle, { id: v.id })}
				class="block rounded-sm text-lg font-semibold wrap-break-word outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-[3px] focus-visible:ring-ring"
			>
				{getVehicleDisplayName(v)}
			</a>
			<p class="mt-1 text-sm text-muted-foreground">{meta(v)}</p>
		</div>
		<div class="shrink-0 text-right">
			<p class="font-(family-name:--font-fig) text-[30px] leading-none font-bold tabular-nums">
				{formatCurrency(spend.byVehicle.get(v.id) ?? 0, v.ownerCurrency, 0)}
			</p>
			<p class="mt-1 text-xs font-semibold text-muted-foreground tabular-nums">
				30 days ·
				{#if running(v) === null}
					<span aria-hidden="true">—</span>
					<span class="sr-only">no running cost per {distanceLabel}</span>
				{:else}
					{formatCurrency(running(v) ?? 0, v.ownerCurrency, 2)}/{distanceLabel}
				{/if}
			</p>
		</div>
	</li>
{/snippet}

<div class="mx-auto max-w-5xl space-y-6">
	<PageHeader
		variant="display"
		title="Garage"
		description="{countLine}Running costs over the last 30 days. Open a car for its all-in cost per {perUnitWord}."
	>
		{#snippet actions()}
			{#if !isLoading && !loadError && owned.length > 0}
				<Button size="lg" href={resolve(routes.vehicleNew)}>
					<Plus class="mr-2 h-4 w-4" />
					Add vehicle
				</Button>
			{:else if isLoading}
				<Skeleton class="hidden h-10 sm:block sm:w-36" />
			{/if}
		{/snippet}
	</PageHeader>

	{#if isLoading}
		<div class="space-y-4" aria-hidden="true">
			{#each [0, 1, 2] as i (i)}
				<Skeleton class="h-16 w-full" />
			{/each}
		</div>
	{:else if loadError}
		<LoadErrorCard title="Couldn't load your garage" message={loadError} onRetry={load} />
	{:else}
		{#await offersPanel then { default: TransferNotices }}
			<TransferNotices onAccepted={load} />
		{:catch}
			<LoadErrorCard
				compact
				title={OFFERS_FAILED}
				message={transferNotices.message}
				onRetry={retryOffers}
			/>
		{/await}
		{#if owned.length === 0}
			<NoVehiclesEmptyState
				description={hasOwnArchived
					? 'Every vehicle you own is archived. Add the one you drive now to see what it costs to run.'
					: 'Add your first vehicle to see what it costs to run, a mile at a time.'}
			/>
		{:else}
			<ul class="divide-y divide-border border-b border-border" aria-label="Your vehicles">
				{#each owned as v (v.id)}
					{@render vehicleRow(v)}
				{/each}
			</ul>
			{#if periodData.perDistance && owned.some(v => running(v) === null)}
				<NoPerDistanceNote {distanceLabel} periodChip={PERIOD_PHRASES['30d'].chip} />
			{/if}
		{/if}

		<section aria-labelledby="garage-shared" class="space-y-3">
			<h2 id="garage-shared" class="font-semibold">Shared with you</h2>
			<SharedWithMeCard
				title={null}
				{invitations}
				loadError={invitationsError}
				onRetry={fetchInvitations}
				onAccepted={load}
				onDeclined={share => (invitations = invitations.filter(s => s.id !== share.id))}
			/>
			{#if shared.length > 0}
				<ul class="divide-y divide-border" aria-label="Vehicles shared with you">
					{#each shared as v (v.id)}
						{@render vehicleRow(v)}
					{/each}
				</ul>
			{:else if pendingInvitations(invitations).length === 0 && !invitationsError}
				<p class="text-sm text-muted-foreground">No one has shared a vehicle with you yet.</p>
			{/if}
		</section>

		{#if archived.length > 0}
			<details class="group" data-testid="garage-archived" bind:open={archivedOpen}>
				<summary
					class="flex h-10 cursor-pointer list-none items-center gap-2 rounded-md font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
				>
					<ChevronRight
						class="h-4 w-4 motion-safe:transition-transform motion-safe:duration-200 group-open:rotate-90"
						aria-hidden="true"
					/>
					<h2>Archived ({archived.length})</h2>
				</summary>
				<ul class="divide-y divide-border" aria-label="Archived vehicles">
					{#each archived as v (v.id)}
						<li class="relative py-3" data-testid="garage-archived-row">
							<a
								href={resolve(paramRoutes.vehicle, { id: v.id })}
								class="block rounded-sm text-sm font-medium wrap-break-word outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-[3px] focus-visible:ring-ring"
							>
								{getVehicleDisplayName(v)}
							</a>
							<p class="mt-1 text-xs text-muted-foreground">{archivedMeta(v)}</p>
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	{/if}
</div>
