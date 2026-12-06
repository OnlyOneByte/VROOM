import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { offlineChangeQueue } from '#lib/stores/offline.svelte.ts';
import { UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import { tick } from 'svelte';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import {
	UNDO_WINDOW_MS,
	resetPendingDeletes,
	scheduleDelete
} from '#lib/utils/pending-deletes.svelte.ts';

import { resetPendingEdits, scheduleEdit } from '#lib/utils/pending-edits.svelte.ts';

const { deleteExpense, deleteSplitExpense, updateExpense } = vi.hoisted(() => ({
	deleteExpense: vi.fn<(id: string) => Promise<void>>(),
	deleteSplitExpense: vi.fn<(groupId: string) => Promise<void>>(),
	updateExpense: vi.fn<(id: string, payload: unknown) => Promise<unknown>>()
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		deleteExpense: (id: string) => deleteExpense(id),
		deleteSplitExpense: (groupId: string) => deleteSplitExpense(groupId),
		updateExpense: (id: string, payload: unknown) => updateExpense(id, payload)
	}
}));

const ExpensesTable = (await import('../ExpensesTable.svelte')).default;

const VEHICLE: Vehicle = {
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

function localNoonISO(year: number, monthIndex: number, day: number): string {
	return new Date(year, monthIndex, day, 12).toISOString();
}

function expense(overrides: Partial<Expense> & Pick<Expense, 'id'>): Expense {
	return {
		vehicleId: VEHICLE.id,
		userId: 'u1',
		canEdit: true,
		canDelete: true,
		tags: [],
		category: 'fuel',
		amount: 10,
		date: localNoonISO(2024, 2, 1),
		createdAt: '2024-03-01T00:00:00.000Z',
		updatedAt: '2024-03-01T00:00:00.000Z',
		...overrides
	};
}

const OLD_SMALL = expense({ id: 'old', amount: 15, date: localNoonISO(2024, 0, 5) });
const MID_LARGE = expense({
	id: 'mid',
	amount: 300,
	category: 'maintenance',
	date: localNoonISO(2024, 1, 10)
});
const NEW_MEDIUM = expense({ id: 'new', amount: 75, date: localNoonISO(2024, 2, 20) });
const STANDALONE = [OLD_SMALL, MID_LARGE, NEW_MEDIUM];

const SPLIT = [
	expense({ id: 'split-a', amount: 60, category: 'maintenance', groupId: 'g1' }),
	expense({ id: 'split-b', amount: 40, category: 'maintenance', groupId: 'g1' })
];

function useLayout(layout: 'compact' | 'wide') {
	vi.mocked(window.matchMedia).mockReturnValue({
		matches: layout === 'compact',
		addEventListener: vi.fn(),
		removeEventListener: vi.fn()
	} as unknown as MediaQueryList);
}

async function mountTable(props: Record<string, unknown> = {}) {
	const view = render(ExpensesTable, {
		expenses: STANDALONE,
		vehicles: [VEHICLE],
		onDelete: vi.fn(async () => {}),
		...props
	});
	await vi.dynamicImportSettled();
	await tick();
	return view;
}

function desktopAmounts(container: HTMLElement): string[] {
	return [...container.querySelectorAll('tbody tr')].map(
		tr => tr.textContent?.match(/\$[\d,]+\.\d\d/)?.[0] ?? ''
	);
}

async function clickSort(name: 'Date' | 'Amount') {
	await fireEvent.click(screen.getByRole('button', { name }));
}

async function chooseCategory(name: string) {
	const trigger = screen.getByRole('combobox', { name: 'Category filter' });
	await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
	await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
	const option = await screen.findByRole('option', { name });
	await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
	await fireEvent.click(option);
}

async function confirmDeleteIn() {
	const dialog = await screen.findByRole('alertdialog');
	await fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/ }));
}

function liveRegions(container: HTMLElement): Element[] {
	return [
		...container.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]')
	];
}

function notificationMessages(): string[] {
	return appStore.notifications.map(n => n.message);
}

