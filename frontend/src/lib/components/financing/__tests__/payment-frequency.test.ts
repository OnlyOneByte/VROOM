import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculateNextPaymentDate,
	calculatePayoffDate,
	paymentPlanningAvailable
} from '#lib/utils/financing-calculations.ts';
import { canSave, computePlannerState } from '#lib/utils/payment-planner.ts';
import { makeLoan } from './financing-fixtures';

vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: { settings: { currencyUnit: 'USD' } }
}));

import NextPaymentCard from '../NextPaymentCard.svelte';
import PaymentPlannerDialog from '../PaymentPlannerDialog.svelte';

type Frequency = VehicleFinancing['paymentFrequency'];

const UNSUPPORTED_MESSAGE =
	'The payment planner works for monthly, bi-weekly and weekly loans only.';

const CADENCE = [
	{ frequency: 'weekly' as const, days: 7, perYear: 52, minimum: 111.35, label: 'Weekly' },
	{ frequency: 'bi-weekly' as const, days: 14, perYear: 26, minimum: 222.81, label: 'Bi-weekly' }
];

function loanAt(frequency: Frequency, paymentAmount: number): VehicleFinancing {
	return makeLoan({
		originalAmount: 25_000,
		computedBalance: 25_000,
		apr: 6,
		termMonths: 60,
		paymentFrequency: frequency,
		paymentAmount
	});
}

function periodsToPayOff(balance: number, apr: number, perYear: number, payment: number): number {
	const rate = apr / 100 / perYear;
	let owed = balance;
	let periods = 0;
	while (owed > 0) {
		owed -= payment - owed * rate;
		periods++;
	}
	return periods;
}

