import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { Expense, ExpenseSummary, Vehicle } from '#lib/types/index.ts';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

const goto = vi.fn((_url: string, _options?: object) => Promise.resolve());
vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: (url: string, options?: object) => (options ? goto(url, options) : goto(url))
}));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params: Record<string, string> = {}) =>
		path.replace(/\[(\w+)\]/g, (_m, key: string) => params[key] ?? '')
}));

const handleErrorWithNotification = vi.fn<(error: unknown, context?: string) => void>();
vi.mock('#lib/utils/error-handling.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/error-handling.ts')>()),
	handleErrorWithNotification: (error: unknown, context?: string) =>
		handleErrorWithNotification(error, context)
}));

const captured: Record<string, Record<string, unknown>> = {};
function capture(name: string) {
	return {
		default: (_anchor: unknown, props: Record<string, unknown>) => {
			captured[name] = props;
		}
	};
}

function captureWithMarker(name: string) {
	return {
		default: (anchor: Comment, props: Record<string, unknown>) => {
			captured[name] = props;
			const marker = document.createElement('div');
			marker.dataset['mock'] = name;
			anchor.before(marker);
		}
	};
}

vi.mock('#lib/components/expenses/ExpensesTable.svelte', () => capture('table'));
vi.mock('#lib/components/charts/index.ts', () => ({
	AppBarChart: (_anchor: unknown, props: Record<string, unknown>) => {
		captured['categories'] = props;
	}
}));
vi.mock('#lib/components/charts/ExpenseTrendChart.svelte', () => captureWithMarker('trend'));
vi.mock('#lib/components/charts/FuelEfficiencyTrendChart.svelte', () => capture('fuelTrend'));
vi.mock('#lib/components/vehicles/VehiclePhotoCarousel.svelte', () => capture('photos'));
vi.mock('#lib/components/vehicles/FinanceTab.svelte', () => capture('finance'));
vi.mock('#lib/components/vehicles/OdometerTab.svelte', () => capture('odometer'));
vi.mock('#lib/components/vehicles/ShareVehicleDialog.svelte', () => capture('share'));
vi.mock('#lib/components/vehicles/PeopleTab.svelte', () => capture('people'));
vi.mock('#lib/components/vehicles/FuelEfficiencyStatsCard.svelte', () => capture('fuelStats'));
vi.mock('#lib/components/vehicles/CommunityCompareCard.svelte', () => capture('compare'));
vi.mock('#lib/components/common/MediaCaptureDialog.svelte', () => capture('media'));
vi.mock('#lib/components/insurance/InsuranceTab.svelte', () => captureWithMarker('insurance'));

const getExpensesByVehicle = vi.fn();
const getMonthlyTotals = vi.fn((..._args: unknown[]) =>
	Promise.resolve([] as Array<{ month: string; amount: number }>)
);
const updateExpense = vi.fn((..._args: unknown[]) => new Promise(() => {}));
const getExpenseSummary = vi.fn();
const downloadExpensesCsv = vi.fn();

const getRecentExpenses = vi.fn();
const listReminders = vi.fn();
const getPoliciesForVehicle = vi.fn();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { list: (...args: unknown[]) => listReminders(...args) }
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: {
		getPoliciesForVehicle: (...args: unknown[]) => getPoliciesForVehicle(...args)
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpensesByVehicle: (vehicleId: string, params: { limit?: number }) =>
			params.limit === 3
				? getRecentExpenses(vehicleId, params)
				: getExpensesByVehicle(vehicleId, params),
		getExpenseSummary: (...args: unknown[]) => getExpenseSummary(...args),
		downloadExpensesCsv: (...args: unknown[]) => downloadExpensesCsv(...args),
		updateExpense: (...args: unknown[]) => updateExpense(...args),
		getMonthlyTotals: (...args: unknown[]) => getMonthlyTotals(...args)
	}
}));

const getVehicle = vi.fn();
const getVehicleStats = vi.fn();
const getPhotos = vi.fn();
const getFuelEfficiency = vi.fn();

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: (...args: unknown[]) => getVehicle(...args),
		getVehicleStats: (...args: unknown[]) => getVehicleStats(...args),
		getPhotos: (...args: unknown[]) => getPhotos(...args),
		getPhotoThumbnailUrl: (vehicleId: string, photoId: string) => `/thumb/${vehicleId}/${photoId}`,
		uploadPhoto: () => Promise.resolve({}),
		deletePhoto: () => Promise.resolve(),
		setCoverPhoto: () => Promise.resolve({})
	}
}));

vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { getFuelEfficiency: (...args: unknown[]) => getFuelEfficiency(...args) }
}));

import Page from '../+page.svelte';
await import('#lib/components/vehicles/VehicleActionsMenu.svelte');
import { forgetRecentlySynced, rememberSynced } from '#lib/utils/sync/recently-synced.svelte.ts';
import { offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { twelveMonthWindowStart } from '#lib/utils/fuel-economy.ts';
import { resetPendingEdits, scheduleEdit, undoEdit } from '#lib/utils/pending-edits.svelte.ts';
import {
	resetPendingDeletes,
	scheduleDelete,
	undoDelete
} from '#lib/utils/pending-deletes.svelte.ts';

const VEHICLE = {
	id: 'v1',
	userId: 'u1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	nickname: 'Daily Driver',
	unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const rules = (...permissions: string[]) => permissions.map(p => [p, 'all']);
const VIEWER_READS = ['vehicle.expense.read', 'vehicle.odometer.read', 'vehicle.trip.read'];
const EDITOR_WRITES = ['vehicle.expense.write', 'vehicle.odometer.write', 'vehicle.trip.write'];

const VIEWER_VEHICLE = {
	...VEHICLE,
	sharedAccess: { level: 'viewer', sharedBy: 'owner@example.com' },
	rules: rules(...VIEWER_READS)
} as unknown as Vehicle;

const EDITOR_VEHICLE = {
	...VEHICLE,
	sharedAccess: { level: 'editor', sharedBy: 'owner@example.com' },
	rules: rules(...VIEWER_READS, ...EDITOR_WRITES)
} as unknown as Vehicle;

const EMPTY_SUMMARY: ExpenseSummary = {
	totalAmount: 0,
	expenseCount: 0,
	recentAmount: 0,
	monthlyAverage: 0,
	categoryBreakdown: [],
	monthlyTrend: [],
	costBuckets: { ownershipTotal: 0, runningTotal: 0, previous: null, byVehicle: [] }
} as unknown as ExpenseSummary;

const DATA_SUMMARY = {
	totalAmount: 1500,
	expenseCount: 3,
	recentAmount: 200,
	monthlyAverage: 125,
	categoryBreakdown: [
		{ category: 'fuel', amount: 300 },
		{ category: 'maintenance', amount: 1200 }
	],
	monthlyTrend: [{ period: '2026-10', amount: 1500, count: 3 }],
	costBuckets: { ownershipTotal: 0, runningTotal: 1500, previous: null, byVehicle: [] }
} as unknown as ExpenseSummary;

const EXPENSE = {
	id: 'e1',
	vehicleId: 'v1',
	userId: 'u1',
	category: 'fuel',
	amount: 45.5,
	date: '2024-03-15T12:00:00.000Z',
	tags: [],
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
} as unknown as Expense;

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise(resolve => setTimeout(resolve, 0));
	}
}

