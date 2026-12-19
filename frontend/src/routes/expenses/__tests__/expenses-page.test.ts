import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { warmCalendars } from '../../../test-utils/date-picker';
import { UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { Expense, UserSettings, Vehicle } from '#lib/types/index.ts';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { offlineChangeQueue, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { pendingAmountsByMonth } from '#lib/utils/sync/pending-rows.ts';
import { resetPendingEdits, scheduleEdit } from '#lib/utils/pending-edits.svelte.ts';

vi.mock('$app/navigation', () => ({
	goto: vi.fn(() => Promise.resolve()),
	afterNavigate: vi.fn()
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const captured = vi.hoisted(() => ({
	table: {} as Record<string, unknown>,
	csvDialog: {} as Record<string, unknown>,
	photosDialog: {} as Record<string, unknown>,
	offlineCards: {} as Record<string, unknown>
}));
vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		captured.table = props;
	}
}));
vi.mock('#lib/components/expenses/ImportExpensesDialog.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		captured.csvDialog = props;
	}
}));
vi.mock('#lib/components/expenses/ImportFromPhotosDialog.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		captured.photosDialog = props;
	}
}));
vi.mock('#lib/components/expenses/OfflineExpenseCards.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		captured.offlineCards = props;
	}
}));

const { getAllExpenses, getExpenseCount, downloadExpensesCsv, getVehicles, getMonthlyTotals } =
	vi.hoisted(() => ({
		getMonthlyTotals: vi.fn<() => Promise<{ month: string; amount: number }[]>>(),
		getAllExpenses: vi.fn(),
		getExpenseCount: vi.fn<() => Promise<number>>(),
		downloadExpensesCsv: vi.fn<(params: Record<string, unknown>) => Promise<void>>(),
		getVehicles: vi.fn<() => Promise<Vehicle[]>>()
	}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getAllExpenses: (...args: unknown[]) => getAllExpenses(...args),
		getExpenseCount: () => getExpenseCount(),
		getMonthlyTotals: () => getMonthlyTotals(),
		updateExpense: () => new Promise(() => undefined),
		downloadExpensesCsv: (params: Record<string, unknown>) => downloadExpensesCsv(params)
	}
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));
vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: {
		getSettings: () =>
			Promise.resolve({
				currencyUnit: 'USD',
				unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
			} as unknown as UserSettings),
		updateSettings: () => Promise.resolve({})
	}
}));

const Page = (await import('../+page.svelte')).default;

const CAMRY: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	nickname: 'Daily Driver',
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};
const LEAF: Vehicle = {
	...CAMRY,
	id: 'v2',
	make: 'Nissan',
	model: 'Leaf',
	nickname: undefined,
	vehicleType: 'electric'
};

const ROWS: Expense[] = [
	{
		id: 'e1',
		vehicleId: 'v1',
		userId: 'u1',
		category: 'fuel',
		amount: 45.5,
		date: new Date(2026, 4, 3, 12).toISOString(),
		tags: ['commute', 'roadtrip'],
		createdAt: '2026-05-03T00:00:00.000Z',
		updatedAt: '2026-05-03T00:00:00.000Z'
	}
];

function pageOf(data: Expense[], totalCount = data.length) {
	return {
		data,
		pagination: { totalCount, limit: 20, offset: 0, hasMore: false }
	};
}

function lastListParams(): Record<string, unknown> {
	return (getAllExpenses.mock.calls.at(-1)?.[0] ?? {}) as Record<string, unknown>;
}

function notificationMessages(): string[] {
	return appStore.notifications.map(n => n.message);
}

function offlineExpense(id: string, overrides: Partial<OfflineExpense>): OfflineExpense {
	return {
		id,
		vehicleId: 'v1',
		tags: [],
		category: 'misc',
		amount: 5,
		date: '2026-05-03',
		timestamp: 1,
		synced: false,
		...overrides
	};
}

