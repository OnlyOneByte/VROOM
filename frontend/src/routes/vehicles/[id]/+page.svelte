<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { canOnVehicle, seesFinancials } from '#lib/utils/vehicle-rules.ts';
	import { goto } from '$app/navigation';
	import { replaceQuery, returnToValue } from '#lib/utils/url-state.ts';
	import { page } from '$app/state';
	import { parseExpenseUrlFilters } from '../../expenses/expense-url-filters.ts';
	import { resolve } from '$app/paths';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { FileText, CircleAlert, LoaderCircle, WifiOff, ArrowLeft } from '@lucide/svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '#lib/components/ui/tabs/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import VehicleInfoCard from '#lib/components/vehicles/VehicleInfoCard.svelte';
	import { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import { recentlySynced } from '#lib/utils/sync/recently-synced.svelte.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { VEHICLE_MESSAGES } from '#lib/constants/messages.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import type { Photo } from '#lib/types/index.ts';
	import { focusInView } from '#lib/utils/focus.ts';
	import { loadWhenIdle } from '#lib/utils/idle.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { cachedReads, onlineStatus } from '#lib/stores/offline.svelte.ts';
	import type { PageData } from './$types';
	import VehicleOverviewTab from './VehicleOverviewTab.svelte';
	import { useVehiclePhotos } from './vehicle-photos.svelte.ts';
	import { useVehiclePageData } from './vehicle-page-data.svelte.ts';
	import VehicleExpensesTab, {
		expensesTabQuery,
		loadExpensesTab,
		loadSpendCharts,
		openedListFilters
	} from './VehicleExpensesTab.svelte';
	import VehicleTopBar, { loadActionsMenu } from './VehicleTopBar.svelte';
	import VehicleArchivedNotice, { ARCHIVED_NOTICE_ID } from './VehicleArchivedNotice.svelte';
	import VehicleMoreTabs, {
		loadFinanceTab,
		loadInsuranceTab,
		loadOdometerTab
	} from './VehicleMoreTabs.svelte';
	import VehiclePageSkeleton from './VehiclePageSkeleton.svelte';

	let { data }: { data: PageData } = $props();
	let vehicleId = $derived(data.vehicleId);

	const photos = useVehiclePhotos(() => vehicleId);
	const car = useVehiclePageData(
		() => vehicleId,
		() => void photos.load()
	);
	const TABS = ['overview', 'expenses', 'loan', 'odometer', 'insurance', 'trips', 'people'];
	const tabFrom = (tab: string | null | undefined) =>
		tab && TABS.includes(tab) ? tab : 'overview';
	let activeTab = $state(untrack(() => tabFrom(data.tab)));
	let tabInUrl = untrack(() => data.tab);
	$effect.pre(() => {
		const tab = data.tab;
		if (tab === tabInUrl) return;
		tabInUrl = tab;
		untrack(() => (activeTab = tabFrom(tab)));
	});
	let tabWritten = untrack(() => activeTab);
	$effect(() => {
		const tab = activeTab;
		if (tab === tabWritten) return;
		tabWritten = tab;
		void replaceQuery({ tab: tab === 'overview' ? null : tab });
	});
	let carHref = $derived(resolve(paramRoutes.vehicle, { id: vehicleId }));
	const openedList = parseExpenseUrlFilters(untrack(() => page.url.searchParams));
	let expensesListQuery = $state(expensesTabQuery(openedListFilters(openedList)));
	let returnHere = $derived(
		activeTab === 'overview'
			? carHref
			: activeTab === 'expenses'
				? `${carHref}${expensesListQuery}`
				: `${carHref}?tab=${activeTab}`
	);
	let visitedTabs = $state<Record<string, boolean>>({ overview: true });

	let showUploadDialog = $state(false);

	let shareOpen = $state(false);
	let hasOpenedShare = $state(false);

	const shareDialog = lazyChunk(
		() => import('#lib/components/vehicles/ShareVehicleDialog.svelte'),
		"Couldn't open sharing"
	);
	const archiveDialog = lazyChunk(
		() => import('#lib/components/vehicles/ArchiveVehicleDialog.svelte'),
		"Couldn't open archiving"
	);
	const uploadDialog = lazyChunk(
		() => import('#lib/components/common/MediaCaptureDialog.svelte'),
		"Couldn't open photo upload"
	);

	function openShare() {
		shareDialog.open(() => {
			hasOpenedShare = true;
			shareOpen = true;
		});
	}

	let archiveOpen = $state(false);
	let hasOpenedArchive = $state(false);

	function openArchive() {
		archiveDialog.open(() => {
			hasOpenedArchive = true;
			archiveOpen = true;
		});
	}

	function openUpload() {
		uploadDialog.open(() => {
			hasOpenedUpload = true;
			showUploadDialog = true;
		});
	}

	async function afterArchived() {
		await car.loadVehicle();
		await tick();
		focusInView(document.getElementById(ARCHIVED_NOTICE_ID));
	}

	const moreMenuHidden = new MediaQuery('min-width: 64rem');
	let hasOpenedUpload = $state(false);

	const fuelChartLoading = import('#lib/components/charts/FuelEfficiencyTrendChart.svelte');
	let vehicle = $derived(car.vehicle);
	let managesSharing = $derived(canOnVehicle(vehicle, 'vehicle.share.manage'));
	let offersShare = $derived(managesSharing && activeTab !== 'people');
	let canWrite = $derived(canOnVehicle(vehicle, 'vehicle.expense.write'));
	let canLogMileage = $derived(canOnVehicle(vehicle, 'vehicle.odometer.write'));
	let canEditVehicle = $derived(canOnVehicle(vehicle, 'vehicle.write'));
	let canAddReminder = $derived(canOnVehicle(vehicle, 'vehicle.reminder.write'));
	let isArchived = $derived(Boolean(vehicle?.archivedAt));
	let canArchive = $derived(canOnVehicle(vehicle, 'vehicle.archive'));
	let offersArchive = $derived(canArchive && !isArchived);
	let showAddExpenseAction = $derived(canWrite && activeTab !== 'odometer');
	let addExpenseHref = $derived(
		`${resolve(routes.expenseNew)}?vehicleId=${vehicleId}${activeTab === 'loan' ? `&category=financial${vehicle?.financing?.isActive ? `&financingId=${vehicle.financing.id}` : ''}` : ''}&returnTo=${returnToValue(returnHere)}`
	);

	let expensesTab = $state<ReturnType<typeof VehicleExpensesTab>>();
	const pending = usePendingRows({
		match: expense => expense.vehicleId === vehicleId,
		refresh: () =>
			Promise.all([expensesTab?.refresh(), car.loadSummary(), car.loadOverviewLists()]),
		listedIds: () => listedExpenseIds,
		summaryRequestedAt: () => car.summaryRequestedAt
	});
	let listedExpenseIds = $derived.by(() => {
		const inRecent = new Set(car.recentList.map(expense => expense.id));
		const inTab = expensesTab?.listedExpenseIds();
		if (!inTab) return inRecent;
		return new Set([...inTab].filter(id => inRecent.has(id)));
	});
	let syncedRows = $derived(
		recentlySynced().filter(
			row => row.vehicleId === vehicleId && !pending.rows.some(p => p.id === row.id)
		)
	);

	let savedOnly = $derived(car.savedOnly);
	onDestroy(cachedReads.show());

	onMount(() => {
		void car.loadPage();
	});

	$effect(() => {
		if (car.showingCachedVehicle && onlineStatus.current) untrack(car.loadPage);
	});

	$effect(() => {
		visitedTabs[activeTab] = true;
	});

	$effect(() => {
		appStore.setAddExpenseQuery(
			showAddExpenseAction ? addExpenseHref.slice(addExpenseHref.indexOf('?')) : ''
		);
		return () => appStore.setAddExpenseQuery('');
	});

	let belowFold = $state(false);
	$effect(() => {
		if (car.isLoading || belowFold) return;
		const frame = requestAnimationFrame(() => setTimeout(() => (belowFold = true)));
		return () => cancelAnimationFrame(frame);
	});

	let hasPrefetchedTabs = false;
	$effect(() => {
		if (car.isLoading || !vehicle || hasPrefetchedTabs) return;
		hasPrefetchedTabs = true;
		loadWhenIdle([
			loadExpensesTab,
			loadSpendCharts,
			loadOdometerTab,
			loadFinanceTab,
			loadInsuranceTab,
			...(car.isOwner ? [() => uploadDialog.promise] : []),
			...(managesSharing ? [() => shareDialog.promise] : []),
			...((canEditVehicle || managesSharing) && !moreMenuHidden.current ? [loadActionsMenu] : [])
		]);
	});

	async function seeAllExpenses() {
		activeTab = 'expenses';
		await tick();
		document.getElementById('vehicle-tab-expenses')?.focus();
	}

	async function manageAccess() {
		activeTab = 'people';
		await tick();
		document.getElementById('vehicle-tab-people')?.focus();
	}
</script>

{#snippet tabLoading()}
	<div class="flex justify-center p-8">
		<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
	</div>
{/snippet}

{#snippet tabLoadError()}
	<div class="rounded-lg border bg-card p-6">
		<div class="mb-4 flex items-center gap-3 text-destructive">
			<CircleAlert class="h-5 w-5" />
			<p class="font-medium">Couldn't load this tab</p>
		</div>
		<p class="text-sm text-muted-foreground">Check your connection and reload the page.</p>
	</div>
{/snippet}

<svelte:window
	onvehiclessynced={() => {
		if (!car.vehicleLoadError) car.fetchVehicle().catch(() => undefined);
	}}
	onreminderssynced={() => {
		if (car.overviewCards) void car.loadOverviewLists();
	}}
/>

<svelte:head>
	<title>{car.vehicleDisplayName || 'Vehicle'} - VROOM Car Tracker</title>
	<meta name="description" content="Vehicle details and expense tracking" />
</svelte:head>

{#if car.isLoading}
	<VehiclePageSkeleton />
{:else if car.vehicleLoadError}
	<div class="space-y-6">
		<PageHeader variant="display" title="Vehicle">
			{#snippet back()}
				<Button
					variant="outline"
					size="icon-lg"
					class="shrink-0"
					aria-label="Back to garage"
					href={resolve(routes.vehicles)}
				>
					<ArrowLeft class="h-4 w-4" />
				</Button>
			{/snippet}
		</PageHeader>
		<LoadErrorCard
			title="Couldn't load this vehicle"
			message={car.vehicleLoadError}
			onRetry={car.loadPage}
		/>
	</div>
{:else if vehicle}
	<div class="space-y-6">
		<VehicleTopBar
			{vehicle}
			{vehicleId}
			displayName={car.vehicleDisplayName}
			coverPhotoUrl={photos.coverPhotoUrl}
			odometer={car.vehicleStatsData ? car.currentOdometer : null}
			odometerLoading={car.isLoadingVehicleStats && car.vehicleStatsData === null}
			distanceUnit={car.distanceUnit}
			{canEditVehicle}
			{offersShare}
			{canAddReminder}
			{offersArchive}
			{savedOnly}
			{showAddExpenseAction}
			{addExpenseHref}
			onShare={openShare}
			onArchive={openArchive}
		/>
		{#if managesSharing && !savedOnly && hasOpenedShare}
			{#await shareDialog.promise then { default: ShareVehicleDialog }}
				<ShareVehicleDialog
					bind:open={shareOpen}
					{vehicleId}
					vehicleName={car.vehicleDisplayName}
					canShareFinancials={car.isOwner || seesFinancials(vehicle)}
					canAddCoOwner={car.isOwner}
					onManage={activeTab === 'people' ? undefined : manageAccess}
				/>
			{:catch}{/await}
		{/if}

		{#if hasOpenedArchive && canArchive}
			{#await archiveDialog.promise then { default: ArchiveVehicleDialog }}
				<ArchiveVehicleDialog
					bind:open={archiveOpen}
					{vehicleId}
					vehicleName={car.vehicleDisplayName}
					currency={vehicle.ownerCurrency}
					onArchived={() => void afterArchived()}
				/>
			{:catch}{/await}
		{/if}

		{#if vehicle.archivedAt}
			<VehicleArchivedNotice
				{vehicle}
				archivedAt={vehicle.archivedAt}
				vehicleDisplayName={car.vehicleDisplayName}
				{canArchive}
				reload={car.loadVehicle}
			/>
		{/if}

		{#if car.cachedSince !== null}
			{#await import('#lib/components/sync/CachedDataNotice.svelte') then { default: CachedDataNotice }}
				<CachedDataNotice savedAt={car.cachedSince} onRetry={car.loadPage} />
			{:catch}{/await}
		{/if}

		{#if car.showingCachedVehicle}
			<Alert variant="warning" role="status" data-testid="vehicle-offline-notice">
				<WifiOff class="h-4 w-4" />
				<AlertTitle>You're offline</AlertTitle>
				<AlertDescription>
					These are the details saved on this device. Costs, charts and history load when you
					reconnect. Expenses you add while offline sync when you reconnect.
				</AlertDescription>
			</Alert>
			<VehicleInfoCard {vehicle} isOwner={false} />
		{:else}
			<Tabs bind:value={activeTab} class="space-y-6">
				<TabsList sticky class="flex w-full max-w-full justify-start overflow-x-auto sm:w-fit">
					<TabsTrigger value="overview" class="shrink-0">Overview</TabsTrigger>
					<TabsTrigger value="expenses" id="vehicle-tab-expenses" class="shrink-0">
						Expenses
					</TabsTrigger>
					<TabsTrigger value="loan" class="shrink-0">Finance</TabsTrigger>
					<TabsTrigger value="odometer" class="shrink-0">Odometer</TabsTrigger>
					<TabsTrigger value="insurance" class="shrink-0">Insurance</TabsTrigger>
					<TabsTrigger value="trips" class="shrink-0">Trips</TabsTrigger>
					<TabsTrigger value="people" id="vehicle-tab-people" class="shrink-0">People</TabsTrigger>
				</TabsList>

				<TabsContent value="overview" class="space-y-6">
					<VehicleOverviewTab
						{vehicleId}
						{vehicle}
						vehicleDisplayName={car.vehicleDisplayName}
						isOwner={car.isOwner}
						{savedOnly}
						{canWrite}
						{canLogMileage}
						distanceUnit={car.distanceUnit}
						{addExpenseHref}
						{belowFold}
						summary={car.summary}
						summaryLoadError={car.summaryLoadError}
						isLoadingStats={car.isLoadingStats}
						hasExpenseData={car.hasExpenseData}
						vehicleStatsData={car.vehicleStatsData}
						isLoadingVehicleStats={car.isLoadingVehicleStats}
						statsError={car.statsError}
						currentOdometer={car.currentOdometer}
						yearStats={car.yearStats}
						fuelEfficiencyPoints={car.fuelEfficiencyPoints}
						isLoadingFuelEfficiency={car.isLoadingFuelEfficiency}
						fuelChartTitle={car.fuelChartTitle}
						{fuelChartLoading}
						overviewCards={car.overviewCards}
						overviewCardsFailed={car.overviewCardsFailed}
						attention={car.attention}
						vehicleReminders={car.vehicleReminders}
						recentList={car.recentList}
						recentTotal={car.recentTotal}
						recentFailed={car.recentFailed}
						recentSettled={car.recentSettled}
						attentionSettled={car.attentionSettled}
						{pending}
						{syncedRows}
						{photos}
						onRetrySummary={car.loadSummary}
						onRetryDistance={car.loadVehicleStats}
						onSeeAll={seeAllExpenses}
						onUpload={openUpload}
						onVehicleUpdated={car.onVehicleUpdated}
					/>
				</TabsContent>

				<TabsContent value="expenses" class="space-y-6">
					{#if visitedTabs['expenses']}
						<VehicleExpensesTab
							bind:this={expensesTab}
							bind:listQuery={expensesListQuery}
							{vehicleId}
							{vehicle}
							opened={openedList}
							isOwner={car.isOwner}
							{canWrite}
							{pending}
							{syncedRows}
							summary={car.summary}
							summaryRequestedAt={car.summaryRequestedAt}
							isLoadingStats={car.isLoadingStats}
							hasExpenseData={car.hasExpenseData}
							returnTo={returnHere}
							{addExpenseHref}
							onDeleted={car.onExpenseDeleted}
							loading={tabLoading}
							loadError={tabLoadError}
						/>
					{/if}
				</TabsContent>

				<VehicleMoreTabs
					{visitedTabs}
					{vehicle}
					{vehicleId}
					vehicleDisplayName={car.vehicleDisplayName}
					isOwner={car.isOwner}
					{canLogMileage}
					{managesSharing}
					distanceUnit={car.distanceUnit}
					{shareOpen}
					vehicleStatsData={car.vehicleStatsData}
					onShare={openShare}
					onVehicleUpdated={car.onVehicleUpdated}
					loading={tabLoading}
					loadError={tabLoadError}
				/>
			</Tabs>
		{/if}

		{#if hasOpenedUpload}
			{#await uploadDialog.promise then { default: MediaCaptureDialog }}
				<MediaCaptureDialog
					bind:open={showUploadDialog}
					title="Upload vehicle photos"
					description="Upload or capture photos of your vehicle (JPEG, PNG, WebP up to 10MB)"
					category="vehicle_photos"
					onUpload={file => vehicleApi.uploadPhoto(vehicleId, file)}
					onUploadComplete={result => photos.add(result as Photo)}
					onClose={() => (showUploadDialog = false)}
				/>
			{:catch}{/await}
		{/if}
	</div>
{:else}
	<EmptyState>
		{#snippet icon()}
			<FileText class="h-12 w-12 text-muted-foreground mb-4" />
		{/snippet}
		{#snippet title()}
			{VEHICLE_MESSAGES.VEHICLE_NOT_FOUND}
		{/snippet}
		{#snippet description()}
			{VEHICLE_MESSAGES.VEHICLE_NOT_FOUND_DESC}
		{/snippet}
		{#snippet action()}
			<Button onclick={() => goto(resolve(routes.dashboard))}>
				{VEHICLE_MESSAGES.BACK_TO_DASHBOARD}
			</Button>
		{/snippet}
	</EmptyState>
{/if}
