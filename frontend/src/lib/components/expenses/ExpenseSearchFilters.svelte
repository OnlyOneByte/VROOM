<script lang="ts">
	import { MediaQuery } from 'svelte/reactivity';
	import { Search, SlidersHorizontal, X } from '@lucide/svelte';
	import Input from '#lib/components/ui/input/input.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Sheet from '#lib/components/ui/sheet/index.ts';
	import ExpenseTagFilter from '#lib/components/expenses/ExpenseTagFilter.svelte';
	import FilterPills from '#lib/components/expenses/FilterPills.svelte';
	import DateRangePicker from '#lib/components/common/date-range-picker.svelte';
	import { extractUniqueTags } from '#lib/utils/expense-filters.ts';
	import { formatNumber } from '#lib/utils/formatters.ts';
	import { EXPENSE_CATEGORIES, EXPENSE_CATEGORY_INFO } from '#lib/constants/expense-categories.ts';
	import { COMMON_MESSAGES } from '#lib/constants/messages.ts';
	import type { Expense, ExpenseFilters } from '#lib/types/index.ts';

	type Sort = `${'date' | 'amount'}-${'asc' | 'desc'}`;

	interface Props {
		searchTerm: string;
		filters: ExpenseFilters;
		expenses: Expense[];
		category: string;
		sort: Sort;
		resultCount: number;
		onSearchChange: (_value: string) => void;
		onCategoryChange: (_category: string) => void;
		onSortChange: (_sort: Sort) => void;
		onClearFilters: () => void;
	}

	let {
		searchTerm,
		filters = $bindable(),
		expenses,
		category,
		sort,
		resultCount,
		onSearchChange,
		onCategoryChange,
		onSortChange,
		onClearFilters
	}: Props = $props();

	const SORTS: Record<Sort, string> = {
		'date-desc': 'Newest first',
		'date-asc': 'Oldest first',
		'amount-desc': 'Largest first',
		'amount-asc': 'Smallest first'
	};
	const sortOptions = Object.entries(SORTS).map(([value, label]) => ({ value, label }));
	const categoryOptions = [
		{ value: '', label: 'All' },
		...EXPENSE_CATEGORIES.map(value => ({ value, label: EXPENSE_CATEGORY_INFO[value].shortLabel }))
	];

	const phone = new MediaQuery('width < 40rem');
	let sheetOpen = $state(false);

	let selectedTags = $derived(filters.tags ?? []);
	let allTags = $derived(extractUniqueTags(expenses));
	let hasDates = $derived(!!filters.startDate || !!filters.endDate);
	let sheetFilterCount = $derived((category ? 1 : 0) + (hasDates ? 1 : 0) + selectedTags.length);
	let hasActiveFilters = $derived(!!searchTerm || sheetFilterCount > 0);

	function setTags(tags: string[]): void {
		filters = { ...filters, tags: tags.length > 0 ? tags : undefined };
	}

	function clearSheetFilters(): void {
		filters = { ...filters, startDate: undefined, endDate: undefined, tags: undefined };
		if (category) onCategoryChange('');
	}
</script>

<div class="space-y-3" role="search" aria-label="Find expenses">
	<div class="flex gap-3">
		<div class="relative min-w-0 flex-1">
			<div class="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
				<Search class="h-5 w-5 text-muted-foreground" />
			</div>
			<Input
				type="text"
				value={searchTerm}
				oninput={e => onSearchChange(e.currentTarget.value)}
				placeholder="Search “Costco”, “tires” or “42.50”"
				class="h-12 w-full pl-10 sm:h-11"
				aria-label="Search expenses"
			/>
		</div>
		<Button
			variant="outline"
			class="h-12 shrink-0 rounded-full px-4 sm:h-11"
			aria-haspopup="dialog"
			aria-expanded={sheetOpen}
			onclick={() => (sheetOpen = true)}
		>
			<SlidersHorizontal class="h-4 w-4" />
			{sheetFilterCount > 0 ? `Filters · ${sheetFilterCount}` : 'Filters'}
		</Button>
	</div>

	{#if hasActiveFilters}
		<div class="flex justify-end">
			<Button variant="outline" size="sm" class="h-10" onclick={onClearFilters}>
				<X class="mr-2 h-4 w-4" />
				{COMMON_MESSAGES.CLEAR_FILTERS}
			</Button>
		</div>
	{/if}
</div>

<Sheet.Root bind:open={sheetOpen}>
	<Sheet.Content
		side={phone.current ? 'bottom' : 'right'}
		class="max-h-[85vh] overflow-y-auto sm:max-h-none sm:w-[26rem] sm:max-w-full"
	>
		<Sheet.Header>
			<Sheet.Title class="font-(family-name:--font-fig) text-3xl uppercase">Filters</Sheet.Title>
			<Sheet.Description>
				Narrow this car's expenses by category, date and tags, and pick the order.
			</Sheet.Description>
		</Sheet.Header>
		<div class="space-y-5 px-4">
			<FilterPills
				label="Category"
				options={categoryOptions}
				selected={[category]}
				onToggle={value => onCategoryChange(value === category ? '' : value)}
			/>
			<FilterPills
				label="Sort"
				options={sortOptions}
				selected={[sort]}
				onToggle={value => onSortChange(value as Sort)}
			/>
			<div class="space-y-2" role="group" aria-labelledby="vehicle-expense-dates-label">
				<p id="vehicle-expense-dates-label" class="text-sm font-medium">Dates</p>
				<DateRangePicker
					bind:startValue={filters.startDate}
					bind:endValue={filters.endDate}
					placeholder="Any date"
					class="w-full"
				/>
			</div>
			<ExpenseTagFilter {allTags} {selectedTags} onTagsChange={setTags} />
		</div>
		<Sheet.Footer class="flex-row justify-end gap-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
			<Button
				variant="outline"
				size="lg"
				onclick={clearSheetFilters}
				disabled={sheetFilterCount === 0}
			>
				Clear
			</Button>
			<Button size="lg" onclick={() => (sheetOpen = false)}>
				{`Show ${formatNumber(resultCount, 0)} ${resultCount === 1 ? 'result' : 'results'}`}
			</Button>
		</Sheet.Footer>
	</Sheet.Content>
</Sheet.Root>