async function mountLoaded() {
	const result = render(Page);
	await screen.findByRole('heading', { name: 'Expenses' });
	await waitFor(() => expect(captured.table['expenses']).toBeDefined());
	return result;
}

async function filtersSheet(): Promise<HTMLElement> {
	const open = screen.queryByRole('dialog', { name: 'Filters' });
	if (open) return open;
	await fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
	return screen.findByRole('dialog', { name: 'Filters' });
}

async function chooseVehicle(name: string) {
	const sheet = await filtersSheet();
	await fireEvent.click(within(sheet).getByRole('button', { name }));
}

async function addTagFilter(tag: string) {
	const sheet = await filtersSheet();
	const input = within(sheet).getByRole('combobox', { name: 'Search tags' });
	await fireEvent.input(input, { target: { value: tag } });
	await fireEvent.keyDown(input, { key: 'Enter' });
}

async function chooseCategory(name: string) {
	const sheet = await filtersSheet();
	await fireEvent.click(within(sheet).getByRole('button', { name }));
}

async function closeFilters() {
	const sheet = await filtersSheet();
	await fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
	await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull());
}

function callTable<T extends unknown[]>(name: string, ...args: T): unknown {
	return (captured.table[name] as (...a: T) => unknown)(...args);
}

beforeAll(warmCalendars);

beforeEach(() => {
	vi.clearAllMocks();
	captured.table = {};
	captured.csvDialog = {};
	captured.photosDialog = {};
	captured.offlineCards = {};
	appStore.clearNotifications();
	offlineExpenseQueue.current = [];
	getVehicles.mockResolvedValue([CAMRY, LEAF]);
	getAllExpenses.mockResolvedValue(pageOf(ROWS));
	getExpenseCount.mockResolvedValue(1);
	downloadExpensesCsv.mockResolvedValue();
	getMonthlyTotals.mockResolvedValue([]);
});

afterEach(() => {
	offlineExpenseQueue.current = [];
	offlineChangeQueue.current = [];
});

const SEARCH_DEBOUNCE_WAIT = { timeout: 4000 };

describe('/expenses with no vehicles', () => {
	test('shows only the Add vehicle empty state: no filters, overview, list or Add expense', async () => {
		getVehicles.mockResolvedValue([]);
		getAllExpenses.mockResolvedValue(pageOf([], 0));
		getExpenseCount.mockResolvedValue(0);
		render(Page);

		await screen.findByRole('heading', { name: 'Add a vehicle first' });
		expect(screen.getByRole('link', { name: 'Add vehicle' }).getAttribute('href')).toBe(
			'/vehicles/new'
		);
		expect(screen.queryByRole('textbox', { name: 'Search expenses and vehicles' })).toBeNull();
		expect(screen.queryByText('Search & filters')).toBeNull();
		expect(screen.queryByText('Expense Overview')).toBeNull();
		expect(captured.table['expenses']).toBeUndefined();
		expect(screen.queryByRole('link', { name: /add expense/i })).toBeNull();
	});

	test('expenses left on a deleted vehicle still list normally', async () => {
		getVehicles.mockResolvedValue([]);
		await mountLoaded();
		expect(screen.queryByRole('heading', { name: 'Add a vehicle first' })).toBeNull();
	});

	test('a search with no matches over those expenses keeps the list and its filters', async () => {
		getVehicles.mockResolvedValue([]);
		await mountLoaded();
		getAllExpenses.mockResolvedValue(pageOf([], 0));
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: 'nothing matches' }
		});
		await waitFor(() => expect(lastListParams()).toMatchObject({ search: 'nothing matches' }));

		expect(screen.queryByRole('heading', { name: 'Add a vehicle first' })).toBeNull();
		expect(screen.getByRole('textbox', { name: 'Search expenses and vehicles' })).toBeTruthy();
	});
});

