import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateAmortizationSchedule,
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculatePayoffDate
} from '#lib/utils/financing-calculations.ts';
import { buildSummary, computePlannerState } from '#lib/utils/payment-planner.ts';
import { makeLoan } from './financing-fixtures';

vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: { settings: { currencyUnit: 'USD' } }
}));

import NextPaymentCard from '../NextPaymentCard.svelte';
import PaymentPlannerDialog from '../PaymentPlannerDialog.svelte';

const NOW = new Date(2025, 5, 15, 12, 0, 0);
const DUE_NOW = new Date(2025, 5, 13, 12, 0, 0);

function weeksAfterDueNow(date: Date): number {
	return Math.round((date.getTime() - DUE_NOW.getTime()) / (7 * 86_400_000));
}

const WEEKLY = makeLoan({ paymentFrequency: 'weekly', paymentAmount: 100 });
const BI_WEEKLY = makeLoan({ paymentFrequency: 'bi-weekly', paymentAmount: 200 });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('minimum payment per payment period', () => {
	test.each<[string, Partial<VehicleFinancing>, number]>([
		['monthly', { paymentFrequency: 'monthly' }, 386.66],
		['weekly', { paymentFrequency: 'weekly' }, 89.08],
		['bi-weekly', { paymentFrequency: 'bi-weekly' }, 178.25],
		['weekly daily simple', { paymentFrequency: 'weekly', interestMethod: 'daily_simple' }, 89.05]
	])('a %s loan amortises over its own payments', (_label, overrides, expected) => {
		expect(calculateMinimumPayment(makeLoan(overrides))).toBe(expected);
	});

	test('a weekly payment above the weekly minimum is not rejected as below the minimum', () => {
		const minimum = calculateMinimumPayment(WEEKLY) ?? 0;
		const state = computePlannerState(WEEKLY, 100, minimum, 100);
		expect(state.state).toBe('normal');
	});

	test('the weekly loan amortisation schedule runs for the weeks in its term', () => {
		const financing = makeLoan({ paymentFrequency: 'weekly', paymentAmount: 89.08 });
		const schedule = calculateAmortizationSchedule(financing);
		expect(schedule).toHaveLength(260);
		expect(schedule[0]?.interestAmount).toBeCloseTo((20_000 * 0.06) / 52, 6);
	});
});

describe('extra payment impact per payment period', () => {
	test('a weekly loan charges a week of interest per payment and reports the saving in months', () => {
		const impact = calculateExtraPaymentImpact(WEEKLY, 50);
		expect(impact.monthsSaved).toBe(13);
		expect(impact.interestSaved).toBeCloseTo(532.44, 2);
		expect(weeksAfterDueNow(impact.newPayoffDate)).toBe(106);
	});

	test('a bi-weekly loan charges a fortnight of interest per payment', () => {
		const impact = calculateExtraPaymentImpact(BI_WEEKLY, 100);
		expect(impact.monthsSaved).toBe(13);
		expect(impact.interestSaved).toBeGreaterThan(0);
	});

	test('a weekly loan pays off 165 weekly payments after the one due now', () => {
		const payoff = calculatePayoffDate(WEEKLY);
		expect(weeksAfterDueNow(payoff)).toBe(164);
	});
});

describe('payment period wording', () => {
	test.each<[VehicleFinancing['paymentFrequency'], string]>([
		['monthly', 'Your current payment of $150.00/mo saves 1 month'],
		['weekly', 'Your current payment of $150.00/wk saves 1 month'],
		['bi-weekly', 'Your current payment of $150.00 every two weeks saves 1 month']
	])('the %s summary names the payment period', (frequency, expected) => {
		const impact = {
			extraPaymentAmount: 50,
			monthsSaved: 1,
			interestSaved: 10,
			totalSavings: 10,
			newPayoffDate: NOW
		};
		expect(buildSummary(150, 150, 100, impact, null, 'USD', frequency)).toContain(expected);
	});

	test('the planner asks for the weekly payment of a weekly loan', async () => {
		render(PaymentPlannerDialog, {
			props: { financing: WEEKLY, open: true, onPaymentAmountSaved: vi.fn() }
		});
		const input = (await screen.findByLabelText('Weekly payment ($)')) as HTMLInputElement;
		expect(screen.getByText('Adjust your weekly payment and see the impact on your loan.'));
		expect(screen.getByText(/Min: \$89\.08 · Current: \$100\.00/)).toBeTruthy();
		await fireEvent.input(input, { target: { value: '150' } });
		await waitFor(() =>
			expect(
				screen.getByText(/^Paying \$150\.00\/wk saves .* more than your current \$100\.00\/wk\.$/)
			).toBeTruthy()
		);
	});

	test('the next payment card shows the weekly minimum', () => {
		render(NextPaymentCard, { props: { financing: WEEKLY } });
		expect(screen.getByText('Min: $89.08')).toBeTruthy();
	});
});