async function mount() {
	const view = render(Page, { props: { data: { vehicleId: 'v1' } } as never });
	await settle();
	return view;
}

async function openDetails() {
	await fireEvent.click(screen.getByRole('button', { name: 'Details and photos' }));
	await settle();
}

const TAB_CONTENT_MOUNTED: Record<string, () => unknown> = {
	Overview: () => true,
	Expenses: () => screen.queryByRole('textbox', { name: 'Search expenses' }),
	Odometer: () => captured['odometer']
};

async function openTab(name: string) {
	await fireEvent.click(screen.getByRole('tab', { name }));
	await waitFor(() => expect(TAB_CONTENT_MOUNTED[name]?.()).toBeTruthy());
	await settle();
}

async function pickFilter(name: string) {
	if (!screen.queryByRole('dialog')) {
		await fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
	}
	await fireEvent.click(await screen.findByRole('button', { name }));
	await settle();
}

function lastListParams(): Record<string, unknown> {
	return getExpensesByVehicle.mock.calls.at(-1)?.[1] as Record<string, unknown>;
}

beforeAll(async () => {
	await import('#lib/components/expenses/ExpenseSearchFilters.svelte');
});

beforeEach(() => {
	vi.clearAllMocks();
	for (const key of Object.keys(captured)) delete captured[key];
	getVehicle.mockResolvedValue(VEHICLE);
	getVehicleStats.mockResolvedValue(null);
	getPhotos.mockResolvedValue({ data: [] });
	getFuelEfficiency.mockResolvedValue({ fuelEfficiencyTrend: [] });
	getExpenseSummary.mockResolvedValue(EMPTY_SUMMARY);
	getExpensesByVehicle.mockResolvedValue({
		data: [EXPENSE],
		pagination: { totalCount: 1, limit: 20, offset: 0, hasMore: false }
	});
	downloadExpensesCsv.mockResolvedValue(undefined);
	getRecentExpenses.mockResolvedValue({
		data: [EXPENSE],
		pagination: { totalCount: 1, limit: 3, offset: 0, hasMore: false }
	});
	listReminders.mockResolvedValue([]);
	getPoliciesForVehicle.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
});

describe('vehicle detail page loading and not-found', () => {
	test('shows skeletons and no tabs while the vehicle is loading', async () => {
		getVehicle.mockReturnValue(new Promise(() => {}));
		const { container } = await mount();

		expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
		expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull();
	});

	test('a missing vehicle notifies, redirects to the dashboard and shows not-found', async () => {
		const failure = new ApiError('Vehicle not found', 404);
		getVehicle.mockRejectedValue(failure);
		await mount();

		expect(handleErrorWithNotification).toHaveBeenCalledWith(failure, "Couldn't load this vehicle");
		expect(goto).toHaveBeenCalledWith('/dashboard');
		expect(screen.getByText('Vehicle not found')).toBeInTheDocument();
		expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull();
		expect(getPhotos).not.toHaveBeenCalled();
	});

	test('Back to Dashboard on the not-found state navigates to the dashboard', async () => {
		getVehicle.mockRejectedValue(new ApiError('Vehicle not found', 404));
		await mount();
		goto.mockClear();

		await fireEvent.click(screen.getByRole('button', { name: 'Back to Dashboard' }));

		expect(goto).toHaveBeenCalledWith('/dashboard');
	});
});