function localDay(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

function dueDateAfter(financing: VehicleFinancing, days: number, payments: number): number {
	return localDay(calculateNextPaymentDate(financing)) + (payments - 1) * days;
}

function calendarMonthsBetween(later: Date, earlier: Date): number {
	return (later.getFullYear() - earlier.getFullYear()) * 12 + later.getMonth() - earlier.getMonth();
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

describe('which loans the planner covers', () => {
	test.each<Frequency>(['monthly', 'weekly', 'bi-weekly'])('a %s loan can be planned', freq => {
		expect(paymentPlanningAvailable(makeLoan({ paymentFrequency: freq }))).toBe(true);
	});

	test('a custom-frequency loan cannot be planned', () => {
		const financing = makeLoan({ paymentFrequency: 'custom', paymentAmount: 200 });
		expect(paymentPlanningAvailable(financing)).toBe(false);
		expect(calculateMinimumPayment(financing)).toBeNull();
		const impact = calculateExtraPaymentImpact(financing, 100);
		expect(impact.monthsSaved).toBe(0);
		expect(impact.interestSaved).toBe(0);
		expect(computePlannerState(financing, 50, 0, 200)).toEqual({
			state: 'unsupported-frequency',
			message: UNSUPPORTED_MESSAGE
		});
	});

	test.each<Frequency>(['weekly', 'bi-weekly'])('a %s lease cannot be planned', freq => {
		expect(
			paymentPlanningAvailable(makeLoan({ financingType: 'lease', paymentFrequency: freq }))
		).toBe(false);
	});

	test('a monthly loan keeps its minimum payment', () => {
		expect(calculateMinimumPayment(makeLoan({ paymentFrequency: 'monthly' }))).toBe(386.66);
	});
});

describe.each(CADENCE)(
	'a 25,000 loan at 6% APR over 60 months, paid $frequency',
	({ frequency, days, perYear, minimum }) => {
		test(`its minimum pays the loan off in ${60 * (perYear / 12)} ${frequency} payments`, () => {
			const financing = loanAt(frequency, 400);
			expect(calculateMinimumPayment(financing)).toBe(minimum);
			const rate = 0.06 / perYear;
			const payments = (60 * perYear) / 12;
			const annuity = (25_000 * rate) / (1 - Math.pow(1 + rate, -payments));
			expect(minimum).toBe(Math.round(annuity * 100) / 100);
		});

		test('paying more each period saves months and interest and pays off on a due date', () => {
			const financing = loanAt(frequency, minimum);
			const extra = 50;
			const impact = calculateExtraPaymentImpact(financing, extra);
			const accelerated = periodsToPayOff(25_000, 6, perYear, minimum + extra);
			const original = periodsToPayOff(25_000, 6, perYear, minimum);
			expect(localDay(impact.newPayoffDate)).toBe(dueDateAfter(financing, days, accelerated));
			expect(localDay(calculatePayoffDate(financing))).toBe(
				dueDateAfter(financing, days, original)
			);
			expect(impact.monthsSaved).toBe(
				calendarMonthsBetween(calculatePayoffDate(financing), impact.newPayoffDate)
			);
			expect(impact.monthsSaved).toBeGreaterThan(0);
			expect(impact.interestSaved).toBeGreaterThan(0);
		});

		test('a payment below the minimum is refused and one above it is planned', () => {
			const financing = loanAt(frequency, 400);
			expect(computePlannerState(financing, minimum - 10, minimum, 400).state).toBe(
				'below-minimum'
			);
			expect(canSave(minimum - 10, minimum, 400, false)).toBe(false);
			expect(computePlannerState(financing, 400, minimum, 400).state).toBe('normal');
			expect(computePlannerState(financing, 450, minimum, 400).state).toBe('with-delta');
		});
	}
);

describe('a daily simple interest bi-weekly loan', () => {
	const daily = makeLoan({
		originalAmount: 25_000,
		computedBalance: 25_000,
		apr: 6,
		termMonths: 60,
		paymentFrequency: 'bi-weekly',
		interestMethod: 'daily_simple',
		startDate: '2025-01-10T12:00:00',
		firstPaymentDate: '2025-01-24T12:00:00',
		paymentAmount: 300
	});

	function owedAfter(payment: number): number {
		const dailyRate = 0.06 / 365;
		let owed = 25_000;
		let previous = 0;
		for (let k = 0; k < 130; k++) {
			const day = 14 + 14 * k;
			owed -= payment - owed * dailyRate * (day - previous);
			previous = day;
		}
		return owed;
	}

	test('its minimum clears the balance over 130 due dates two weeks apart, to the cent', () => {
		const minimum = calculateMinimumPayment(daily) ?? 0;
		expect(owedAfter(minimum)).toBeLessThanOrEqual(0);
		expect(owedAfter(minimum - 0.01)).toBeGreaterThan(0);
	});

	test('paying more each period saves months and interest', () => {
		const impact = calculateExtraPaymentImpact(daily, 100);
		expect(impact.monthsSaved).toBeGreaterThan(0);
		expect(impact.interestSaved).toBeGreaterThan(0);
	});
});

describe('a monthly interest weekly loan', () => {
	test('pays off after the payments its weekly rate needs', () => {
		const financing = makeLoan({
			originalAmount: 10_000,
			computedBalance: 10_000,
			apr: 6,
			termMonths: 24,
			paymentFrequency: 'weekly',
			paymentAmount: 100
		});
		const payments = periodsToPayOff(10_000, 6, 52, 100);
		expect(payments).toBe(107);
		expect(localDay(calculatePayoffDate(financing))).toBe(dueDateAfter(financing, 7, payments));
	});
});

describe('the planner dialog for a bi-weekly loan', () => {
	test('shows the minimum, the impact and a summary per two weeks', async () => {
		mountDialog(loanAt('bi-weekly', 250));
		expect(await screen.findByRole('heading', { name: 'Payment planner' })).toBeTruthy();
		expect(
			screen.getByText('Adjust your bi-weekly payment and see the impact on your loan.')
		).toBeTruthy();
		expect(screen.getByText(/Min: \$222\.81 · Current: \$250\.00/)).toBeTruthy();
		expect(screen.getByText('Interest saved')).toBeTruthy();
		expect(screen.getByText('Time saved')).toBeTruthy();
		expect(
			screen.getByText(
				/^Your current payment of \$250\.00 every two weeks saves \d+ months? and \$[\d,.]+ vs the minimum\.$/
			)
		).toBeTruthy();
	});

	test('a higher payment is compared with the current one per two weeks, and saved', async () => {
		const onSaved = mountDialog(loanAt('bi-weekly', 250));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '300' } });
		await waitFor(() =>
			expect(
				screen.getByText(
					/^Paying \$300\.00 every two weeks saves .* more than your current \$250\.00 every two weeks\.$/
				)
			).toBeTruthy()
		);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(300));
	});

	test('the owner can lower a saved $240 payment to $225, above the minimum', async () => {
		const onSaved = mountDialog(loanAt('bi-weekly', 240));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '225' } });
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(225));
		expect(screen.queryByText(/Minimum payment is/)).toBeNull();
	});

	test('a payment below the minimum is refused and cannot be saved', async () => {
		mountDialog(loanAt('bi-weekly', 240));
		const input = (await screen.findByLabelText('Bi-weekly payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '200' } });
		await waitFor(() => expect(screen.getByText('Minimum payment is $222.81')).toBeTruthy());
		expect(saveButton().disabled).toBe(true);
	});
});

