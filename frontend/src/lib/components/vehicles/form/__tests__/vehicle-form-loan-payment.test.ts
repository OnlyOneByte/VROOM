import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle, VehicleFinancing } from '#lib/types/index.ts';
import { loanPayment } from '#lib/utils/financing-calculations.ts';
import { toDateInputValue } from '#lib/utils/formatters.ts';
import VehicleForm from '../VehicleForm.svelte';

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	refreshAll: vi.fn(() => Promise.resolve())
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const FINANCING: VehicleFinancing = {
	id: 'f1',
	vehicleId: 'v1',
	financingType: 'loan',
	provider: 'Bank of America',
	originalAmount: 20_000,
	computedBalance: 10_000,
	apr: 4.5,
	termMonths: 60,
	startDate: '2020-03-15T12:00:00.000Z',
	paymentAmount: 400,
	paymentFrequency: 'monthly',
	paymentDayOfMonth: 15,
	isActive: true,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

const VEHICLE = {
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
} as unknown as Vehicle;

let loaded: VehicleFinancing = FINANCING;

const createFinancing = vi.fn((..._args: unknown[]) => Promise.resolve({}));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: () => Promise.resolve({ ...VEHICLE }),
		getFinancing: () => Promise.resolve({ ...loaded }),
		updateVehicle: () => Promise.resolve({ ...VEHICLE }),
		createVehicle: () => Promise.resolve({ ...VEHICLE }),
		createFinancing: (...args: unknown[]) => createFinancing(...args)
	}
}));

async function saveEditedVehicle(edit?: () => Promise<void>) {
	render(VehicleForm, { props: { vehicleId: 'v1' } });
	await screen.findByDisplayValue('Bank of America');
	await edit?.();
	await fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
	await waitFor(() => expect(createFinancing).toHaveBeenCalledTimes(1));
	return createFinancing.mock.calls[0]?.[1] as Partial<VehicleFinancing>;
}

describe('VehicleForm loan payment on edit', () => {
	beforeEach(() => {
		createFinancing.mockClear();
	});

	test('keeps the saved payment when the loan terms are unchanged', async () => {
		const saved = await saveEditedVehicle(async () => {
			await fireEvent.input(screen.getByLabelText('Nickname (optional)'), {
				target: { value: 'Commuter' }
			});
		});
		expect(saved.paymentAmount).toBe(400);
	});

	test('hides the recalculated preview while the loan terms are unchanged', async () => {
		render(VehicleForm, { props: { vehicleId: 'v1' } });
		await screen.findByDisplayValue('Bank of America');
		expect(screen.queryByText('Updated loan calculation preview')).toBeNull();
	});

	test('recomputes the payment when the loan terms change', async () => {
		const saved = await saveEditedVehicle(async () => {
			await fireEvent.input(screen.getByLabelText(/Original loan amount/), {
				target: { value: '30000' }
			});
			await screen.findByText('Updated loan calculation preview');
		});
		expect(saved.paymentAmount).toBe(559.29);
	});

	test('splits the principal evenly when the APR is 0%', async () => {
		const saved = await saveEditedVehicle(async () => {
			await fireEvent.input(screen.getByLabelText(/APR/), { target: { value: '0' } });
			await screen.findByText('Updated loan calculation preview');
		});
		expect(saved.paymentAmount).toBe(333.33);
	});

	test('a payment from the lender is saved instead of the calculated one', async () => {
		const saved = await saveEditedVehicle(async () => {
			await fireEvent.input(screen.getByLabelText(/Original loan amount/), {
				target: { value: '30000' }
			});
			await fireEvent.input(screen.getByLabelText(/Payment from your lender/), {
				target: { value: '555.55' }
			});
		});
		expect(saved.paymentAmount).toBe(555.55);
	});

	test('an existing loan saved without a method stays monthly', async () => {
		render(VehicleForm, { props: { vehicleId: 'v1' } });
		await screen.findByDisplayValue('Bank of America');
		expect(screen.getByRole('radio', { name: 'Monthly' })).toBeChecked();
		expect(screen.queryByText('First payment due')).toBeNull();
	});

	test('a new loan defaults to daily interest and asks for the first payment date', async () => {
		render(VehicleForm);
		await fireEvent.click(screen.getByRole('switch', { name: /loan or lease/ }));
		expect(screen.getByRole('radio', { name: 'Daily (most auto loans)' })).toBeChecked();
		expect(screen.getByText('First payment due')).toBeInTheDocument();
	});

	test('a daily interest loan keeps its method and first due date and uses the daily payment', async () => {
		loaded = {
			...FINANCING,
			interestMethod: 'daily_simple',
			firstPaymentDate: '2020-04-15T12:00:00.000Z'
		};
		try {
			const saved = await saveEditedVehicle(async () => {
				expect(screen.getByText('Funding date')).toBeInTheDocument();
				expect(screen.getByText('First payment due')).toBeInTheDocument();
				await fireEvent.input(screen.getByLabelText(/Original loan amount/), {
					target: { value: '30000' }
				});
				await screen.findByText('Updated loan calculation preview');
			});
			expect(saved.interestMethod).toBe('daily_simple');
			const firstDue = toDateInputValue(loaded.firstPaymentDate ?? '');
			expect(toDateInputValue(saved.firstPaymentDate ?? '')).toBe(firstDue);
			expect(saved.paymentAmount).toBe(
				loanPayment({
					principal: 30_000,
					apr: 4.5,
					termMonths: 60,
					interestMethod: 'daily_simple',
					startDate: toDateInputValue(loaded.startDate),
					firstPaymentDate: firstDue
				})
			);
		} finally {
			loaded = FINANCING;
		}
	});
});
