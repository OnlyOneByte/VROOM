<script lang="ts">
	import { untrack } from 'svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { snapshot } from '$app/navigation';
	import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import type { Expense, Vehicle } from '#lib/types/index.ts';
	import PaginationControls from '#lib/components/common/pagination-controls.svelte';
	import ExpensesTableEmptyState from './expenses-table/ExpensesTableEmptyState.svelte';
	import ExpensesCompactList from './expenses-table/ExpensesCompactList.svelte';
	import ExpenseDeleteDialog from './expenses-table/ExpenseDeleteDialog.svelte';
	import {
		insuranceDeleteBlocked,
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
		onClearFilters?: () => void;
		hasActiveFilters?: boolean;
		totalCount?: number;
		currentOffset?: number;
		pageSize?: number;
		isLoadingPage?: boolean;
		onPageChange?: (_offset: number) => void;
		activeSortBy?: SortField;
		activeSortDir?: 'asc' | 'desc';
		monthTotals?: ReadonlyMap<string, number>;
		pendingStates?: ReadonlyMap<string, PendingRowState> | undefined;
		monthHeadingLevel?: 2 | 3 | 4;
		openRowId?: string;
	}

	let {
		expenses: allExpenses = [],
		vehicles = [],
		showVehicleColumn = true,
		canWrite = true,
		returnTo = '/expenses',
		onDelete: onDeleteProp,
		emptyTitle = m.exp_no_expenses(),
		emptyDescription = m.exp_no_expenses_body(),
		emptyActionLabel = m.exp_add_first(),
		emptyActionHref = '/expenses/new',
		onClearFilters,
		hasActiveFilters = false,
		totalCount,
		currentOffset = 0,
		pageSize = 20,
		isLoadingPage = false,
		onPageChange,
		activeSortBy,
		activeSortDir,
		monthTotals,
		pendingStates: queuedStates,
		monthHeadingLevel = 2,
		openRowId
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

	const sortBy = $derived<SortField>(activeSortBy ?? 'date');
	const sortOrder = $derived<'asc' | 'desc'>(activeSortDir ?? 'desc');

	let showDeleteModal = $state(false);
	let expenseToDelete = $state<Expense | null>(null);

	let sortedExpenses = $derived(
		visibleExpenses(expenses, { sortLocally: activeSortBy === undefined, sortBy, sortOrder })
	);

	let tableRows = $derived(buildDisplayRows(sortedExpenses, vehicleMap, { sortBy, sortOrder }));

	let selectedRowId = $state<string | null>(null);
	const openRowKey = untrack(() => openRowId);
	if (openRowKey) {
		snapshot<string | null>({
			id: openRowKey,
			capture: () => selectedRowId,
			restore: open => (selectedRowId = open)
		});
	}

	function requestGroupDelete(row: GroupRow) {
		if (isInsuranceLinked(row.tags)) {
			appStore.addNotification({ type: 'info', message: insuranceDeleteBlocked() });
			return;
		}
		const first = row.children[0];
		if (first) confirmDelete(first);
	}

	function selectRow(id: string) {
		selectedRowId = selectedRowId === id ? null : id;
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
{:else}
	<ExpensesCompactList
		{monthHeadingLevel}
		rows={tableRows}
		{vehicleMap}
		{showVehicleColumn}
		{canEdit}
		{canDelete}
		{returnTo}
		{sortBy}
		{selectedRowId}
		onSelect={selectRow}
		onDeleteExpense={confirmDelete}
		onDeleteGroup={requestGroupDelete}
		{monthTotals}
		{pendingStates}
	/>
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
