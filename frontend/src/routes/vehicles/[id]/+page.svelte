<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { canOnVehicle, seesFinancials } from '#lib/utils/vehicle-rules.ts';
	import { goto } from '$app/navigation';
	import { replaceQuery, replaceUrl, returnToValue } from '#lib/utils/url-state.ts';
	import { page } from '$app/state';
	import {
		expenseUrlFiltersQuery,
		parseExpenseUrlFilters,
		type ExpenseUrlFilters
	} from '../../expenses/expense-url-filters.ts';
	import { resolve } from '$app/paths';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { onMount, tick, untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		Plus,
		FileText,
		Download,
		CircleAlert,
		Users,
		LoaderCircle,
		WifiOff,
		Ellipsis,
		ChevronRight,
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
	import * as Card from '#lib/components/ui/card/index.ts';
	import VehicleHeader from '#lib/components/vehicles/VehicleHeader.svelte';
	import VehicleInfoCard from '#lib/components/vehicles/VehicleInfoCard.svelte';
	import CostPerMileHero from '#lib/components/vehicles/CostPerMileHero.svelte';
	import { distanceDriven } from '#lib/utils/cost-per-distance.ts';
	import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
	import { lastTwelveMonths } from '#lib/utils/fuel-economy.ts';
	import {
		Collapsible,
		CollapsibleContent,
		CollapsibleTrigger
	} from '#lib/components/ui/collapsible/index.ts';
	import FuelEfficiencyStatsCard from '#lib/components/vehicles/FuelEfficiencyStatsCard.svelte';
	import type { AttentionItem } from '#lib/components/dashboard/dashboard-data.ts';
	import { formatCurrency, formatDate, formatNumber } from '#lib/utils/formatters.ts';
	import {
		fitsFirstPage,
		matchesFilters,
		pendingSyncNote,
		withPendingByMonth,
		withRowsInBreakdowns,
		withoutRowsInBreakdowns,
		type ListedPage
	} from '#lib/utils/sync/pending-rows.ts';
	import { movedBackRows, stillInView, summaryEdits } from '#lib/utils/pending-edits.svelte.ts';
	import { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import { recentlySynced } from '#lib/utils/sync/recently-synced.svelte.ts';
	import { isDeleteHidden } from '#lib/utils/pending-deletes.svelte.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import {
		getDistanceUnitLabel,
		getFuelEfficiencyLabel,
		getElectricEfficiencyLabel
	} from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { hasActiveFilters as checkActiveFilters } from '#lib/utils/expense-filters.ts';
	import { COMMON_MESSAGES, VEHICLE_MESSAGES } from '#lib/constants/messages.ts';
	import { type TimePeriod } from '#lib/constants/time-periods.ts';
	import { SCROLL_HEIGHTS } from '#lib/constants/ui.ts';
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
		ExpenseFilters,
		VehicleStats,
		Photo,
		ExpenseSummary,
		FuelEfficiencyPoint,
		ReminderWithVehicles
	} from '#lib/types/index.ts';
	import { latest } from '#lib/utils/latest-request.ts';
	import { focusInView, focusMainHeading } from '#lib/utils/focus.ts';
	import { focusTitleIn } from '#lib/utils/focus-recovered.ts';
	import { loadWhenIdle } from '#lib/utils/idle.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { loadCachedVehicles } from '#lib/utils/offline-storage.ts';
	import { useExpenseListReload } from '../../expenses/expense-list-reload.svelte';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type { PageData } from './$types';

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
	let returnHere = $derived(
		activeTab === 'overview'
			? carHref
			: activeTab === 'expenses'
				? `${carHref}${expenseUrlFiltersQuery(listUrlFilters(), new URLSearchParams({ tab: 'expenses' }))}`
				: `${carHref}?tab=${activeTab}`
	);
	let visitedTabs = $state<Record<string, boolean>>({ overview: true });
	let vehicleStatsData = $state<VehicleStats | null>(null);
	const selectedStatsPeriod: TimePeriod = 'all';

	let summary = $state<ExpenseSummary | null>(null);
	let summaryRequestedAt = $state<number | undefined>();
	let listRequestedAt = $state<number | undefined>();
	let listOrder = $state<Pick<ListedPage, 'sortBy' | 'sortDir'>>({
		sortBy: 'date',
		sortDir: 'desc'
	});
	let fuelEfficiencyPoints = $state<FuelEfficiencyPoint[]>([]);
	let isLoadingFuelEfficiency = $state(true);
	let yearStats = $state<VehicleStats | null>(null);
	let summaryLoadError = $state<string | null>(null);

	let vehicleReminders = $state<ReminderWithVehicles[]>([]);
	let attention = $state<AttentionItem[]>([]);
	let overviewCards = $state<Awaited<ReturnType<typeof loadOverviewModules>> | null>(null);
	let recentList = $state<Expense[]>([]);
	let recentTotal = $state(0);
	let recentFailed = $state(false);
	let recentSettled = $state(false);
	let attentionSettled = $state(false);
	let overviewCardsFailed = $state(false);

	let expenses = $state<Expense[]>([]);
	const openedList = parseExpenseUrlFilters(untrack(() => page.url.searchParams));
	const [openedSortBy, openedSortDir] = (openedList.sort ?? 'date-desc').split('-') as [
		'date' | 'amount',
		'asc' | 'desc'
	];
	let pageSize = $state(20);
	let currentOffset = $state(((openedList.page ?? 1) - 1) * 20);
	let totalCount = $state(0);
	let isLoadingPage = $state(false);
	let expensesFetched = $state(false);
	let expensesLoaded = $state(false);
	let hasLoadedExpensesTab = $state(false);
	let expensesLoadError = $state<string | null>(null);
	let expenseSortBy = $state<'date' | 'amount'>(openedSortBy);
	let expenseSortDir = $state<'asc' | 'desc'>(openedSortDir);

	let vehiclePhotos = $state<Photo[]>([]);
	let isLoadingPhotos = $state(false);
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

	const driversCard = lazyChunk(
		() => import('#lib/components/drivers/DriversCard.svelte'),
		"Couldn't load drivers"
	);
	const balancesCard = lazyChunk(
		() => import('#lib/components/drivers/BalancesCard.svelte'),
		"Couldn't load balances"
	);
	const carSharingCard = lazyChunk(
		() => import('#lib/components/drivers/CarSharingCard.svelte'),
		"Couldn't load car sharing"
	);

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
	let detailsOpen = $state(false);
	let hasOpenedDetails = $state(false);
	let hasOpenedUpload = $state(false);

	const CHARTS_LOAD_ERROR = "Charts couldn't be loaded. Check your connection and reload.";
	const fuelChartLoading = import('#lib/components/charts/FuelEfficiencyTrendChart.svelte');
	const loadSpendCharts = () => import('#lib/components/vehicles/VehicleSpendCharts.svelte');
	const loadExpensesTab = () =>
		Promise.all([
			import('#lib/components/expenses/ExpenseSearchFilters.svelte'),
			import('#lib/components/expenses/ExpensesTable.svelte')
		]);
	const loadOdometerTab = () => import('#lib/components/vehicles/OdometerTab.svelte');
	const loadFinanceTab = () => import('#lib/components/vehicles/FinanceTab.svelte');
	const loadInsuranceTab = () => import('#lib/components/insurance/InsuranceTab.svelte');
	const loadTripsTab = () => import('#lib/components/vehicles/VehicleTripsTab.svelte');
	const loadPeopleTab = () => import('#lib/components/vehicles/PeopleTab.svelte');
	const loadCompareCard = () => import('#lib/components/vehicles/CommunityCompareCard.svelte');
	const loadPhotoCarousel = () => import('#lib/components/vehicles/VehiclePhotoCarousel.svelte');
	const loadActionsMenu = () => import('#lib/components/vehicles/VehicleActionsMenu.svelte');
	const loadOverviewModules = () =>
		Promise.all([
			import('#lib/components/dashboard/NeedsAttentionCard.svelte'),
			import('#lib/components/dashboard/RecentActivityCard.svelte'),
			import('#lib/components/dashboard/dashboard-data.ts'),
			import('#lib/services/reminder-api.ts'),
			import('#lib/services/insurance-api.ts')
		]);

	let searchTerm = $state(openedList.q);
	let filters = $state<ExpenseFilters>({
		...(openedList.startDate && { startDate: openedList.startDate }),
		...(openedList.endDate && { endDate: openedList.endDate }),
		...(openedList.tags.length > 0 && { tags: openedList.tags })
	});
	let expenseCategoryFilter = $state<string>(openedList.category ?? '');
	function listUrlFilters(): ExpenseUrlFilters {
		return {
			category: expenseCategoryFilter || undefined,
			startDate: filters.startDate,
			endDate: filters.endDate,
			tags: [...(filters.tags ?? [])],
			q: searchTerm,
			sort: `${expenseSortBy}-${expenseSortDir}`,
			page: Math.floor(currentOffset / pageSize) + 1
		};
	}
	$effect(() => {
		const wanted = listUrlFilters();
		if (!hasLoadedExpensesTab) return;
		const timer = setTimeout(() => {
			const query = expenseUrlFiltersQuery(wanted, new URLSearchParams(location.search));
			if (query !== location.search) void replaceUrl(new URL(query || '?', location.href));
		}, 300);
		return () => clearTimeout(timer);
	});

	const onThisCar = (row: Expense) => row.vehicleId === vehicleId;
	const backOnThisCar = (row: Expense) => !isDeleteHidden(row) && onThisCar(row);
	let listedIds = $derived(new Set(expenses.map(expense => expense.id)));
	let movedBackListed = $derived(
		movedBackRows(
			listedIds,
			row => backOnThisCar(row) && fitsFirstPage(row, { rows: expenses, totalCount, ...listOrder }),
			listRequestedAt
		)
	);

	let chartSummary = $derived.by(() => {
		const edited = summaryEdits(summaryRequestedAt, expenses);
		const removed = [...expenses.filter(isDeleteHidden), ...edited.before.filter(backOnThisCar)];
		return withRowsInBreakdowns(withoutRowsInBreakdowns(summary, removed), [
			...edited.after.filter(backOnThisCar),
			...pending.saving
		]);
	});

	let fuelEfficiencyData = $derived.by(() => {
		return fuelEfficiencyPoints.map(point => ({
			date: new Date(point.date),
			efficiency: point.efficiency,
			mileage: point.mileage
		}));
	});

	let recentFuelEfficiency = $derived(lastTwelveMonths(fuelEfficiencyData));

	const lastMonth = { from: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), to: new Date() };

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
	let distanceSoFar = $derived(
		vehicleStatsData ? distanceDriven(currentOdometer, vehicle?.initialMileage) : null
	);

	let hasExpenseData = $derived((summary?.expenseCount ?? 0) > 0);
	let showOverviewBody = $derived(
		!(summaryLoadError && !isLoadingStats) && !(summary !== null && !hasExpenseData)
	);

	let hasActiveFilters = $derived(
		checkActiveFilters(searchTerm, filters) || !!expenseCategoryFilter
	);

	let vehicleDisplayName = $derived(vehicle ? getVehicleDisplayName(vehicle) : '');

	let fuelChartTitle = $derived(
		vehicle?.vehicleType === 'electric' ? 'Electric efficiency' : 'Fuel efficiency'
	);
	let fuelChartDescription = $derived.by(() => {
		const units = vehicle?.unitPreferences ?? settingsStore.unitPreferences;
		return `Measured in ${
			vehicle?.vehicleType === 'electric'
				? getElectricEfficiencyLabel(units.distanceUnit, units.chargeUnit)
				: getFuelEfficiencyLabel(units.distanceUnit, units.volumeUnit)
		}`;
	});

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

	let nextUp = $derived(
		attention.map(item => {
			const reminder = vehicleReminders.find(r => `reminder-${r.reminder.id}` === item.id);
			if (!canWrite || reminder?.reminder.type !== 'notification') return item;
			const params = new URLSearchParams({
				vehicleId,
				category: reminder.reminder.expenseCategory ?? 'maintenance',
				description: reminder.reminder.name,
				returnTo: resolve(paramRoutes.vehicle, { id: vehicleId })
			});
			return {
				...item,
				action: { label: 'Log it', href: `${resolve(routes.expenseNew)}?${params}` }
			};
		})
	);

	const pending = usePendingRows({
		match: expense => expense.vehicleId === vehicleId,
		refresh: () =>
			Promise.all([
				hasLoadedExpensesTab
					? fetchExpensesPage(currentOffset, { keepMonthTotals: true })
					: undefined,
				loadSummary(),
				loadOverviewLists()
			]),
		listedIds: () => listedExpenseIds,
		summaryRequestedAt: () => summaryRequestedAt
	});
	let listedExpenseIds = $derived.by(() => {
		const inRecent = new Set(recentList.map(expense => expense.id));
		if (!hasLoadedExpensesTab) return inRecent;
		return new Set(expenses.map(expense => expense.id).filter(id => inRecent.has(id)));
	});
	let syncedRows = $derived(
		recentlySynced().filter(
			row => row.vehicleId === vehicleId && !pending.rows.some(p => p.id === row.id)
		)
	);
	let tabFilters = $derived({
		categories: expenseCategoryFilter.split(',').filter(Boolean),
		startDate: filters.startDate,
		endDate: filters.endDate,
		tags: filters.tags ?? []
	});
	let pendingTabRows = $derived(
		(expensesFetched ? pending.rows : [...pending.rows, ...syncedRows]).filter(row =>
			matchesFilters(row, { ...tabFilters, search: searchTerm })
		)
	);
	let tabListed = $derived(
		expenses.filter(expense =>
			stillInView(expense, row => onThisCar(row) && matchesFilters(row, tabFilters))
		)
	);
	let tabExpenses = $derived(
		currentOffset === 0
			? [
					...pendingTabRows,
					...movedBackListed.filter(row =>
						matchesFilters(row, { ...tabFilters, search: searchTerm })
					),
					...tabListed
				]
			: tabListed
	);
	let tabWaiting = $derived(!expensesLoaded && tabExpenses.length === 0);
	let tabCountLabel = $derived.by(() => {
		const count =
			totalCount +
			pendingTabRows.filter(row => pending.states.get(row.id)?.status !== 'failed').length -
			expenses.filter(isDeleteHidden).length;
		return `${formatNumber(count, 0)} ${count === 1 ? 'expense' : 'expenses'}`;
	});
	const inTab = (row: Expense) => backOnThisCar(row) && matchesFilters(row, tabFilters);
	const matchesSearch = (row: Expense) => matchesFilters(row, { search: searchTerm });
	const searchUnknown = (was: Expense, now: Expense) => {
		if (!searchTerm.trim()) return false;
		if (inTab(was)) return !listedIds.has(was.id) && !matchesSearch(was);
		return inTab(now) && !matchesSearch(now);
	};
	let shownMonthTotals = $derived.by(() => {
		const edits = summaryEdits(monthTotalsRequestedAt, expenses);
		const kept = edits.before.flatMap((was, i) => {
			const now = edits.after[i];
			return now && !searchUnknown(was, now) ? [{ was, now }] : [];
		});
		const saving = pending.saving.filter(row =>
			matchesFilters(row, { ...tabFilters, search: searchTerm })
		);
		const removed = [
			...expenses.filter(isDeleteHidden),
			...kept.map(({ was }) => was).filter(inTab)
		];
		const added = kept.map(({ now }) => now).filter(inTab);
		const withSaving = withPendingByMonth(monthTotals, saving);
		return withPendingByMonth(withPendingByMonth(withSaving, removed, -1), added);
	});

	let firstExpense = $derived(
		summary !== null &&
			!hasExpenseData &&
			(pending.rows.length > 0 || (!recentSettled && syncedRows.length > 0))
	);
	let recentExpenses = $derived(
		[
			...pending.rows,
			...(recentSettled ? recentList.filter(row => stillInView(row, onThisCar)) : syncedRows)
		]
			.slice(0, 3)
			.map(expense => {
				const sync = pending.states.get(expense.id);
				return {
					id: expense.id,
					amount: expense.amount,
					category: expense.category,
					date: new Date(expense.date),
					description: expense.description,
					location: expense.location,
					...(sync && { syncNote: pendingSyncNote(sync) })
				};
			})
	);

	let coverPhotoUrl = $derived.by(() => {
		const cover = vehiclePhotos.find(p => p.isCover);
		if (!cover) return null;
		return vehicleApi.getPhotoThumbnailUrl(vehicleId, cover.id);
	});

	async function loadPage() {
		isLoading = true;
		const vehicleRequest = loadVehicle();
		summarySettled = loadSummary();
		vehicleSettled = vehicleRequest;
		void loadFuelEfficiency();
		void loadVehicleStats();
		void loadOverviewLists();
		await vehicleRequest;
		if (vehicle && isOwner && !showingCachedVehicle) void loadPhotos();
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

	$effect(() => {
		if (activeTab === 'expenses' && !hasLoadedExpensesTab && !isLoading) {
			hasLoadedExpensesTab = true;
			void fetchExpensesPage(currentOffset);
			if (currentOffset > 0) void loadMonthTotals();
		}
	});

	function filterKey(): string {
		return JSON.stringify([
			expenseCategoryFilter,
			filters.startDate ?? '',
			filters.endDate ?? '',
			filters.tags ?? []
		]);
	}

	const expenseListReload = useExpenseListReload({
		ready: () => hasLoadedExpensesTab,
		search: () => searchTerm,
		filterKey,
		reload: () => fetchExpensesPage(0)
	});

	let vehicleSettled: Promise<void> = Promise.resolve();
	let summarySettled: Promise<void> = Promise.resolve();
	let statsError = $state<string | null>(null);

	async function notifyUnlessPageFailed(error: unknown, context: string) {
		await vehicleSettled;
		if (vehicle && !showingCachedVehicle) handleErrorWithNotification(error, context);
		else logLoadFailure(error, context);
	}

	async function loadVehicle() {
		vehicleLoadError = null;
		try {
			vehicle = await vehicleApi.getVehicle(vehicleId);
			showingCachedVehicle = false;
		} catch (error) {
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
		let modules: Awaited<ReturnType<typeof loadOverviewModules>>;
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

	function buildExpenseListParams(offset: number) {
		return {
			limit: pageSize,
			offset,
			...(expenseCategoryFilter && { category: expenseCategoryFilter }),
			...(filters.startDate && { startDate: filters.startDate }),
			...(filters.endDate && { endDate: filters.endDate }),
			...(filters.tags?.length && { tags: filters.tags }),
			...(searchTerm.trim() && { search: searchTerm.trim() }),
			sortBy: expenseSortBy,
			sortDir: expenseSortDir
		};
	}

	const nextMonthTotalsRequest = latest();
	let monthTotals = $state<ReadonlyMap<string, number>>(new Map());
	let monthTotalsRequestedAt = $state<number | undefined>();

	async function loadMonthTotals(keepShown = false) {
		const isCurrent = nextMonthTotalsRequest();
		const requestedAt = Date.now();
		if (!keepShown) monthTotals = new Map();
		const {
			limit: _limit,
			offset: _offset,
			sortBy: _by,
			sortDir: _dir,
			...filtered
		} = buildExpenseListParams(0);
		try {
			const months = await expenseApi.getMonthlyTotals({ vehicleId, ...filtered });
			if (isCurrent()) {
				monthTotals = new Map(months.map(m => [m.month, m.amount]));
				monthTotalsRequestedAt = requestedAt;
			}
		} catch (error) {
			if (!isCurrent()) return;
			monthTotals = new Map();
			logLoadFailure(error, "Couldn't load the month totals");
		}
	}

	async function fetchExpensesPage(offset: number, { keepMonthTotals = false } = {}) {
		isLoadingPage = true;
		expensesLoadError = null;
		const requestedAt = Date.now();
		const params = buildExpenseListParams(offset);
		if (offset === 0) void loadMonthTotals(keepMonthTotals);
		try {
			const result = await expenseApi.getExpensesByVehicle(vehicleId, params);
			const lastOffset =
				(Math.max(1, Math.ceil(result.pagination.totalCount / pageSize)) - 1) * pageSize;
			if (result.data.length === 0 && lastOffset < offset) {
				return await fetchExpensesPage(lastOffset, { keepMonthTotals });
			}
			expenses = result.data;
			listRequestedAt = requestedAt;
			listOrder = { sortBy: params.sortBy, sortDir: params.sortDir };
			totalCount = result.pagination.totalCount;
			currentOffset = offset;
			expensesLoaded = true;
		} catch (error) {
			logLoadFailure(error, "Couldn't load expenses");
			expensesLoadError = userFacingErrorMessage(error);
		} finally {
			isLoadingPage = false;
			expensesFetched = true;
		}
	}

	function handleExpenseSortChange(by: 'date' | 'amount', dir: 'asc' | 'desc') {
		expenseSortBy = by;
		expenseSortDir = dir;
		fetchExpensesPage(0);
	}

	function handleExpenseCategoryChange(category: string) {
		expenseCategoryFilter = category;
		expenseListReload.reloadNow();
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

	async function handleDeleteExpense(_deletedExpense: Expense) {
		const remaining = Math.max(0, totalCount - 1);
		const offset =
			currentOffset >= remaining ? Math.max(0, currentOffset - pageSize) : currentOffset;
		await Promise.all([
			fetchExpensesPage(offset, { keepMonthTotals: true }),
			offset === 0 ? undefined : loadMonthTotals(true),
			loadSummary(),
			loadFuelEfficiency(),
			loadOverviewLists()
		]);
	}

	function handlePageChange(offset: number) {
		fetchExpensesPage(offset);
	}

	function clearFilters() {
		searchTerm = '';
		filters = {};
		expenseCategoryFilter = '';
		expenseListReload.reloadNow();
	}

	let isExporting = $state(false);
	async function handleExportCsv() {
		isExporting = true;
		try {
			await expenseApi.downloadExpensesCsv({
				vehicleId,
				category: expenseCategoryFilter || undefined,
				startDate: filters.startDate,
				endDate: filters.endDate,
				search: searchTerm.trim() || undefined,
				tags: filters.tags?.length ? filters.tags : undefined
			});
		} catch (err) {
			handleErrorWithNotification(err, "Couldn't export expenses");
		} finally {
			isExporting = false;
		}
	}

	async function loadPhotos() {
		isLoadingPhotos = true;
		try {
			const photosResult = await vehicleApi.getPhotos(vehicleId);
			vehiclePhotos = photosResult.data;
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't load photos");
		} finally {
			isLoadingPhotos = false;
		}
	}

	function handlePhotoUploadComplete(photo: Photo) {
		vehiclePhotos = [...vehiclePhotos, photo];
	}

	async function handleDeletePhoto(photoId: string) {
		try {
			await vehicleApi.deletePhoto(vehicleId, photoId);
			vehiclePhotos = vehiclePhotos.filter(p => p.id !== photoId);
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't delete the photo");
		}
	}

	async function handleSetCover(photoId: string) {
		try {
			const updated = await vehicleApi.setCoverPhoto(vehicleId, photoId);
			vehiclePhotos = vehiclePhotos.map(p => ({
				...p,
				isCover: p.id === updated.id
			}));
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't set the cover photo");
		}
	}
</script>

{#snippet fuelChartPlaceholder(error: string | null)}
	<Card.Root>
		<Card.Header>
			<Card.Title level={3} class="wrap-anywhere">{fuelChartTitle}</Card.Title>
			<Card.Description>{fuelChartDescription}</Card.Description>
		</Card.Header>
		<Card.Content>
			{#if error}
				<div class="flex h-[280px] flex-col items-center justify-center gap-1 text-center">
					<h4 class="font-medium">Couldn't load the chart</h4>
					<p class="text-sm text-muted-foreground">{error}</p>
				</div>
			{:else}
				<Skeleton class="w-full" style="height: 280px" />
			{/if}
		</Card.Content>
	</Card.Root>
{/snippet}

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

<svelte:head>
	<title>{vehicleDisplayName || 'Vehicle'} - VROOM Car Tracker</title>
	<meta name="description" content="Vehicle details and expense tracking" />
</svelte:head>

{#if isLoading}
	<div class="space-y-6" data-testid="vehicle-page-skeleton">
		<div class="flex items-center gap-3">
			<Skeleton class="h-10 w-10 shrink-0 rounded-md" />
			<div class="min-w-0">
				<div class="flex h-9 flex-col justify-center gap-1 lg:h-12 max-sm:short:h-[4.5rem]">
					<Skeleton class="h-8 w-48" />
					<Skeleton class="hidden h-8 w-24 max-sm:short:block" />
				</div>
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
					{coverPhotoUrl}
					odometer={vehicleStatsData ? currentOdometer : null}
					odometerLoading={isLoadingVehicleStats && vehicleStatsData === null}
					{distanceUnit}
				/>
			</div>
			<div class="flex shrink-0 items-center gap-2">
				{#if (canEditVehicle || offersShare || canAddReminder || offersArchive) && !showingCachedVehicle}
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
		{#if managesSharing && !showingCachedVehicle && hasOpenedShare}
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
				class="outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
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
					{#if summaryLoadError && !isLoadingStats}
						<LoadErrorCard
							title="Couldn't load the expense summary"
							message={summaryLoadError}
							onRetry={loadSummary}
						/>
					{:else if firstExpense && !overviewCardsFailed}
						{#if overviewCards}
							{@const [, { default: RecentActivityCard }] = overviewCards}
							<RecentActivityCard
								title="Recent expenses"
								expenses={recentExpenses}
								onSeeAll={seeAllExpenses}
							/>
						{:else}
							<div class="space-y-1 py-4" data-testid="first-expense-loading">
								<Skeleton class="h-4 w-32" />
								<Skeleton class="h-3 w-48" />
							</div>
						{/if}
					{:else if summary && !hasExpenseData}
						<EmptyState>
							{#snippet icon()}
								<FileText class="h-12 w-12 text-muted-foreground mb-4" />
							{/snippet}
							{#snippet title()}
								{COMMON_MESSAGES.NO_EXPENSES}
							{/snippet}
							{#snippet description()}
								Start tracking expenses for this vehicle to see insights and trends
							{/snippet}
							{#snippet action()}
								{#if canWrite}
									<Button href={addExpenseHref}>
										<Plus class="h-4 w-4 mr-2" />
										Add expense
									</Button>
								{/if}
							{/snippet}
						</EmptyState>
					{:else}
						<CostPerMileHero
							{summary}
							distance={distanceSoFar}
							distanceLoading={isLoadingVehicleStats && vehicleStatsData === null && !statsError}
							distanceError={vehicleStatsData === null ? statsError : null}
							onRetryDistance={loadVehicleStats}
							{distanceUnit}
							name={vehicleDisplayName}
							logMileageHref={canLogMileage
								? resolve(paramRoutes.vehicleOdometerNew, { id: vehicleId })
								: undefined}
						/>
					{/if}

					{#if showOverviewBody}
						<FuelEfficiencyStatsCard
							{vehicleId}
							{vehicleStatsData}
							{isLoadingStats}
							{yearStats}
							trendLoading={isLoadingFuelEfficiency}
							unitPreferences={vehicle?.unitPreferences}
							vehicleType={vehicle?.vehicleType}
							trend={fuelEfficiencyData}
						>
							{#snippet chart(average: number | null)}
								{#await fuelChartLoading}
									{@render fuelChartPlaceholder(null)}
								{:then { default: FuelEfficiencyTrendChart }}
									<FuelEfficiencyTrendChart
										data={recentFuelEfficiency}
										fuelType={vehicle?.vehicleType || 'gas'}
										unitPreferences={vehicle?.unitPreferences}
										isLoading={isLoadingFuelEfficiency}
										level={3}
										referenceLines={average === null
											? []
											: [{ value: average, label: '12-month average' }]}
									/>
								{:catch}
									{@render fuelChartPlaceholder(CHARTS_LOAD_ERROR)}
								{/await}
							{/snippet}
						</FuelEfficiencyStatsCard>
					{/if}

					{#if belowFold}
						{#if overviewCards}
							{@const [{ default: NeedsAttentionCard }, { default: RecentActivityCard }] =
								overviewCards}
							{#if attentionSettled}
								<NeedsAttentionCard title="Next up" items={nextUp} />
							{/if}
							{#if showOverviewBody && recentExpenses.length > 0}
								<RecentActivityCard
									title="Recent expenses"
									expenses={recentExpenses}
									totalCount={recentSettled ? recentTotal + pending.saving.length : undefined}
									onSeeAll={seeAllExpenses}
								/>
							{/if}
						{/if}
						{#if overviewCardsFailed}
							<p class="text-sm text-muted-foreground" data-testid="overview-cards-load-error">
								Couldn't load Next up and recent expenses. Reload the page to try again.
							</p>
						{:else if showOverviewBody && recentFailed}
							<p class="text-sm text-muted-foreground" data-testid="recent-expenses-load-error">
								Couldn't load recent expenses. They're on the Expenses tab.
							</p>
						{/if}

						{#if showOverviewBody}
							{#if !showingCachedVehicle}
								{#await loadCompareCard() then { default: CommunityCompareCard }}
									<CommunityCompareCard
										{vehicle}
										{isOwner}
										onVehicleUpdated={updated => {
											if (vehicle) vehicle = { ...vehicle, catalogModelId: updated.catalogModelId };
										}}
									/>
								{:catch}
									<p
										class="text-sm text-muted-foreground"
										data-testid="community-compare-load-error"
									>
										Couldn't load community comparisons. Reload the page to try again.
									</p>
								{/await}
							{/if}
						{/if}

						{#if vehicle.carShare?.enabled}
							{#await driversCard.promise then { default: DriversCard }}
								<DriversCard {vehicleId} {distanceUnit} from={lastMonth.from} to={lastMonth.to} />
							{:catch}
								<LoadErrorCard
									compact
									title="Couldn't load drivers"
									message={driversCard.message}
									onRetry={driversCard.retry}
									onRecovered={focusTitleIn}
								/>
							{/await}
							{#await balancesCard.promise then { default: BalancesCard }}
								<BalancesCard {vehicleId} from={lastMonth.from} to={lastMonth.to} />
							{:catch}
								<LoadErrorCard
									compact
									title="Couldn't load balances"
									message={balancesCard.message}
									onRetry={balancesCard.retry}
									onRecovered={focusTitleIn}
								/>
							{/await}
						{/if}

						{#if vehicle.carShare?.manage}
							{@const enabled = vehicle.carShare.enabled}
							{#await carSharingCard.promise then { default: CarSharingCard }}
								<CarSharingCard {vehicleId} {enabled} />
							{:catch}
								<LoadErrorCard
									compact
									title="Couldn't load car sharing"
									message={carSharingCard.message}
									onRetry={carSharingCard.retry}
									onRecovered={focusTitleIn}
								/>
							{/await}
						{/if}

						<Collapsible
							bind:open={detailsOpen}
							onOpenChange={open => {
								if (open) hasOpenedDetails = true;
							}}
							class="rounded-xl border bg-card"
						>
							<CollapsibleTrigger
								class="flex min-h-12 w-full items-center gap-2 rounded-xl px-4 text-left text-sm font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:px-6"
							>
								<ChevronRight
									class="h-4 w-4 shrink-0 transition-transform {detailsOpen ? 'rotate-90' : ''}"
									aria-hidden="true"
								/>
								Details and photos
							</CollapsibleTrigger>
							<CollapsibleContent class="space-y-6 border-t p-4 sm:p-6">
								{#if hasOpenedDetails}
									<VehicleInfoCard {vehicle} {isOwner} />
									{#await loadPhotoCarousel()}
										<Skeleton class="h-48 w-full rounded-xl" />
									{:then { default: VehiclePhotoCarousel }}
										<VehiclePhotoCarousel
											{vehicleId}
											photos={vehiclePhotos}
											{isOwner}
											isLoading={isLoadingPhotos}
											onUpload={openUpload}
											onDelete={handleDeletePhoto}
											onSetCover={handleSetCover}
										/>
									{:catch}
										<p class="text-sm text-muted-foreground" role="alert">
											Photos couldn't be loaded. Check your connection and reload.
										</p>
									{/await}
								{/if}
							</CollapsibleContent>
						</Collapsible>
					{/if}
				</TabsContent>

				<TabsContent value="expenses" class="space-y-6">
					{#if visitedTabs['expenses']}
						{#await loadExpensesTab()}
							{@render tabLoading()}
						{:then [{ default: ExpenseSearchFilters }, { default: ExpensesTable }]}
							<ExpenseSearchFilters
								{searchTerm}
								bind:filters
								{expenses}
								category={expenseCategoryFilter}
								sort={`${expenseSortBy}-${expenseSortDir}`}
								resultCount={totalCount}
								onSearchChange={v => (searchTerm = v)}
								onCategoryChange={handleExpenseCategoryChange}
								onSortChange={s => {
									const [by, dir] = s.split('-') as ['date' | 'amount', 'asc' | 'desc'];
									handleExpenseSortChange(by, dir);
								}}
								onClearFilters={clearFilters}
							/>

							<section aria-labelledby="vehicle-expenses-heading" class="space-y-3">
								<div class="flex items-center justify-between gap-3">
									<h2 class="text-base font-semibold" id="vehicle-expenses-heading">
										{tabWaiting ? 'Expenses' : tabCountLabel}
									</h2>
									{#if totalCount > 0 && isOwner}
										<Button
											variant="outline"
											size="sm"
											onclick={handleExportCsv}
											disabled={isExporting}
										>
											<Download class="mr-2 h-4 w-4" />
											{isExporting ? 'Exporting…' : 'Export CSV'}
										</Button>
									{/if}
								</div>
								<div>
									{#if expensesLoadError && !isLoadingPage}
										<LoadErrorCard
											compact
											title="Couldn't load expenses"
											message={expensesLoadError}
											onRetry={() => fetchExpensesPage(currentOffset)}
										/>
									{:else if tabWaiting}
										<div
											class="divide-y"
											role="status"
											aria-label="Loading expenses"
											data-testid="expenses-tab-loading"
										>
											{#each Array(3) as _, i (i)}
												<div class="flex items-center justify-between gap-3 py-4">
													<div class="space-y-1">
														<Skeleton class="h-4 w-32" />
														<Skeleton class="h-3 w-48" />
													</div>
													<Skeleton class="h-5 w-16" />
												</div>
											{/each}
										</div>
									{:else}
										<ExpensesTable
											openGroupsId="car-expenses-open-groups"
											expenses={tabExpenses}
											vehicles={vehicle ? [vehicle] : []}
											pendingStates={pending.states}
											showVehicleColumn={false}
											{canWrite}
											returnTo={returnHere}
											onDelete={handleDeleteExpense}
											emptyTitle={COMMON_MESSAGES.NO_EXPENSES}
											emptyDescription="Start tracking expenses for this vehicle"
											emptyActionLabel="Add expense"
											emptyActionHref={addExpenseHref}
											scrollHeight={SCROLL_HEIGHTS.TABLE_DEFAULT}
											onClearFilters={clearFilters}
											{hasActiveFilters}
											{totalCount}
											{currentOffset}
											{pageSize}
											{isLoadingPage}
											onPageChange={handlePageChange}
											activeSortBy={expenseSortBy}
											activeSortDir={expenseSortDir}
											onSortChange={handleExpenseSortChange}
											activeCategory={expenseCategoryFilter}
											onCategoryChange={handleExpenseCategoryChange}
											monthTotals={shownMonthTotals}
											monthHeadingLevel={4}
											ledger
										/>
									{/if}
								</div>
							</section>
						{:catch}
							{@render tabLoadError()}
						{/await}
						{#if hasExpenseData}
							{#await loadSpendCharts()}
								<Skeleton class="h-[4.25rem] w-full rounded-lg" />
							{:then { default: VehicleSpendCharts }}
								<VehicleSpendCharts
									summary={chartSummary}
									loaded={summary !== null}
									isLoading={isLoadingStats}
								/>
							{:catch}
								<div class="rounded-lg border bg-card px-4 py-3">
									<h3 class="font-semibold">More detail</h3>
									<p class="text-sm text-muted-foreground">{CHARTS_LOAD_ERROR}</p>
								</div>
							{/await}
						{/if}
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
					onUploadComplete={result => handlePhotoUploadComplete(result as Photo)}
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