beforeEach(() => {
	vi.clearAllMocks();
	resetPendingDeletes();
	resetPendingEdits();
	appStore.clearNotifications();
	appStore.clearToastDismissals();
	deleteExpense.mockResolvedValue();
	deleteSplitExpense.mockResolvedValue();
	useLayout('wide');
});

describe('ExpensesTable empty state', () => {
	test('with no expenses shows the given empty copy and a link to add one', async () => {
		await mountTable({
			expenses: [],
			emptyTitle: 'Nothing logged',
			emptyDescription: 'Log your first fill-up.',
			emptyActionLabel: 'Log Expense',
			emptyActionHref: '/expenses/new?vehicleId=v1'
		});

		expect(screen.getByText('Nothing logged')).toBeTruthy();
		expect(screen.getByText('Log your first fill-up.')).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Log Expense' }).getAttribute('href')).toBe(
			'/expenses/new?vehicleId=v1'
		);
		expect(document.querySelector('table')).toBeNull();
	});

	test('with active filters offers to clear them instead', async () => {
		const onClearFilters = vi.fn();
		await mountTable({ expenses: [], hasActiveFilters: true, onClearFilters });

		expect(screen.getByText('No matching expenses')).toBeTruthy();
		expect(screen.queryByRole('link', { name: 'Add first expense' })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
		expect(onClearFilters).toHaveBeenCalledTimes(1);
	});

	test('active filters without a clear handler still link to adding an expense', async () => {
		await mountTable({ expenses: [], hasActiveFilters: true });

		expect(screen.getByText('No matching expenses')).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Add first expense' })).toBeTruthy();
	});
});

describe('ExpensesTable local sorting', () => {
	test('defaults to newest first', async () => {
		const { container } = await mountTable();

		expect(desktopAmounts(container)).toEqual(['$75.00', '$300.00', '$15.00']);
	});

	test('sorting by amount goes largest first, then flips on a second click', async () => {
		const { container } = await mountTable();

		await clickSort('Amount');
		expect(desktopAmounts(container)).toEqual(['$300.00', '$75.00', '$15.00']);

		await clickSort('Amount');
		expect(desktopAmounts(container)).toEqual(['$15.00', '$75.00', '$300.00']);
	});

	test('clicking Date while sorted by date flips to oldest first', async () => {
		const { container } = await mountTable();

		await clickSort('Date');

		expect(desktopAmounts(container)).toEqual(['$15.00', '$300.00', '$75.00']);
	});

	test('the compact list sorts the same way', async () => {
		useLayout('compact');
		await mountTable();

		await clickSort('Amount');

		const amounts = screen.getAllByText(/^\$[\d,]+\.\d\d$/).map(el => el.textContent);
		expect(amounts).toEqual(['$300.00', '$75.00', '$15.00']);
	});
});

describe('ExpensesTable server-controlled sorting', () => {
	test('reports the next sort instead of reordering rows itself', async () => {
		const onSortChange = vi.fn();
		const { container } = await mountTable({ onSortChange });
		const before = desktopAmounts(container);

		await clickSort('Amount');

		expect(onSortChange).toHaveBeenCalledWith('amount', 'desc');
		expect(desktopAmounts(container)).toEqual(before);
	});

	test('with no active sort given it treats the list as newest first', async () => {
		const onSortChange = vi.fn();
		await mountTable({ onSortChange });

		await clickSort('Date');

		expect(onSortChange).toHaveBeenCalledWith('date', 'asc');
	});

	test.each([
		['desc', 'asc'],
		['asc', 'desc']
	] as const)('clicking the active %s column asks for %s', async (activeSortDir, expected) => {
		const onSortChange = vi.fn();
		await mountTable({ onSortChange, activeSortBy: 'amount', activeSortDir });

		await clickSort('Amount');

		expect(onSortChange).toHaveBeenCalledWith('amount', expected);
	});
});

