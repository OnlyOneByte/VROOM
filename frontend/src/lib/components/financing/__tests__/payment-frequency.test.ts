import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateAmortizationSchedule,
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculateNextPaymentDate,
	calculatePayoffDate,
	paymentPlanningAvailable
} from '#lib/utils/financing-calculations.ts';
import { formatCurrency, toMinor } from '#lib/utils/formatters.ts';
import { canSave, computePlannerState } from '#lib/utils/payment-planner.ts';
import { makeLoan } from './financing-fixtures';

vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: { settings: { currencyUnit: 'USD' } }
}));

import NextPaymentCard from '../NextPaymentCard.svelte';
import PaymentPlannerDialog from '../PaymentPlannerDialog.svelte';

const DAY = 86_400_000;
const UNAVAILABLE = 'The payment planner works for monthly, bi-weekly and weekly loans.';
const NO_PROJECTION =
	"This payment can't be projected to a payoff, so there's no time or interest saving to show.";

const CADENCES = [
	{
		frequency: 'bi-weekly',
		label: 'Bi-weekly',
		periodsPerYear: 26,
		periodDays: 14,
		minimum: 222.81,
		paymentsAtMinimum: 131,
		monthsSavedBy50: 12,
		suffix: ' / 2 weeks',
		halfCentTyped: '256.025',
		halfCentSaved: 256.02
	},
	{
		frequency: 'weekly',
		label: 'Weekly',
		periodsPerYear: 52,
		periodDays: 7,
		minimum: 111.35,
		paymentsAtMinimum: 261,
		monthsSavedBy50: 21,
		suffix: ' / week',
		halfCentTyped: '150.045',
		halfCentSaved: 150.04
	}
] as const;

function cadenceLoan(
	frequency: VehicleFinancing['paymentFrequency'],
	paymentAmount: number
): VehicleFinancing {
	return makeLoan({
		originalAmount: 25_000,
		computedBalance: 25_000,
		apr: 6,
		termMonths: 60,
		paymentFrequency: frequency,
		paymentAmount
	});
}

function ownerCurrencyLoan(
	frequency: VehicleFinancing['paymentFrequency'],
	scale: number,
	paymentAmount: number
): VehicleFinancing {
	return {
		...cadenceLoan(frequency, paymentAmount),
		originalAmount: 25_000 * scale,
		computedBalance: 25_000 * scale
	};
}