describe('/expenses first screen', () => {
	test('the count lives in the page description, with no repeated Expenses card header', async () => {
		await mountLoaded();
		expect(screen.getByText('1 expense across 2 vehicles')).toBeInTheDocument();
		expect(screen.queryByText(/^Expenses \(\d+\)$/)).toBeNull();
		expect(screen.queryByText('All recorded expenses')).toBeNull();
		const list = screen.getByRole('region', { name: 'Expenses' });
		expect(list).toHaveAttribute('tabindex', '-1');
	});

	test('the count uses a thousands separator and singular forms', async () => {
		getVehicles.mockResolvedValue([CAMRY]);
		getAllExpenses.mockResolvedValue(pageOf(ROWS.slice(0, 1), 10000));
		await mountLoaded();
		expect(screen.getByText('10,000 expenses across 1 vehicle')).toBeInTheDocument();
	});

	test('with expenses but no vehicles of your own, the count names no vehicles', async () => {
		getVehicles.mockResolvedValue([]);
		getExpenseCount.mockResolvedValue(1);
		await mountLoaded();
		expect(screen.getByText('1 expense')).toBeInTheDocument();
		expect(screen.queryByText(/across 0 vehicles/)).toBeNull();
	});

	test('while the filtered list is in flight, the count keeps the wording of the total it shows', async () => {
		await mountLoaded();
		let release = () => {};
		getAllExpenses.mockImplementation(
			() =>
				new Promise(resolve => {
					release = () => resolve(pageOf(ROWS.slice(0, 1), 1));
				})
		);
		const calls = getAllExpenses.mock.calls.length;
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: 'shell' }
		});
		await waitFor(
			() => expect(getAllExpenses.mock.calls.length).toBe(calls + 1),
			SEARCH_DEBOUNCE_WAIT
		);
		expect(screen.getByText('1 expense across 2 vehicles')).toBeInTheDocument();
		expect(screen.queryByText(/match(es)? your filters$/)).toBeNull();

		release();
		expect(await screen.findByText('1 expense matches your filters')).toBeInTheDocument();
	});

	test('while Clear filters reloads, the table keeps the filter state of the rows it shows', async () => {
		await mountLoaded();
		getAllExpenses.mockResolvedValue(pageOf([], 0));
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: 'nothing' }
		});
		await waitFor(
			() => expect(captured.table['hasActiveFilters']).toBe(true),
			SEARCH_DEBOUNCE_WAIT
		);

		let release = () => {};
		getAllExpenses.mockImplementation(
			() =>
				new Promise(resolve => {
					release = () => resolve(pageOf(ROWS));
				})
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
		expect(captured.table['hasActiveFilters']).toBe(true);
		expect(screen.getByText('0 expenses match your filters')).toBeInTheDocument();

		release();
		await waitFor(() => expect(captured.table['hasActiveFilters']).toBe(false));
		expect(screen.getByText('1 expense across 2 vehicles')).toBeInTheDocument();
	});

	test('a search of only spaces is not a filter', async () => {
		await mountLoaded();
		const calls = getAllExpenses.mock.calls.length;
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: '   ' }
		});
		await waitFor(
			() => expect(getAllExpenses.mock.calls.length).toBeGreaterThan(calls),
			SEARCH_DEBOUNCE_WAIT
		);
		await waitFor(() =>
			expect(screen.getByText('1 expense across 2 vehicles')).toBeInTheDocument()
		);
		expect(screen.queryByRole('button', { name: /Clear filters/i })).toBeNull();
	});

	test('with a filter on, the count says it matches the filters instead of naming every vehicle', async () => {
		await mountLoaded();
		getAllExpenses.mockResolvedValue(pageOf(ROWS.slice(0, 1), 1));
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: 'shell' }
		});
		expect(
			await screen.findByText('1 expense matches your filters', {}, SEARCH_DEBOUNCE_WAIT)
		).toBeInTheDocument();
		expect(screen.queryByText(/across \d+ vehicles?$/)).toBeNull();
	});
});

