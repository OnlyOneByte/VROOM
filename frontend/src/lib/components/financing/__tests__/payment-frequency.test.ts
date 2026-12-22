import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	paymentPlanningAvailable
} from '#lib/utils/financing-calculations.ts';
import { canSave, computePlannerState } from '#lib/utils/payment-planner.ts';
import { makeLoan } from './financing-fixtures';

vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: { settings: { currencyUnit: 'USD' } }
}));

import NextPaymentCard from '../NextPaymentCard.svelte';
import PaymentPlannerDialog from '../PaymentPlannerDialog.svelte';

const NON_MONTHLY: VehicleFinancing['paymentFrequency'][] = ['weekly', 'bi-weekly', 'custom'];

function biWeeklyLoan(paymentAmount: number): VehicleFinancing {
	return makeLoan({
		originalAmount: 25_000,
		computedBalance: 25_000,
		apr: 6,
		termMonths: 60,
		paymentFrequency: 'bi-weekly',
		paymentAmount
	});
}

function mountDialog(financing: VehicleFinancing) {
	const onPaymentAmountSaved = vi.fn((_amount: number) => Promise.resolve());
	render(PaymentPlannerDialog, { props: { financing, open: true, onPaymentAmountSaved } });
	return onPaymentAmountSaved;
}

function saveButton(): HTMLButtonElement {
	return screen.getByRole('button', { name: /Save|Saving/ }) as HTMLButtonElement;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(2025, 5, 15, 12, 0, 0));
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('planner calculations are monthly-only', () => {
	test('a monthly loan keeps its minimum payment and extra-payment impact', () => {
		const monthly = makeLoan({ paymentFrequency: 'monthly' });
		expect(paymentPlanningAvailable(monthly)).toBe(true);
		expect(calculateMinimumPayment(monthly)).toBe(386.66);
		expect(calculateExtraPaymentImpact(monthly, 100).monthsSaved).toBeGreaterThan(0);
	});

	test.each(NON_MONTHLY)('a %s loan has no minimum payment and no extra-payment impact', freq => {
		const financing = makeLoan({ paymentFrequency: freq, paymentAmount: 200 });
		expect(paymentPlanningAvailable(financing)).toBe(false);
		expect(calculateMinimumPayment(financing)).toBeNull();
		const impact = calculateExtraPaymentImpact(financing, 100);
		expect(impact.monthsSaved).toBe(0);
		expect(impact.interestSaved).toBe(0);
	});

	test.each(NON_MONTHLY)('the planner state for a %s loan is monthly-only', freq => {
		const financing = makeLoan({ paymentFrequency: freq, paymentAmount: 200 });
		expect(computePlannerState(financing, 50, 0, 200).state).toBe('monthly-only');
	});
});

describe('a $25,000, 6% APR, 60-month bi-weekly loan', () => {
	test('a $240 payment is not refused as below the minimum', () => {
		const financing = biWeeklyLoan(240);
		const minimum = calculateMinimumPayment(financing) ?? 0;
		expect(computePlannerState(financing, 240, minimum, 250).state).not.toBe('below-minimum');
		expect(canSave(240, minimum, 250, false)).toBe(true);
	});

	test('the owner can save a $240 payment from the dialog', async () => {
		const onSaved = mountDialog(biWeeklyLoan(250));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '240' } });
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(240));
	});

	test('the owner can lower a saved $240 payment to $220', async () => {
		const onSaved = mountDialog(biWeeklyLoan(240));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '220' } });
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(220));
		expect(screen.queryByText(/Minimum payment is/)).toBeNull();
	});

	test('the dialog explains the planner is monthly-only and shows no minimum or impact', async () => {
		mountDialog(biWeeklyLoan(240));
		expect(await screen.findByRole('heading', { name: 'Change payment' })).toBeTruthy();
		expect(
			screen.getByText(
				'The payment planner works for monthly loans only. Enter the payment your lender set.'
			)
		).toBeTruthy();
		expect(screen.getByText('Current: $240.00')).toBeTruthy();
		expect(screen.queryByText(/Min:/)).toBeNull();
		expect(screen.queryByText('Interest saved')).toBeNull();
	});

	test('a zero payment cannot be saved', async () => {
		mountDialog(biWeeklyLoan(240));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '0' } });
		expect(saveButton().disabled).toBe(true);
	});
});

describe('next payment card for a non-monthly loan', () => {
	test.each<VehicleFinancing['paymentFrequency']>(['weekly', 'bi-weekly'])(
		'an owner of a %s loan gets a payment edit with the monthly-only explanation instead of the planner',
		async freq => {
			const onChangePayment = vi.fn();
			render(NextPaymentCard, {
				props: {
					financing: makeLoan({ paymentFrequency: freq, paymentAmount: 240 }),
					onChangePayment
				}
			});
			expect(screen.queryByRole('button', { name: 'Payment planner' })).toBeNull();
			expect(screen.queryByText('Paying extra?')).toBeNull();
			expect(screen.getByText('The payment planner works for monthly loans only.')).toBeTruthy();
			expect(screen.queryByText(/^Min:/)).toBeNull();
			await fireEvent.click(screen.getByRole('button', { name: 'Change payment' }));
			expect(onChangePayment).toHaveBeenCalledTimes(1);
		}
	);
});
