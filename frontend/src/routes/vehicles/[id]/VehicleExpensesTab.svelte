<script module lang="ts">
	import {
		expenseUrlFiltersQuery,
		type ExpenseUrlFilters
	} from '../../expenses/expense-url-filters.ts';

	export const CHARTS_LOAD_ERROR = "Charts couldn't be loaded. Check your connection and reload.";
	export const loadSpendCharts = () => import('#lib/components/vehicles/VehicleSpendCharts.svelte');
	export const loadExpensesTab = () =>
		Promise.all([
			import('#lib/components/expenses/ExpenseSearchFilters.svelte'),
			import('#lib/components/expenses/ExpensesTable.svelte')
		]);

	export function expensesTabQuery(list: ExpenseUrlFilters): string {
		return expenseUrlFiltersQuery(list, new URLSearchParams({ tab: 'expenses' }));
	}

	export function openedListFilters(opened: ExpenseUrlFilters): ExpenseUrlFilters {
		return {
			category: opened.category || undefined,
			startDate: opened.startDate,
			endDate: opened.endDate,
			tags: [...opened.tags],
			q: opened.q,
			sort: opened.sort ?? 'date-desc',
			page: opened.page ?? 1
		};
	}
</script>

<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { replaceUrl } from '#lib/utils/url-state.ts';
	import { onMount, untrack, type Snippet } from 'svelte';
	import { Download } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { formatNumber } from '#lib/utils/formatters.ts';
	import {
		fitsFirstPage,
		matchesFilters,
		withPendingByMonth,
		withRowsInBreakdowns,
		withoutRowsInBreakdowns,
		type ListedPage
	} from '#lib/utils/sync/pending-rows.ts';
	import { movedBackRows, stillInView, summaryEdits } from '#lib/utils/pending-edits.svelte.ts';
	import type { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import { isDeleteHidden } from '#lib/utils/pending-deletes.svelte.ts';
	import { hasActiveFilters as checkActiveFilters } from '#lib/utils/expense-filters.ts';
	import { COMMON_MESSAGES } from '#lib/constants/messages.ts';
	import { expenseApi } from '#lib/services/expense-api.ts';
	import {
		handleErrorWithNotification,
		logLoadFailure,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import type { Vehicle, Expense, ExpenseFilters, ExpenseSummary } from '#lib/types/index.ts';
	import { latest } from '#lib/utils/latest-request.ts';
	import { useExpenseListReload } from '../../expenses/expense-list-reload.svelte';

	let {
		vehicleId,
		vehicle,
		opened,
		isOwner,
		canWrite,
		pending,
		syncedRows,
		summary,
		summaryRequestedAt,
		isLoadingStats,
		hasExpenseData,
		returnTo,
		addExpenseHref,
		listQuery = $bindable(),
		onDeleted,
		loading,
		loadError
	}: {
		vehicleId: string;
		vehicle: Vehicle | null;
		opened: ExpenseUrlFilters;
		isOwner: boolean;
		canWrite: boolean;
		pending: ReturnType<typeof usePendingRows>;
		syncedRows: Expense[];
		summary: ExpenseSummary | null;
		summaryRequestedAt: number | undefined;
		isLoadingStats: boolean;
		hasExpenseData: boolean;
		returnTo: string;
		addExpenseHref: string;
		listQuery: string;
		onDeleted: () => Promise<unknown>;
		loading: Snippet;
		loadError: Snippet;
	} = $props();

	const openedList = untrack(() => opened);
	const [openedSortBy, openedSortDir] = (openedList.sort ?? 'date-desc').split('-') as [
		'date' | 'amount',
		'asc' | 'desc'
	];

	let expenses = $state<Expense[]>([]);
	let listRequestedAt = $state<number | undefined>();
	let listOrder = $state<Pick<ListedPage, 'sortBy' | 'sortDir'>>({
		sortBy: 'date',
		sortDir: 'desc'
	});
	let pageSize = $state(20);
	let currentOffset = $state(((openedList.page ?? 1) - 1) * 20);
	let totalCount = $state(0);
	let isLoadingPage = $state(false);
	let expensesFetched = $state(false);
	let expensesLoaded = $state(false);
	let expensesLoadError = $state<string | null>(null);
	let expenseSortBy = $state<'date' | 'amount'>(openedSortBy);
	let expenseSortDir = $state<'asc' | 'desc'>(openedSortDir);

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
	$effect.pre(() => {
		listQuery = expensesTabQuery(listUrlFilters());
	});
	$effect(() => {
		const wanted = listUrlFilters();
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

	let hasActiveFilters = $derived(
		checkActiveFilters(searchTerm, filters) || !!expenseCategoryFilter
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

	export function listedExpenseIds(): ReadonlySet<string> {
		return listedIds;
	}

	export function refresh(): Promise<void> {
		return fetchExpensesPage(currentOffset, { keepMonthTotals: true });
	}

	let mounted = $state(false);

	function filterKey(): string {
		return JSON.stringify([
			expenseCategoryFilter,
			filters.startDate ?? '',
			filters.endDate ?? '',
			filters.tags ?? []
		]);
	}

	const expenseListReload = useExpenseListReload({
		ready: () => mounted,
		search: () => searchTerm,
		filterKey,
		reload: () => fetchExpensesPage(0)
	});

	onMount(() => {
		mounted = true;
		void fetchExpensesPage(currentOffset);
		if (currentOffset > 0) void loadMonthTotals();
	});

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

	async function handleDeleteExpense(_deletedExpense: Expense) {
		const remaining = Math.max(0, totalCount - 1);
		const offset =
			currentOffset >= remaining ? Math.max(0, currentOffset - pageSize) : currentOffset;
		await Promise.all([
			fetchExpensesPage(offset, { keepMonthTotals: true }),
			offset === 0 ? undefined : loadMonthTotals(true),
			onDeleted()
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
</script>

{#await loadExpensesTab()}
	{@render loading()}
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
				<Button variant="outline" size="sm" onclick={handleExportCsv} disabled={isExporting}>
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
					openRowId="car-expenses-open-row"
					expenses={tabExpenses}
					vehicles={vehicle ? [vehicle] : []}
					pendingStates={pending.states}
					showVehicleColumn={false}
					{canWrite}
					{returnTo}
					onDelete={handleDeleteExpense}
					emptyTitle={COMMON_MESSAGES.NO_EXPENSES}
					emptyDescription="Start tracking expenses for this vehicle"
					emptyActionLabel="Add expense"
					emptyActionHref={addExpenseHref}
					onClearFilters={clearFilters}
					{hasActiveFilters}
					{totalCount}
					{currentOffset}
					{pageSize}
					{isLoadingPage}
					onPageChange={handlePageChange}
					activeSortBy={expenseSortBy}
					activeSortDir={expenseSortDir}
					monthTotals={shownMonthTotals}
					monthHeadingLevel={4}
				/>
			{/if}
		</div>
	</section>
{:catch}
	{@render loadError()}
{/await}
{#if hasExpenseData}
	{#await loadSpendCharts()}
		<Skeleton class="h-[4.25rem] w-full rounded-lg" />
	{:then { default: VehicleSpendCharts }}
		<VehicleSpendCharts
			summary={chartSummary}
			loaded={summary !== null}
			isLoading={isLoadingStats}
			currency={vehicle?.ownerCurrency}
		/>
	{:catch}
		<div class="rounded-lg border bg-card px-4 py-3">
			<h3 class="font-semibold">More detail</h3>
			<p class="text-sm text-muted-foreground">{CHARTS_LOAD_ERROR}</p>
		</div>
	{/await}
{/if}