describe('/expenses loading states', () => {
	test('keeps the title and shows row-shaped skeletons until the first load finishes', async () => {
		getAllExpenses.mockReturnValue(new Promise(() => {}));
		render(Page);

		await waitFor(() => expect(getAllExpenses).toHaveBeenCalled());
		expect(screen.getByRole('heading', { level: 1, name: 'Expenses' })).toBeTruthy();
		expect(screen.getByTestId('expenses-loading-rows').children).toHaveLength(5);
		expect(document.querySelector('p div')).toBeNull();
	});

	test('a failed first load shows the reason, and Retry loads the page', async () => {
		getAllExpenses.mockRejectedValueOnce(new Error('Server unavailable'));
		render(Page);

		expect(await screen.findByText("Couldn't load expenses")).toBeTruthy();
		expect(screen.getByText('Server unavailable.')).toBeTruthy();
		expect(captured.table['expenses']).toBeUndefined();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		await waitFor(() => expect(captured.table['totalCount']).toBe(1));
		expect(screen.queryByText('Server unavailable.')).toBeNull();
	});

	test('a failed first expense count also fails the first load', async () => {
		getExpenseCount.mockRejectedValueOnce(new Error('Count down'));
		render(Page);

		expect(await screen.findByText("Couldn't load expenses")).toBeTruthy();
		expect(screen.getByText('Count down.')).toBeTruthy();
	});

	test('a non-Error first-load failure falls back to a generic reason', async () => {
		getVehicles.mockRejectedValueOnce('offline');
		render(Page);

		expect(await screen.findByText("Couldn't load expenses")).toBeTruthy();
		expect(screen.getByText(UNEXPECTED_FAILURE_MESSAGE)).toBeTruthy();
	});

	test('pending and refused entries show as rows in the list, and the cards keep only synced', async () => {
		const pending = offlineExpense('p', {});
		const stuck = offlineExpense('n', { needsAttention: true });
		const done = offlineExpense('s', { synced: true });
		offlineExpenseQueue.current = [pending, stuck, done];

		await mountLoaded();

		await waitFor(() => expect(captured.offlineCards['syncedExpenses']).toEqual([done]));
		expect(captured.offlineCards['pendingExpenses']).toEqual([]);
		const rows = captured.table['expenses'] as Array<{ id: string }>;
		expect(rows.map(row => row.id).slice(0, 2)).toEqual(['p', 'n']);
		const states = captured.table['pendingStates'] as ReadonlyMap<string, { status: string }>;
		expect(states.get('p')?.status).toBe('saving');
		expect(states.get('n')?.status).toBe('failed');
		expect(captured.offlineCards['needsAttentionExpenses']).toEqual([]);
		expect(captured.offlineCards['syncedExpenses']).toEqual([done]);
	});
});