describe('ExpensesTable category filter', () => {
	test('filters rows locally when the parent does not own the filter', async () => {
		const { container } = await mountTable();

		await chooseCategory('Maintenance');

		expect(desktopAmounts(container)).toEqual(['$300.00']);
	});

	test('reports the choice and keeps every row when the parent owns the filter', async () => {
		const onCategoryChange = vi.fn();
		const { container } = await mountTable({ onCategoryChange, activeCategory: 'fuel' });

		expect(screen.getByRole('combobox', { name: 'Category filter' }).textContent?.trim()).toContain(
			'Fuel'
		);
		await chooseCategory('Maintenance');

		expect(onCategoryChange).toHaveBeenCalledWith('maintenance');
		expect(desktopAmounts(container)).toHaveLength(3);
	});
});

describe('ExpensesTable paging', () => {
	test('shows page controls when there is a total and a page handler', async () => {
		const onPageChange = vi.fn();
		await mountTable({ totalCount: 45, currentOffset: 20, pageSize: 20, onPageChange });

		await fireEvent.click(screen.getByRole('button', { name: /Next/ }));
		await fireEvent.click(screen.getByRole('button', { name: /Previous/ }));

		expect(onPageChange).toHaveBeenNthCalledWith(1, 40);
		expect(onPageChange).toHaveBeenNthCalledWith(2, 0);
	});

	test.each([
		['a zero total', { totalCount: 0, onPageChange: vi.fn() }],
		['no page handler', { totalCount: 45 }],
		['no total', { onPageChange: vi.fn() }]
	])('hides page controls with %s', async (_label, props) => {
		await mountTable(props);

		expect(screen.queryByRole('button', { name: /Next/ })).toBeNull();
	});
});

