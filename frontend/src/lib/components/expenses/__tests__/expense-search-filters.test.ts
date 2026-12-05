import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import ExpenseSearchFilters from '../ExpenseSearchFilters.svelte';
import type { Expense, ExpenseFilters } from '#lib/types/index.ts';

function expense(id: string, tags: string[]): Expense {
	return {
		id,
		vehicleId: 'v1',
		userId: 'u1',
		tags,
		category: 'fuel',
		amount: 10,
		date: '2026-01-05T12:00:00.000Z',
		createdAt: '2026-01-05T12:00:00.000Z',
		updatedAt: '2026-01-05T12:00:00.000Z'
	};
}

const EXPENSES = [
	expense('e1', ['road-trip', 'tolls']),
	expense('e2', ['parking', 'tolls']),
	expense('e3', ['Commute'])
];

interface RenderOptions {
	searchTerm?: string;
	filters?: ExpenseFilters;
	category?: string;
	sort?: 'date-desc' | 'date-asc' | 'amount-desc';
}

function renderFilters(options: RenderOptions = {}) {
	const onSearchChange = vi.fn();
	const onCategoryChange = vi.fn();
	const onSortChange = vi.fn();
	const onClearFilters = vi.fn();
	render(ExpenseSearchFilters, {
		searchTerm: options.searchTerm ?? '',
		filters: options.filters ?? {},
		expenses: EXPENSES,
		category: options.category ?? '',
		sort: options.sort ?? 'date-desc',
		resultCount: 12,
		onSearchChange,
		onCategoryChange,
		onSortChange,
		onClearFilters
	});
	return { onSearchChange, onCategoryChange, onSortChange, onClearFilters };
}

async function renderOpen(options: RenderOptions = {}) {
	const handlers = renderFilters(options);
	await fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
	await screen.findByRole('dialog', { name: 'Filters' });
	return handlers;
}

function tagInput(): HTMLInputElement {
	return screen.getByLabelText('Search tags') as HTMLInputElement;
}

function suggestionButtons(): string[] {
	return screen.queryAllByRole('option').map(b => b.textContent?.trim() ?? '');
}

describe('ExpenseSearchFilters: search and clearing', () => {
	test('typing in the search box reports the new term', async () => {
		const { onSearchChange } = renderFilters();

		await fireEvent.input(screen.getByLabelText('Search expenses'), {
			target: { value: 'oil change' }
		});

		expect(onSearchChange).toHaveBeenCalledWith('oil change');
	});

	test('the clear button is hidden when no filter is active', () => {
		renderFilters();

		expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
	});

	test.each<[string, RenderOptions]>([
		['a search term', { searchTerm: 'oil' }],
		['a category', { category: 'fuel' }],
		['a start date', { filters: { startDate: '2026-01-01' } }],
		['an end date', { filters: { endDate: '2026-02-01' } }]
	])('the clear button appears for %s and calls onClearFilters', async (_label, options) => {
		const { onClearFilters } = renderFilters(options);

		await fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

		expect(onClearFilters).toHaveBeenCalledTimes(1);
	});
});

describe('ExpenseSearchFilters: the Filters sheet', () => {
	test('before it opens, only the search box and the Filters button show', () => {
		renderFilters();
		expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
		expect(screen.queryByRole('group', { name: 'Category' })).toBeNull();
		expect(screen.queryByLabelText('Search tags')).toBeNull();
	});

	test('the button counts the category, the dates and each tag', () => {
		renderFilters({
			category: 'fuel',
			filters: { startDate: '2026-01-01', tags: ['tolls', 'parking'] }
		});
		expect(screen.getByRole('button', { name: 'Filters · 4' })).toBeInTheDocument();
	});

	test('Clear resets the sheet filters but keeps the search', async () => {
		const { onCategoryChange, onClearFilters } = await renderOpen({
			searchTerm: 'oil',
			category: 'fuel',
			filters: { tags: ['tolls'] }
		});
		expect(screen.getByRole('button', { name: 'Remove tag tolls' })).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /^Clear$/ }));
		expect(onCategoryChange).toHaveBeenCalledWith('');
		expect(onClearFilters).not.toHaveBeenCalled();
		expect(screen.queryByRole('button', { name: 'Remove tag tolls' })).toBeNull();
	});

	test('Clear clears the date range too', async () => {
		await renderOpen({ filters: { startDate: '2026-01-01', endDate: '2026-02-01' } });
		expect(screen.getByRole('button', { name: 'Filters · 1' })).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: /^Clear$/ }));

		expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /^Clear$/ })).toBeDisabled();
	});

	test('Show N results closes the sheet', async () => {
		await renderOpen();
		await fireEvent.click(screen.getByRole('button', { name: 'Show 12 results' }));
		await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull());
	});
});