function mountDialog(financing: VehicleFinancing, currency?: string) {
	const onPaymentAmountSaved = vi.fn((_amount: number) => Promise.resolve());
	render(PaymentPlannerDialog, {
		props: { financing, open: true, onPaymentAmountSaved, currency }
	});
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

describe.each(CADENCES)('a 25,000 loan at 6% APR over 60 months, paid $frequency', cadence => {
	test('can use the payment planner', () => {
		expect(paymentPlanningAvailable(cadenceLoan(cadence.frequency, 300))).toBe(true);
	});

	test('charges the APR split over its payments per year as the period rate', () => {
		const [first] = calculateAmortizationSchedule(cadenceLoan(cadence.frequency, 300));
		expect(first?.interestAmount).toBeCloseTo((25_000 * 0.06) / cadence.periodsPerYear, 2);
	});

	test('has the annuity minimum over the payments in its 60-month term', () => {
		expect(calculateMinimumPayment(cadenceLoan(cadence.frequency, 300))).toBe(cadence.minimum);
	});

	test('at its minimum pays off on the due date of its last payment, counted from its first upcoming due date', () => {
		const financing = cadenceLoan(cadence.frequency, cadence.minimum);
		const overdue = calculateNextPaymentDate(financing);
		expect(overdue.getTime()).toBeLessThan(Date.now());
		const firstUpcoming = overdue.getTime() + cadence.periodDays * DAY;
		const payoff = calculatePayoffDate(financing);
		expect(Math.round((payoff.getTime() - firstUpcoming) / DAY)).toBe(
			(cadence.paymentsAtMinimum - 1) * cadence.periodDays
		);
	});

	test('reports the time a bigger payment saves in months', () => {
		const impact = calculateExtraPaymentImpact(cadenceLoan(cadence.frequency, cadence.minimum), 50);
		expect(impact.monthsSaved).toBe(cadence.monthsSavedBy50);
		expect(impact.interestSaved).toBeGreaterThan(0);
	});

	test('refuses a payment below its minimum and accepts one above it', () => {
		const financing = cadenceLoan(cadence.frequency, 300);
		expect(computePlannerState(financing, cadence.minimum - 1, cadence.minimum, 300).state).toBe(
			'below-minimum'
		);
		expect(computePlannerState(financing, 300, cadence.minimum, 300).state).toBe('normal');
		expect(canSave(cadence.minimum - 1, cadence.minimum, 300, false)).toBe(false);
	});

	test('the dialog plans the payment in its cadence and saves it', async () => {
		const onSaved = mountDialog(cadenceLoan(cadence.frequency, 300));
		expect(await screen.findByRole('heading', { name: 'Payment planner' })).toBeTruthy();
		expect(
			screen.getByText(
				`Adjust your ${cadence.label.toLowerCase()} payment and see the impact on your loan.`
			)
		).toBeTruthy();
		expect(screen.getByText(/Min: \$/).textContent).toContain(`$${cadence.minimum}`);
		expect(screen.getByText(/Min: \$/).textContent).toContain(`Current: $300.00${cadence.suffix}`);
		const input = screen.getByLabelText(`${cadence.label} payment ($)`) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '350' } });
		await waitFor(() =>
			expect(
				screen.getByText(
					new RegExp(
						`^Paying \\$350\\.00${cadence.suffix}.* than your current \\$300\\.00${cadence.suffix}\\.$`
					)
				)
			).toBeTruthy()
		);
		expect(screen.getByText('Time saved')).toBeTruthy();
		expect(screen.getByText(/^\d+ wks$/)).toBeTruthy();
		expect(screen.getByText(/^\+\d+ wks? vs current$/)).toBeTruthy();
		expect(screen.getByText('Interest saved')).toBeTruthy();
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(350));
	});

	test('the dialog refuses a payment below the minimum', async () => {
		mountDialog(cadenceLoan(cadence.frequency, 300));
		const input = (await screen.findByLabelText(
			`${cadence.label} payment ($)`
		)) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '50' } });
		await waitFor(() => expect(screen.getByText(/^Minimum payment is/)).toBeTruthy());
		expect(saveButton().disabled).toBe(true);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		const error = document.getElementById(input.getAttribute('aria-describedby') ?? '');
		expect(error?.getAttribute('role')).toBe('alert');
		expect(error?.textContent?.trim()).toBe(`Minimum payment is $${cadence.minimum}`);
	});

	test('the dialog flags a payment one cent below the minimum and not the minimum itself', async () => {
		mountDialog(cadenceLoan(cadence.frequency, 300));
		const input = (await screen.findByLabelText(
			`${cadence.label} payment ($)`
		)) as HTMLInputElement;
		const oneCentBelow = (Math.round(cadence.minimum * 100) - 1) / 100;
		await fireEvent.input(input, { target: { value: oneCentBelow.toFixed(2) } });
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent?.trim()).toBe(
				`Minimum payment is $${cadence.minimum}`
			)
		);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(saveButton().disabled).toBe(true);

		await fireEvent.input(input, { target: { value: cadence.minimum.toFixed(2) } });
		await waitFor(() =>
			expect(screen.getByText('This is the minimum payment. No extra savings.')).toBeTruthy()
		);
		expect(screen.queryByRole('alert')).toBeNull();
		expect(input.getAttribute('aria-invalid')).toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	test('the dialog saves exactly the minimum over a saved payment one cent higher', async () => {
		const minimumCents = Math.round(cadence.minimum * 100);
		const onSaved = mountDialog(cadenceLoan(cadence.frequency, (minimumCents + 1) / 100));
		const input = (await screen.findByLabelText(
			`${cadence.label} payment ($)`
		)) as HTMLInputElement;
		expect(input.value).toBe(((minimumCents + 1) / 100).toFixed(2));

		await fireEvent.input(input, { target: { value: ((minimumCents - 1) / 100).toFixed(2) } });
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent?.trim()).toBe(
				`Minimum payment is $${cadence.minimum}`
			)
		);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(saveButton().disabled).toBe(true);

		await fireEvent.input(input, { target: { value: cadence.minimum.toFixed(2) } });
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(cadence.minimum));
	});

	test('the dialog saves a typed fraction of a cent as the whole-cent amount it compared', async () => {
		const minimumCents = Math.round(cadence.minimum * 100);
		const onSaved = mountDialog(cadenceLoan(cadence.frequency, (minimumCents + 1) / 100));
		const input = (await screen.findByLabelText(
			`${cadence.label} payment ($)`
		)) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: `${cadence.minimum.toFixed(2)}1` } });
		await waitFor(() => expect(saveButton().disabled).toBe(false));
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(cadence.minimum));
	});

	test.each([
		['a balance its minimum cannot clear within the projection', { computedBalance: 60_000 }],
		['an invalid start date', { startDate: 'not a date' }],
		[
			'a first due date before the start date',
			{ startDate: '2025-07-01T12:00:00', firstPaymentDate: '2025-06-01' }
		],
		['nothing left to pay', { computedBalance: 0 }],
		['an invalid first due date', { firstPaymentDate: 'not a date' }],
		['an impossible first due month', { firstPaymentDate: '2025-13-01' }],
		['an impossible first due day', { firstPaymentDate: '2025-06-31' }],
		[
			'an impossible first due day given as a timestamp',
			{ firstPaymentDate: '2025-06-31T12:00:00.000Z', computedBalance: 100 }
		],
		[
			'an impossible first due February day given as a timestamp',
			{ firstPaymentDate: '2027-02-30T00:00Z', computedBalance: 100 }
		]
	])('the dialog shows no projection anywhere for %s', async (_case, overrides) => {
		const saved = Math.round(cadence.minimum * 100 + 1000) / 100;
		const onSaved = mountDialog({ ...cadenceLoan(cadence.frequency, saved), ...overrides });
		const input = (await screen.findByLabelText(
			`${cadence.label} payment ($)`
		)) as HTMLInputElement;
		const assertNoProjection = () => {
			expect(screen.getByText(NO_PROJECTION)).toBeTruthy();
			for (const text of ['Payoff date', 'Time saved', 'Interest saved', 'No projected payoff']) {
				expect(screen.queryByText(text)).toBeNull();
			}
			expect(screen.queryByText(/vs current/)).toBeNull();
			expect(screen.queryByText(/ saves /)).toBeNull();
		};
		await waitFor(assertNoProjection);

		await fireEvent.input(input, { target: { value: '1' } });
		await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
		await fireEvent.input(input, { target: { value: cadence.minimum.toFixed(2) } });
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		await waitFor(assertNoProjection);
		expect(screen.queryByText('This is the minimum payment. No extra savings.')).toBeNull();
		expect(saveButton().disabled).toBe(false);
		await fireEvent.input(input, { target: { value: '1' } });
		await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
		const typed = (saved + 50).toFixed(2);
		await fireEvent.input(input, { target: { value: typed } });
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(input.getAttribute('aria-invalid')).toBeNull();
		assertNoProjection();
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(Number(typed)));
	});

	test('the next payment card offers the planner and shows the minimum', async () => {
		const onChangePayment = vi.fn();
		render(NextPaymentCard, {
			props: { financing: cadenceLoan(cadence.frequency, 300), onChangePayment }
		});
		expect(screen.getByText('Paying extra?')).toBeTruthy();
		expect(screen.getByText(`Min: $${cadence.minimum}`)).toBeTruthy();
		expect(screen.getByTestId('payment-amount').textContent?.trim()).toBe(
			`$300.00${cadence.suffix}`
		);
		expect(screen.queryByText(UNAVAILABLE)).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Payment planner' }));
		expect(onChangePayment).toHaveBeenCalledTimes(1);
	});
});

