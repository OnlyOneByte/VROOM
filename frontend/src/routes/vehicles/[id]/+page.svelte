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
	import {
		Plus,
		FileText,
		CircleAlert,
		Users,
		LoaderCircle,
		WifiOff,
		Ellipsis,
		Pencil,
		Bell,
		ArrowLeft,
		Archive
	} from '@lucide/svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '#lib/components/ui/tabs/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { Alert, AlertDescription, AlertTitle } from '#lib/components/ui/alert/index.ts';
	import VehicleHeader from '#lib/components/vehicles/VehicleHeader.svelte';
	import VehicleInfoCard from '#lib/components/vehicles/VehicleInfoCard.svelte';
	import CostPerMileHero from '#lib/components/vehicles/CostPerMileHero.svelte';
	import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
	import type { AttentionItem } from '#lib/components/dashboard/dashboard-data.ts';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import { recentlySynced } from '#lib/utils/sync/recently-synced.svelte.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { VEHICLE_MESSAGES } from '#lib/constants/messages.ts';
	import { type TimePeriod } from '#lib/constants/time-periods.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { expenseApi } from '#lib/services/expense-api.ts';
	import { analyticsApi } from '#lib/services/analytics-api.ts';
	import {
		ApiError,
		handleErrorWithNotification,
		logLoadFailure,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import type {
		Vehicle,
		Expense,
		VehicleStats,
		Photo,
		ExpenseSummary,
		FuelEfficiencyPoint,
		ReminderWithVehicles
	} from '#lib/types/index.ts';
	import { latest } from '#lib/utils/latest-request.ts';
	import { focusInView, focusMainHeading } from '#lib/utils/focus.ts';
	import { loadWhenIdle } from '#lib/utils/idle.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { cachedReads, onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { loadCachedVehicles } from '#lib/utils/offline-owner.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type { PageData } from './$types';
	import VehicleOverviewTab, {
		loadOverviewModules,
		type OverviewModules
	} from './VehicleOverviewTab.svelte';
	import { useVehiclePhotos } from './vehicle-photos.svelte.ts';
	import VehicleExpensesTab, {
		expensesTabQuery,
		loadExpensesTab,
		loadSpendCharts,
		openedListFilters
	} from './VehicleExpensesTab.svelte';

	let { data }: { data: PageData } = $props();
	let vehicleId = $derived(data.vehicleId);

	let isLoading = $state(true);
	let vehicleLoadError = $state<string | null>(null);
	let isLoadingSummary = $state(false);
	let isLoadingVehicleStats = $state(false);
	let isLoadingStats = $derived(isLoadingSummary || isLoadingVehicleStats);
	let vehicle = $state<Vehicle | null>(null);
	let showingCachedVehicle = $state(false);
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
	let vehicleStatsData = $state<VehicleStats | null>(null);
	const selectedStatsPeriod: TimePeriod = 'all';

	let summary = $state<ExpenseSummary | null>(null);
	let summaryRequestedAt = $state<number | undefined>();
	let fuelEfficiencyPoints = $state<FuelEfficiencyPoint[]>([]);
	let isLoadingFuelEfficiency = $state(true);
	let yearStats = $state<VehicleStats | null>(null);
	let summaryLoadError = $state<string | null>(null);

	let vehicleReminders = $state<ReminderWithVehicles[]>([]);
	let attention = $state<AttentionItem[]>([]);
	let overviewCards = $state<OverviewModules | null>(null);
	let recentList = $state<Expense[]>([]);
	let recentTotal = $state(0);
	let recentFailed = $state(false);
	let recentSettled = $state(false);
	let attentionSettled = $state(false);
	let overviewCardsFailed = $state(false);

	const photos = useVehiclePhotos(() => vehicleId);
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
	let isUnarchiving = $state(false);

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

	const ARCHIVED_NOTICE_ID = 'vehicle-archived-notice';

	async function afterArchived() {
		await loadVehicle();
		await tick();
		focusInView(document.getElementById(ARCHIVED_NOTICE_ID));
	}

	async function unarchive() {
		if (isUnarchiving) return;
		isUnarchiving = true;
		try {
			await vehicleApi.unarchiveVehicle(vehicleId);
			await loadVehicle();
			await tick();
			focusMainHeading();
			appStore.addNotification({
				type: 'success',
				message: `${vehicleDisplayName} is back in your garage.`
			});
		} catch (error) {
			appStore.addNotification({
				type: 'error',
				message: `Couldn't unarchive ${vehicleDisplayName}. ${userFacingErrorMessage(error)}`
			});
		} finally {
			isUnarchiving = false;
		}
	}
	let moreMenuOpen = $state(false);
	let hasOpenedMoreMenu = $state(false);
	let moreMenuTrigger = $state<HTMLElement | null>(null);
	let actionsMenuLoading: Promise<void> | null = null;
	const MORE_MENU_ID = 'vehicle-actions-menu';
	const moreMenuHidden = new MediaQuery('min-width: 64rem');

	function toggleMoreMenu() {
		moreMenuOpen = !moreMenuOpen;
		if (!moreMenuOpen || hasOpenedMoreMenu || actionsMenuLoading) return;
		actionsMenuLoading = loadActionsMenu()
			.then(() => {
				hasOpenedMoreMenu = true;
			})
			.catch(error => {
				moreMenuOpen = false;
				handleErrorWithNotification(error, "Couldn't open the actions menu");
			})
			.finally(() => {
				actionsMenuLoading = null;
			});
	}
	let hasOpenedUpload = $state(false);

	const fuelChartLoading = import('#lib/components/charts/FuelEfficiencyTrendChart.svelte');
	const loadOdometerTab = () => import('#lib/components/vehicles/OdometerTab.svelte');
	const loadFinanceTab = () => import('#lib/components/vehicles/FinanceTab.svelte');
	const loadInsuranceTab = () => import('#lib/components/insurance/InsuranceTab.svelte');
	const loadTripsTab = () => import('#lib/components/vehicles/VehicleTripsTab.svelte');
	const loadPeopleTab = () => import('#lib/components/vehicles/PeopleTab.svelte');
	const loadActionsMenu = () => import('#lib/components/vehicles/VehicleActionsMenu.svelte');
	let distanceUnit = $derived(
		vehicle?.unitPreferences?.distanceUnit ?? settingsStore.unitPreferences.distanceUnit
	);
	let currentOdometer = $derived(
		vehicle
			? resolveCurrentOdometer(
					vehicleStatsData?.currentOdometer,
					vehicleStatsData?.currentMileage,
					vehicle.initialMileage
				)
			: null
	);
	let hasExpenseData = $derived((summary?.expenseCount ?? 0) > 0);
	let vehicleDisplayName = $derived(vehicle ? getVehicleDisplayName(vehicle) : '');

	let fuelChartTitle = $derived(
		vehicle?.vehicleType === 'electric' ? 'Electric efficiency' : 'Fuel efficiency'
	);
	let isOwner = $derived(!vehicle?.sharedAccess);
	let managesSharing = $derived(canOnVehicle(vehicle, 'vehicle.share.manage'));
	let offersShare = $derived(managesSharing && activeTab !== 'people');
	let canWrite = $derived(canOnVehicle(vehicle, 'vehicle.expense.write'));
	let canLogMileage = $derived(canOnVehicle(vehicle, 'vehicle.odometer.write'));
	let canEditVehicle = $derived(canOnVehicle(vehicle, 'vehicle.write'));
	let canAddReminder = $derived(canOnVehicle(vehicle, 'vehicle.reminder.write'));
	let isArchived = $derived(Boolean(vehicle?.archivedAt));
	let canArchive = $derived(canOnVehicle(vehicle, 'vehicle.archive'));
	let offersArchive = $derived(canArchive && !isArchived);
	let archivedSummary = $derived.by(() => {
		if (!vehicle?.archivedAt) return '';
		const price =
			vehicle.salePrice != null
				? ` for ${formatCurrency(vehicle.salePrice, vehicle.ownerCurrency)}`
				: '';
		const sale = vehicle.soldAt ? `Sold on ${formatDate(vehicle.soldAt)}${price}. ` : '';
		const next = canArchive ? ' Unarchive it to log expenses or make changes.' : '';
		return `${sale}Its history stays here, read-only.${next}`;
	});
	let newReminderHref = $derived(
		`${resolve(routes.reminderNew)}?${new URLSearchParams({ vehicleId })}`
	);
	let showAddExpenseAction = $derived(canWrite && activeTab !== 'odometer');
	let addExpenseHref = $derived(
		`${resolve(routes.expenseNew)}?vehicleId=${vehicleId}${activeTab === 'loan' ? `&category=financial${vehicle?.financing?.isActive ? `&financingId=${vehicle.financing.id}` : ''}` : ''}&returnTo=${returnToValue(returnHere)}`
	);

	let expensesTab = $state<ReturnType<typeof VehicleExpensesTab>>();
	const pending = usePendingRows({
		match: expense => expense.vehicleId === vehicleId,
		refresh: () => Promise.all([expensesTab?.refresh(), loadSummary(), loadOverviewLists()]),
		listedIds: () => listedExpenseIds,
		summaryRequestedAt: () => summaryRequestedAt
	});
	let listedExpenseIds = $derived.by(() => {
		const inRecent = new Set(recentList.map(expense => expense.id));
		const inTab = expensesTab?.listedExpenseIds();
		if (!inTab) return inRecent;
		return new Set([...inTab].filter(id => inRecent.has(id)));
	});
	let syncedRows = $derived(
		recentlySynced().filter(
			row => row.vehicleId === vehicleId && !pending.rows.some(p => p.id === row.id)
		)
	);

	let cachedSince = $derived(
		isLoading || !vehicle || showingCachedVehicle ? null : cachedReads.since
	);
	let savedOnly = $derived(showingCachedVehicle || cachedReads.since !== null);
	onDestroy(cachedReads.show());

	async function loadPage() {
		isLoading = true;
		cachedReads.reset();
		const vehicleRequest = loadVehicle();
		summarySettled = loadSummary();
		vehicleSettled = vehicleRequest;
		void loadFuelEfficiency();
		void loadVehicleStats();
		void loadOverviewLists();
		await vehicleRequest;
		if (vehicle && isOwner && !savedOnly) {
			void photos.load();
		}
		isLoading = false;
	}

	onMount(() => {
		void loadPage();
	});

	$effect(() => {
		if (showingCachedVehicle && onlineStatus.current) untrack(loadPage);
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
		if (isLoading || belowFold) return;
		const frame = requestAnimationFrame(() => setTimeout(() => (belowFold = true)));
		return () => cancelAnimationFrame(frame);
	});

	let hasPrefetchedTabs = false;
	$effect(() => {
		if (isLoading || !vehicle || hasPrefetchedTabs) return;
		hasPrefetchedTabs = true;
		loadWhenIdle([
			loadExpensesTab,
			loadSpendCharts,
			loadOdometerTab,
			loadFinanceTab,
			loadInsuranceTab,
			...(isOwner ? [() => uploadDialog.promise] : []),
			...(managesSharing ? [() => shareDialog.promise] : []),
			...((canEditVehicle || managesSharing) && !moreMenuHidden.current ? [loadActionsMenu] : [])
		]);
	});

	let vehicleSettled: Promise<void> = Promise.resolve();
	let summarySettled: Promise<void> = Promise.resolve();
	let statsError = $state<string | null>(null);

	async function notifyUnlessPageFailed(error: unknown, context: string) {
		await vehicleSettled;
		if (vehicle && !savedOnly) {
			handleErrorWithNotification(error, context);
		} else logLoadFailure(error, context);
	}

	let vehicleFetches = 0;
	let vehicleShown = 0;

	async function fetchVehicle() {
		const run = ++vehicleFetches;
		const loaded = await vehicleApi.getVehicle(vehicleId);
		if (run < vehicleShown) return;
		vehicleShown = run;
		vehicle = loaded;
		showingCachedVehicle = false;
	}

	async function loadVehicle() {
		vehicleLoadError = null;
		const before = vehicleFetches;
		try {
			await fetchVehicle();
		} catch (error) {
			if (vehicleShown > before) return;
			if (error instanceof ApiError && (error.statusCode === 404 || error.statusCode === 400)) {
				handleErrorWithNotification(error, "Couldn't load this vehicle");
				goto(resolve(routes.dashboard));
				return;
			}
			const cached = onlineStatus.current
				? undefined
				: loadCachedVehicles().find(v => v.id === vehicleId);
			if (cached) {
				vehicle = cached;
				showingCachedVehicle = true;
				return;
			}
			logLoadFailure(error, "Couldn't load this vehicle");
			vehicleLoadError = userFacingErrorMessage(error);
		}
	}

	const nextSummaryRequest = latest();
	const nextVehicleStatsRequest = latest();

	async function loadSummary() {
		const isCurrent = nextSummaryRequest();
		isLoadingSummary = true;
		summaryLoadError = null;
		const requestedAt = Date.now();
		try {
			const loaded = await expenseApi.getExpenseSummary({
				vehicleId,
				period: selectedStatsPeriod
			});
			if (isCurrent()) {
				summary = loaded;
				summaryRequestedAt = requestedAt;
			}
		} catch (error) {
			if (!isCurrent()) return;
			logLoadFailure(error, "Couldn't load the expense summary");
			summaryLoadError = userFacingErrorMessage(error);
		} finally {
			if (isCurrent()) isLoadingSummary = false;
		}
	}

	const nextFuelEfficiencyRequest = latest();

	async function loadFuelEfficiency() {
		const isCurrent = nextFuelEfficiencyRequest();
		isLoadingFuelEfficiency = true;
		void vehicleApi.getVehicleStats(vehicleId, '1y').then(
			loaded => {
				if (isCurrent()) yearStats = loaded;
			},
			error => {
				if (isCurrent()) logLoadFailure(error, "Couldn't load the last 12 months of fuel stats");
			}
		);
		try {
			const result = await analyticsApi.getFuelEfficiency({ vehicleId });
			if (isCurrent()) fuelEfficiencyPoints = result.fuelEfficiencyTrend;
		} catch (error) {
			if (isCurrent())
				void vehicleSettled.then(() =>
					notifyUnlessPageFailed(error, `Couldn't load ${fuelChartTitle.toLowerCase()}`)
				);
		} finally {
			if (isCurrent()) isLoadingFuelEfficiency = false;
		}
	}

	const nextOverviewListsRequest = latest();

	async function loadOverviewLists() {
		const isCurrent = nextOverviewListsRequest();
		const recentRequest = expenseApi
			.getExpensesByVehicle(vehicleId, { limit: 3, offset: 0, sortBy: 'date', sortDir: 'desc' })
			.then(
				result => {
					if (!isCurrent()) return;
					recentList = result.data;
					recentTotal = result.pagination.totalCount;
					recentFailed = false;
					recentSettled = true;
				},
				error => {
					if (!isCurrent()) return;
					logLoadFailure(error, "Couldn't load recent expenses");
					recentList = [];
					recentFailed = true;
					recentSettled = true;
				}
			);
		let modules: OverviewModules;
		try {
			modules = await loadOverviewModules();
		} catch (error) {
			if (isCurrent()) {
				logLoadFailure(error, "Couldn't load the Next up and Recent expenses cards");
				overviewCardsFailed = true;
			}
			return recentRequest;
		}
		if (!isCurrent()) return recentRequest;
		overviewCards = modules;
		const [, , { attentionItems }, { reminderApi }, { insuranceApi }] = modules;
		const [reminders, policies] = await Promise.allSettled([
			reminderApi.list({ vehicleId }),
			insuranceApi.getPoliciesForVehicle(vehicleId)
		]);
		if (isCurrent()) {
			vehicleReminders = reminders.status === 'fulfilled' ? reminders.value : [];
			attention = attentionItems(
				vehicleReminders,
				policies.status === 'fulfilled' ? policies.value : [],
				() => undefined,
				formatDate,
				Date.now(),
				() => getDistanceUnitLabel(distanceUnit, true)
			);
			if (reminders.status === 'rejected') {
				logLoadFailure(reminders.reason, "Couldn't load this vehicle's reminders");
			}
			if (policies.status === 'rejected') {
				logLoadFailure(policies.reason, "Couldn't load this vehicle's insurance");
			}
			attentionSettled = true;
		}
		return recentRequest;
	}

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

	async function loadVehicleStats() {
		const isCurrent = nextVehicleStatsRequest();
		isLoadingVehicleStats = true;
		try {
			const loaded = await vehicleApi.getVehicleStats(vehicleId, selectedStatsPeriod);
			if (isCurrent()) {
				vehicleStatsData = loaded;
				statsError = null;
			}
		} catch (error) {
			if (!isCurrent()) return;
			statsError = userFacingErrorMessage(error);
			await summarySettled;
			if (hasExpenseData) logLoadFailure(error, "Couldn't load the vehicle's stats");
			else void notifyUnlessPageFailed(error, "Couldn't load the vehicle's stats");
		} finally {
			if (isCurrent()) isLoadingVehicleStats = false;
		}
	}

	function onExpenseDeleted() {
		return Promise.all([loadSummary(), loadFuelEfficiency(), loadOverviewLists()]);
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
		if (!vehicleLoadError) fetchVehicle().catch(() => undefined);
	}}
	onreminderssynced={() => {
		if (overviewCards) void loadOverviewLists();
	}}