describe('ExpensesTable deleting', () => {
	const flagged = <T extends { id: string }>(rows: T[], canDelete: (id: string) => boolean) =>
		rows.map(row => ({ ...row, canDelete: canDelete(row.id) }));

	test("Delete follows each row's canDelete from the server, whatever write access says", async () => {
		await mountTable({ canWrite: false, expenses: flagged(STANDALONE, id => id === 'mid') });

		expect(screen.getAllByRole('button', { name: 'Delete expense' })).toHaveLength(1);
	});

	test('a split group offers Delete only when every leg says it may be deleted', async () => {
		await mountTable({ expenses: [...STANDALONE, ...flagged(SPLIT, id => id !== 'split-b')] });

		expect(screen.getAllByRole('button', { name: 'Delete expense' })).toHaveLength(3);
	});

	test('a split group whose legs may all be deleted offers Delete', async () => {
		await mountTable({ expenses: [...STANDALONE, ...flagged(SPLIT, () => true)] });

		expect(screen.getAllByRole('button', { name: 'Delete expense' })).toHaveLength(4);
	});

	test('a split leg the server sent no flags for keeps Edit, which opens the split with exact flags, but offers no Delete', async () => {
		const unflagged = SPLIT.map(({ canEdit: _edit, canDelete: _delete, ...leg }) => leg);
		await mountTable({ expenses: [...STANDALONE, ...unflagged] });

		expect(screen.getAllByRole('button', { name: 'Delete expense' })).toHaveLength(3);
		expect(screen.getByRole('link', { name: 'Edit split expense' })).toBeInTheDocument();
	});

	test("Edit follows each row's canEdit from the server", async () => {
		await mountTable({
			canWrite: false,
			expenses: STANDALONE.map(row => ({ ...row, canEdit: row.id === 'mid' }))
		});

		expect(screen.getAllByRole('link', { name: 'Edit expense' })).toHaveLength(1);
	});

	test('a confirmed delete hides the row at once and offers Undo, with no DELETE sent yet', async () => {
		const onDelete = vi.fn(async () => {});
		const { container } = await mountTable({ onDelete });

		await fireEvent.click(screen.getAllByRole('button', { name: 'Delete expense' })[0]!);
		await confirmDeleteIn();

		await waitFor(() => expect(desktopAmounts(container)).toEqual(['$300.00', '$15.00']));
		expect(notificationMessages()).toEqual([expect.stringMatching(/^Deleted “.+”$/)]);
		expect(deleteExpense).not.toHaveBeenCalled();
		expect(onDelete).not.toHaveBeenCalled();
		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});

	test('Undo puts the row back and no DELETE is ever sent', async () => {
		const { container } = await mountTable();
		await fireEvent.click(screen.getAllByRole('button', { name: 'Delete expense' })[0]!);
		await confirmDeleteIn();
		await waitFor(() => expect(desktopAmounts(container)).toHaveLength(2));

		appStore.notifications.at(-1)?.action?.onClick();

		await waitFor(() => expect(desktopAmounts(container)).toHaveLength(3));
		expect(deleteExpense).not.toHaveBeenCalled();
	});

	test('deleting a split group hides every portion of it', async () => {
		const { container } = await mountTable({ expenses: [...SPLIT, NEW_MEDIUM] });

		await fireEvent.click(screen.getAllByRole('button', { name: 'Delete expense' }).at(-1)!);
		await confirmDeleteIn();

		await waitFor(() => expect(desktopAmounts(container)).toEqual(['$75.00']));
	});

	test('a failed split delete shows the group row again with its reason and Retry', async () => {
		deleteSplitExpense.mockRejectedValue('offline');
		vi.useFakeTimers();
		scheduleDelete(SPLIT[0]!);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		vi.useRealTimers();

		await mountTable({ expenses: SPLIT });

		expect(screen.getByText(`Not deleted: ${UNEXPECTED_FAILURE_MESSAGE}`)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /^Retry deleting/ }));
		await waitFor(() => expect(deleteSplitExpense).toHaveBeenCalledTimes(2));
		expect(deleteSplitExpense).toHaveBeenLastCalledWith('g1');
	});

	test('an edit shows its new values while the PUT is still running', async () => {
		updateExpense.mockReturnValue(new Promise(() => {}));
		scheduleEdit(NEW_MEDIUM, { ...NEW_MEDIUM, amount: 99 }, {} as never);

		const { container } = await mountTable();

		expect(desktopAmounts(container)).toEqual(['$99.00', '$300.00', '$15.00']);
	});

	test('a failed edit shows the saved values with its reason, Retry and Edit', async () => {
		updateExpense.mockRejectedValueOnce('offline').mockResolvedValueOnce({});
		scheduleEdit(NEW_MEDIUM, { ...NEW_MEDIUM, amount: 99 }, {} as never);
		await waitFor(() => expect(appStore.notifications).toHaveLength(1));

		const { container } = await mountTable();

		expect(desktopAmounts(container)).toEqual(['$75.00', '$300.00', '$15.00']);
		expect(
			screen.getByText(`Changes not saved: ${UNEXPECTED_FAILURE_MESSAGE}`)
		).toBeInTheDocument();
		expect(screen.getByRole('link', { name: /^Edit \$75\.00/ })).toHaveAttribute(
			'href',
			'/expenses/new/edit?returnTo=/expenses'
		);
		await fireEvent.click(screen.getByRole('button', { name: /^Retry saving changes/ }));
		await waitFor(() => expect(desktopAmounts(container)[0]).toBe('$99.00'));
		expect(updateExpense).toHaveBeenCalledTimes(2);
	});

	test('without write access, a failed edit keeps its reason but offers no Retry or Edit', async () => {
		updateExpense.mockRejectedValueOnce('offline');
		scheduleEdit(NEW_MEDIUM, { ...NEW_MEDIUM, amount: 99 }, {} as never);
		await waitFor(() => expect(appStore.notifications).toHaveLength(1));

		await mountTable({
			canWrite: false,
			expenses: STANDALONE.map(row => ({ ...row, canEdit: false, canDelete: false }))
		});

		expect(
			screen.getByText(`Changes not saved: ${UNEXPECTED_FAILURE_MESSAGE}`)
		).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /^Retry saving changes/ })).toBeNull();
		expect(screen.queryByRole('link', { name: /^Edit \$75\.00/ })).toBeNull();
	});

	test('a failed delete shows the row again with its reason and Retry', async () => {
		deleteExpense.mockRejectedValue('offline');
		vi.useFakeTimers();
		scheduleDelete(NEW_MEDIUM);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		vi.useRealTimers();

		const { container } = await mountTable();

		expect(desktopAmounts(container)).toHaveLength(3);
		expect(screen.getByText(`Not deleted: ${UNEXPECTED_FAILURE_MESSAGE}`)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /^Retry deleting/ })).toBeInTheDocument();
	});

	test('a failed edit and a delete each own one toast, and the failed row stays quiet', async () => {
		updateExpense.mockRejectedValueOnce('offline');
		scheduleEdit(OLD_SMALL, { ...OLD_SMALL, amount: 20 }, {} as never);
		const { container } = await mountTable();
		await waitFor(() =>
			expect(
				screen.getByText(`Changes not saved: ${UNEXPECTED_FAILURE_MESSAGE}`)
			).toBeInTheDocument()
		);
		const [updated, refused] = appStore.notifications;
		expect([updated?.message, refused?.message]).toEqual([
			'Expense updated successfully',
			"Your changes to the expense weren't saved"
		]);
		expect(refused?.toastId).toBeDefined();
		expect(refused?.toastId).toBe(updated?.toastId);
		expect(liveRegions(container)).toHaveLength(0);

		await fireEvent.click(screen.getAllByRole('button', { name: 'Delete expense' })[0]!);
		await confirmDeleteIn();

		await waitFor(() => expect(desktopAmounts(container)).toEqual(['$300.00', '$15.00']));
		expect(appStore.notifications).toHaveLength(3);
		expect(appStore.notifications[2]?.message).toMatch(/^Deleted “.+”$/);
		expect(appStore.notifications[2]?.toastId).not.toBe(updated?.toastId);
		expect(liveRegions(container)).toHaveLength(0);
	});

	test('a failed delete replaces its Undo toast instead of adding one, and its row error stays quiet', async () => {
		deleteExpense.mockRejectedValue('offline');
		vi.useFakeTimers();
		scheduleDelete(NEW_MEDIUM);
		await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
		vi.useRealTimers();

		const { container } = await mountTable();

		const [undo, failure] = appStore.notifications;
		expect(appStore.notifications).toHaveLength(2);
		expect(failure?.message).toMatch(/^Couldn’t delete/);
		expect(failure?.toastId).toBeDefined();
		expect(failure?.toastId).toBe(undo?.toastId);
		expect(appStore.toastDismissals).toContain(undo?.toastId);
		expect(screen.getByText(`Not deleted: ${UNEXPECTED_FAILURE_MESSAGE}`)).toBeInTheDocument();
		expect(liveRegions(container)).toHaveLength(0);
	});

	test('read-only viewers get no delete controls even when a handler is passed', async () => {
		await mountTable({
			canWrite: false,
			expenses: STANDALONE.map(row => ({ ...row, canEdit: false, canDelete: false }))
		});

		expect(screen.queryByRole('button', { name: 'Delete expense' })).toBeNull();
		expect(screen.queryByRole('link', { name: 'Edit expense' })).toBeNull();
	});

	test('in the demo garage rows keep Edit but have no Delete, so no row can vanish', async () => {
		authStore.setUser({
			id: 'demo-garage',
			email: 'demo@example.com',
			displayName: 'Demo',
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z',
			demo: true
		});
		try {
			const { container } = await mountTable();

			expect(screen.queryByRole('button', { name: 'Delete expense' })).toBeNull();
			expect(screen.getAllByRole('link', { name: 'Edit expense' })).toHaveLength(3);
			expect(desktopAmounts(container)).toHaveLength(3);
		} finally {
			authStore.clearUser();
		}
	});
});

