<script lang="ts">
	import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
	import { SvelteSet } from 'svelte/reactivity';
	import { untrack } from 'svelte';
	import { snapshot } from '$app/navigation';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import type { Expense, Vehicle } from '#lib/types/index.ts';
	import PaginationControls from '#lib/components/common/pagination-controls.svelte';
	import { IsMobile } from '#lib/hooks/is-mobile.svelte.ts';
	import ExpensesTableEmptyState from './expenses-table/ExpensesTableEmptyState.svelte';
	import ExpensesCompactList from './expenses-table/ExpensesCompactList.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import ExpenseDeleteDialog from './expenses-table/ExpenseDeleteDialog.svelte';
	import {
		INSURANCE_DELETE_BLOCKED,
		isInsuranceLinked
	} from './expenses-table/expense-table-actions';
	import {
		deleteFailureStates,
		isDeleteHidden,
		scheduleDelete
	} from '#lib/utils/pending-deletes.svelte.ts';
	import { editFailureStates, shownExpense } from '#lib/utils/pending-edits.svelte.ts';
	import {
		isQueuedForDelete,
		queuedChangeStates,
		rememberSeenExpenses,
		withQueuedEdit
	} from '#lib/utils/sync/queued-changes.ts';
	import {
		buildDisplayRows,
		visibleExpenses,
		type GroupRow,
		type SortField
	} from './expenses-table/expense-table-rows';

	interface Props {
		openGroupsId?: string;
		expenses: Expense[];
		vehicles?: Vehicle[];
		showVehicleColumn?: boolean;
		canWrite?: boolean;
		returnTo?: string;
		onDelete?: (_expense: Expense) => Promise<void>;
		emptyTitle?: string;
		emptyDescription?: string;
		emptyActionLabel?: string;
		emptyActionHref?: string;
		scrollHeight?: string;
		onClearFilters?: () => void;
		hasActiveFilters?: boolean;
		totalCount?: number;
		currentOffset?: number;
		pageSize?: number;
		isLoadingPage?: boolean;
		onPageChange?: (_offset: number) => void;
		activeSortBy?: SortField;
		activeSortDir?: 'asc' | 'desc';
		onSortChange?: (_by: SortField, _dir: 'asc' | 'desc') => void;
		activeCategory?: string;
		onCategoryChange?: (_category: string) => void;
		monthTotals?: ReadonlyMap<string, number>;
		pendingStates?: ReadonlyMap<string, PendingRowState> | undefined;
		ledger?: boolean;
		monthHeadingLevel?: 2 | 3 | 4;
	}

	let {
		openGroupsId,
		expenses: allExpenses = [],
		vehicles = [],
		showVehicleColumn = true,
		canWrite = true,
		returnTo = '/expenses',
		onDelete: onDeleteProp,
		emptyTitle = 'No expenses yet',
		emptyDescription = 'Start tracking your vehicle expenses to see insights and analytics.',
		emptyActionLabel = 'Add first expense',
		emptyActionHref = '/expenses/new',
		scrollHeight = '600px',
		onClearFilters,
		hasActiveFilters = false,
		totalCount,
		currentOffset = 0,
		pageSize = 20,
		isLoadingPage = false,
		onPageChange,
		activeSortBy,
		activeSortDir,
		onSortChange,
		activeCategory,
		onCategoryChange,
		monthTotals,
		pendingStates: queuedStates,
		ledger = false,
		monthHeadingLevel = 2
	}: Props = $props();

	let expenses = $derived(
		allExpenses
			.filter(expense => !isDeleteHidden(expense) && !isQueuedForDelete(expense))
			.map(expense => withQueuedEdit(shownExpense(expense)))
	);
	let pendingStates = $derived(
		new Map([
			...(queuedStates ?? []),
			...deleteFailureStates(expenses),
			...editFailureStates(expenses),
			...queuedChangeStates(expenses)
		])
	);
	$effect(() => rememberSeenExpenses(allExpenses));

	let onDelete = $derived(authStore.user?.demo !== true ? onDeleteProp : undefined);
	const canEdit = (entries: Expense[]) => entries.every(entry => entry.canEdit ?? canWrite);
	const canDelete = (entries: Expense[]) =>
		onDelete !== undefined &&
		entries.every(entry => entry.canDelete ?? (!entry.groupId && canWrite));

	let vehicleMap = $derived(new Map(vehicles.map(v => [v.id, v])));

	let showPagination = $derived(
		totalCount !== undefined && totalCount > 0 && onPageChange !== undefined
	);

	const isMobile = new IsMobile();
	const desktopTable = lazyChunk(
		() => import('./expenses-table/ExpensesDesktopTable.svelte'),
		"Couldn't load the expenses table"
	);
	$effect(() => {
		if (!ledger && !isMobile.current) void desktopTable.promise;
	});

	let localSortBy = $state<SortField>('date');
	let localSortOrder = $state<'asc' | 'desc'>('desc');
	const controlled = $derived(onSortChange !== undefined);
	const sortBy = $derived<SortField>(controlled ? (activeSortBy ?? 'date') : localSortBy);
	const sortOrder = $derived<'asc' | 'desc'>(
		controlled ? (activeSortDir ?? 'desc') : localSortOrder
	);

	let localCategoryFilter = $state<string>('');
	const categoryControlled = $derived(onCategoryChange !== undefined);
	const categoryFilter = $derived<string>(
		categoryControlled ? (activeCategory ?? '') : localCategoryFilter
	);

	let showDeleteModal = $state(false);
	let expenseToDelete = $state<Expense | null>(null);

	let sortedExpenses = $derived(
		visibleExpenses(expenses, {
			categoryFilter,
			filterByCategory: !categoryControlled,
			sortLocally: !controlled,
			sortBy,
			sortOrder
		})
	);

	let tableRows = $derived(buildDisplayRows(sortedExpenses, vehicleMap, { sortBy, sortOrder }));

	let expandedGroups = new SvelteSet<string>();
	const openGroupsKey = untrack(() => openGroupsId);
	if (openGroupsKey) {
		snapshot({
			id: openGroupsKey,
			capture: () => [...expandedGroups],
			restore: open => open.forEach(groupId => expandedGroups.add(groupId))
		});
	}

	let selectedRowId = $state<string | null>(null);

	function requestGroupDelete(row: GroupRow) {
		if (isInsuranceLinked(row.tags)) {
			appStore.addNotification({ type: 'info', message: INSURANCE_DELETE_BLOCKED });
			return;
		}
		const first = row.children[0];
		if (first) confirmDelete(first);
	}

	function selectRow(id: string) {
		selectedRowId = selectedRowId === id ? null : id;
	}

	function toggleGroup(groupId: string) {
		if (expandedGroups.has(groupId)) {
			expandedGroups.delete(groupId);
		} else {
			expandedGroups.add(groupId);
		}
	}

	function handleSort(newSortBy: SortField) {
		const nextDir: 'asc' | 'desc' =
			sortBy === newSortBy ? (sortOrder === 'asc' ? 'desc' : 'asc') : 'desc';
		if (controlled) {
			onSortChange?.(newSortBy, nextDir);
		} else {
			localSortBy = newSortBy;
			localSortOrder = nextDir;
		}
	}

	function handleCategoryChange(value: string) {
		if (categoryControlled) {
			onCategoryChange?.(value);
		} else {
			localCategoryFilter = value;
		}
	}

	function confirmDelete(expense: Expense) {
		expenseToDelete = expense;
		showDeleteModal = true;
	}

	function deleteExpense(): Promise<void> {
		const expense = expenseToDelete;
		const refresh = onDelete;
		if (expense && refresh) {
			scheduleDelete(
				expense,
				() => refresh(expense),
				vehicleMap.get(expense.vehicleId)?.vehicleType
			);
		}
		return Promise.resolve();
	}
