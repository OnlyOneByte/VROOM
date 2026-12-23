import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateAmortizationSchedule,
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculatePayoffDate
} from '#lib/utils/financing-calculations.ts';
import { buildSummary } from '#lib/utils/payment-planner.ts';

const REFERENCE = [
	{
		frequency: 'monthly',
		minimum: 483.32,
		first: { interest: 125, principal: 358.32, balance: 24_641.68 },
		balanceAfter12: 20_579.92,
		payment: 500,
		extra: 100,
		payoff: [2030, 3, 13],
		acceleratedPayoff: [2029, 4, 13],
		interestSaved: 736.33,
		monthsSaved: 11
	},
	{
		frequency: 'bi-weekly',
		minimum: 222.81,
		first: { interest: 57.69, principal: 165.12, balance: 24_834.88 },
		balanceAfter12: 22_993.24,
		payment: 250,
		extra: 50,
		payoff: [2029, 9, 26],
		acceleratedPayoff: [2029, 0, 5],
		interestSaved: 658.89,
		monthsSaved: 10
	},
	{
		frequency: 'weekly',
		minimum: 111.35,
		first: { interest: 28.85, principal: 82.5, balance: 24_917.5 },
		balanceAfter12: 24_003.65,
		payment: 120,
		extra: 30,
		payoff: [2030, 0, 11],
		acceleratedPayoff: [2029, 0, 5],
		interestSaved: 829.93,
		monthsSaved: 12
	}
] as const;

function loan(
	frequency: VehicleFinancing['paymentFrequency'],
	paymentAmount: number
): VehicleFinancing {
	return {
		id: 'fin-reference',
		vehicleId: 'v1',
		financingType: 'loan',
		provider: 'Reference Bank',
		originalAmount: 25_000,
		computedBalance: 25_000,
		apr: 6,
		termMonths: 60,
		startDate: new Date(2025, 5, 13, 12).toISOString(),
		paymentAmount,
		paymentFrequency: frequency,
		isActive: true,
		createdAt: '2025-06-13T00:00:00.000Z',
		updatedAt: '2025-06-13T00:00:00.000Z'
	};
}

function localDay(date: Date): [number, number, number] {
	return [date.getFullYear(), date.getMonth(), date.getDate()];
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(2025, 5, 15, 12, 0, 0));
});

afterEach(() => {
	vi.useRealTimers();
});

describe.each(REFERENCE)('a 25,000 loan at 6% APR over 60 months paid $frequency', reference => {
	test('has the reference annuity payment', () => {
		expect(calculateMinimumPayment(loan(reference.frequency, reference.payment))).toBe(
			reference.minimum
		);
	});

	test('matches the reference schedule at the minimum payment', () => {
		const schedule = calculateAmortizationSchedule(loan(reference.frequency, reference.minimum));
		const first = schedule.find(row => row.paymentNumber === 1);
		const twelfth = schedule.find(row => row.paymentNumber === 12);
		expect(first?.interestAmount).toBeCloseTo(reference.first.interest, 2);
		expect(first?.principalAmount).toBeCloseTo(reference.first.principal, 2);
		expect(first?.remainingBalance).toBeCloseTo(reference.first.balance, 2);
		expect(twelfth?.remainingBalance).toBeCloseTo(reference.balanceAfter12, 2);
	});

	test('pays off on the reference date at its payment', () => {
		expect(localDay(calculatePayoffDate(loan(reference.frequency, reference.payment)))).toEqual(
			reference.payoff
		);
	});

	test('an extra payment saves the reference interest and time and moves the payoff date', () => {
		const impact = calculateExtraPaymentImpact(
			loan(reference.frequency, reference.payment),
			reference.extra
		);
		expect(impact.interestSaved).toBeCloseTo(reference.interestSaved, 2);
		expect(impact.monthsSaved).toBe(reference.monthsSaved);
		expect(localDay(impact.newPayoffDate)).toEqual(reference.acceleratedPayoff);
	});
});

describe('the planner summary names the payment period', () => {
	const impact = {
		extraPaymentAmount: 30,
		newPayoffDate: new Date(2029, 0, 5),
		monthsSaved: 12,
		interestSaved: 829.93,
		totalSavings: 829.93
	};

	test.each([
		[
			'weekly',
			'Your current payment of $150.00 / week saves 12 months and $829.93 vs the minimum.'
		],
		[
			'bi-weekly',
			'Your current payment of $150.00 / 2 weeks saves 12 months and $829.93 vs the minimum.'
		],
		['monthly', 'Your current payment of $150.00/mo saves 12 months and $829.93 vs the minimum.']
	] as const)('for a %s loan', (frequency, summary) => {
		expect(buildSummary(150, 150, 111.35, impact, null, 'USD', frequency)).toBe(summary);
	});
});