describe('ExpensesTable compact rows', () => {
	beforeEach(() => useLayout('compact'));

	test('tapping a row reveals its actions and tapping it again hides them', async () => {
		await mountTable();
		const row = screen.getByRole('button', { name: /Maintenance/ });

		await fireEvent.click(row);
		expect(row.getAttribute('aria-expanded')).toBe('true');
		expect(screen.getByRole('link', { name: /Edit/ })).toBeTruthy();

		await fireEvent.click(row);
		expect(row.getAttribute('aria-expanded')).toBe('false');
		expect(screen.queryByRole('link', { name: /Edit/ })).toBeNull();
	});

	test('a split group delete from the compact list hides the whole group', async () => {
		await mountTable({ expenses: SPLIT });

		await fireEvent.click(screen.getByRole('button', { name: /Maintenance/ }));
		await fireEvent.click(screen.getByRole('button', { name: /^Delete/ }));
		await confirmDeleteIn();

		await waitFor(() => expect(screen.queryByRole('button', { name: /Maintenance/ })).toBeNull());
	});
});

describe('ExpensesTable rows lead with what the user would call the expense', () => {
	const NAMED = expense({
		id: 'named',
		description: 'Arco',
		location: 'Main St',
		amount: 42.5,
		date: localNoonISO(2024, 2, 21)
	});
	const UNNAMED = expense({ id: 'unnamed', category: 'maintenance', amount: 80 });
	const NAMED_SPLIT = [
		expense({ id: 'ns-a', amount: 30, description: 'Car wash', groupId: 'g2' }),
		expense({ id: 'ns-b', amount: 30, description: 'Car wash', groupId: 'g2' })
	];

	test('compact rows put the description first and the category in the meta line', async () => {
		useLayout('compact');
		await mountTable({ expenses: [NAMED, UNNAMED, ...NAMED_SPLIT], showVehicleColumn: true });

		const named = screen.getByText('Arco').closest('button') as HTMLElement;
		expect(named.querySelector('p')).toHaveTextContent('Arco');
		expect(named).toHaveTextContent(/Fuel & charging ·\s*Daily Driver ·\s*Mar 21, 2024/);

		const unnamed = screen.getByText('Maintenance').closest('button') as HTMLElement;
		expect(unnamed.querySelector('p')).toHaveTextContent('Maintenance');
		expect(unnamed).not.toHaveTextContent(/Maintenance ·/);

		const split = screen.getByText('Car wash').closest('button') as HTMLElement;
		expect(split.querySelector('p')).toHaveTextContent(/^Car wash$/);
		expect(split.querySelectorAll('p')[1]).toHaveTextContent(/^Split\s*Fuel & charging ·/);
	});

	test("a fill shows the vehicle's unit, or the user's own unit when the vehicle isn't passed", async () => {
		useLayout('compact');
		const units = vi.spyOn(settingsStore, 'unitPreferences', 'get').mockReturnValue({
			distanceUnit: 'kilometers',
			volumeUnit: 'liters',
			chargeUnit: 'kwh'
		});
		const fill = expense({ id: 'fill', description: 'Shell', volume: 40 });
		const gallonCar: Vehicle = {
			...VEHICLE,
			unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
		};
		try {
			const { unmount } = await mountTable({ expenses: [fill], vehicles: [] });
			expect(screen.getByText('40 L')).toBeTruthy();
			unmount();

			await mountTable({ expenses: [fill], vehicles: [gallonCar] });
			expect(screen.getByText('40 gal')).toBeTruthy();
		} finally {
			units.mockRestore();
		}
	});

	test("each row with an odometer reading shows it in the car's unit, and rows without one show none", async () => {
		useLayout('compact');
		const kmCar: Vehicle = {
			...VEHICLE,
			unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }
		};
		const service = expense({
			id: 'svc',
			category: 'maintenance',
			description: 'Tyres',
			mileage: 72000
		});
		const payment = expense({ id: 'pay', category: 'financial', description: 'Loan' });
		await mountTable({ expenses: [service, payment], vehicles: [kmCar], ledger: true });

		const meta = (name: string) =>
			(screen.getByText(name).closest('button') as HTMLElement).querySelectorAll('p')[1];
		expect(meta('Tyres')).toHaveTextContent(/72,000 km$/);
		expect(meta('Loan')).not.toHaveTextContent(/\bkm\b|\bmi\b/);
	});

	test('the desktop table opens each row with the description, falling back to the category', async () => {
		useLayout('wide');
		const { container } = await mountTable({ expenses: [NAMED, UNNAMED, ...NAMED_SPLIT] });

		expect(container.querySelector('thead th')).toHaveTextContent('Description');
		const firstCells = [...container.querySelectorAll('tbody tr')].map(
			tr => tr.querySelector('td')?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
		);
		expect(firstCells).toEqual(['Arco Main St', 'Maintenance', 'Car wash']);
	});
});