/>

<svelte:head>
	<title>{vehicleDisplayName || 'Vehicle'} - VROOM Car Tracker</title>
	<meta name="description" content="Vehicle details and expense tracking" />
</svelte:head>

{#if isLoading}
	<div class="space-y-6" data-testid="vehicle-page-skeleton">
		<div class="flex items-center gap-3">
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0"
				aria-label="Back to garage"
				href={resolve(routes.vehicles)}
			>
				<ArrowLeft class="h-4 w-4" />
			</Button>
			<div class="min-w-0">
				<h1 class="flex h-9 flex-col justify-center gap-1 lg:h-12 max-sm:short:h-[4.5rem]">
					<span class="sr-only">Loading vehicle</span>
					<Skeleton class="h-8 w-48" />
					<Skeleton class="hidden h-8 w-24 max-sm:short:block" />
				</h1>
				<div class="mt-1 flex h-12 flex-col justify-center gap-2 sm:h-6 max-sm:short:hidden">
					<Skeleton class="h-4 w-44" />
					<Skeleton class="h-4 w-28 sm:hidden" />
				</div>
			</div>
		</div>
		<Skeleton class="mb-8 h-[2.875rem] w-full sm:h-9" />
		<CostPerMileHero
			summary={null}
			distance={null}
			distanceUnit={settingsStore.unitPreferences.distanceUnit}
		/>
		<div class="divide-y rounded-xl border bg-card">
			{#each Array(3) as _, i (i)}
				<div class="flex items-center justify-between gap-3 p-4">
					<div class="space-y-1">
						<Skeleton class="h-4 w-32" />
						<Skeleton class="h-3 w-48" />
					</div>
					<Skeleton class="h-5 w-16" />
				</div>
			{/each}
		</div>
	</div>
{:else if vehicleLoadError}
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
			message={vehicleLoadError}
			onRetry={loadPage}
		/>
	</div>
{:else if vehicle}
	<div class="space-y-6">
		<div class="flex items-start justify-between gap-4 sm:flex-wrap">
			<div class="min-w-0 grow basis-[min-content]">
				<VehicleHeader
					{vehicle}
					displayName={vehicleDisplayName}
					coverPhotoUrl={photos.coverPhotoUrl}
					odometer={vehicleStatsData ? currentOdometer : null}
					odometerLoading={isLoadingVehicleStats && vehicleStatsData === null}
					{distanceUnit}
				/>
			</div>
			<div class="flex shrink-0 items-center gap-2">
				{#if (canEditVehicle || offersShare || canAddReminder || offersArchive) && !savedOnly}
					{#if canEditVehicle}
						<Button
							variant="outline"
							size="sm"
							href={resolve(paramRoutes.vehicleEdit, { id: vehicleId })}
							class="hidden h-10 shrink-0 lg:inline-flex"
						>
							<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
							Edit
						</Button>
					{/if}
					{#if canAddReminder}
						<Button
							variant="outline"
							size="sm"
							href={newReminderHref}
							aria-label="New reminder"
							title="New reminder"
							class="hidden h-10 shrink-0 lg:inline-flex lg:max-xl:w-10 lg:max-xl:px-0"
						>
							<Bell class="h-4 w-4 xl:mr-2" aria-hidden="true" />
							<span class="hidden xl:inline">New reminder</span>
						</Button>
					{/if}
					{#if offersShare}
						<Button
							variant="outline"
							size="sm"
							onclick={openShare}
							class="hidden h-10 shrink-0 lg:inline-flex"
						>
							<Users class="h-4 w-4 mr-2" aria-hidden="true" />
							Share
						</Button>
					{/if}
					{#if offersArchive}
						<Button
							variant="outline"
							size="sm"
							onclick={openArchive}
							aria-label="Archive"
							title="Sold it? Archive it"
							class="hidden h-10 shrink-0 lg:inline-flex lg:max-xl:w-10 lg:max-xl:px-0"
						>
							<Archive class="h-4 w-4 xl:mr-2" aria-hidden="true" />
							<span class="hidden xl:inline">Archive</span>
						</Button>
					{/if}
					<div class="lg:hidden">
						<Button
							bind:ref={moreMenuTrigger}
							variant="outline"
							size="icon-lg"
							aria-label="More actions"
							aria-haspopup="dialog"
							aria-expanded={moreMenuOpen}
							aria-controls={moreMenuOpen && hasOpenedMoreMenu ? MORE_MENU_ID : undefined}
							onpointerenter={() => void loadActionsMenu().catch(() => {})}
							onclick={toggleMoreMenu}
						>
							<Ellipsis class="h-4 w-4" />
						</Button>
						{#if hasOpenedMoreMenu}
							{#await loadActionsMenu() then { default: VehicleActionsMenu }}
								<VehicleActionsMenu
									bind:open={moreMenuOpen}
									trigger={moreMenuTrigger}
									id={MORE_MENU_ID}
								>
									{#if canEditVehicle}
										<Button
											variant="ghost"
											class="h-10 w-full justify-start"
											href={resolve(paramRoutes.vehicleEdit, { id: vehicleId })}
										>
											<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
											Edit
										</Button>
									{/if}
									{#if canAddReminder}
										<Button
											variant="ghost"
											class="h-10 w-full justify-start"
											href={newReminderHref}
										>
											<Bell class="mr-2 h-4 w-4" aria-hidden="true" />
											New reminder
										</Button>
									{/if}
									{#if offersShare}
										<Button
											variant="ghost"
											class="h-10 w-full justify-start"
											onclick={() => {
												moreMenuOpen = false;
												openShare();
											}}
										>
											<Users class="mr-2 h-4 w-4" aria-hidden="true" />
											Share
										</Button>
									{/if}
									{#if offersArchive}
										<Button
											variant="ghost"
											class="h-10 w-full justify-start"
											onclick={() => {
												moreMenuOpen = false;
												openArchive();
											}}
										>
											<Archive class="mr-2 h-4 w-4" aria-hidden="true" />
											Archive
										</Button>
									{/if}
								</VehicleActionsMenu>
							{:catch}{/await}
						{/if}
					</div>
				{/if}
				{#if showAddExpenseAction}
					<Button
						size="lg"
						class="max-sm:w-10 max-sm:has-[>svg]:px-0 lg:hidden"
						href={addExpenseHref}
						aria-label="Add expense"
					>
						<Plus class="h-4 w-4 sm:mr-2" aria-hidden="true" />
						<span class="hidden sm:inline">Add expense</span>
					</Button>
				{/if}
			</div>
		</div>
		{#if managesSharing && !savedOnly && hasOpenedShare}
			{#await shareDialog.promise then { default: ShareVehicleDialog }}
				<ShareVehicleDialog
					bind:open={shareOpen}
					{vehicleId}
					vehicleName={vehicleDisplayName}
					canShareFinancials={isOwner || seesFinancials(vehicle)}
					canAddCoOwner={isOwner}
					onManage={activeTab === 'people' ? undefined : manageAccess}
				/>
			{:catch}{/await}
		{/if}

		{#if hasOpenedArchive && canArchive}
			{#await archiveDialog.promise then { default: ArchiveVehicleDialog }}
				<ArchiveVehicleDialog
					bind:open={archiveOpen}
					{vehicleId}
					vehicleName={vehicleDisplayName}
					currency={vehicle.ownerCurrency}
					onArchived={() => void afterArchived()}
				/>
			{:catch}{/await}
		{/if}

		{#if vehicle.archivedAt}
			<Alert
				role="note"
				id={ARCHIVED_NOTICE_ID}
				tabindex={-1}
				class="outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
				data-testid="vehicle-archived-notice"
			>
				<Archive class="h-4 w-4" />
				<AlertTitle>Archived on {formatDate(vehicle.archivedAt)}</AlertTitle>
				<AlertDescription class="space-y-3">
					<p>{archivedSummary}</p>
					{#if vehicle.archiveNote}
						<p class="whitespace-pre-line">{vehicle.archiveNote}</p>
					{/if}
					{#if canArchive}
						<Button
							variant="outline"
							size="sm"
							class="h-10"
							onclick={unarchive}
							disabled={isUnarchiving}
						>
							{#if isUnarchiving}
								<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
							{/if}
							Unarchive
						</Button>
					{/if}
				</AlertDescription>
			</Alert>
		{/if}

		{#if cachedSince !== null}
			{#await import('#lib/components/sync/CachedDataNotice.svelte') then { default: CachedDataNotice }}
				<CachedDataNotice savedAt={cachedSince} onRetry={loadPage} />
			{:catch}{/await}
		{/if}

		{#if showingCachedVehicle}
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
						{vehicleDisplayName}
						{isOwner}
						{savedOnly}
						{canWrite}
						{canLogMileage}
						{distanceUnit}
						{addExpenseHref}
						{belowFold}
						{summary}
						{summaryLoadError}
						{isLoadingStats}
						{hasExpenseData}
						{vehicleStatsData}
						{isLoadingVehicleStats}
						{statsError}
						{currentOdometer}
						{yearStats}
						{fuelEfficiencyPoints}
						{isLoadingFuelEfficiency}
						{fuelChartTitle}
						{fuelChartLoading}
						{overviewCards}
						{overviewCardsFailed}
						{attention}
						{vehicleReminders}
						{recentList}
						{recentTotal}
						{recentFailed}
						{recentSettled}
						{attentionSettled}
						{pending}
						{syncedRows}
						{photos}
						onRetrySummary={loadSummary}
						onRetryDistance={loadVehicleStats}
						onSeeAll={seeAllExpenses}
						onUpload={openUpload}
						onVehicleUpdated={updated => {
							vehicleShown = ++vehicleFetches;
							if (vehicle) vehicle = { ...vehicle, ...updated };
						}}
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
							{isOwner}
							{canWrite}
							{pending}
							{syncedRows}
							{summary}
							{summaryRequestedAt}
							{isLoadingStats}
							{hasExpenseData}
							returnTo={returnHere}
							{addExpenseHref}
							onDeleted={onExpenseDeleted}
							loading={tabLoading}
							loadError={tabLoadError}
						/>
					{/if}
				</TabsContent>

				<TabsContent value="odometer" class="space-y-6">
					{#if visitedTabs['odometer']}
						{#await loadOdometerTab()}
							{@render tabLoading()}
						{:then { default: OdometerTab }}
							<OdometerTab
								{vehicleId}
								canWrite={canLogMileage}
								unitPreferences={vehicle?.unitPreferences}
							/>
						{:catch}
							{@render tabLoadError()}
						{/await}
					{/if}
				</TabsContent>

				<TabsContent value="insurance" class="space-y-6">
					{#if visitedTabs['insurance']}
						{#await loadInsuranceTab()}
							{@render tabLoading()}
						{:then { default: InsuranceTab }}
							<InsuranceTab {vehicleId} readOnly={!isOwner} />
						{:catch}
							{@render tabLoadError()}
						{/await}
					{/if}
				</TabsContent>

				<TabsContent value="trips" class="space-y-6">
					{#if visitedTabs['trips']}
						{#await loadTripsTab()}
							{@render tabLoading()}
						{:then { default: VehicleTripsTab }}
							<VehicleTripsTab {vehicleId} {distanceUnit} />
						{:catch}
							{@render tabLoadError()}
						{/await}
					{/if}
				</TabsContent>

				<TabsContent value="people" class="space-y-6">
					{#if visitedTabs['people']}
						{#await loadPeopleTab()}
							{@render tabLoading()}
						{:then { default: PeopleTab }}
							<PeopleTab
								{vehicleId}
								vehicleName={vehicleDisplayName}
								sharedAccess={vehicle.sharedAccess}
								{managesSharing}
								seesFinancials={seesFinancials(vehicle)}
								onShare={openShare}
								{shareOpen}
								onLeft={() => goto(resolve(routes.vehicles))}
							/>
						{:catch}
							{@render tabLoadError()}
						{/await}
					{/if}
				</TabsContent>

				<TabsContent value="loan" class="space-y-4 sm:space-y-6">
					{#if visitedTabs['loan']}
						{#await loadFinanceTab()}
							{@render tabLoading()}
						{:then { default: FinanceTab }}
							<FinanceTab
								{vehicle}
								{vehicleId}
								isOwner={canOnVehicle(vehicle, 'vehicle.financing.write')}
								{vehicleStatsData}
							/>
						{:catch}
							{@render tabLoadError()}
						{/await}
					{/if}
				</TabsContent>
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