describe('ExpenseSearchFilters: tag picking', () => {
	test('focusing the tag box lists every unique tag from the expenses, sorted', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());

		expect(suggestionButtons()).toEqual(['Commute', 'parking', 'road-trip', 'tolls']);
	});

	test('typing narrows suggestions case-insensitively', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.input(tagInput(), { target: { value: 'COMM' } });

		expect(suggestionButtons()).toEqual(['Commute']);
	});

	test('clicking a suggestion selects it, removes it from suggestions and activates clearing', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.click(screen.getByRole('option', { name: 'tolls' }));

		expect(screen.getByRole('button', { name: 'Remove tag tolls' })).toBeInTheDocument();
		expect(suggestionButtons()).not.toContain('tolls');
		expect(tagInput().placeholder).toBe('Add more tags...');
		expect(screen.getByRole('button', { name: 'Clear filters' })).toBeInTheDocument();
	});

	test('Enter selects an exact case-insensitive match over the first suggestion', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.input(tagInput(), { target: { value: 'TOLLS' } });
		await fireEvent.keyDown(tagInput(), { key: 'Enter' });

		expect(screen.getByRole('button', { name: 'Remove tag tolls' })).toBeInTheDocument();
		expect(tagInput().value).toBe('');
	});

	test('Enter on a partial term selects the first matching suggestion', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.input(tagInput(), { target: { value: 'r' } });
		await fireEvent.keyDown(tagInput(), { key: 'Enter' });

		expect(screen.getByRole('button', { name: 'Remove tag parking' })).toBeInTheDocument();
	});

	test('Enter with no matching tag selects nothing', async () => {
		await renderOpen();

		await fireEvent.input(tagInput(), { target: { value: 'nope' } });
		await fireEvent.keyDown(tagInput(), { key: 'Enter' });

		expect(screen.queryByRole('button', { name: /^Remove tag/ })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
	});

	test('Backspace in an empty box removes the most recently selected tag', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.click(screen.getByRole('option', { name: 'tolls' }));
		await fireEvent.click(screen.getByRole('option', { name: 'parking' }));
		await fireEvent.keyDown(tagInput(), { key: 'Backspace' });

		expect(screen.queryByRole('button', { name: 'Remove tag parking' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Remove tag tolls' })).toBeInTheDocument();
	});

	test('Backspace with text in the box keeps the selected tags', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.click(screen.getByRole('option', { name: 'tolls' }));
		await fireEvent.input(tagInput(), { target: { value: 'pa' } });
		await fireEvent.keyDown(tagInput(), { key: 'Backspace' });

		expect(screen.getByRole('button', { name: 'Remove tag tolls' })).toBeInTheDocument();
	});

	test('Escape hides the suggestion list', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		expect(suggestionButtons()).not.toHaveLength(0);

		await fireEvent.keyDown(tagInput(), { key: 'Escape' });

		expect(suggestionButtons()).toHaveLength(0);
	});

	test('removing the only tag clears the active-filter state', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.click(screen.getByRole('option', { name: 'tolls' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Remove tag tolls' }));

		expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
		expect(tagInput().placeholder).toBe('Search and add tags...');
	});

	test('offers no Any/All switch and says every selected tag must match', async () => {
		await renderOpen();

		await fireEvent.focus(tagInput());
		await fireEvent.click(screen.getByRole('option', { name: 'tolls' }));
		expect(screen.queryByText('Matching all selected tags')).toBeNull();

		await fireEvent.click(screen.getByRole('option', { name: 'parking' }));
		expect(screen.queryByRole('radiogroup')).toBeNull();
		expect(screen.queryByRole('radio', { name: 'Any' })).toBeNull();
		expect(screen.getByText('Matching all selected tags')).toBeInTheDocument();
	});
});

describe('ExpenseSearchFilters: category chips and sort', () => {
	test('one chip per category plus All, with the current one pressed', async () => {
		await renderOpen({ category: 'maintenance' });
		const chips = within(screen.getByRole('group', { name: 'Category' })).getAllByRole('button');
		expect(chips.map(c => c.textContent?.trim())).toEqual([
			'All',
			'Fuel',
			'Maintenance',
			'Financial',
			'Regulatory',
			'Enhancement',
			'Misc'
		]);
		expect(
			chips.filter(c => c.getAttribute('aria-pressed') === 'true').map(c => c.textContent?.trim())
		).toEqual(['Maintenance']);
	});

	test('a chip reports its category, and All reports none', async () => {
		const { onCategoryChange } = await renderOpen({ category: 'fuel' });
		await fireEvent.click(screen.getByRole('button', { name: 'Misc' }));
		expect(onCategoryChange).toHaveBeenLastCalledWith('misc');
		await fireEvent.click(screen.getByRole('button', { name: 'All' }));
		expect(onCategoryChange).toHaveBeenLastCalledWith('');
	});

	test('each category chip is a 40px tap target', async () => {
		await renderOpen({ category: '' });
		expect(screen.getByRole('button', { name: 'All' })).toHaveClass('h-10');
	});

	test('the sort pills show the current order and report a new one', async () => {
		const { onSortChange } = await renderOpen({ sort: 'date-desc' });
		expect(screen.getByRole('button', { name: 'Newest first' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Largest first' }));
		expect(onSortChange).toHaveBeenCalledWith('amount-desc');
	});

	test('sits in a search landmark, with no card around it', () => {
		const { container } = render(ExpenseSearchFilters, {
			searchTerm: '',
			filters: {},
			expenses: EXPENSES,
			category: '',
			sort: 'date-desc',
			resultCount: 0,
			onSearchChange: vi.fn(),
			onCategoryChange: vi.fn(),
			onSortChange: vi.fn(),
			onClearFilters: vi.fn()
		});
		expect(screen.getByRole('search', { name: 'Find expenses' })).toBeTruthy();
		expect(container.querySelector('[data-slot="card"]')).toBeNull();
	});
});
