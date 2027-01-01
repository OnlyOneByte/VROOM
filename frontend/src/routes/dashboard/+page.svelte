<script lang="ts">
	import { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import { pendingSyncNote } from '#lib/utils/sync/pending-rows.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { onDestroy, onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { goto } from '$app/navigation';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { routes } from '#lib/routes.ts';
	import { Plus, Check, ListChecks } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { gotoWithQuery } from '#lib/utils/navigation.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import ChartCard from '#lib/components/charts/ChartCard.svelte';
	import DashboardHero from '#lib/components/dashboard/DashboardHero.svelte';
	import NeedsAttentionCard from '#lib/components/dashboard/NeedsAttentionCard.svelte';
	import VehicleRowsCard from '#lib/components/dashboard/VehicleRowsCard.svelte';
	import RecentActivityCard from '#lib/components/dashboard/RecentActivityCard.svelte';
	import RecurringCostCard from '#lib/components/dashboard/RecurringCostCard.svelte';
	import SharedWithMeCard from '#lib/components/dashboard/SharedWithMeCard.svelte';
	import SharingUpdatesCard from '#lib/components/dashboard/SharingUpdatesCard.svelte';
	import {
		loadPeriodSpend,
		sharedSummary,
		type PeriodData,
		type SharedSummary
	} from '#lib/components/dashboard/period-spend.ts';
	import {
		attentionItems,
		currencyByVehicle,
		periodSpendIn,
		highestMonth,
		PERIOD_PHRASES,
		RUNNING_CATEGORIES,
		type VehicleRow
	} from '#lib/components/dashboard/dashboard-data.ts';
	import {
		handleErrorWithNotification,
		logLoadFailure,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import { latest } from '#lib/utils/latest-request.ts';
	import { formatCurrency, formatDate, formatDateWith } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import {
		getPowertrainLabel,
		getVehicleDisplayName,
		getVehicleMetaName
	} from '#lib/utils/vehicle-helpers.ts';
	import { vehicleKindNote } from '#lib/utils/vehicle-kind.ts';
	import { IsMobile } from '#lib/hooks/is-mobile.svelte.ts';
	import { costBucketColor } from '#lib/utils/cost-bucket.ts';
	import { buildChartConfig } from '#lib/utils/chart-colors.ts';
	import {
		formatCurrencyAxis,
		isInProgressPeriod,
		parseMonthToDate
	} from '#lib/utils/chart-formatters.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { warmVehiclePages } from '#lib/utils/warm-vehicle-pages.ts';
	import { expenseApi } from '#lib/services/expense-api.ts';
	import { reminderApi } from '#lib/services/reminder-api.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { analyticsApi } from '#lib/services/analytics-api.ts';
	import { shareApi } from '#lib/services/share-api.ts';
	import { pendingInvitations } from '#lib/utils/share-helpers.ts';
	import type {
		AnalyticsQueryResponse,
		DistanceUnit,
		Expense,
		InsurancePolicy,
		ReceivedShare,
		RecurringCostSummary,
		ReminderWithVehicles,
		ShareNotification,
		Vehicle
	} from '#lib/types/index.ts';
	import type { TimePeriod } from '#lib/constants/time-periods.ts';
	import { page } from '$app/state';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import CachedDataNotice from '#lib/components/sync/CachedDataNotice.svelte';
	import { replaceQuery } from '#lib/utils/url-state.ts';

	const TREND_TITLE = m.dash_trend_title();
	const TREND_DESCRIPTION = m.dash_trend_description();
	const RECENT_COUNT = 4;
	const SLOT = '\u0001';
	const photoHint = m.dash_photo_hint({ link: SLOT }).split(SLOT);

	const chartModules = import('#lib/components/charts/index.ts');
	chartModules.catch(() => undefined);

	let isLoading = $state(true);
	let isUpdatingPeriod = $state(false);
	let loadError = $state<string | null>(null);
	const periodParam = page.url.searchParams.get('period') as TimePeriod | null;
	let period = $state<TimePeriod>(
		periodParam && Object.hasOwn(PERIOD_PHRASES, periodParam) ? periodParam : '30d'
	);
	let shownPeriod = $state<TimePeriod>('30d');

	let vehicles = $state<Vehicle[]>([]);
	let ownExpenseCount = $state(0);
	let periodData = $state<PeriodData>({ summaries: [], shared: [], perDistance: null });
	let pendingShared = $state<string[]>([]);
	let fillGeneration = 0;
	let recentExpensesList = $state<Expense[]>([]);
	let remindersList = $state<ReminderWithVehicles[]>([]);
	let policies = $state<InsurancePolicy[]>([]);
	let invitations = $state<ReceivedShare[]>([]);
	let invitationsError = $state<string | null>(null);
	let waitingInvitations = $derived(pendingInvitations(invitations));
	let sharingUpdates = $state<ShareNotification[]>([]);
	let sharingUpdatesError = $state<string | null>(null);
	let shownUpdates = $derived(
		sharingUpdates.filter(
			n => !(n.kind === 'invited' && waitingInvitations.some(i => i.vehicleId === n.vehicleId))
		)
	);
	let recurringCost = $state<RecurringCostSummary>({ count: 0, monthlyTotal: 0 });
	let runningByMonth = $state<AnalyticsQueryResponse | null>(null);
	let trendFailed = $state(false);

	let ownedVehicles = $derived(vehicles.filter(v => !v.sharedAccess));
	let sharedVehicles = $derived(vehicles.filter(v => v.sharedAccess));
	let spendPending = $derived(
		period !== shownPeriod ? sharedVehicles.map(v => v.id) : pendingShared
	);
	let sharedPending = $derived(spendPending.length > 0);
	let hasLoaded = $state(false);
	let cachedSince = $derived(hasLoaded && !isLoading && !loadError ? cachedReads.since : null);
	onDestroy(cachedReads.show());
	const isNarrow = new IsMobile(1024);
	let showActions = $derived(hasLoaded && !loadError);
	let canLogFillup = $derived(showActions && ownedVehicles.length > 0);
	let noVehicles = $derived(hasLoaded && !loadError && vehicles.length === 0);
	let needsFirstExpense = $derived(
		hasLoaded && !loadError && ownedVehicles.length > 0 && ownExpenseCount === 0
	);
	let onboardingSteps = $derived([
		{ label: m.dash_step_add_vehicle(), done: ownedVehicles.length > 0 },
		{ label: m.dash_step_log_expense(), done: false },
		{ label: m.dash_step_see_cost(), done: false }
	]);
	let currentStep = $derived(onboardingSteps.findIndex(step => !step.done));
	$effect(() => {
		if (!hasLoaded || loadError) return;
		const ready = !noVehicles && !needsFirstExpense;
		void import('#lib/utils/pwa-invite.ts').then(
			invite => invite.recordAccountReady(ready),
			() => undefined
		);
	});
	let hasPhotoStorage = $state<boolean | null>(null);
	$effect(() => {
		if (!noVehicles && !needsFirstExpense) return;
		import('#lib/services/provider-api.ts')
			.then(({ providerApi }) => providerApi.getProviders('storage'))
			.then(
				providers => (hasPhotoStorage = providers.length > 0),
				() => (hasPhotoStorage = null)
			);
	});

	let explainNoPerDistance = $derived.by(() => {
		if (!periodData.perDistance) return false;
		const owned = new Set(ownedVehicles.map(v => v.id));
		return vehicleRows.some(row => owned.has(row.id) && row.runningPerDistance === null);
	});
	let spend = $derived(periodSpendIn(periodData, settingsStore.settings?.currencyUnit ?? 'USD'));
	let vehicleCurrencies = $derived(currencyByVehicle(periodData));
	let distanceUnit = $derived<DistanceUnit>(settingsStore.unitPreferences.distanceUnit);
	let distanceLabel = $derived(getDistanceUnitLabel(distanceUnit, true));

	let vehicleRows = $derived.by((): VehicleRow[] => {
		const perVehicle = new Map(
			(periodData.perDistance?.series ?? []).map(series => [series.key, series.values[0] ?? null])
		);
		return vehicles.map(v => {
			const notes = [
				vehicleKindNote(v.vehicleKind),
				getVehicleMetaName(v),
				getPowertrainLabel(v.vehicleType),
				v.financing?.isActive ? m.dash_financed() : null,
				v.sharedAccess ? m.dash_shared_by({ name: v.sharedAccess.sharedBy }) : null
			].filter(Boolean);
			return {
				id: v.id,
				name: getVehicleDisplayName(v),
				detail: notes.join(' · '),
				spend: spend.byVehicle.get(v.id) ?? 0,
				runningPerDistance: perVehicle.get(v.id) ?? null,
				currency: vehicleCurrencies.get(v.id) ?? v.ownerCurrency,
				runningCurrency: v.ownerCurrency
			};
		});
	});

	let monthlyRunning = $derived(
		(runningByMonth?.buckets ?? []).map((bucket, i) => ({
			date: parseMonthToDate(bucket),
			amount: runningByMonth?.series[0]?.values[i] ?? 0
		}))
	);
	let peakMonth = $derived(highestMonth(monthlyRunning));
	let trendData = $derived(monthlyRunning.map(m => ({ month: m.date, amount: m.amount })));
	let trendPartial = $derived(monthlyRunning.find(m => isInProgressPeriod(m.date, 'month'))?.date);
	let trendTicks = $derived(
		trendData.map(m => m.month).filter((_, i) => (trendData.length - 1 - i) % 2 === 0)
	);
	const shortMonth = (v: Date) => formatDateWith(v, { month: 'short' });
	const trendSeries = [
		{ key: 'amount', label: m.dash_trend_series(), color: costBucketColor('energy') }
	];
	const trendConfig = buildChartConfig(trendSeries);
	let trendInsight = $derived(
		peakMonth
			? m.dash_trend_highest({
					month: formatDateWith(peakMonth.date, { month: 'long', year: 'numeric' }),
					amount: formatCurrency(peakMonth.amount)
				})
			: ''
	);

	const pending = usePendingRows({
		match: () => true,
		refresh: () =>
			expenseApi.getAllExpenses({ limit: RECENT_COUNT }).then(
				response => {
					recentExpensesList = response.data;
				},
				error => logLoadFailure(error, "Couldn't refresh recent expenses")
			),
		listedIds: () => listedExpenseIds
	});
	let listedExpenseIds = $derived(new Set(recentExpensesList.map(expense => expense.id)));

	let recentExpenses = $derived.by(() => {
		const names = new Map(vehicles.map(v => [v.id, getVehicleDisplayName(v)]));
		const currencies = new Map(vehicles.map(v => [v.id, v.ownerCurrency]));
		return [...pending.rows, ...recentExpensesList].slice(0, 4).map(e => {
			const sync = pending.states.get(e.id);
			return {
				id: e.id,
				amount: e.amount,
				category: e.category,
				date: new Date(e.date),
				description: e.description,
				location: e.location,
				vehicleName: names.get(e.vehicleId) || m.dash_unknown_vehicle(),
				currency: currencies.get(e.vehicleId),
				...(sync && { syncNote: pendingSyncNote(sync), syncFailed: sync.status === 'failed' })
			};
		});
	});

	let attention = $derived.by(() => {
		const names = new Map(vehicles.map(v => [v.id, getVehicleDisplayName(v)]));
		const units = new Map(vehicles.map(v => [v.id, v.unitPreferences?.distanceUnit]));
		return attentionItems(
			remindersList,
			policies,
			id => names.get(id),
			formatDate,
			Date.now(),
			id => getDistanceUnitLabel(units.get(id) ?? settingsStore.unitPreferences.distanceUnit, true)
		);
	});

	onMount(loadDashboardData);

	$effect(() => {
		if (authStore.user?.setupPending) void goto(resolve(routes.setup), { replace: true });
	});

	const nextPeriodRequest = latest();

	function monthsAgoSeconds(months: number): number {
		const now = new Date();
		return Math.floor(new Date(now.getFullYear(), now.getMonth() - months, 1).getTime() / 1000);
	}

	async function fetchInvitations(): Promise<{ list: ReceivedShare[]; error: string | null }> {
		try {
			return { list: await shareApi.listReceived(), error: null };
		} catch (error) {
			logLoadFailure(error, "Couldn't load your invitations");
			return { list: [], error: userFacingErrorMessage(error) };
		}
	}

	async function retryInvitations() {
		const result = await fetchInvitations();
		invitations = result.list;
		invitationsError = result.error;
	}

	async function fetchSharingUpdates(): Promise<{
		list: ShareNotification[];
		error: string | null;
	}> {
		try {
			return { list: await shareApi.listNotifications(), error: null };
		} catch (error) {
			logLoadFailure(error, "Couldn't load your sharing updates");
			return { list: [], error: userFacingErrorMessage(error) };
		}
	}

	async function retrySharingUpdates() {
		const result = await fetchSharingUpdates();
		sharingUpdates = result.list;
		sharingUpdatesError = result.error;
	}

	function dropInvitation(share: ReceivedShare) {
		invitations = invitations.filter(s => s.id !== share.id);
		sharingUpdates = sharingUpdates.filter(
			n => !(n.kind === 'invited' && n.vehicleId === share.vehicleId)
		);
	}

	async function loadDashboardData() {
		isLoading = true;
		isUpdatingPeriod = false;
		loadError = null;
		cachedReads.reset();
		const isCurrentPeriod = nextPeriodRequest();
		const selected = period;
		try {
			const [
				loadedVehicles,
				loadedExpenseCount,
				recentResponse,
				loadedReminders,
				loadedRecurringCost,
				loadedPolicies,
				loadedInvitations,
				loadedSharingUpdates,
				ownedPeriod,
				loadedRunningByMonth
			] = await Promise.all([
				vehicleApi.getVehicles({ includeShared: true }),
				expenseApi.getExpenseCount(),
				expenseApi.getAllExpenses({ limit: RECENT_COUNT }),
				reminderApi.list().catch(() => [] as ReminderWithVehicles[]),
				reminderApi.getRecurringCost().catch(() => ({ count: 0, monthlyTotal: 0 })),
				insuranceApi.getAllPolicies().catch(() => [] as InsurancePolicy[]),
				fetchInvitations(),
				fetchSharingUpdates(),
				loadPeriodSpend(selected, []),
				analyticsApi
					.query({
						metric: 'cost',
						interval: 'month',
						groupBy: 'none',
						include: 'all',
						categories: RUNNING_CATEGORIES,
						start: monthsAgoSeconds(11)
					})
					.catch(() => null)
			]);
			vehicles = loadedVehicles;
			warmVehiclePages(loadedVehicles);
			ownExpenseCount = loadedExpenseCount;
			if (isCurrentPeriod()) {
				showPeriod(
					selected,
					ownedPeriod,
					requestSharedSummaries(
						selected,
						loadedVehicles.filter(v => v.sharedAccess)
					)
				);
			}
			recentExpensesList = recentResponse.data;
			remindersList = loadedReminders;
			recurringCost = loadedRecurringCost;
			policies = loadedPolicies;
			invitations = loadedInvitations.list;
			invitationsError = loadedInvitations.error;
			sharingUpdates = loadedSharingUpdates.list;
			sharingUpdatesError = loadedSharingUpdates.error;
			runningByMonth = loadedRunningByMonth;
			trendFailed = loadedRunningByMonth === null;
			hasLoaded = true;
		} catch (error) {
			loadError = userFacingErrorMessage(error);
			logLoadFailure(error, "Couldn't load the dashboard");
		} finally {
			isLoading = false;
		}
	}

	interface SharedRequest {
		vehicleId: string;
		row: Promise<SharedSummary | null>;
	}

	function requestSharedSummaries(selected: TimePeriod, shared: Vehicle[]): SharedRequest[] {
		return shared.map(vehicle => ({
			vehicleId: vehicle.id,
			row: sharedSummary(selected, vehicle)
		}));
	}

	function showPeriod(shown: TimePeriod, owned: PeriodData, requests: SharedRequest[]) {
		const generation = ++fillGeneration;
		const arrived: (SharedSummary | null)[] = requests.map(() => null);
		periodData = { ...owned, shared: [] };
		shownPeriod = shown;
		pendingShared = requests.map(request => request.vehicleId);
		requests.forEach((request, index) => {
			void request.row.then(row => {
				if (generation !== fillGeneration) return;
				arrived[index] = row;
				periodData = { ...periodData, shared: arrived.filter(found => found !== null) };
				pendingShared = pendingShared.filter(id => id !== request.vehicleId);
			});
		});
	}

	function logExpense(category?: string) {
		const query: Record<string, string> = { returnTo: routes.dashboard };
		if (category) query['category'] = category;
		if (ownedVehicles.length === 1) {
			query['vehicleId'] = ownedVehicles[0]!.id;
		}
		gotoWithQuery(resolve(routes.expenseNew), query);
	}

	const handleLogFillup = () => logExpense('fuel');

	const writePeriod = (shown: TimePeriod) =>
		void replaceQuery({ period: shown === '30d' ? null : shown });

	async function handlePeriodChange(next: TimePeriod) {
		period = next;
		writePeriod(next);
		isUpdatingPeriod = true;
		const isCurrent = nextPeriodRequest();
		const owned = loadPeriodSpend(next, []);
		const sharedRequests = requestSharedSummaries(next, sharedVehicles);
		try {
			const data = await owned;
			if (isCurrent()) showPeriod(next, data, sharedRequests);
		} catch (error) {
			if (!isCurrent()) return;
			period = shownPeriod;
			writePeriod(shownPeriod);
			handleErrorWithNotification(error, m.dash_summary_failed());
		} finally {
			if (isCurrent()) isUpdatingPeriod = false;
		}
	}
</script>

{#snippet sharedWithMe()}
	<SharedWithMeCard
		{invitations}
		loadError={invitationsError}
		onRetry={retryInvitations}
		onAccepted={loadDashboardData}
		onDeclined={dropInvitation}
	/>
{/snippet}

{#snippet sharingUpdatesCard()}
	<SharingUpdatesCard
		notifications={shownUpdates}
		loadError={sharingUpdatesError}
		onRetry={retrySharingUpdates}
	/>
{/snippet}

{#snippet invitationsCard()}
	{@render sharedWithMe()}
	{@render sharingUpdatesCard()}
{/snippet}

{#snippet heroSection()}
	<DashboardHero
		{period}
		total={spend.total}
		previousTotal={spend.previousTotal}
		buckets={spend.buckets}
		keptApart={spend.keptApart}
		currency={spend.currency}
		runningPerDistance={periodData.perDistance?.totals.perDistance ?? null}
		runningScope={sharedVehicles.length > 0 ? m.dash_running_scope_yours() : null}
		{distanceLabel}
		isLoading={!hasLoaded}
		isUpdating={isUpdatingPeriod}
		totalPending={sharedPending}
		reserveSplit={sharedVehicles.length > 0}
		onPeriodChange={handlePeriodChange}
	>
		{#snippet actions()}
			{@render primaryAction()}
		{/snippet}
	</DashboardHero>
{/snippet}

{#snippet primaryAction()}
	{#if canLogFillup}
		<Button size="lg" variant="outline" onclick={handleLogFillup}>
			<Plus class="mr-2 h-4 w-4" />
			{m.dash_log_fillup()}
		</Button>
	{:else if showActions && !noVehicles}
		<Button size="lg" variant="outline" href={resolve(routes.vehicleNew)}>
			<Plus class="mr-2 h-4 w-4" />
			{m.dash_add_vehicle()}
		</Button>
	{:else if isLoading && !hasLoaded}
		<Skeleton class="h-10 w-36" data-testid="primary-action-placeholder" />
	{/if}
{/snippet}

{#snippet vehiclesSection()}
	<VehicleRowsCard
		rows={vehicleRows}
		pendingSpend={pendingShared}
		periodLabel={PERIOD_PHRASES[period].chip}
		{distanceLabel}
		{explainNoPerDistance}
	/>
{/snippet}

{#snippet vehiclesLoading()}
	<VehicleRowsCard loading rows={[]} periodLabel={PERIOD_PHRASES[period].chip} {distanceLabel} />
{/snippet}

{#snippet chartSection()}
	{#await chartModules}
		<ChartCard title={TREND_TITLE} level={2} description={TREND_DESCRIPTION} isLoading>
			{null}
		</ChartCard>
	{:then { AppBarChart }}
		<AppBarChart
			level={2}
			title={TREND_TITLE}
			description={TREND_DESCRIPTION}
			data={trendData}
			x="month"
			y="amount"
			series={trendSeries}
			config={trendConfig}
			partial={trendPartial}
			yAxisFormat={formatCurrencyAxis}
			xAxisProps={{ ticks: trendTicks, format: shortMonth }}
			error={trendFailed ? m.dash_trend_failed() : null}
		>
			{#snippet footer()}
				{#if trendInsight}
					<p class="text-xs text-muted-foreground" data-testid="trend-insight">
						{trendInsight}
					</p>
				{/if}
			{/snippet}
		</AppBarChart>
	{:catch}
		<ChartCard
			title={TREND_TITLE}
			level={2}
			description={TREND_DESCRIPTION}
			error={m.dash_charts_failed()}
		>
			{null}
		</ChartCard>
	{/await}
{/snippet}

{#snippet attentionSection()}
	{#if attention.length > 0}
		<NeedsAttentionCard items={attention} showAll />
	{/if}
	{#if invitationsError || sharingUpdatesError || waitingInvitations.length > 0 || shownUpdates.some(n => !n.isRead)}
		{@render invitationsCard()}
	{/if}
{/snippet}

{#snippet recentSection()}
	<RecentActivityCard expenses={recentExpenses} />
{/snippet}

{#snippet recurringSection()}
	{#if recurringCost.count > 0}
		<RecurringCostCard count={recurringCost.count} monthlyTotal={recurringCost.monthlyTotal} />
	{/if}
{/snippet}

{#snippet checklist()}
	<EmptyState>
		{#snippet icon()}
			<ListChecks class="mb-4 h-12 w-12 text-muted-foreground" />
		{/snippet}
		{#snippet title()}
			{ownedVehicles.length === 0 ? m.dash_first_vehicle() : m.dash_first_expense()}
		{/snippet}
		{#snippet description()}
			{m.dash_steps_intro()}
		{/snippet}
		{#snippet action()}
			<ol role="list" class="w-full max-w-sm space-y-3" aria-label={m.dash_getting_started()}>
				{#each onboardingSteps as step, i (step.label)}
					<li class="flex items-center gap-3" aria-current={i === currentStep ? 'step' : undefined}>
						<span
							class="flex size-7 shrink-0 items-center justify-center rounded-full border text-sm font-medium {step.done
								? 'border-primary bg-primary text-primary-foreground'
								: i === currentStep
									? 'border-primary text-primary'
									: 'border-border-strong text-muted-foreground'}"
							aria-hidden="true"
						>
							{#if step.done}<Check class="size-4" />{:else}{i + 1}{/if}
						</span>
						{#if step.done}
							<span class="text-sm text-muted-foreground line-through">{step.label}</span>
							<span class="sr-only">{m.dash_step_done()}</span>
						{:else if i === currentStep && i === 0}
							<Button size="lg" aria-current="step" href={resolve(routes.vehicleNew)}>
								{step.label}
							</Button>
						{:else if i === currentStep && i === 1}
							<Button size="lg" aria-current="step" onclick={() => logExpense()}>
								{step.label}
							</Button>
						{:else if i === currentStep}
							<span class="text-sm font-medium text-foreground">{step.label}</span>
						{:else}
							<span class="text-sm text-muted-foreground">{step.label}</span>
						{/if}
					</li>
				{/each}
			</ol>
			{#if hasPhotoStorage === false}
				<p class="mt-6 max-w-sm text-sm text-muted-foreground" data-testid="photo-storage-hint">
					{photoHint[0]}
					<a
						href={resolve(routes.settingsStorage)}
						class="font-medium text-accent-ink underline underline-offset-4 hover:decoration-2"
					>
						{m.dash_photo_hint_link()}
					</a>
					{photoHint[1]}
				</p>
			{/if}
		{/snippet}
	</EmptyState>
{/snippet}

<svelte:head>
	<title>{m.dash_page_title()}</title>
	<meta name="description" content={m.dash_page_description()} />
</svelte:head>

<div class="mx-auto max-w-6xl space-y-10">
	<div class="mb-2!" data-testid="dashboard-header">
		<PageHeader variant="display" title={m.dash_title()} />
	</div>

	{#if cachedSince !== null}
		<CachedDataNotice savedAt={cachedSince} onRetry={loadDashboardData} />
	{/if}

	{#if loadError && !isLoading}
		<LoadErrorCard title={m.dash_load_failed()} message={loadError} onRetry={loadDashboardData} />
	{:else if noVehicles}
		{@render sharedWithMe()}
		{@render checklist()}
		{@render sharingUpdatesCard()}
	{:else if needsFirstExpense}
		{@render sharedWithMe()}
		{@render checklist()}
		{@render sharingUpdatesCard()}
		<NeedsAttentionCard items={attention} showAll />
		<VehicleRowsCard
			rows={vehicleRows}
			pendingSpend={pendingShared}
			periodLabel={PERIOD_PHRASES[period].chip}
			{distanceLabel}
			{explainNoPerDistance}
		/>
		{#if recurringCost.count > 0}
			<RecurringCostCard count={recurringCost.count} monthlyTotal={recurringCost.monthlyTotal} />
		{/if}
	{:else}
		{#if isNarrow.current}
			<div class="space-y-10">
				{@render heroSection()}
				{#if hasLoaded}
					{@render attentionSection()}
					{@render vehiclesSection()}
					{@render recentSection()}
					{@render chartSection()}
					{@render recurringSection()}
				{:else}
					{@render vehiclesLoading()}
				{/if}
			</div>
		{:else}
			{@render heroSection()}
			{#if hasLoaded}
				<div class="grid grid-cols-2 items-start gap-x-12 gap-y-10">
					<div class="space-y-10">
						{@render attentionSection()}
						{@render vehiclesSection()}
					</div>
					<div class="space-y-10">
						{@render chartSection()}
						{@render recentSection()}
						{@render recurringSection()}
					</div>
				</div>
			{:else}
				<div class="grid grid-cols-2 gap-x-12">{@render vehiclesLoading()}</div>
			{/if}
		{/if}
	{/if}
</div>