</script>

{#if expenses.length === 0}
	<ExpensesTableEmptyState
		{hasActiveFilters}
		{emptyTitle}
		{emptyDescription}
		{emptyActionLabel}
		{emptyActionHref}
		{onClearFilters}
	/>
{:else if ledger || isMobile.current}
	<ExpensesCompactList
		{ledger}
		{monthHeadingLevel}
		rows={tableRows}
		{vehicleMap}
		{showVehicleColumn}
		{canEdit}
		{canDelete}
		{returnTo}
		{categoryFilter}
		{sortBy}
		{selectedRowId}
		onSelect={selectRow}
		onSort={handleSort}
		onCategoryChange={handleCategoryChange}
		onDeleteExpense={confirmDelete}
		onDeleteGroup={requestGroupDelete}
		{monthTotals}
		{pendingStates}
	/>
{:else}
	{#await desktopTable.promise}
		<Skeleton class="w-full" style="height: {scrollHeight}" />
	{:then { default: ExpensesDesktopTable }}
		<ExpensesDesktopTable
			rows={tableRows}
			{vehicleMap}
			{showVehicleColumn}
			{canEdit}
			{canDelete}
			{returnTo}
			{scrollHeight}
			{categoryFilter}
			{sortBy}
			{expandedGroups}
			onToggleGroup={toggleGroup}
			onSort={handleSort}
			onCategoryChange={handleCategoryChange}
			onDeleteExpense={confirmDelete}
			onDeleteGroup={requestGroupDelete}
			{monthTotals}
			{pendingStates}
		/>
	{:catch}
		<LoadErrorCard
			compact
			title="Couldn't load the expenses table"
			message={desktopTable.message}
			onRetry={desktopTable.retry}
		/>
	{/await}
{/if}

{#if showPagination && totalCount !== undefined && onPageChange !== undefined}
	<PaginationControls
		{currentOffset}
		{pageSize}
		{totalCount}
		isLoading={isLoadingPage}
		{onPageChange}
	/>
{/if}

{#if onDelete}
	<ExpenseDeleteDialog
		bind:open={showDeleteModal}
		expense={expenseToDelete}
		vehicle={expenseToDelete ? vehicleMap.get(expenseToDelete.vehicleId) : null}
		onConfirm={deleteExpense}
	/>
{/if}