describe('ExpensesTable month groups', () => {
	const TOTALS = new Map([
		['2024-03', 1234.5],
		['2024-02', 300]
	]);

	test.each(['compact', 'wide'] as const)(
		'%s: a date-sorted list gets one month heading per month, with the total for the whole filter',
		async layout => {
			useLayout(layout);
			await mountTable({ monthTotals: TOTALS });

			const headings = screen.getAllByRole('heading', { level: 2 });
			expect(headings.map(h => h.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
				'March 2024 total $1,234.50',
				'February 2024 total $300.00',
				'January 2024'
			]);
		}
	);

	test('ledger: a wide screen gets the row list and month headings, with no table or toolbar', async () => {
		useLayout('wide');
		await mountTable({ monthTotals: TOTALS, ledger: true });

		expect(screen.queryByRole('table')).toBeNull();
		expect(screen.queryByRole('combobox', { name: /Category/ })).toBeNull();
		expect(screen.queryByRole('button', { name: /^Amount/ })).toBeNull();
		expect(screen.getByTestId('expense-ledger')).toBeTruthy();
		const headings = screen.getAllByRole('heading', { level: 2 });
		expect(headings[0]?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
			'March 2024 total $1,234.50'
		);
	});

	test('ledger: month headings take the level the page asks for', async () => {
		useLayout('wide');
		await mountTable({ monthTotals: TOTALS, ledger: true, monthHeadingLevel: 4 });
		expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
		expect(screen.getAllByRole('heading', { level: 4 })[0]?.textContent).toMatch(/March 2024/);
	});

	test('under a month heading a row drops the year, and no detail breaks across lines', async () => {
		useLayout('wide');
		const { container } = await mountTable({ monthTotals: TOTALS, ledger: true });
		const line = container.querySelector('[data-testid="expense-row"] p.text-sm');
		expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toMatch(/·\s*Mar 20$/);
		const parts = [...(line?.querySelectorAll('span.whitespace-nowrap') ?? [])].map(s =>
			s.textContent?.trim()
		);
		expect(parts.at(-1)).toBe('Mar 20');
		expect(parts.some(p => /(Mar|Feb) \d+, \d{4}/.test(p ?? ''))).toBe(false);
		expect(parts.filter(p => p?.endsWith(' ·')).length).toBe(parts.length - 1);
		expect(parts.some(p => p?.startsWith('·'))).toBe(false);
	});

	test('ledger: sorted by amount, the rows run in one list with no month headings', async () => {
		useLayout('wide');
		await mountTable({
			monthTotals: TOTALS,
			ledger: true,
			activeSortBy: 'amount',
			activeSortDir: 'desc',
			onSortChange: vi.fn()
		});

		expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
		expect(screen.getAllByTestId('expense-row')).toHaveLength(STANDALONE.length);
	});

	test.each(['compact', 'wide'] as const)(
		'%s: sorting by amount drops the month headings',
		async layout => {
			useLayout(layout);
			await mountTable({ monthTotals: TOTALS });

			await clickSort('Amount');

			expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
		}
	);

	test('without month totals the list stays ungrouped', async () => {
		useLayout('compact');
		await mountTable();

		expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(0);
	});
});

describe('ExpensesTable a queued delete the server refused', () => {
	afterEach(() => {
		offlineChangeQueue.current = [];
	});

	test('Keep expense asks first, then drops the queued delete and shows the row as usual', async () => {
		offlineChangeQueue.current = [
			{
				kind: 'delete',
				id: 'change-mid',
				serverId: 'mid',
				vehicleId: VEHICLE.id,
				baseUpdatedAt: MID_LARGE.updatedAt,
				timestamp: 1,
				needsAttention: true,
				attentionReason: 'Part of a split'
			}
		];
		await mountTable();

		expect(screen.getByText('Not deleted: Part of a split')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: /and drop the offline delete/ }));
		const dialog = await screen.findByRole('alertdialog', { name: 'Keep this expense?' });
		expect(offlineChangeQueue.current).toHaveLength(1);
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Keep expense' }));

		await waitFor(() => expect(offlineChangeQueue.current).toEqual([]));
		expect(screen.queryByText(/^Not deleted:/)).toBeNull();
	});
});
