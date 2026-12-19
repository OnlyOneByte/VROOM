import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import { loadOfflineExpenses } from '#lib/utils/sync/expense-outbox.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

const goto = vi.fn(() => Promise.resolve());
vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto,
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const VEHICLE = { id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 };
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() => Promise.resolve([VEHICLE])),
		getVehicle: vi.fn(() => Promise.resolve(VEHICLE))
	}
}));

const createExpense = vi.fn();
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		createExpense,
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] }))
	}
}));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;
await (await import('#lib/utils/error-handling.ts')).loadServerMessages();

const localStorageMock = window.localStorage as unknown as {
	clear: () => void;
	setItem: { mockImplementationOnce: (fn: () => void) => void };
};

async function fillAndSave(): Promise<void> {
	render(ExpenseForm, {
		props: {
			preselectedVehicleId: 'v1',
			preselectedCategory: 'other',
			preselectedAmount: '42.50'
		}
	});
	await vi.waitFor(() => expect(screen.getByDisplayValue('42.50')).toBeTruthy());
	await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
	await vi.waitFor(() => expect(createExpense).toHaveBeenCalled());
}

async function fillWithMileageAndSave(mileage: string): Promise<HTMLInputElement> {
	render(ExpenseForm, {
		props: {
			preselectedVehicleId: 'v1',
			preselectedCategory: 'misc',
			preselectedAmount: '42.50'
		}
	});
	await vi.waitFor(() => expect(screen.getByDisplayValue('42.50')).toBeTruthy());
	await fireEvent.click(screen.getByRole('button', { name: /More details/ }));
	const input = screen.getByLabelText(/Odometer/) as HTMLInputElement;
	await fireEvent.input(input, { target: { value: mileage } });
	await fireEvent.click(screen.getByRole('button', { name: /save expense/i }));
	await vi.waitFor(() => expect(createExpense).toHaveBeenCalled());
	return input;
}

function submitError(): string | null {
	return document.querySelector('[data-testid="submit-error"]')?.textContent?.trim() ?? null;
}

describe('ExpenseForm — when the queue cannot be written, a direct create is classified before anything is queued', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorageMock.clear();
		localStorageMock.setItem.mockImplementationOnce(() => {
			throw new DOMException('Quota exceeded', 'QuotaExceededError');
		});
	});

	test('a 400 is shown on the form and queues NOTHING', async () => {
		createExpense.mockRejectedValue(new ApiError('Amount must be greater than 0', 400));

		await fillAndSave();

		await vi.waitFor(() =>
			expect(submitError()).toBe("Couldn't save this expense. Amount must be greater than 0.")
		);
		expect(loadOfflineExpenses()).toEqual([]);
		expect(goto).not.toHaveBeenCalled();
	});

	test('a rejected save is shown once, inline, and focus moves to it', async () => {
		const toast = vi.spyOn(appStore, 'addNotification');
		createExpense.mockRejectedValue(new ApiError('Amount must be greater than 0', 400));

		await fillAndSave();

		const inline = await screen.findByTestId('submit-error');
		expect(inline.textContent?.trim()).toBe(
			"Couldn't save this expense. Amount must be greater than 0."
		);
		await vi.waitFor(() => expect(document.activeElement).toBe(inline));
		expect(toast).not.toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringContaining("Couldn't save this expense") })
		);
		toast.mockRestore();
	});

	test('a retry that fails validation drops the old message and moves focus to the invalid field', async () => {
		createExpense.mockRejectedValue(new ApiError('Amount must be greater than 0', 400));
		await fillAndSave();
		await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('submit-error')));
		const save = screen.getByRole('button', { name: /save expense/i });
		await fireEvent.input(screen.getByLabelText(/Amount/), { target: { value: '' } });
		save.focus();

		await fireEvent.click(save);

		await vi.waitFor(() => expect(submitError()).toBeNull());
		expect(createExpense).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/Amount/)));
	});

	test.each([
		[
			'Mileage must be greater than 41,010 (from earlier entry)',
			{ messageCode: 'MILEAGE_NOT_AFTER_EARLIER', values: { before: 41_010 } }
		],
		[
			'Mileage must be less than 50,000 (from later entry)',
			{ messageCode: 'MILEAGE_NOT_BEFORE_LATER', values: { after: 50_000 } }
		],
		['Mileage cannot be less than initial mileage', { messageCode: 'MILEAGE_BELOW_INITIAL' }]
	])('an out-of-order refusal (%s) lands on the Mileage field', async (message, details) => {
		createExpense.mockRejectedValue(new ApiError(message.replace(/,/g, ''), 400, details));

		const input = await fillWithMileageAndSave('41005');

		await vi.waitFor(() => expect(document.activeElement).toBe(input));
		expect(input).toHaveAttribute('aria-invalid', 'true');
		const describedBy = input.getAttribute('aria-describedby')?.split(' ') ?? [];
		expect(describedBy).toContain('mileage-error');
		const error = document.getElementById('mileage-error');
		expect(error).toHaveTextContent(`${message}.`);
		expect(error).toHaveAttribute('role', 'alert');
		expect(submitError()).toBeNull();
		expect(loadOfflineExpenses()).toEqual([]);
		expect(goto).not.toHaveBeenCalled();
	});

	test('a mileage 400 that is not an order refusal stays on the form', async () => {
		createExpense.mockRejectedValue(new ApiError('Mileage must be greater than 0', 400));

		const input = await fillWithMileageAndSave('41005');

		await vi.waitFor(() =>
			expect(submitError()).toBe("Couldn't save this expense. Mileage must be greater than 0.")
		);
		expect(input).toHaveAttribute('aria-invalid', 'false');
	});

	test('a 404 (vehicle deleted elsewhere) is shown on the form and queues NOTHING', async () => {
		createExpense.mockRejectedValue(new ApiError('Vehicle not found', 404));

		await fillAndSave();

		await vi.waitFor(() =>
			expect(submitError()).toBe("Couldn't save this expense. Vehicle not found.")
		);
		expect(loadOfflineExpenses()).toEqual([]);
		expect(goto).not.toHaveBeenCalled();
	});

	test('a 503 IS queued for later delivery and the user moves on', async () => {
		createExpense.mockRejectedValue(new ApiError('Service Unavailable', 503));

		await fillAndSave();

		await vi.waitFor(() => expect(loadOfflineExpenses()).toHaveLength(1));
		const [queued] = loadOfflineExpenses();
		expect(queued?.amount).toBe(42.5);
		expect(queued?.vehicleId).toBe('v1');
		expect(submitError()).toBeNull();
		await vi.waitFor(() => expect(goto).toHaveBeenCalled());
	});

	test('a queue write that fails is reported, not announced as saved', async () => {
		createExpense.mockRejectedValue(new ApiError('Service Unavailable', 503));
		localStorageMock.setItem.mockImplementationOnce(() => {
			throw new DOMException('site data is blocked', 'SecurityError');
		});

		await fillAndSave();

		await vi.waitFor(() => expect(submitError()).toMatch(/could not store the expense/i));
		expect(loadOfflineExpenses()).toEqual([]);
		expect(goto).not.toHaveBeenCalled();
	});
});