describe('/expenses filters', () => {
	test('picking a vehicle filters the list and offers to clear filters', async () => {
		await mountLoaded();
		expect(screen.queryByRole('button', { name: /Clear filters/ })).toBeNull();
		expect(captured.table['hasActiveFilters']).toBe(false);

		await chooseVehicle('2020 Nissan Leaf');

		await waitFor(() => expect(lastListParams()).toMatchObject({ vehicleId: 'v2', offset: 0 }));
		const sheet = await filtersSheet();
		expect(within(sheet).getByRole('button', { name: '2020 Nissan Leaf' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		expect(screen.getByRole('button', { name: /Clear filters/ })).toBeTruthy();
		expect(captured.table['hasActiveFilters']).toBe(true);
	});

	test('picking All vehicles drops the vehicle filter again', async () => {
		await mountLoaded();
		await chooseVehicle('Daily Driver');
		await waitFor(() => expect(lastListParams()).toMatchObject({ vehicleId: 'v1' }));

		await chooseVehicle('All');

		await waitFor(() => expect(lastListParams()).not.toHaveProperty('vehicleId'));
	});

	test('typing a search sends the trimmed term after a pause', async () => {
		await mountLoaded();
		const calls = getAllExpenses.mock.calls.length;

		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: '  shell  ' }
		});

		await waitFor(
			() => expect(getAllExpenses.mock.calls.length).toBe(calls + 1),
			SEARCH_DEBOUNCE_WAIT
		);
		expect(lastListParams()).toMatchObject({ search: 'shell', offset: 0 });
	});

	test('a whitespace-only search sends no search term', async () => {
		await mountLoaded();
		const calls = getAllExpenses.mock.calls.length;

		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: '   ' }
		});

		await waitFor(
			() => expect(getAllExpenses.mock.calls.length).toBe(calls + 1),
			SEARCH_DEBOUNCE_WAIT
		);
		expect(lastListParams()).not.toHaveProperty('search');
	});

	test('picking a date range filters by both ends and counts as an active filter', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(2026, 5, 15, 12));
		try {
			await mountLoaded();
			const sheet = await filtersSheet();

			await fireEvent.click(within(sheet).getByRole('button', { name: /Date range/ }));
			const day = (value: string) =>
				document.querySelector(`[data-bits-day][data-value="${value}"]`) as HTMLElement;
			await waitFor(() => expect(day('2026-06-01')).not.toBeNull());
			await fireEvent.click(day('2026-06-01'));
			await fireEvent.click(day('2026-06-10'));

			await waitFor(() =>
				expect(lastListParams()).toMatchObject({
					startDate: '2026-06-01',
					endDate: '2026-06-10',
					offset: 0
				})
			);
			expect(captured.table['hasActiveFilters']).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	test('selecting a tag from the loaded expenses filters by it', async () => {
		await mountLoaded();

		await addTagFilter('roadtrip');

		await waitFor(() => expect(lastListParams()).toMatchObject({ tags: ['roadtrip'] }));
		expect(screen.getByRole('button', { name: 'Remove tag roadtrip' })).toBeTruthy();
	});

	test('a category pill reloads only the list, from the first page', async () => {
		await mountLoaded();
		await chooseCategory('Maintenance');

		await waitFor(() =>
			expect(lastListParams()).toMatchObject({ category: 'maintenance', offset: 0 })
		);
		expect(captured.table['hasActiveFilters']).toBe(true);
	});

	test('a Sort pill hands the table the order the page now owns', async () => {
		await mountLoaded();
		const sheet = await filtersSheet();

		await fireEvent.click(within(sheet).getByRole('button', { name: 'Lowest' }));

		await waitFor(() => expect(captured.table['activeSortBy']).toBe('amount'));
		expect(captured.table['activeSortDir']).toBe('asc');
	});

	test('every filter lives in the Filters sheet, and the button counts the ones in use', async () => {
		await mountLoaded();
		expect(screen.queryByRole('combobox', { name: 'Search tags' })).toBeNull();

		await chooseVehicle('2020 Nissan Leaf');
		await addTagFilter('commute');
		const sheet = await filtersSheet();
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Fuel' }));
		await waitFor(() => expect(lastListParams()).toMatchObject({ category: 'fuel' }));
		expect(within(sheet).getByRole('button', { name: 'Fuel' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);

		expect(within(sheet).getByRole('button', { name: 'Close' })).toHaveClass('size-11');
		const show = within(sheet).getByRole('button', { name: /^Show \d+ results?$/ });
		expect(show.parentElement?.className).toContain('env(safe-area-inset-bottom)');
		await fireEvent.click(show);
		await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Filters' })).toBeNull());
		expect(screen.getByRole('button', { name: 'Filters · 3' })).toBeTruthy();
	});

	test('two category pills filter by both categories', async () => {
		await mountLoaded();
		const sheet = await filtersSheet();

		await fireEvent.click(within(sheet).getByRole('button', { name: 'Fuel' }));
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Maintenance' }));

		await waitFor(() => expect(lastListParams()).toMatchObject({ category: 'fuel,maintenance' }));
	});

	test('pressing a picked category again drops it, and dropping the last clears the filter', async () => {
		await mountLoaded();
		const sheet = await filtersSheet();
		const pill = (name: string) => within(sheet).getByRole('button', { name });

		await fireEvent.click(pill('Fuel'));
		await fireEvent.click(pill('Maintenance'));
		await waitFor(() => expect(lastListParams()).toMatchObject({ category: 'fuel,maintenance' }));

		await fireEvent.click(pill('Fuel'));
		await waitFor(() => expect(lastListParams()).toMatchObject({ category: 'maintenance' }));
		expect(pill('Fuel')).toHaveAttribute('aria-pressed', 'false');

		await fireEvent.click(pill('Maintenance'));
		await waitFor(() => expect(lastListParams()).not.toHaveProperty('category'));
		expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy();
	});

	test('the Sort pills reorder the list and show the order in use', async () => {
		await mountLoaded();
		const sheet = await filtersSheet();
		expect(within(sheet).getByRole('button', { name: 'Newest' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);

		await fireEvent.click(within(sheet).getByRole('button', { name: 'Lowest' }));

		await waitFor(() =>
			expect(lastListParams()).toMatchObject({ sortBy: 'amount', sortDir: 'asc', offset: 0 })
		);
		expect(within(sheet).getByRole('button', { name: 'Lowest' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
		expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy();
	});

	test('pressing the picked vehicle again goes back to All', async () => {
		await mountLoaded();
		await chooseVehicle('Daily Driver');
		await waitFor(() => expect(lastListParams()).toMatchObject({ vehicleId: 'v1' }));

		await chooseVehicle('Daily Driver');

		await waitFor(() => expect(lastListParams()).not.toHaveProperty('vehicleId'));
		const sheet = await filtersSheet();
		expect(within(sheet).getByRole('button', { name: 'All' })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	});

	test("the sheet's Clear resets the sheet's filters, keeps the search, and is off when none are on", async () => {
		await mountLoaded();
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: 'shell' }
		});
		await waitFor(
			() => expect(lastListParams()).toMatchObject({ search: 'shell' }),
			SEARCH_DEBOUNCE_WAIT
		);
		const sheet = await filtersSheet();
		const clear = () => within(sheet).getByRole('button', { name: 'Clear' });
		expect(clear()).toBeDisabled();

		await chooseVehicle('Daily Driver');
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Fuel' }));
		await waitFor(() =>
			expect(lastListParams()).toMatchObject({ vehicleId: 'v1', category: 'fuel' })
		);
		expect(clear()).toBeEnabled();

		await fireEvent.click(clear());

		await waitFor(() => expect(lastListParams()).not.toHaveProperty('vehicleId'));
		const params = lastListParams();
		expect(params).not.toHaveProperty('category');
		expect(params).toMatchObject({ search: 'shell' });
		expect(screen.getByRole('textbox', { name: 'Search expenses and vehicles' })).toHaveValue(
			'shell'
		);
		expect(clear()).toBeDisabled();
	});

	test('Show N results names the matching count, in the singular for one', async () => {
		getAllExpenses.mockResolvedValue(pageOf(ROWS, 1234));
		await mountLoaded();
		const sheet = await filtersSheet();
		expect(within(sheet).getByRole('button', { name: 'Show 1,234 results' })).toBeTruthy();

		getAllExpenses.mockResolvedValue(pageOf(ROWS.slice(0, 1), 1));
		await chooseVehicle('Daily Driver');

		expect(await within(sheet).findByRole('button', { name: 'Show 1 result' })).toBeTruthy();
	});

	test('clearing filters resets every filter and reloads once', async () => {
		await mountLoaded();
		await chooseVehicle('Daily Driver');
		await chooseCategory('Fuel');
		await addTagFilter('commute');
		await waitFor(() =>
			expect(lastListParams()).toMatchObject({
				vehicleId: 'v1',
				category: 'fuel',
				tags: ['commute']
			})
		);
		const calls = getAllExpenses.mock.calls.length;

		await fireEvent.click(screen.getByRole('button', { name: /Clear filters/ }));

		await waitFor(
			() => expect(getAllExpenses.mock.calls.length).toBe(calls + 1),
			SEARCH_DEBOUNCE_WAIT
		);
		const params = lastListParams();
		expect(params).not.toHaveProperty('vehicleId');
		expect(params).not.toHaveProperty('category');
		expect(params).not.toHaveProperty('tags');
		expect(screen.queryByRole('button', { name: /Clear filters/ })).toBeNull();
		expect(captured.table['hasActiveFilters']).toBe(false);
	});
});

describe('/expenses reloads and failures after the first load', () => {
	test('a list failure on a filter change shows only the inline list error, with no toast', async () => {
		await mountLoaded();
		getAllExpenses.mockRejectedValueOnce(new Error('List down'));

		await chooseVehicle('2020 Nissan Leaf');

		const error = await screen.findByTestId('expenses-page-error');
		expect(error.textContent).toContain('List down');
		expect(notificationMessages()).toEqual([]);
	});

	test('a non-Error page failure shows a generic message', async () => {
		await mountLoaded();
		getAllExpenses.mockRejectedValueOnce('boom');

		callTable('onPageChange', 20);

		const error = await screen.findByTestId('expenses-page-error');
		expect(error).toHaveTextContent("Couldn't load expenses");
		expect(error).toHaveTextContent(UNEXPECTED_FAILURE_MESSAGE);
	});

	test('deleting an expense reloads the current page', async () => {
		getAllExpenses.mockResolvedValue(pageOf(ROWS, 45));
		await mountLoaded();
		callTable('onPageChange', 20);
		await waitFor(() => expect(captured.table['currentOffset']).toBe(20));
		const listCalls = getAllExpenses.mock.calls.length;

		await callTable('onDelete', ROWS[0]);

		expect(lastListParams()).toMatchObject({ offset: 20 });
		expect(getAllExpenses).toHaveBeenCalledTimes(listCalls + 1);
	});
});

describe('/expenses import and export', () => {
	test('Export CSV is offered only when there are expenses', async () => {
		getAllExpenses.mockResolvedValue(pageOf([], 0));
		await mountLoaded();

		expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
		expect(screen.getAllByRole('button', { name: 'Import CSV' }).length).toBeGreaterThan(0);
	});

	test('exporting sends the active filters and shows progress until done', async () => {
		let finish: () => void = () => {};
		downloadExpensesCsv.mockReturnValue(new Promise<void>(r => (finish = r)));
		await mountLoaded();
		await chooseVehicle('Daily Driver');
		await addTagFilter('commute');
		await waitFor(() => expect(lastListParams()).toMatchObject({ tags: ['commute'] }));

		await fireEvent.click(screen.getAllByRole('button', { name: 'Export CSV' })[0]!);

		expect(downloadExpensesCsv).toHaveBeenCalledWith({
			vehicleId: 'v1',
			category: undefined,
			startDate: undefined,
			endDate: undefined,
			search: undefined,
			tags: ['commute']
		});
		const busy = await screen.findAllByRole('button', { name: 'Exporting…' });
		expect(busy[0]).toBeDisabled();
		finish();
		await waitFor(() =>
			expect(screen.queryAllByRole('button', { name: 'Exporting…' })).toEqual([])
		);
	});

	test('exporting with a category and search passes them along', async () => {
		await mountLoaded();
		await chooseCategory('Fuel');
		await closeFilters();
		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses and vehicles' }), {
			target: { value: ' shell ' }
		});

		await fireEvent.click(screen.getAllByRole('button', { name: 'Export CSV' })[0]!);

		expect(downloadExpensesCsv).toHaveBeenCalledWith(
			expect.objectContaining({ category: 'fuel', search: 'shell', tags: undefined })
		);
	});

	test('a failed export is reported', async () => {
		downloadExpensesCsv.mockRejectedValue(new Error('Disk full'));
		await mountLoaded();

		await fireEvent.click(screen.getAllByRole('button', { name: 'Export CSV' })[0]!);

		await waitFor(() =>
			expect(notificationMessages().some(m => m.includes('Disk full'))).toBe(true)
		);
		expect(screen.getAllByRole('button', { name: 'Export CSV' })[0]).not.toBeDisabled();
	});

	test('Import CSV opens its dialog and a finished import reloads from the first page', async () => {
		getAllExpenses.mockResolvedValue(pageOf(ROWS, 45));
		captured.csvDialog = {};
		captured.photosDialog = {};
		await mountLoaded();
		callTable('onPageChange', 20);
		await waitFor(() => expect(captured.table['currentOffset']).toBe(20));
		expect(captured.csvDialog).toEqual({});

		await fireEvent.click(screen.getAllByRole('button', { name: 'Import CSV' })[0]!);
		await waitFor(() => expect(captured.csvDialog['open']).toBe(true));
		expect(captured.photosDialog).toEqual({});

		(captured.csvDialog['onImported'] as () => void)();

		await waitFor(() => expect(captured.table['currentOffset']).toBe(0));
		expect(lastListParams()).toMatchObject({ offset: 0 });
	});

	test('Import from Photos loads and opens only the photos dialog', async () => {
		captured.csvDialog = {};
		captured.photosDialog = {};
		await mountLoaded();
		expect(captured.photosDialog).toEqual({});

		await fireEvent.click(screen.getAllByRole('button', { name: 'Import from Photos' })[0]!);

		await waitFor(() => expect(captured.photosDialog['open']).toBe(true));
		expect(captured.csvDialog).toEqual({});
	});

	test('the mobile menu closes itself when a tool is picked', async () => {
		await mountLoaded();
		const trigger = screen.getByRole('button', { name: 'Import and export' });

		await fireEvent.click(trigger);
		await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'));
		const menuImport = screen.getAllByRole('button', { name: 'Import CSV' }).at(-1)!;
		await fireEvent.click(menuImport);

		await waitFor(() => expect(captured.csvDialog['open']).toBe(true));
		await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
	});

	test('exporting from the mobile menu closes it once the download finishes', async () => {
		await mountLoaded();
		const trigger = screen.getByRole('button', { name: 'Import and export' });
		await fireEvent.click(trigger);
		await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'));

		await fireEvent.click(screen.getAllByRole('button', { name: 'Export CSV' }).at(-1)!);

		await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
		expect(downloadExpensesCsv).toHaveBeenCalledTimes(1);
	});
});

describe('/expenses with changes queued offline', () => {
	const MAY = [...pendingAmountsByMonth(ROWS).keys()][0]!;
	const queued = (kind: 'update' | 'delete') => ({
		kind,
		id: `change-${kind}`,
		serverId: 'e1',
		vehicleId: 'v1',
		baseUpdatedAt: ROWS[0]!.updatedAt,
		...(kind === 'update' && { changes: { amount: 60 } }),
		timestamp: 1
	});

	test('the month total and count follow a queued edit and a queued delete', async () => {
		getMonthlyTotals.mockResolvedValue([{ month: MAY, amount: 45.5 }]);
		offlineChangeQueue.current = [queued('update')];
		await mountLoaded();

		await waitFor(() =>
			expect((captured.table['monthTotals'] as Map<string, number>).get(MAY)).toBeCloseTo(60)
		);

		offlineChangeQueue.current = [queued('delete')];
		await waitFor(() =>
			expect((captured.table['monthTotals'] as Map<string, number>).get(MAY)).toBeCloseTo(0)
		);
		expect(screen.getByText(/^0 expenses/)).toBeInTheDocument();
	});

	test('an expense with an online edit in flight and a queued edit is counted once', async () => {
		getMonthlyTotals.mockResolvedValue([{ month: MAY, amount: 45.5 }]);
		const before = ROWS[0]!;
		scheduleEdit(before, { ...before, amount: 100 }, { ...before, amount: 100 });
		offlineChangeQueue.current = [queued('update')];
		try {
			await mountLoaded();

			await waitFor(() =>
				expect((captured.table['monthTotals'] as Map<string, number>).get(MAY)).toBeCloseTo(60)
			);
		} finally {
			resetPendingEdits();
		}
	});
});
