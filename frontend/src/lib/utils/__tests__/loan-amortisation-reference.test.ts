import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateAmortizationSchedule,
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculateNextPaymentDate,
	calculatePayoffDate,
	loanPayment,
	planningAvailability,
	projectedPayoffDate
} from '#lib/utils/financing-calculations.ts';
import { termPayments } from '#lib/utils/loan-payments.ts';
import {
	buildSummary,
	canSave,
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

const YEN_REFERENCE = [
	{ frequency: 'weekly', principal: 100_000, apr: 12, termMonths: 120, annuity: 330, minimum: 331 },
	{ frequency: 'weekly', principal: 100_000, apr: 4, termMonths: 120, annuity: 233, minimum: 234 },
	{ frequency: 'weekly', principal: 30_000, apr: 5, termMonths: 60, annuity: 130, minimum: 131 },
	{ frequency: 'bi-weekly', principal: 10_000, apr: 12, termMonths: 120, annuity: 66, minimum: 67 }
] as const;

function yenLoan(reference: (typeof YEN_REFERENCE)[number], paymentAmount: number) {
	return {
		...loan(reference.frequency, paymentAmount),
		originalAmount: reference.principal,
		computedBalance: reference.principal,
		apr: reference.apr,
		termMonths: reference.termMonths
	};
}

describe.each(YEN_REFERENCE)(
	'a ¥$principal $frequency loan at $apr% over $termMonths months',
	reference => {
		test('advertises the lowest payment from the annuity up that clears in its term on the yen schedule', () => {
			expect(
				loanPayment({
					principal: reference.principal,
					apr: reference.apr,
					termMonths: reference.termMonths,
					paymentFrequency: reference.frequency,
					currency: 'JPY'
				})
			).toBe(reference.annuity);
			expect(calculateMinimumPayment(yenLoan(reference, 10_000), 'JPY')).toBe(reference.minimum);
		});

		test('at the advertised minimum the yen schedule is paid off within the term', () => {
			const term = termPayments(reference.termMonths, reference.frequency);
			const schedule = calculateAmortizationSchedule(
				yenLoan(reference, reference.minimum),
				0,
				'JPY'
			);
			expect(schedule.length).toBeLessThanOrEqual(term);
			expect(schedule.at(-1)?.remainingBalance).toBe(0);
			expect(schedule.every(row => Number.isInteger(row.interestAmount))).toBe(true);
			expect(schedule.slice(0, -1).every(row => row.paymentAmount === reference.minimum)).toBe(
				true
			);
		});

		test('the rounded annuity alone runs past the term on the same schedule', () => {
			const term = termPayments(reference.termMonths, reference.frequency);
			const schedule = calculateAmortizationSchedule(
				yenLoan(reference, reference.annuity),
				0,
				'JPY'
			);
			expect(schedule.length).toBeGreaterThan(term);
		});
	}
);

describe('the amortization schedule works in the owner currency', () => {
	test('a yen loan rounds interest to whole yen for a dollar viewer', () => {
		const yen = { ...loan('weekly', 5_000), originalAmount: 1_000_000, computedBalance: 1_000_000 };
		const [first] = calculateAmortizationSchedule(yen, 0, 'JPY');
		expect(first?.interestAmount).toBe(1_154);
		expect(first?.remainingBalance).toBe(996_154);
	});
});

describe('a weekly or bi-weekly payoff that cannot be projected', () => {
	test('a payment that cannot clear the balance within the projection cap has no payoff date', () => {
		expect(projectedPayoffDate(loan('weekly', 50), {}, 'USD')).toBeNull();
	});

	test('a payoff on a due date already past has no payoff date', () => {
		vi.setSystemTime(new Date(2026, 1, 3, 12));
		const overdue = {
			...loan('weekly', 120),
			startDate: new Date(2026, 0, 5, 12).toISOString(),
			computedBalance: 100
		};
		expect(
			projectedPayoffDate(overdue, { lastPaymentDate: new Date(2026, 0, 12, 12) }, 'USD')
		).toBeNull();
	});

	test.each(['weekly', 'bi-weekly'] as const)(
		'a %s loan that pays off ahead keeps its payoff date',
		frequency => {
			const reference = REFERENCE.find(row => row.frequency === frequency);
			const payoff = projectedPayoffDate(loan(frequency, reference?.payment ?? 0), {}, 'USD');
			expect(payoff && localDay(payoff)).toEqual(reference?.payoff);
		}
	);

	test('a monthly loan keeps its existing payoff date', () => {
		const monthly = loan('monthly', 500);
		expect(projectedPayoffDate(monthly, {}, 'USD')).toEqual(
			calculatePayoffDate(monthly, {}, 'USD')
		);
	});

	test('the planner shows no payoff date for a what-if that would pay off on a past due date', () => {
		vi.setSystemTime(new Date(2025, 5, 19, 12));
		const overdue = {
			...loan('weekly', 120),
			startDate: new Date(2025, 0, 1, 12).toISOString(),
			computedBalance: 100
		};
		const state = computePlannerState(
			overdue,
			150,
			111.35,
			120,
			{ lastPaymentDate: new Date(2025, 5, 4, 12) },
			'USD'
		);
		if (!('payoffDate' in state)) throw new Error(`unexpected state ${state.state}`);
		expect(state.payoffDate).toBeNull();
	});

	test('the planner keeps the payoff date of a what-if that pays off ahead', () => {
		const state = computePlannerState(loan('weekly', 120), 150, 111.35, 120, {}, 'USD');
		if (!('payoffDate' in state)) throw new Error(`unexpected state ${state.state}`);
		expect(state.payoffDate && localDay(state.payoffDate)).toEqual([2029, 0, 5]);
	});
});

describe.each([
	['weekly', 111.35],
	['bi-weekly', 222.81]
] as const)('the %s planner minimum boundary', (frequency, minimum) => {
	test('one cent below the minimum is below it and cannot be saved', () => {
		const financing = loan(frequency, 300);
		expect(computePlannerState(financing, minimum - 0.01, minimum, 300, {}, 'USD').state).toBe(
			'below-minimum'
		);
		expect(canSave(minimum - 0.01, minimum, 300, false, 'USD')).toBe(false);
	});

	test('exactly the minimum is the minimum and can be saved', () => {
		const financing = loan(frequency, 300);
		expect(computePlannerState(financing, minimum, minimum, 300, {}, 'USD').state).toBe(
			'at-minimum'
		);
		expect(canSave(minimum, minimum, 300, false, 'USD')).toBe(true);
	});
});