describe.each(CADENCES)('a $frequency loan saves the payment its planner shows', cadence => {
	test.each([
		{
			currency: 'USD',
			scale: 1,
			saved: 300,
			typed: cadence.halfCentTyped,
			amount: cadence.halfCentSaved
		},
		{ currency: 'JPY', scale: 100, saved: 30_000, typed: '35000.5', amount: 35_001 }
	])('in $currency', async ({ currency, scale, saved, typed, amount }) => {
		const onSaved = mountDialog(ownerCurrencyLoan(cadence.frequency, scale, saved), currency);
		const input = (await screen.findByLabelText(
			new RegExp(`^${cadence.label} payment`)
		)) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: typed } });
		const shown = (await screen.findByText(/^Paying /)).textContent ?? '';
		expect(shown).toContain(`Paying ${formatCurrency(amount, currency)}${cadence.suffix} saves `);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		const [sent] = onSaved.mock.calls[0] ?? [];
		expect(sent).toBe(amount);
		expect(shown).toContain(
			`Paying ${formatCurrency(sent ?? 0, currency)}${cadence.suffix} saves `
		);
	});

	test('cannot save a second edit before its summary replaces the previous one', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		vi.setSystemTime(new Date(2025, 5, 15, 12, 0, 0));
		const onSaved = mountDialog(cadenceLoan(cadence.frequency, 300), 'USD');
		await vi.advanceTimersByTimeAsync(0);
		const input = screen.getByLabelText(`${cadence.label} payment ($)`) as HTMLInputElement;
		const summary = () => screen.getByText(/^Paying /).textContent ?? '';

		await fireEvent.input(input, { target: { value: cadence.halfCentTyped } });
		await vi.advanceTimersByTimeAsync(300);
		const firstShown = `Paying ${formatCurrency(cadence.halfCentSaved, 'USD')}${cadence.suffix} saves `;
		expect(summary()).toContain(firstShown);

		await fireEvent.input(input, { target: { value: '280' } });
		expect(summary()).toContain(firstShown);
		expect(saveButton().disabled).toBe(true);
		await fireEvent.click(saveButton());
		await vi.advanceTimersByTimeAsync(0);
		expect(onSaved).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(300);
		expect(summary()).toContain(`Paying $280.00${cadence.suffix} saves `);
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		await vi.advanceTimersByTimeAsync(0);
		expect(onSaved).toHaveBeenCalledTimes(1);
		expect(onSaved).toHaveBeenCalledWith(280);
	});

	test('in a three-decimal owner currency it compares and saves whole fils', async () => {
		const currency = 'KWD';
		const minimum = calculateMinimumPayment(ownerCurrencyLoan(cadence.frequency, 1, 300), currency);
		expect(minimum).not.toBeNull();
		const fils = toMinor(minimum ?? 0, currency);
		expect(fils % 10).not.toBe(0);
		const onSaved = mountDialog(
			ownerCurrencyLoan(cadence.frequency, 1, (fils + 1) / 1000),
			currency
		);
		const input = (await screen.findByLabelText(
			new RegExp(`^${cadence.label} payment`)
		)) as HTMLInputElement;
		expect(saveButton().disabled).toBe(true);

		await fireEvent.input(input, { target: { value: ((fils - 1) / 1000).toFixed(3) } });
		await waitFor(() =>
			expect(screen.getByRole('alert').textContent?.trim()).toBe(
				`Minimum payment is ${formatCurrency(minimum ?? 0, currency)}`
			)
		);
		expect(saveButton().disabled).toBe(true);

		await fireEvent.input(input, { target: { value: (fils / 1000).toFixed(3) } });
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(saveButton().disabled).toBe(false);
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(minimum));
	});
});