describe('vehicle detail page overview', () => {
	test('the overview loads the community comparison for this vehicle below fuel economy', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		await mount();
		await vi.waitFor(() => expect(captured['compare']).toBeDefined());
		expect((captured['compare']?.['vehicle'] as { id: string } | undefined)?.id).toBe('v1');
		expect(captured['compare']?.['isOwner']).toBe(true);
	});

	test('the nickname titles the page and the owner sees Share and Add expense', async () => {
		await mount();

		expect(document.title).toBe('Daily Driver - VROOM Car Tracker');
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('button', { name: 'Share' })).toHaveClass('hidden', 'lg:inline-flex');
		expect(screen.getByRole('button', { name: 'More actions' })).toBeInTheDocument();
		expect(screen.getAllByRole('link', { name: /Add expense/ })[0]).toHaveAttribute(
			'href',
			'/expenses/new?vehicleId=v1&returnTo=/vehicles/v1'
		);
	});

	test('the overview headings go in order from the page h1', async () => {
		await mount();
		await openDetails();

		const levels = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6'), h =>
			Number(h.tagName[1])
		);
		expect(levels[0]).toBe(1);
		levels.forEach((level, i) => {
			if (i > 0) expect(level - (levels[i - 1] ?? 1)).toBeLessThanOrEqual(1);
		});
		expect(
			screen.getByRole('heading', { level: 2, name: /Vehicle information/ })
		).toBeInTheDocument();
	});

	test('without a nickname the title is year, make and model', async () => {
		getVehicle.mockResolvedValue({ ...VEHICLE, nickname: null });
		await mount();

		expect(document.title).toBe('2020 Toyota Camry - VROOM Car Tracker');
	});

	test('the first Share tap mounts the share dialog open for this vehicle', async () => {
		await mount();
		expect(captured['share']).toBeUndefined();

		await fireEvent.click(screen.getByRole('button', { name: 'Share' }));

		await vi.waitFor(() => expect(captured['share']?.['open']).toBe(true));
		expect(captured['share']?.['vehicleId']).toBe('v1');
		expect(captured['share']?.['vehicleName']).toBe('Daily Driver');
	});

	test('Manage access in the share dialog moves to the People tab, which keeps the only Share button', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Share' }));
		await vi.waitFor(() => expect(captured['share']?.['onManage']).toBeTypeOf('function'));

		await (captured['share']?.['onManage'] as () => Promise<void>)();

		const peopleTab = screen.getByRole('tab', { name: 'People' });
		await vi.waitFor(() => expect(peopleTab).toHaveAttribute('aria-selected', 'true'));
		expect(document.activeElement).toBe(peopleTab);
		await vi.waitFor(() => expect(captured['people']?.['onShare']).toBeTypeOf('function'));
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
		expect(captured['share']?.['onManage']).toBeUndefined();
	});

	test('the More menu mounts its items only while open, and its Share closes it and opens the dialog', async () => {
		await mount();
		expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(1);

		await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
		const menu = await screen.findByRole('dialog', { name: 'Vehicle actions' });
		const menuShare = within(menu).getByRole('button', { name: 'Share' });
		expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(2);

		await fireEvent.click(menuShare);

		await vi.waitFor(() => expect(captured['share']?.['open']).toBe(true));
		expect(screen.getAllByRole('button', { name: 'Share' })).toHaveLength(1);
	});

	test('on the People tab the More menu offers Edit but no Share', async () => {
		render(Page, { props: { data: { vehicleId: 'v1', tab: 'people' } } as never });
		await settle();
		expect(screen.getByRole('tab', { name: 'People' })).toHaveAttribute('aria-selected', 'true');
		await vi.waitFor(() => expect(captured['people']).toBeDefined());
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
		const menu = await screen.findByRole('dialog', { name: 'Vehicle actions' });

		expect(within(menu).getByRole('link', { name: 'Edit' })).toBeInTheDocument();
		expect(within(menu).queryByRole('button', { name: 'Share' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
	});

	test('the More menu offers New reminder for this car', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
		const menu = await screen.findByRole('dialog', { name: 'Vehicle actions' });

		expect(within(menu).getByRole('link', { name: 'New reminder' })).toHaveAttribute(
			'href',
			'/reminders/new?vehicleId=v1'
		);
	});

	test('on desktop, where there is no More menu, the header offers New reminder beside Edit', async () => {
		await mount();

		const header = screen.getByRole('link', { name: 'New reminder' });
		expect(header).toHaveAttribute('href', '/reminders/new?vehicleId=v1');
		expect(header).toHaveClass('hidden', 'lg:inline-flex');
	});

	test('the desktop header offers no New reminder to a member who may not add reminders', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.write')
		} as unknown as Vehicle);
		await mount();

		expect(screen.queryByRole('link', { name: 'New reminder' })).toBeNull();
	});

	test('an editor who may add reminders, but not edit the car, gets New reminder alone', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.reminder.write')
		} as unknown as Vehicle);
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
		const menu = await screen.findByRole('dialog', { name: 'Vehicle actions' });

		expect(within(menu).getByRole('link', { name: 'New reminder' })).toBeInTheDocument();
		expect(within(menu).queryByRole('link', { name: 'Edit' })).toBeNull();
	});

	test('a member who may not add reminders is not offered New reminder', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.write')
		} as unknown as Vehicle);
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
		const menu = await screen.findByRole('dialog', { name: 'Vehicle actions' });

		expect(within(menu).getByRole('link', { name: 'Edit' })).toBeInTheDocument();
		expect(within(menu).queryByRole('link', { name: 'New reminder' })).toBeNull();
	});

	test('on the People tab a member who can only manage access gets no More actions at all', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.share.manage')
		} as unknown as Vehicle);
		render(Page, { props: { data: { vehicleId: 'v1', tab: 'people' } } as never });
		await settle();
		expect(screen.getByRole('tab', { name: 'People' })).toHaveAttribute('aria-selected', 'true');
		await vi.waitFor(() => expect(captured['people']).toBeDefined());

		expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
	});

	test('the first Upload photos tap mounts the upload dialog open', async () => {
		await mount();
		await openDetails();
		expect(captured['media']).toBeUndefined();
		expect(captured['photos']?.['onUpload']).toBeTypeOf('function');

		(captured['photos']?.['onUpload'] as () => void)();
		await settle();

		expect(captured['media']?.['open']).toBe(true);
		expect(captured['media']?.['title']).toBe('Upload vehicle photos');
	});

	test('a vehicle with no expenses shows the no-expenses empty state', async () => {
		await mount();

		expect(screen.getByText('No expenses yet')).toBeInTheDocument();
		expect(captured['period']).toBeUndefined();
	});

	function rememberFirstExpense() {
		rememberSynced({
			id: 'offline-1',
			clientId: 'c-1',
			vehicleId: 'v1',
			tags: [],
			category: 'misc',
			amount: 12.34,
			date: '2026-11-26T12:00:00.000Z',
			description: 'Car wash on Elm',
			timestamp: 1,
			synced: true,
			version: '3.0'
		});
	}

	test("a car's just-synced first expense shows in place of the empty state while the recent list loads", async () => {
		getRecentExpenses.mockReturnValue(new Promise(() => {}));
		rememberFirstExpense();
		try {
			await mount();

			expect(await screen.findByText('Car wash on Elm')).toBeInTheDocument();
			expect(screen.getByRole('heading', { name: 'Recent expenses' })).toBeInTheDocument();
			expect(screen.queryByText('No expenses yet')).toBeNull();
		} finally {
			forgetRecentlySynced();
		}
	});

	test('once the summary and the recent list both answer empty, a just-synced row gives way to the empty state', async () => {
		getRecentExpenses.mockResolvedValue({
			data: [],
			pagination: { totalCount: 0, limit: 3, offset: 0, hasMore: false }
		});
		rememberFirstExpense();
		try {
			await mount();

			expect(await screen.findByText('No expenses yet')).toBeInTheDocument();
			expect(screen.queryByText('Car wash on Elm')).toBeNull();
		} finally {
			forgetRecentlySynced();
		}
	});

	test('a shared viewer cannot share, add expenses or load owner-only photos', async () => {
		getVehicle.mockResolvedValue(VIEWER_VEHICLE);
		await mount();

		expect(screen.getByText('No expenses yet')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
		expect(screen.queryByRole('link', { name: /Add expense/ })).toBeNull();
		expect(captured['share']).toBeUndefined();
		await openDetails();
		expect(getPhotos).not.toHaveBeenCalled();
		expect(captured['photos']?.['isOwner']).toBe(false);
	});

	test('a shared editor can add expenses but not share', async () => {
		getVehicle.mockResolvedValue(EDITOR_VEHICLE);
		await mount();

		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
		expect(screen.getAllByRole('link', { name: /Add expense/ }).length).toBeGreaterThan(0);
	});

	test('a Viewer allowed to add expenses gets Add expense, whatever the share level says', async () => {
		getVehicle.mockResolvedValue({
			...VIEWER_VEHICLE,
			rules: rules(...VIEWER_READS, 'vehicle.expense.write')
		} as unknown as Vehicle);
		await mount();

		expect(screen.getAllByRole('link', { name: /Add expense/ }).length).toBeGreaterThan(0);
	});

	test('an Editor denied adding expenses gets no Add expense', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: [...rules(...VIEWER_READS, ...EDITOR_WRITES), ['vehicle.expense.write', 'all', 0, 1]]
		} as unknown as Vehicle);
		await mount();

		expect(screen.getByText('No expenses yet')).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /Add expense/ })).toBeNull();
	});

	test('a member allowed to manage access gets Share, but not Edit', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.share.manage')
		} as unknown as Vehicle);
		await mount();

		expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
	});

	test('the cover photo becomes the header image', async () => {
		getPhotos.mockResolvedValue({
			data: [
				{ id: 'p1', isCover: false },
				{ id: 'p2', isCover: true }
			]
		});
		const { container } = await mount();

		expect(container.querySelector('img[src="/thumb/v1/p2"]')).not.toBeNull();
		await openDetails();
		expect(captured['photos']?.['photos']).toHaveLength(2);
	});

	test('?tab= opens that tab, and an unknown tab falls back to Overview', async () => {
		const view = render(Page, { props: { data: { vehicleId: 'v1', tab: 'odometer' } } as never });
		await settle();
		expect(screen.getByRole('tab', { name: 'Odometer' })).toHaveAttribute('aria-selected', 'true');
		view.unmount();

		render(Page, { props: { data: { vehicleId: 'v1', tab: 'nope' } } as never });
		await settle();
		expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
	});

	test('Add expense on the Loan tab starts the entry as a Financial payment on that loan', async () => {
		render(Page, { props: { data: { vehicleId: 'v1', tab: 'loan' } } as never });
		await settle();
		expect(screen.getAllByRole('link', { name: /Add expense/ })[0]).toHaveAttribute(
			'href',
			'/expenses/new?vehicleId=v1&category=financial&returnTo=/vehicles/v1%3Ftab%3Dloan'
		);
		cleanup();

		getVehicle.mockResolvedValue({ ...VEHICLE, financing: { id: 'fin-1', isActive: true } });
		render(Page, { props: { data: { vehicleId: 'v1', tab: 'loan' } } as never });
		await settle();
		expect(screen.getAllByRole('link', { name: /Add expense/ })[0]).toHaveAttribute(
			'href',
			'/expenses/new?vehicleId=v1&category=financial&financingId=fin-1&returnTo=/vehicles/v1%3Ftab%3Dloan'
		);
		cleanup();

		getVehicle.mockResolvedValue({ ...VEHICLE, financing: { id: 'fin-1', isActive: false } });
		render(Page, { props: { data: { vehicleId: 'v1', tab: 'loan' } } as never });
		await settle();
		expect(screen.getAllByRole('link', { name: /Add expense/ })[0]).toHaveAttribute(
			'href',
			'/expenses/new?vehicleId=v1&category=financial&returnTo=/vehicles/v1%3Ftab%3Dloan'
		);
	});

	test('insurance is its own tab, loaded only when opened', async () => {
		await mount();
		expect(captured['insurance']).toBeUndefined();

		await fireEvent.click(screen.getByRole('tab', { name: 'Insurance' }));

		await waitFor(() => expect(captured['insurance']).toBeDefined());
		expect(captured['insurance']?.['vehicleId']).toBe('v1');
		expect(captured['insurance']?.['readOnly']).toBe(false);
	});

	test('policies stay read-only for a member, even one allowed to write insurance', async () => {
		getVehicle.mockResolvedValue({
			...EDITOR_VEHICLE,
			rules: rules(...VIEWER_READS, ...EDITOR_WRITES, 'vehicle.insurance.write')
		} as unknown as Vehicle);
		await mount();

		await fireEvent.click(screen.getByRole('tab', { name: 'Insurance' }));

		await waitFor(() => expect(captured['insurance']).toBeDefined());
		expect(captured['insurance']?.['readOnly']).toBe(true);
	});

	test('details and photos sit behind one disclosure, closed at first', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		const { container } = await mount();
		const trigger = screen.getByRole('button', { name: 'Details and photos' });
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
		expect(captured['photos']).toBeUndefined();
		expect(screen.queryByRole('heading', { name: /Vehicle information/ })).toBeNull();

		await fireEvent.click(trigger);
		await waitFor(() => expect(captured['photos']).toBeDefined());
		expect(container.querySelector('[data-mock="insurance"]')).toBeNull();

		expect(trigger).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getByRole('heading', { level: 2, name: /Vehicle information/ })).toBeVisible();
		expect(captured['photos']).toBeDefined();
	});

	test('a summary failure shows the error and Retry reloads into the data view', async () => {
		const failure = new ApiError('Summary service down', 500);
		getExpenseSummary.mockRejectedValueOnce(failure);
		getExpenseSummary.mockResolvedValueOnce(DATA_SUMMARY);
		await mount();

		expect(handleErrorWithNotification).not.toHaveBeenCalledWith(
			failure,
			"Couldn't load the expense summary"
		);
		expect(screen.getByText("Couldn't load the expense summary")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.queryByText('Summary service down')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();

		expect(getExpenseSummary).toHaveBeenCalledTimes(2);
		expect(screen.queryByText("Couldn't load the expense summary")).toBeNull();
		expect(screen.getByTestId('cost-per-mile-hero')).toBeInTheDocument();
	});

	test('a non-Error summary failure shows the same title and hint', async () => {
		getExpenseSummary.mockRejectedValueOnce('boom');
		await mount();

		expect(screen.getAllByText("Couldn't load the expense summary")).toHaveLength(1);
		expect(screen.getByText(UNEXPECTED_FAILURE_MESSAGE)).toBeInTheDocument();
	});

	test('with expenses the overview loads all-time figures and hands trend and category data to its cards', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		getFuelEfficiency.mockResolvedValue({
			fuelEfficiencyTrend: [{ date: '2026-10-01', efficiency: 30, mileage: 1000 }]
		});
		await mount();

		expect(getExpenseSummary).toHaveBeenCalledWith({ vehicleId: 'v1', period: 'all' });
		expect(getVehicleStats).toHaveBeenCalledWith('v1', 'all');
		expect(getVehicleStats).toHaveBeenCalledWith('v1', '1y');
		expect(getFuelEfficiency).toHaveBeenCalledWith({
			vehicleId: 'v1',
			since: twelveMonthWindowStart()
		});
		expect(captured['fuelStats']?.['trend']).toHaveLength(1);
		expect(captured['fuelStats']?.['chart']).toBeTypeOf('function');
		expect(captured['trend']).toBeUndefined();
		expect(captured['categories']).toBeUndefined();

		await openTab('Expenses');
		await waitFor(() => expect(captured['categories']).toBeDefined());
		expect(captured['trend']?.['description']).toBe('All time');
		expect(captured['trend']?.['data']).toHaveLength(1);
		const bars = captured['categories'];
		expect(bars?.['title']).toBe('Spending by category');
		expect(bars?.['orientation']).toBe('horizontal');
		expect([bars?.['x'], bars?.['y']]).toEqual(['value', 'label']);
		const rows = bars?.['data'] as { key: string }[];
		expect(rows.map(row => row.key)).toEqual(['maintenance', 'fuel']);
	});

	test('an expense still queued for this car counts in the category chart', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		offlineExpenseQueue.current = [
			{
				id: 'offline-q',
				clientId: 'c-q',
				vehicleId: 'v1',
				tags: [],
				category: 'misc',
				amount: 50,
				date: '2026-11-26T12:00:00.000Z',
				timestamp: 1,
				synced: false,
				version: '3.0'
			},
			{
				id: 'offline-other',
				clientId: 'c-other',
				vehicleId: 'v2',
				tags: [],
				category: 'fuel',
				amount: 999,
				date: '2026-11-26T12:00:00.000Z',
				timestamp: 2,
				synced: false,
				version: '3.0'
			}
		];
		try {
			await mount();
			await openTab('Expenses');
			await waitFor(() => expect(captured['categories']).toBeDefined());
			const rows = captured['categories']?.['data'] as { key: string; value: number }[];
			expect(rows.map(row => [row.key, row.value])).toEqual([
				['maintenance', 1200],
				['fuel', 300],
				['misc', 50]
			]);
		} finally {
			offlineExpenseQueue.current = [];
		}
	});

	test('a category breakdown that totals zero draws no category chart', async () => {
		getExpenseSummary.mockResolvedValue({
			...DATA_SUMMARY,
			categoryBreakdown: [{ category: 'fuel', amount: 0 }]
		});
		await mount();

		expect(screen.getByTestId('cost-per-mile-hero')).toBeInTheDocument();
		expect(captured['categories']).toBeUndefined();
	});

	test('fuel efficiency, stats and photo failures are reported without blocking the page', async () => {
		getFuelEfficiency.mockRejectedValue(new Error('a'));
		getVehicleStats.mockRejectedValue(new Error('b'));
		getPhotos.mockRejectedValue(new Error('c'));
		await mount();

		const contexts = handleErrorWithNotification.mock.calls.map(call => call[1]);
		expect(contexts).toEqual(
			expect.arrayContaining([
				"Couldn't load fuel efficiency",
				"Couldn't load the vehicle's stats",
				"Couldn't load photos"
			])
		);
		expect(screen.getByRole('tab', { name: 'Overview' })).toBeInTheDocument();
	});

	test('a stats failure is one inline message in the hero, and Retry reloads the stats', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		let allTimeCalls = 0;
		getVehicleStats.mockImplementation(async (_id: string, period: string) => {
			if (period !== 'all') return { currentOdometer: 25000, currentMileage: 25000 };
			allTimeCalls += 1;
			if (allTimeCalls === 1) throw new Error('b');
			return { currentOdometer: 25000, currentMileage: 25000 };
		});
		await mount();

		expect(screen.getByRole('alert')).toHaveTextContent("Cost per km isn't available right now");
		expect(handleErrorWithNotification.mock.calls.map(call => call[1])).not.toContain(
			"Couldn't load the vehicle's stats"
		);
		const retry = screen.getByRole('button', { name: 'Retry' });
		retry.focus();
		await fireEvent.click(retry);
		await settle();

		expect(allTimeCalls).toBe(2);
		expect(screen.queryByText("Cost per km isn't available right now")).toBeNull();
		expect(screen.getByTestId('cost-per-mile-hero')).toHaveFocus();
	});

	test("an electric vehicle's failed trend load names electric efficiency", async () => {
		let resolveVehicle: (v: unknown) => void = () => {};
		getVehicle.mockReturnValue(new Promise(resolve => (resolveVehicle = resolve)));
		getFuelEfficiency.mockRejectedValue(new Error('a'));
		const mounted = mount();
		await settle();
		resolveVehicle({ ...VEHICLE, vehicleType: 'electric' });
		await mounted;
		await settle();

		const contexts = handleErrorWithNotification.mock.calls.map(call => call[1]);
		expect(contexts).toContain("Couldn't load electric efficiency");
		expect(contexts).not.toContain("Couldn't load fuel efficiency");
	});
});