describe('the planner dialog for a weekly loan', () => {
	test('summarises the current payment per week', async () => {
		mountDialog(loanAt('weekly', 130));
		expect(await screen.findByRole('heading', { name: 'Payment planner' })).toBeTruthy();
		expect(screen.getByLabelText('Weekly payment ($)')).toBeTruthy();
		expect(screen.getByText(/Min: \$111\.35 · Current: \$130\.00/)).toBeTruthy();
		expect(
			screen.getByText(/^Your current payment of \$130\.00\/wk saves \d+ months? and /)
		).toBeTruthy();
	});
});

describe('the planner dialog for a custom-frequency loan', () => {
	test('explains which loans the planner covers and shows no minimum or impact', async () => {
		mountDialog(makeLoan({ paymentFrequency: 'custom', paymentAmount: 240 }));
		expect(await screen.findByRole('heading', { name: 'Change payment' })).toBeTruthy();
		expect(
			screen.getByText(`${UNSUPPORTED_MESSAGE} Enter the payment your lender set.`)
		).toBeTruthy();
		expect(screen.getByText('Current: $240.00')).toBeTruthy();
		expect(screen.queryByText(/Min:/)).toBeNull();
		expect(screen.queryByText('Interest saved')).toBeNull();
	});

	test('a zero payment cannot be saved', async () => {
		mountDialog(makeLoan({ paymentFrequency: 'custom', paymentAmount: 240 }));
		const input = (await screen.findByLabelText('Custom payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '0' } });
		expect(saveButton().disabled).toBe(true);
	});
});

describe('next payment card', () => {
	test.each<Frequency>(['weekly', 'bi-weekly'])(
		'an owner of a %s loan gets the payment planner',
		async freq => {
			const onChangePayment = vi.fn();
			render(NextPaymentCard, {
				props: { financing: loanAt(freq, 400), onChangePayment }
			});
			expect(screen.getByText('Paying extra?')).toBeTruthy();
			expect(screen.queryByText(UNSUPPORTED_MESSAGE)).toBeNull();
			await fireEvent.click(screen.getByRole('button', { name: 'Payment planner' }));
			expect(onChangePayment).toHaveBeenCalledTimes(1);
		}
	);

	test('an owner of a custom-frequency loan gets a payment edit with the explanation', async () => {
		const onChangePayment = vi.fn();
		render(NextPaymentCard, {
			props: {
				financing: makeLoan({ paymentFrequency: 'custom', paymentAmount: 240 }),
				onChangePayment
			}
		});
		expect(screen.queryByRole('button', { name: 'Payment planner' })).toBeNull();
		expect(screen.getByText(UNSUPPORTED_MESSAGE)).toBeTruthy();
		expect(screen.queryByText(/^Min:/)).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Change payment' }));
		expect(onChangePayment).toHaveBeenCalledTimes(1);
	});
});
