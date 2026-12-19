import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { warmCalendars } from '../../../../../test-utils/date-picker';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const getVehicles = vi.fn<() => Promise<Vehicle[]>>();
const getVehicle = vi.fn<(id: string) => Promise<Vehicle>>();
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles, getVehicle } }));

const createExpense = vi.fn();
const getExpense = vi.fn<(id: string) => Promise<Expense | null>>();
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		createExpense,
		getExpense,
		updateExpense: vi.fn(),
		getSplitExpense: vi.fn(),
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotos: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotoThumbnailUrl: vi.fn(() => ''),
		uploadPhoto: vi.fn(),
		deletePhoto: vi.fn()
	}
}));

vi.mock('#lib/utils/sync/sync-manager.ts', () => ({
	syncManager: {
		syncSoon: vi.fn(),
		requestAutoSync: vi.fn(),
		syncAll: vi.fn(() => Promise.resolve({}))
	}
}));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;
const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
const { loadOfflineChanges, loadOfflineExpenses } =
	await import('#lib/utils/sync/expense-outbox.ts');

const SHARED_USD_CAR = {
	id: 'v9',
	make: 'Honda',
	model: 'Fit',
	year: 2019,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	ownerCurrency: 'USD',
	sharedAccess: { level: 'driver', sharedBy: 'Sam' },
	rules: [['vehicle.expense.read,vehicle.expense.write', 'vehicle']],
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const READ_ONLY_USD_CAR = {
	...SHARED_USD_CAR,
	sharedAccess: { level: 'viewer', sharedBy: 'Sam' },
	rules: [['vehicle.expense.read', 'vehicle']]
} as unknown as Vehicle;

const SHARED_EXPENSE: Expense = {
	id: 'exp-9',
	canEdit: true,
	canDelete: true,
	vehicleId: 'v9',
	userId: 'owner',
	tags: [],
	category: 'maintenance',
	amount: 12.34,
	date: dateOnlyToISO('2026-05-10'),
	description: 'Wipers',
	createdAt: '2026-05-10T12:00:00.000Z',
	updatedAt: '2026-05-10T12:00:00.000Z'
};

function amountField(): HTMLInputElement {
	return document.getElementById('amount') as HTMLInputElement;
}

async function saveWithAmount(value: string): Promise<void> {
	await fireEvent.input(amountField(), { target: { value } });
	await fireEvent.click(screen.getByRole('radio', { name: /^Maintenance/ }));
	await fireEvent.click(screen.getByRole('button', { name: /save (expense|changes)/i }));
}

beforeAll(warmCalendars);

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({ currencyUnit: 'JPY' } as never);
	getVehicles.mockResolvedValue([SHARED_USD_CAR]);
	getVehicle.mockResolvedValue(SHARED_USD_CAR);
	appStore.clearNotifications();
});

afterEach(() => {
	cleanup();
	onlineStatus.current = true;
	vi.restoreAllMocks();
	localStorage.clear();
});

describe("a yen user logging on a friend's dollar car", () => {
	test('saving $12.34 keeps the cents and says $12.34', async () => {
		render(ExpenseForm);
		await vi.waitFor(() => expect(getVehicle).toHaveBeenCalled());

		await saveWithAmount('12.34');

		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]?.amount).toBe(12.34);
		await vi.waitFor(() =>
			expect(appStore.notifications.map(n => n.message)).toContain(
				'Saved $12.34 for 2019 Honda Fit'
			)
		);
	});

	test('saving $12.34 offline keeps the cents in the queue', async () => {
		onlineStatus.current = false;
		render(ExpenseForm);
		await vi.waitFor(() => expect(getVehicle).toHaveBeenCalled());

		await saveWithAmount('12.34');

		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		expect(loadOfflineExpenses()[0]?.amount).toBe(12.34);
	});

	test('an offline edit to $45.67 keeps the cents in the queue', async () => {
		getExpense.mockResolvedValue(SHARED_EXPENSE);
		render(ExpenseForm, { props: { expenseId: 'exp-9' } });
		await vi.waitFor(() => expect(amountField().value).toBe('12.34'));
		onlineStatus.current = false;

		await fireEvent.input(amountField(), { target: { value: '45.67' } });
		await fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

		await vi.waitFor(() => expect(loadOfflineChanges()).toHaveLength(1));
		expect(loadOfflineChanges()[0]?.changes?.amount).toBe(45.67);
	});

	test('when the car details fail to load, the amount still counts in dollars', async () => {
		getVehicle.mockRejectedValue(new Error('boom'));
		render(ExpenseForm);
		await vi.waitFor(() => expect(getVehicle).toHaveBeenCalled());

		await fireEvent.input(amountField(), { target: { value: '12.34' } });
		await fireEvent.blur(amountField());

		expect(document.getElementById('amount-error')).toBeNull();
		expect(amountField()).toHaveAttribute('step', '0.01');
	});

	test('the quick amount tells a screen reader which currency it is in', async () => {
		render(ExpenseForm);
		await vi.waitFor(() => expect(getVehicle).toHaveBeenCalled());

		expect(amountField()).toHaveAccessibleDescription(/US Dollar/i);
	});

	test("an expense on a read-only shared car opens on that car, in the owner's currency", async () => {
		getVehicles.mockResolvedValue([READ_ONLY_USD_CAR]);
		getVehicle.mockResolvedValue(READ_ONLY_USD_CAR);
		getExpense.mockResolvedValue({ ...SHARED_EXPENSE, id: 'exp-10', canEdit: false });
		render(ExpenseForm, { props: { expenseId: 'exp-10' } });

		expect(await screen.findByTestId('read-only-note')).toBeInTheDocument();
		await vi.waitFor(() => expect(amountField().value).toBe('12.34'));
		expect(document.getElementById('vehicle')?.textContent).toContain('2019 Honda Fit');
	});

	test('a read-only shared expense still shows its car after a failed car list is retried', async () => {
		getVehicles.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([READ_ONLY_USD_CAR]);
		getVehicle.mockResolvedValue(READ_ONLY_USD_CAR);
		getExpense.mockResolvedValue({ ...SHARED_EXPENSE, id: 'exp-11', canEdit: false });
		render(ExpenseForm, { props: { expenseId: 'exp-11' } });

		const error = await screen.findByTestId('vehicles-load-error');
		await fireEvent.click(within(error).getByRole('button', { name: /retry/i }));

		expect(await screen.findByTestId('read-only-note')).toBeInTheDocument();
		await vi.waitFor(() =>
			expect(document.getElementById('vehicle')?.textContent).toContain('2019 Honda Fit')
		);
	});
});
