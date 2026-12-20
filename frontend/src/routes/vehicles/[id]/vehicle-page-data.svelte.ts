import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { routes } from '#lib/routes.ts';
import type { AttentionItem } from '#lib/components/dashboard/dashboard-data.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import { analyticsApi } from '#lib/services/analytics-api.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { cachedReads, onlineStatus } from '#lib/stores/offline.svelte.ts';
import type {
	Expense,
	ExpenseSummary,
	FuelEfficiencyPoint,
	ReminderWithVehicles,
	Vehicle,
	VehicleStats
} from '#lib/types/index.ts';
import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
import {
	ApiError,
	handleErrorWithNotification,
	logLoadFailure,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import { formatDate } from '#lib/utils/formatters.ts';
import { twelveMonthWindowStart } from '#lib/utils/fuel-economy.ts';
import { latest } from '#lib/utils/latest-request.ts';
import { loadCachedVehicles } from '#lib/utils/offline-owner.ts';
import { getDistanceUnitLabel } from '#lib/utils/units.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
import { loadOverviewModules, type OverviewModules } from './VehicleOverviewTab.svelte';

const selectedStatsPeriod: TimePeriod = 'all';

export function useVehiclePageData(getVehicleId: () => string, onOwnVehicleLoaded: () => void) {
	let isLoading = $state(true);
	let vehicleLoadError = $state<string | null>(null);
	let isLoadingSummary = $state(false);
	let isLoadingVehicleStats = $state(false);
	const isLoadingStats = $derived(isLoadingSummary || isLoadingVehicleStats);
	let vehicle = $state<Vehicle | null>(null);
	let showingCachedVehicle = $state(false);
	let vehicleStatsData = $state<VehicleStats | null>(null);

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

	const distanceUnit = $derived(
		vehicle?.unitPreferences?.distanceUnit ?? settingsStore.unitPreferences.distanceUnit
	);
	const currentOdometer = $derived(
		vehicle
			? resolveCurrentOdometer(
					vehicleStatsData?.currentOdometer,
					vehicleStatsData?.currentMileage,
					vehicle.initialMileage
				)
			: null
	);
	const hasExpenseData = $derived((summary?.expenseCount ?? 0) > 0);
	const vehicleDisplayName = $derived(vehicle ? getVehicleDisplayName(vehicle) : '');
	const fuelChartTitle = $derived(
		vehicle?.vehicleType === 'electric' ? 'Electric efficiency' : 'Fuel efficiency'
	);
	const isOwner = $derived(!vehicle?.sharedAccess);
	const cachedSince = $derived(
		isLoading || !vehicle || showingCachedVehicle ? null : cachedReads.since
	);
	const savedOnly = $derived(showingCachedVehicle || cachedReads.since !== null);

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
			onOwnVehicleLoaded();
		}
		isLoading = false;
	}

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
		const loaded = await vehicleApi.getVehicle(getVehicleId());
		if (run < vehicleShown) return;
		vehicleShown = run;
		vehicle = loaded;
		showingCachedVehicle = false;
	}

	function onVehicleUpdated(updated: Vehicle) {
		vehicleShown = ++vehicleFetches;
		if (vehicle) vehicle = { ...vehicle, ...updated };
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
			const vehicleId = getVehicleId();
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
				vehicleId: getVehicleId(),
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
		void vehicleApi.getVehicleStats(getVehicleId(), '1y').then(
			loaded => {
				if (isCurrent()) yearStats = loaded;
			},
			error => {
				if (isCurrent()) logLoadFailure(error, "Couldn't load the last 12 months of fuel stats");
			}
		);
		try {
			const result = await analyticsApi.getFuelEfficiency({
				vehicleId: getVehicleId(),
				since: twelveMonthWindowStart()
			});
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
			.getExpensesByVehicle(getVehicleId(), {
				limit: 3,
				offset: 0,
				sortBy: 'date',
				sortDir: 'desc'
			})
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
		const vehicleId = getVehicleId();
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

	async function loadVehicleStats() {
		const isCurrent = nextVehicleStatsRequest();
		isLoadingVehicleStats = true;
		try {
			const loaded = await vehicleApi.getVehicleStats(getVehicleId(), selectedStatsPeriod);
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

	return {
		get isLoading() {
			return isLoading;
		},
		get vehicleLoadError() {
			return vehicleLoadError;
		},
		get isLoadingStats() {
			return isLoadingStats;
		},
		get vehicle() {
			return vehicle;
		},
		get showingCachedVehicle() {
			return showingCachedVehicle;
		},
		get vehicleStatsData() {
			return vehicleStatsData;
		},
		get isLoadingVehicleStats() {
			return isLoadingVehicleStats;
		},
		get statsError() {
			return statsError;
		},
		get summary() {
			return summary;
		},
		get summaryRequestedAt() {
			return summaryRequestedAt;
		},
		get summaryLoadError() {
			return summaryLoadError;
		},
		get fuelEfficiencyPoints() {
			return fuelEfficiencyPoints;
		},
		get isLoadingFuelEfficiency() {
			return isLoadingFuelEfficiency;
		},
		get yearStats() {
			return yearStats;
		},
		get vehicleReminders() {
			return vehicleReminders;
		},
		get attention() {
			return attention;
		},
		get overviewCards() {
			return overviewCards;
		},
		get overviewCardsFailed() {
			return overviewCardsFailed;
		},
		get recentList() {
			return recentList;
		},
		get recentTotal() {
			return recentTotal;
		},
		get recentFailed() {
			return recentFailed;
		},
		get recentSettled() {
			return recentSettled;
		},
		get attentionSettled() {
			return attentionSettled;
		},
		get distanceUnit() {
			return distanceUnit;
		},
		get currentOdometer() {
			return currentOdometer;
		},
		get hasExpenseData() {
			return hasExpenseData;
		},
		get vehicleDisplayName() {
			return vehicleDisplayName;
		},
		get fuelChartTitle() {
			return fuelChartTitle;
		},
		get isOwner() {
			return isOwner;
		},
		get cachedSince() {
			return cachedSince;
		},
		get savedOnly() {
			return savedOnly;
		},
		loadPage,
		fetchVehicle,
		onVehicleUpdated,
		loadVehicle,
		loadSummary,
		loadOverviewLists,
		loadVehicleStats,
		onExpenseDeleted
	};
}
