import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loanTimeline } from '#lib/utils/financing-calculations.ts';
import { makeEntry, makeLoan } from '#lib/components/financing/__tests__/financing-fixtures.ts';

const at = (month: number, day: number) => new Date(2026, month, day, 12);

const LOAN = {
	originalAmount: 2_000,
	computedBalance: 1_000,
	apr: 36.5,
	paymentAmount: 400,
	paymentDayOfMonth: 1,
	startDate: at(0, 1).toISOString()
};

const PAYMENTS = [
	makeEntry({
		paymentNumber: 1,
		principalAmount: 450,
		interestAmount: 50,
		remainingBalance: 1_550,
		expense: { date: at(1, 1).toISOString(), amount: 500 }
	}),
	makeEntry({
		paymentNumber: 2,
		principalAmount: 550,
		interestAmount: 20,
		remainingBalance: 1_000,
		paymentType: 'extra',
		expense: { date: at(1, 15).toISOString(), amount: 570 }
	})
];

const LAST_PAID = { lastPaymentDate: at(1, 15) };

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(at(1, 20));
});

afterEach(() => {
	vi.useRealTimers();
});

describe('loanTimeline', () => {
	test('keeps each logged payment on its own date, then projects daily interest from the last one', () => {
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'daily_simple' }),
			PAYMENTS,
			LAST_PAID
		);

		expect(timeline.rows.map(r => [r.date.getMonth() + 1, r.date.getDate(), r.projected])).toEqual([
			[2, 1, false],
			[2, 15, false],
			[3, 1, true],
			[4, 1, true],
			[5, 1, true]
		]);
		expect(timeline.rows[1]?.extra).toBe(true);
		expect(timeline.rows.slice(2).map(r => [r.interest, r.principal, r.balance])).toEqual([
			[14, 386, 614],
			[19.03, 380.97, 233.03],
			[6.99, 233.03, 0]
		]);
		expect(timeline.interestToDate).toBe(70);
		expect(timeline.totalInterest).toBe(110.02);
		expect(timeline.totalPaid).toBe(2_110.02);
		expect(timeline.payoffDate).toEqual(at(4, 1));
	});

	test('a monthly interest loan projects one month of interest per payment', () => {
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'monthly' }),
			PAYMENTS,
			LAST_PAID
		);

		expect(timeline.rows.slice(2).map(r => [r.interest, r.principal, r.balance])).toEqual([
			[30.42, 369.58, 630.42],
			[19.18, 380.82, 249.6],
			[7.59, 249.6, 0]
		]);
		expect(timeline.totalInterest).toBe(127.19);
		expect(timeline.totalPaid).toBe(2_127.19);
	});

	test('a payment that never covers the interest has no projected totals', () => {
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'daily_simple', paymentAmount: 10 }),
			PAYMENTS,
			LAST_PAID
		);

		expect(timeline.rows).toHaveLength(2);
		expect(timeline.interestToDate).toBe(70);
		expect(timeline).toMatchObject({ totalInterest: null, totalPaid: null, payoffDate: null });
	});

	test('a monthly interest loan paid weekly gets no projection', () => {
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'monthly', paymentFrequency: 'weekly' }),
			PAYMENTS,
			LAST_PAID
		);

		expect(timeline.rows.every(r => !r.projected)).toBe(true);
		expect(timeline).toMatchObject({ totalInterest: null, totalPaid: null, payoffDate: null });
	});

	test('when the last logged payment is months old, the projection starts at the latest due date', () => {
		vi.setSystemTime(at(5, 20));
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'daily_simple' }),
			PAYMENTS,
			LAST_PAID
		);

		const projected = timeline.rows.filter(r => r.projected);
		expect(projected[0]?.date).toEqual(at(5, 1));
		expect(projected[0]?.interest).toBe(106);
		expect(timeline.payoffDate!.getTime()).toBeGreaterThan(at(5, 20).getTime());
	});

	test('when months of daily interest exceed one payment, the rest carries to the next payment', () => {
		vi.setSystemTime(at(7, 20));
		const timeline = loanTimeline(
			makeLoan({
				...LOAN,
				interestMethod: 'daily_simple',
				computedBalance: 20_000,
				apr: 7.3,
				paymentAmount: 450
			}),
			PAYMENTS,
			LAST_PAID
		);

		const projected = timeline.rows.filter(r => r.projected);
		expect(projected.slice(0, 2).map(r => [r.date, r.interest, r.principal, r.balance])).toEqual([
			[at(7, 1), 450, 0, 20_000],
			[at(8, 1), 342, 108, 19_892]
		]);
		expect(timeline.totalInterest).not.toBeNull();
		expect(timeline.payoffDate!.getTime()).toBeGreaterThan(at(7, 20).getTime());
	});

	test('a stale monthly interest loan charges a month of interest for each missed due date', () => {
		vi.setSystemTime(at(5, 20));
		const timeline = loanTimeline(
			makeLoan({ ...LOAN, interestMethod: 'monthly' }),
			PAYMENTS,
			LAST_PAID
		);

		const first = timeline.rows.find(r => r.projected);
		expect(first).toMatchObject({ date: at(5, 1), interest: 121.67, principal: 278.33 });
	});

	test('a paid-off loan adds no projection and pays off on its last payment', () => {
		const timeline = loanTimeline(makeLoan({ ...LOAN, computedBalance: 0 }), PAYMENTS, LAST_PAID);

		expect(timeline.rows.every(r => !r.projected)).toBe(true);
		expect(timeline.totalPaid).toBe(1_070);
		expect(timeline.payoffDate).toEqual(at(1, 15));
	});
});