describe('a weekly loan the planner does not model', () => {
	test('a daily-interest weekly loan gets a payment edit and says why', async () => {
		const onChangePayment = vi.fn();
		const financing = { ...cadenceLoan('weekly', 150), interestMethod: 'daily_simple' as const };
		render(NextPaymentCard, { props: { financing, onChangePayment } });
		expect(screen.queryByText('Paying extra?')).toBeNull();
		expect(
			screen.getByText(
				'The payment planner works for weekly and bi-weekly loans that charge interest per payment, not daily.'
			)
		).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Change payment' })).toBeTruthy();
	});

	test('Enter on Save saves a typed payment straight away, with no preview to wait for', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		vi.setSystemTime(new Date(2025, 5, 15, 12, 0, 0));
		const onSaved = mountDialog(
			{ ...cadenceLoan('weekly', 150), interestMethod: 'daily_simple' as const },
			'USD'
		);
		await vi.advanceTimersByTimeAsync(0);
		const input = screen.getByLabelText('Weekly payment ($)') as HTMLInputElement;

		await fireEvent.input(input, { target: { value: '151' } });
		const save = saveButton();
		expect(save.disabled).toBe(false);
		save.focus();
		expect(document.activeElement).toBe(save);
		await fireEvent.keyDown(save, { key: 'Enter' });
		await fireEvent.click(save);
		await vi.advanceTimersByTimeAsync(0);
		expect(onSaved).toHaveBeenCalledTimes(1);
		expect(onSaved).toHaveBeenCalledWith(151);
	});
});

