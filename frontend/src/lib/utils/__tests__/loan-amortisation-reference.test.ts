import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateAmortizationSchedule,
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculateNextPaymentDate,
	calculatePayoffDate,
	planningAvailability
} from '#lib/utils/financing-calculations.ts';
import {
	buildSummary,
	computePlannerState,
	plannerUnavailableMessage
} from '#lib/utils/payment-planner.ts';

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
		monthsSaved: 11,
		periodsSaved: 11,
		scheduled: null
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
		interestSaved: 658.8,
		monthsSaved: 10,
		periodsSaved: 21,
		scheduled: { count: 130, finalPayment: 223.44, totalInterest: 3965.93 }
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
		interestSaved: 829.88,
		monthsSaved: 12,
		periodsSaved: 53,
		scheduled: { count: 260, finalPayment: 111.86, totalInterest: 3951.51 }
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

	test.runIf(reference.scheduled)(
		'pays off in exactly its term, folding the rounding residual into the last instalment',
		() => {
			const schedule = calculateAmortizationSchedule(loan(reference.frequency, reference.minimum));
			const totalInterest = schedule.reduce((sum, row) => sum + row.interestAmount, 0);
			expect(schedule).toHaveLength(reference.scheduled?.count ?? 0);
			expect(schedule.at(-1)?.paymentAmount).toBeCloseTo(reference.scheduled?.finalPayment ?? 0, 2);
			expect(schedule.at(-1)?.remainingBalance).toBe(0);
			expect(totalInterest).toBeCloseTo(reference.scheduled?.totalInterest ?? 0, 2);
		}
	);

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
		expect(impact.periodsSaved).toBe(reference.periodsSaved);
		expect(localDay(impact.newPayoffDate)).toEqual(reference.acceleratedPayoff);
	});
});

describe('the planner summary names the payment period', () => {
	const impact = {
		extraPaymentAmount: 30,
		newPayoffDate: new Date(2029, 0, 5),
		monthsSaved: 12,
		periodsSaved: 53,
		interestSaved: 829.88,
		totalSavings: 829.88
	};

	test.each([
		['weekly', 'Your current payment of $150.00 / week saves 53 weeks and $829.88 vs the minimum.'],
		[
			'bi-weekly',
			'Your current payment of $150.00 / 2 weeks saves 106 weeks and $829.88 vs the minimum.'
		],
		['monthly', 'Your current payment of $150.00/mo saves 12 months and $829.88 vs the minimum.']
	] as const)('for a %s loan', (frequency, summary) => {
		expect(buildSummary(150, 150, 111.35, impact, null, 'USD', frequency)).toBe(summary);
	});
});

describe.each(REFERENCE.filter(reference => reference.scheduled))(
	'a $frequency loan part-way through',
	reference => {
		test('pays off on the reference date from its balance after twelve payments', () => {
			const fresh = loan(reference.frequency, reference.payment);
			const twelfth = calculateAmortizationSchedule(fresh).find(row => row.paymentNumber === 12);
			vi.setSystemTime(new Date((twelfth?.paymentDate.getTime() ?? 0) + 2 * 24 * 60 * 60 * 1000));
			const inProgress = { ...fresh, computedBalance: twelfth?.remainingBalance ?? 0 };
			expect(localDay(calculatePayoffDate(inProgress, { assumeLastDuePaid: true }))).toEqual(
				reference.payoff
			);
		});
	}
);

describe('weekly and bi-weekly due dates', () => {
	test.each([
		['weekly', [2025, 6, 1]],
		['bi-weekly', [2025, 6, 8]]
	] as const)('a %s loan anchors at its stored first payment date', (frequency, second) => {
		const anchored = { ...loan(frequency, 250), firstPaymentDate: '2025-06-24' };
		expect(localDay(calculateNextPaymentDate(anchored))).toEqual([2025, 5, 24]);
		const schedule = calculateAmortizationSchedule(anchored);
		expect(localDay(schedule[0]?.paymentDate ?? new Date(0))).toEqual([2025, 5, 24]);
		expect(localDay(schedule[1]?.paymentDate ?? new Date(0))).toEqual(second);
	});
});

describe('which weekly and bi-weekly loans the planner models', () => {
	test.each([
		['a monthly loan below its minimum', loan('monthly', 100), 'available'],
		['a weekly loan at its minimum', loan('weekly', 111.35), 'available'],
		['a weekly loan one cent below its minimum', loan('weekly', 111.34), 'below-minimum'],
		['a bi-weekly loan at 0% APR', { ...loan('bi-weekly', 250), apr: 0 }, 'no-rate'],
		[
			'a weekly daily-interest loan',
			{ ...loan('weekly', 150), interestMethod: 'daily_simple' as const },
			'daily-interest'
		],
		['a custom-schedule loan', loan('custom', 500), 'unsupported-frequency']
	] as const)('%s is %s', (_name, financing, availability) => {
		expect(planningAvailability(financing, 'USD')).toBe(availability);
	});

	test('a loan below its minimum says what payment the planner needs', () => {
		const financing = loan('weekly', 100);
		expect(plannerUnavailableMessage(financing, 'USD')).toBe(
			'The payment planner needs a payment of at least $111.35 / week to pay this loan off in its term.'
		);
		expect(calculateMinimumPayment(financing, 'USD')).toBeNull();
		expect(computePlannerState(financing, 150, 0, 100, {}, 'USD')).toEqual({
			state: 'unavailable',
			message: plannerUnavailableMessage(financing, 'USD')
		});
	});

	test('a daily-interest weekly loan is not planned', () => {
		const financing = { ...loan('weekly', 150), interestMethod: 'daily_simple' as const };
		expect(plannerUnavailableMessage(financing, 'USD')).toBe(
			'The payment planner works for weekly and bi-weekly loans that charge interest per payment, not daily.'
		);
	});
});