describe('vehicle detail page tabs', () => {
	test('switching tabs writes the tab into the URL without adding a history entry', async () => {
		await mount();
		goto.mockClear();

		await openTab('Odometer');

		await waitFor(() =>
			expect(goto).toHaveBeenCalledWith(expect.stringMatching(/\?tab=odometer$/), {
				replace: true,
				reset: false
			})
		);
	});

	test('rows on the Expenses tab return to the Expenses tab after an edit', async () => {
		await mount();
		await openTab('Expenses');

		await waitFor(() => expect(captured['table']?.['returnTo']).toBe('/vehicles/v1?tab=expenses'));
	});

	test('the Odometer tab renders the odometer list with the vehicle units and write access', async () => {
		await mount();

		await openTab('Odometer');

		expect(screen.getByRole('tab', { name: 'Odometer' })).toHaveAttribute('aria-selected', 'true');
		expect(captured['odometer']?.['vehicleId']).toBe('v1');
		expect(captured['odometer']?.['canWrite']).toBe(true);
		expect(captured['odometer']?.['unitPreferences']).toEqual(VEHICLE.unitPreferences);
	});

	test('a viewer gets a read-only odometer tab', async () => {
		getVehicle.mockResolvedValue(VIEWER_VEHICLE);
		await mount();

		await openTab('Odometer');

		expect(captured['odometer']?.['canWrite']).toBe(false);
	});

	test('the Expenses tab heading follows the page h1 without skipping a level', async () => {
		await mount();
		await openTab('Expenses');

		await waitFor(() =>
			expect(document.getElementById('vehicle-expenses-heading')?.tagName).toBe('H2')
		);
	});

	test('the Expenses tab shows a loading state, not "no expenses", until its first page answers', async () => {
		let answer: (value: unknown) => void = () => {};
		getExpensesByVehicle.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		await mount();

		await openTab('Expenses');

		expect(screen.getByRole('status', { name: 'Loading expenses' })).toBeInTheDocument();
		expect(screen.getByRole('heading', { name: 'Expenses' })).toBeInTheDocument();
		expect(captured['table']).toBeUndefined();

		answer({ data: [], pagination: { totalCount: 0, limit: 20, offset: 0, hasMore: false } });
		await waitFor(() => expect(captured['table']).toBeDefined());
		expect(screen.queryByRole('status', { name: 'Loading expenses' })).toBeNull();
		expect(screen.getByRole('heading', { name: '0 expenses' })).toBeInTheDocument();
		expect(captured['table']?.['expenses']).toEqual([]);
	});

	test('an edit that moves an expense to another car takes it off this car, and Undo brings it back', async () => {
		await mount();
		await openTab('Expenses');
		await waitFor(() => expect(captured['table']).toBeDefined());
		const listedIds = () =>
			(captured['table']?.['expenses'] as Expense[]).map(expense => expense.id);
		expect(listedIds()).toEqual(['e1']);

		try {
			scheduleEdit(EXPENSE, { ...EXPENSE, vehicleId: 'v2' }, {
				vehicleId: 'v2',
				category: 'fuel',
				amount: 45.5
			} as never);
			await settle();
			expect(listedIds()).toEqual([]);

			undoEdit('e1');
			await settle();
			expect(listedIds()).toEqual(['e1']);
		} finally {
			resetPendingEdits();
		}
	});

	test('Undo of a move shows the expense again on its car even when the list loaded after the move', async () => {
		getExpensesByVehicle.mockResolvedValue({
			data: [],
			pagination: { totalCount: 0, limit: 20, offset: 0, hasMore: false }
		});
		updateExpense.mockResolvedValueOnce({
			...EXPENSE,
			vehicleId: 'v2',
			updatedAt: '2024-03-15T12:00:01.000Z'
		});
		try {
			scheduleEdit(EXPENSE, { ...EXPENSE, vehicleId: 'v2' }, {
				vehicleId: 'v2',
				category: 'fuel',
				amount: 45.5
			} as never);
			await settle();
			await mount();
			await openTab('Expenses');
			await waitFor(() => expect(captured['table']).toBeDefined());
			const listedIds = () =>
				(captured['table']?.['expenses'] as Expense[]).map(expense => expense.id);
			expect(listedIds()).toEqual([]);

			undoEdit('e1');
			await settle();
			expect(listedIds()).toEqual(['e1']);
		} finally {
			resetPendingEdits();
		}
	});

	test('a list answered after the Undo was saved keeps an expense that sorts onto a later page off page 1', async () => {
		const newer = Array.from({ length: 20 }, (_, i) => ({
			...EXPENSE,
			id: `n${i}`,
			date: `2024-06-${String(20 - i).padStart(2, '0')}T12:00:00.000Z`
		})) as Expense[];
		getExpensesByVehicle.mockResolvedValue({
			data: newer.slice(0, 19),
			pagination: { totalCount: 19, limit: 20, offset: 0, hasMore: false }
		});
		let restore: (value: unknown) => void = () => {};
		updateExpense
			.mockResolvedValueOnce({ ...EXPENSE, vehicleId: 'v2', updatedAt: '2024-03-15T12:00:01.000Z' })
			.mockReturnValueOnce(new Promise(resolve => (restore = resolve)));
		try {
			scheduleEdit(EXPENSE, { ...EXPENSE, vehicleId: 'v2' }, {
				vehicleId: 'v2',
				category: 'fuel',
				amount: 45.5
			} as never);
			await settle();
			await mount();
			await openTab('Expenses');
			await waitFor(() => expect(captured['table']).toBeDefined());
			const listedIds = () =>
				(captured['table']?.['expenses'] as Expense[]).map(expense => expense.id);

			undoEdit('e1');
			await settle();
			expect(listedIds()[0]).toBe('e1');
			getExpensesByVehicle.mockResolvedValue({
				data: newer,
				pagination: { totalCount: 21, limit: 20, offset: 0, hasMore: true }
			});
			await pickFilter('Oldest first');
			await pickFilter('Newest first');
			expect(lastListParams()).toMatchObject({ offset: 0, sortBy: 'date', sortDir: 'desc' });
			const newerIds = newer.map(expense => expense.id);
			expect(listedIds()).toEqual(newerIds);

			restore({ ...EXPENSE, updatedAt: '2024-03-15T12:00:02.000Z' });
			await settle();
			expect(listedIds()).toEqual(newerIds);
		} finally {
			resetPendingEdits();
		}
	});

	test('the category chart counts an edited expense once when the summary reloads after the save but the tab still holds the old row', async () => {
		const breakdown = (fuel: number, maintenance: number) =>
			({
				...DATA_SUMMARY,
				categoryBreakdown: [
					{ category: 'fuel', amount: fuel, count: 2 },
					{ category: 'maintenance', amount: maintenance, count: 1 }
				]
			}) as unknown as ExpenseSummary;
		getExpenseSummary
			.mockResolvedValueOnce(breakdown(300, 1200))
			.mockResolvedValue(breakdown(254.5, 1245.5));
		updateExpense.mockResolvedValueOnce({
			...EXPENSE,
			category: 'maintenance',
			updatedAt: '2024-03-15T12:00:01.000Z'
		});
		const chart = () =>
			(captured['categories']?.['data'] as { key: string; value: number }[]).map(row => [
				row.key,
				row.value
			]);
		try {
			await mount();
			await openTab('Expenses');
			await waitFor(() => expect(captured['categories']).toBeDefined());

			scheduleEdit(EXPENSE, { ...EXPENSE, category: 'maintenance' }, {
				vehicleId: 'v1',
				category: 'maintenance',
				amount: 45.5
			} as never);
			await settle();
			expect(chart()).toEqual([
				['maintenance', 1245.5],
				['fuel', 254.5]
			]);

			getExpensesByVehicle.mockReturnValueOnce(new Promise(() => {}));
			offlineExpenseQueue.current = [
				{
					id: 'offline-q',
					clientId: 'c-q',
					vehicleId: 'v1',
					tags: [],
					category: 'misc',
					amount: 50,
					date: '2026-11-26T12:00:00.000Z',
					timestamp: 1,
					synced: false,
					version: '3.0'
				}
			];
			await settle();
			offlineExpenseQueue.current = [];
			await settle();

			expect(getExpenseSummary).toHaveBeenCalledTimes(2);
			expect(chart()).toEqual([
				['maintenance', 1245.5],
				['fuel', 254.5]
			]);
		} finally {
			offlineExpenseQueue.current = [];
			resetPendingEdits();
		}
	});

	test('a retry after a failed first load shows the loading state again, not "no expenses"', async () => {
		let answer: (value: unknown) => void = () => {};
		getExpensesByVehicle
			.mockRejectedValueOnce(new ApiError('down', 500))
			.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		await mount();

		await openTab('Expenses');
		await fireEvent.click(await screen.findByRole('button', { name: /retry/i }));

		expect(await screen.findByRole('status', { name: 'Loading expenses' })).toBeInTheDocument();
		expect(captured['table']).toBeUndefined();

		answer({ data: [], pagination: { totalCount: 0, limit: 20, offset: 0, hasMore: false } });
		await waitFor(() => expect(captured['table']).toBeDefined());
		expect(screen.getByRole('heading', { name: '0 expenses' })).toBeInTheDocument();
	});

	test('the Expenses tab loads the first page only once, on first open', async () => {
		await mount();
		expect(getExpensesByVehicle).not.toHaveBeenCalled();

		await openTab('Expenses');
		await openTab('Overview');
		await openTab('Expenses');

		expect(getExpensesByVehicle).toHaveBeenCalledTimes(1);
		expect(lastListParams()).toMatchObject({
			limit: 20,
			offset: 0,
			sortBy: 'date',
			sortDir: 'desc'
		});
		expect(screen.getByRole('heading', { name: '1 expense' })).toBeInTheDocument();
		expect(captured['table']?.['expenses']).toEqual([EXPENSE]);
	});

	test('the Expenses tab is the month ledger, with month totals for this car and its filters', async () => {
		getMonthlyTotals.mockResolvedValue([{ month: '2026-03', amount: 85.4 }]);
		await mount();
		await openTab('Expenses');

		await vi.waitFor(() => expect(getMonthlyTotals).toHaveBeenCalledWith({ vehicleId: 'v1' }));
		await vi.waitFor(() =>
			expect(captured['table']?.['monthTotals']).toEqual(new Map([['2026-03', 85.4]]))
		);
		expect(screen.queryByText('All expenses')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Maintenance' }));
		await vi.waitFor(() =>
			expect(getMonthlyTotals).toHaveBeenLastCalledWith({
				vehicleId: 'v1',
				category: 'maintenance'
			})
		);
		expect(lastListParams()).toMatchObject({ category: 'maintenance', offset: 0 });
		expect(captured['table']?.['monthHeadingLevel']).toBe(4);

		await fireEvent.input(screen.getByRole('textbox', { name: 'Search expenses' }), {
			target: { value: 'costco' }
		});
		await vi.waitFor(() =>
			expect(getMonthlyTotals).toHaveBeenLastCalledWith({
				vehicleId: 'v1',
				category: 'maintenance',
				search: 'costco'
			})
		);
	});

	test('month totals follow an unsaved edit and a queued expense, as the rows do', async () => {
		getMonthlyTotals.mockResolvedValue([{ month: '2024-03', amount: 100 }]);
		const total = () => (captured['table']?.['monthTotals'] as Map<string, number>).get('2024-03');
		try {
			await mount();
			await openTab('Expenses');
			await vi.waitFor(() => expect(total()).toBe(100));

			scheduleEdit(EXPENSE, { ...EXPENSE, amount: 60 }, {
				vehicleId: 'v1',
				amount: 60
			} as never);
			await settle();
			expect(total()).toBe(114.5);

			offlineExpenseQueue.current = [
				{
					id: 'offline-q',
					clientId: 'c-q',
					vehicleId: 'v1',
					tags: [],
					category: 'misc',
					amount: 20,
					date: '2024-03-20T12:00:00.000Z',
					timestamp: 1,
					synced: false,
					version: '3.0'
				}
			];
			await settle();
			expect(total()).toBe(134.5);
		} finally {
			offlineExpenseQueue.current = [];
			resetPendingEdits();
		}
	});

	test("a deleted row leaves its month's total during the undo window, and Undo puts it back", async () => {
		getMonthlyTotals.mockResolvedValue([{ month: '2024-03', amount: 100 }]);
		const total = () => (captured['table']?.['monthTotals'] as Map<string, number>).get('2024-03');
		try {
			await mount();
			await openTab('Expenses');
			await vi.waitFor(() => expect(total()).toBe(100));

			scheduleDelete(EXPENSE);
			await settle();
			expect(total()).toBe(54.5);

			undoDelete(EXPENSE.id);
			await settle();
			expect(total()).toBe(100);
		} finally {
			resetPendingDeletes();
		}
	});

	test('an expenses load failure shows the error and Retry refetches the same page', async () => {
		const failure = new ApiError('Expenses down', 500);
		getExpensesByVehicle.mockRejectedValueOnce(failure);
		await mount();

		await openTab('Expenses');

		expect(handleErrorWithNotification).not.toHaveBeenCalledWith(failure, "Couldn't load expenses");
		expect(screen.getByText("Couldn't load expenses")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.queryByText('Expenses down')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();

		expect(getExpensesByVehicle).toHaveBeenCalledTimes(2);
		expect(lastListParams()).toMatchObject({ offset: 0 });
		expect(captured['table']?.['expenses']).toEqual([EXPENSE]);
	});

	test('a non-Error expenses failure shows the same title and hint', async () => {
		getExpensesByVehicle.mockRejectedValueOnce('boom');
		await mount();

		await openTab('Expenses');

		expect(screen.getAllByText("Couldn't load expenses")).toHaveLength(1);
		expect(screen.getByText(UNEXPECTED_FAILURE_MESSAGE)).toBeInTheDocument();
	});

	test('paging from the table and sorting from the Filters sheet refetch with the new parameters', async () => {
		await mount();
		await openTab('Expenses');

		(captured['table']?.['onPageChange'] as (offset: number) => void)(20);
		await settle();
		expect(lastListParams()).toMatchObject({ offset: 20 });

		await pickFilter('Smallest first');
		expect(lastListParams()).toMatchObject({ offset: 0, sortBy: 'amount', sortDir: 'asc' });
		expect(captured['table']?.['activeSortBy']).toBe('amount');
	});

	test('deleting the only row on a later page steps back a page and refreshes the summary', async () => {
		getExpensesByVehicle.mockResolvedValue({
			data: [EXPENSE],
			pagination: { totalCount: 21, limit: 20, offset: 20, hasMore: false }
		});
		await mount();
		await openTab('Expenses');
		(captured['table']?.['onPageChange'] as (offset: number) => void)(20);
		await settle();
		const summaryCalls = getExpenseSummary.mock.calls.length;

		await (captured['table']?.['onDelete'] as (e: Expense) => Promise<void>)(EXPENSE);
		await settle();

		expect(lastListParams()).toMatchObject({ offset: 0 });
		expect(getExpenseSummary.mock.calls.length).toBe(summaryCalls + 1);
	});

	test('clearing filters resets the category and reloads from the first page', async () => {
		await mount();
		await openTab('Expenses');
		await pickFilter('Fuel');
		expect(lastListParams()).toMatchObject({ category: 'fuel' });

		(captured['table']?.['onClearFilters'] as () => void)();
		await settle();

		expect(lastListParams()).not.toHaveProperty('category');
		expect(captured['table']?.['hasActiveFilters']).toBe(false);
	});

	test("the Filters sheet's Clear reloads the list once, without the category", async () => {
		await mount();
		await openTab('Expenses');
		await fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Maintenance' }));
		await settle();
		expect(lastListParams()).toMatchObject({ category: 'maintenance' });
		const listCalls = getExpensesByVehicle.mock.calls.length;
		const totalsCalls = getMonthlyTotals.mock.calls.length;

		await fireEvent.click(screen.getByRole('button', { name: /^Clear$/ }));
		await settle();

		expect(getExpensesByVehicle.mock.calls.length).toBe(listCalls + 1);
		expect(lastListParams()).not.toHaveProperty('category');
		expect(getMonthlyTotals.mock.calls.length).toBe(totalsCalls + 1);
		expect(getMonthlyTotals).toHaveBeenLastCalledWith({ vehicleId: 'v1' });
	});

	test('a failed CSV export is reported and the button recovers', async () => {
		const failure = new Error('export failed');
		downloadExpensesCsv.mockRejectedValue(failure);
		await mount();
		await openTab('Expenses');

		await fireEvent.click(screen.getByRole('button', { name: /export csv/i }));
		await settle();

		expect(handleErrorWithNotification).toHaveBeenCalledWith(failure, "Couldn't export expenses");
		expect(screen.getByRole('button', { name: /export csv/i })).toBeEnabled();
	});

	test('shared users cannot export CSV', async () => {
		getVehicle.mockResolvedValue(EDITOR_VEHICLE);
		await mount();
		await openTab('Expenses');

		expect(screen.queryByRole('button', { name: /export csv/i })).toBeNull();
		expect(captured['table']?.['canWrite']).toBe(true);
	});
});

describe('vehicle detail page Next up and Recent expenses', () => {
	const dueReminder = (type: 'notification' | 'expense') => ({
		reminder: {
			id: `r-${type}`,
			name: type === 'notification' ? 'Oil change' : 'Car loan',
			type,
			isActive: true,
			nextDueDate: new Date(Date.now() - 86_400_000).toISOString(),
			expenseCategory: type === 'notification' ? null : 'financial'
		},
		vehicleIds: ['v1']
	});

	test("the vehicle's due reminders lead Next up, and only a notification reminder offers Log it", async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		listReminders.mockResolvedValue([dueReminder('notification'), dueReminder('expense')]);
		await mount();

		expect(listReminders).toHaveBeenCalledWith({ vehicleId: 'v1' });
		expect(getPoliciesForVehicle).toHaveBeenCalledWith('v1');
		expect(await screen.findByRole('heading', { name: 'Next up' })).toBeInTheDocument();
		const logIt = screen.getByRole('link', { name: 'Log it: Oil change' });
		const href = new URL(logIt.getAttribute('href') ?? '', 'http://x');
		expect(href.pathname).toBe('/expenses/new');
		expect(Object.fromEntries(href.searchParams)).toMatchObject({
			vehicleId: 'v1',
			category: 'maintenance',
			description: 'Oil change',
			returnTo: '/vehicles/v1'
		});
		expect(screen.queryByRole('link', { name: /^Log it: Car loan/ })).toBeNull();
	});

	test('mileage reminders show in Next up once reached, and as soon when the car is close, in its unit', async () => {
		const mileage = (id: string, nextDueOdometer: number, mileageDue: boolean) => ({
			reminder: {
				id,
				name: id,
				type: 'notification',
				isActive: true,
				triggerMode: 'mileage',
				nextDueDate: null,
				nextDueOdometer
			},
			vehicleIds: ['v1'],
			mileageDue,
			currentOdometer: 40360
		});
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		listReminders.mockResolvedValue([
			mileage('Tyre rotation', 40000, true),
			mileage('Brake check', 41000, false),
			mileage('Oil change', 43000, false)
		]);
		await mount();

		const card = (await screen.findByRole('heading', { name: 'Next up' })).closest(
			'[data-slot="card"]'
		) as HTMLElement;
		expect(card.textContent).toContain('Reached 40,000 km');
		expect(card.textContent).toContain('Due in 640 km');
		expect(card.textContent).not.toContain('Oil change');
	});

	test('a viewer sees Next up without Log it', async () => {
		getVehicle.mockResolvedValue(VIEWER_VEHICLE);
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		listReminders.mockResolvedValue([dueReminder('notification')]);
		await mount();

		expect(await screen.findByRole('heading', { name: 'Next up' })).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /^Log it/ })).toBeNull();
	});

	test('Recent expenses shows the latest three, and See all opens the Expenses tab', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		getRecentExpenses.mockResolvedValue({
			data: [{ ...EXPENSE, description: 'Arco' }],
			pagination: { totalCount: 61, limit: 3, offset: 0, hasMore: true }
		});
		await mount();

		expect(getRecentExpenses).toHaveBeenCalledWith('v1', {
			limit: 3,
			offset: 0,
			sortBy: 'date',
			sortDir: 'desc'
		});
		expect(await screen.findByRole('heading', { name: 'Recent expenses' })).toBeInTheDocument();
		expect(screen.getByText('Arco')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'See all 61 expenses' }));
		await settle();
		expect(screen.getByRole('tab', { name: 'Expenses' })).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('tab', { name: 'Expenses' })).toHaveFocus();
	});

	test('when the recent list fails to reload after a delete, its old rows go and the error shows', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		getRecentExpenses.mockResolvedValueOnce({
			data: [{ ...EXPENSE, description: 'Arco' }],
			pagination: { totalCount: 1, limit: 3, offset: 0, hasMore: false }
		});
		await mount();
		expect(await screen.findByText('Arco')).toBeInTheDocument();
		await openTab('Expenses');

		getRecentExpenses.mockRejectedValueOnce(new ApiError('down', 500));
		await (captured['table']?.['onDelete'] as (e: Expense) => Promise<void>)(EXPENSE);
		await openTab('Overview');

		expect(await screen.findByTestId('recent-expenses-load-error')).toBeInTheDocument();
		expect(screen.queryByText('Arco')).toBeNull();
		expect(screen.queryByRole('heading', { name: 'Recent expenses' })).toBeNull();
	});

	test('a recent-expenses failure that lands before the card code loads is still handled', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		getRecentExpenses.mockImplementation(() => Promise.reject(new ApiError('down', 500)));
		listReminders.mockReturnValue(new Promise(() => {}));
		await mount();

		expect(await screen.findByTestId('recent-expenses-load-error')).toBeInTheDocument();
		expect(screen.queryByRole('heading', { name: 'Next up' })).toBeNull();
	});

	test('a failed recent-expenses load says so instead of showing an empty list', async () => {
		getExpenseSummary.mockResolvedValue(DATA_SUMMARY);
		getRecentExpenses.mockRejectedValue(new Error('down'));
		await mount();

		expect(await screen.findByTestId('recent-expenses-load-error')).toBeInTheDocument();
		expect(screen.queryByText('No expenses yet')).toBeNull();
	});
});