describe('a monthly loan keeps its planner', () => {
	test('a monthly loan keeps its minimum payment and extra-payment impact', () => {
		const monthly = makeLoan({ paymentFrequency: 'monthly' });
		expect(paymentPlanningAvailable(monthly)).toBe(true);
		expect(calculateMinimumPayment(monthly)).toBe(386.66);
		expect(calculateExtraPaymentImpact(monthly, 100).monthsSaved).toBeGreaterThan(0);
	});
});

describe('a custom-frequency loan', () => {
	const custom = () => cadenceLoan('custom', 240);

	test('has no planner, minimum payment or extra-payment impact', () => {
		expect(paymentPlanningAvailable(custom())).toBe(false);
		expect(calculateMinimumPayment(custom())).toBeNull();
		const impact = calculateExtraPaymentImpact(custom(), 100);
		expect(impact.monthsSaved).toBe(0);
		expect(impact.interestSaved).toBe(0);
		expect(computePlannerState(custom(), 50, 0, 240).state).toBe('unavailable');
	});

	test('the dialog explains which loans the planner works for and still saves a payment', async () => {
		const onSaved = mountDialog(custom());
		expect(await screen.findByRole('heading', { name: 'Change payment' })).toBeTruthy();
		expect(screen.getByText(`${UNAVAILABLE} Enter the payment your lender set.`)).toBeTruthy();
		expect(screen.getByText('Current: $240.00')).toBeTruthy();
		expect(screen.queryByText(/Min:/)).toBeNull();
		expect(screen.queryByText('Interest saved')).toBeNull();
		const input = screen.getByLabelText('Custom payment ($)') as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '220' } });
		await fireEvent.click(saveButton());
		await waitFor(() => expect(onSaved).toHaveBeenCalledWith(220));
	});

	test('a zero payment cannot be saved', async () => {
		mountDialog(custom());
		const input = (await screen.findByLabelText('Custom payment ($)')) as HTMLInputElement;
		await fireEvent.input(input, { target: { value: '0' } });
		expect(saveButton().disabled).toBe(true);
	});

	test('the next payment card offers a payment edit with the explanation instead of the planner', async () => {
		const onChangePayment = vi.fn();
		render(NextPaymentCard, { props: { financing: custom(), onChangePayment } });
		expect(screen.queryByRole('button', { name: 'Payment planner' })).toBeNull();
		expect(screen.queryByText('Paying extra?')).toBeNull();
		expect(screen.getByText(UNAVAILABLE)).toBeTruthy();
		expect(screen.queryByText(/^Min:/)).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Change payment' }));
		expect(onChangePayment).toHaveBeenCalledTimes(1);
	});
});
