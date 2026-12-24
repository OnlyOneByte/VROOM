import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	calculateExtraPaymentImpact,
	calculateMinimumPayment,
	calculateNextPaymentDate,
	calculatePayoffDate,
	loanPayment,
	loanTimeline,
	payoffToday
} from '#lib/utils/financing-calculations.ts';
import { validateFinancingFields } from '#lib/components/vehicles/form/vehicle-form-validation.ts';
import { makeLoan } from '#lib/components/financing/__tests__/financing-fixtures.ts';

const TERMS = { principal: 30_000, apr: 6, termMonths: 60 };

describe('loanPayment', () => {
	test('monthly interest is the textbook annuity payment', () => {
		expect(loanPayment(TERMS)).toBe(579.98);
		expect(loanPayment({ ...TERMS, interestMethod: 'monthly', startDate: '2026-01-03' })).toBe(
			579.98
		);
	});

	test('daily interest solves the level payment over the real due dates, rounded up to the cent', () => {
		const daily = { ...TERMS, interestMethod: 'daily_simple' as const };
		expect(loanPayment({ ...daily, startDate: '2026-01-03', firstPaymentDate: '2026-02-01' })).toBe(
			579.78
		);
		expect(loanPayment({ ...daily, startDate: '2025-12-20', firstPaymentDate: '2026-02-01' })).toBe(
			581.1
		);
	});

	test('interest left unpaid by a long first period carries forward without earning interest', () => {
		expect(
			loanPayment({
				principal: 10_000,
				apr: 36.5,
				termMonths: 12,
				interestMethod: 'daily_simple',
				startDate: '2025-01-01',
				firstPaymentDate: '2026-02-05'
			})
		).toBe(1353.55);
	});

	test.each([
		['bi-weekly', 14, 130],
		['weekly', 7, 260]
	] as const)(
		'a %s daily-interest loan clears its balance on its own due days and no sooner',
		(paymentFrequency, stepDays, payments) => {
			const startDay = Date.UTC(2026, 0, 3) / 86_400_000;
			const firstDueDay = Date.UTC(2026, 0, 17) / 86_400_000;
			const dailyRate = 0.06 / 365;
			const owedAfterTerm = (payment: number) => {
				let owed = TERMS.principal;
				let unpaid = 0;
				let previous = startDay;
				for (let k = 0; k < payments; k++) {
					const due = firstDueDay + k * stepDays;
					const interest = unpaid + owed * dailyRate * (due - previous);
					unpaid = Math.max(0, interest - payment);
					owed -= Math.max(0, payment - interest);
					previous = due;
				}
				return owed + unpaid;
			};
			const payment = loanPayment({
				...TERMS,
				interestMethod: 'daily_simple',
				paymentFrequency,
				startDate: '2026-01-03',
				firstPaymentDate: '2026-01-17'
			});
			expect(owedAfterTerm(payment)).toBeLessThanOrEqual(0);
			expect(owedAfterTerm(payment - 0.01)).toBeGreaterThan(0);
		}
	);

	test.each([
		['bi-weekly', 267.38],
		['weekly', 133.62]
	] as const)(
		'a %s monthly-interest loan pays the annuity at its period rate',
		(paymentFrequency, payment) => {
			expect(loanPayment({ ...TERMS, paymentFrequency })).toBe(payment);
		}
	);

	test('daily interest without a first due date falls back to the annuity payment', () => {
		expect(loanPayment({ ...TERMS, interestMethod: 'daily_simple', startDate: '2026-01-03' })).toBe(
			579.98
		);
	});

	test('the minimum payment follows the loan’s interest method', () => {
		const loan = makeLoan({ originalAmount: 30_000, apr: 6, termMonths: 60 });
		expect(calculateMinimumPayment(loan)).toBe(579.98);
		expect(
			calculateMinimumPayment({
				...loan,
				interestMethod: 'daily_simple',
				startDate: '2026-01-03T12:00:00',
				firstPaymentDate: '2026-02-01T12:00:00'
			})
		).toBe(579.78);
	});
});

describe('payoffToday', () => {
	const daily = makeLoan({ computedBalance: 10_000, apr: 7.3, interestMethod: 'daily_simple' });

	test('adds daily interest from the last payment to today', () => {
		expect(payoffToday(daily, '2024-06-01T12:00:00', new Date(2024, 5, 11, 9))).toBe(10_020);
	});

	test('counts from the funding date before the first payment', () => {
		const funded = { ...daily, startDate: '2024-06-06T12:00:00' };
		expect(payoffToday(funded, undefined, new Date(2024, 5, 11, 9))).toBe(10_010);
	});

	test('is not shown for monthly loans, leases or a paid-off loan', () => {
		const today = new Date(2024, 5, 11);
		expect(payoffToday({ ...daily, interestMethod: 'monthly' }, undefined, today)).toBeNull();
		expect(payoffToday({ ...daily, financingType: 'lease' }, undefined, today)).toBeNull();
		expect(payoffToday({ ...daily, computedBalance: 0 }, undefined, today)).toBeNull();
	});
});

describe('daily interest form validation', () => {
	const form = {
		financingType: 'loan' as const,
		provider: 'Credit Union',
		originalAmount: 30_000,
		apr: 6,
		termMonths: 60,
		startDate: '2026-01-03',
		paymentAmount: 579.78,
		interestMethod: 'daily_simple' as const
	};

	test('asks for a first payment date after the funding date', () => {
		expect(validateFinancingFields(form, 'finance').firstPaymentDate).toBe(
			'First payment date is required for daily interest'
		);
		expect(
			validateFinancingFields({ ...form, firstPaymentDate: '2026-01-03' }, 'finance')
				.firstPaymentDate
		).toBe('First payment must be after the funding date');
		expect(validateFinancingFields({ ...form, firstPaymentDate: '2026-02-01' }, 'finance')).toEqual(
			{}
		);
	});

	test('monthly loans need no first payment date', () => {
		expect(validateFinancingFields({ ...form, interestMethod: 'monthly' }, 'finance')).toEqual({});
	});
});

describe('daily interest due dates follow the first payment date', () => {
	const loan = makeLoan({
		interestMethod: 'daily_simple',
		startDate: '2026-11-01T12:00:00',
		firstPaymentDate: '2027-01-15T12:00:00',
		paymentDayOfMonth: 1,
		computedBalance: 20_000,
		paymentAmount: 400
	});
	const day = (d: Date | null | undefined) => d?.toDateString();

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-17T12:00:00'));
	});
	afterEach(() => vi.useRealTimers());

	test('the next payment is the first payment date, not a month after funding', () => {
		expect(day(calculateNextPaymentDate(loan))).toBe(day(new Date(2027, 0, 15)));
	});

	test('the projected schedule starts on the first payment date and keeps its day', () => {
		const rows = loanTimeline(loan, []).rows;
		expect(day(rows[0]?.date)).toBe(day(new Date(2027, 0, 15)));
		expect(day(rows[1]?.date)).toBe(day(new Date(2027, 1, 15)));
	});

	test('a loan past its first payment date counts on from it', () => {
		vi.setSystemTime(new Date('2027-03-20T12:00:00'));
		expect(day(calculateNextPaymentDate(loan, new Date(2027, 1, 15)))).toBe(
			day(new Date(2027, 2, 15))
		);
	});

	test('the payoff date is the last payment of the schedule, on the first payment day', () => {
		const payoff = calculatePayoffDate(loan);
		const { rows, payoffDate } = loanTimeline(loan, []);
		expect(payoff.getDate()).toBe(15);
		expect(day(payoff)).toBe(day(rows.at(-1)?.date));
		expect(day(payoffDate)).toBe(day(payoff));
	});

	test('a first payment on the 31st lands on each month’s last day when shorter', () => {
		const late = { ...loan, firstPaymentDate: '2027-01-31T12:00:00' };
		const rows = loanTimeline(late, []).rows;
		expect(rows.slice(0, 4).map(row => day(row.date))).toEqual(
			[
				new Date(2027, 0, 31),
				new Date(2027, 1, 28),
				new Date(2027, 2, 31),
				new Date(2027, 3, 30)
			].map(day)
		);
		const payoff = calculatePayoffDate(late);
		const lastOfMonth = new Date(payoff.getFullYear(), payoff.getMonth() + 1, 0).getDate();
		expect(payoff.getDate()).toBe(lastOfMonth);
		expect(day(payoff)).toBe(day(rows.at(-1)?.date));
	});

	test('an extra payment saves the interest the daily schedule charges, and ends on its last row', () => {
		const faster = { ...loan, paymentAmount: 500 };
		const impact = calculateExtraPaymentImpact(loan, 100);
		const now = loanTimeline(loan, []);
		const then = loanTimeline(faster, []);
		const saved = (now.totalInterest ?? 0) - (then.totalInterest ?? 0);

		expect(impact.interestSaved).toBeCloseTo(saved, 2);
		expect(impact.totalSavings).toBe(impact.interestSaved);
		expect(day(impact.newPayoffDate)).toBe(day(then.rows.at(-1)?.date));
		expect(impact.monthsSaved).toBe(now.rows.length - then.rows.length);
	});

	test('monthly-interest loans keep counting from funding on the payment day', () => {
		const monthly = { ...loan, interestMethod: 'monthly' as const };
		expect(day(calculateNextPaymentDate(monthly))).toBe(day(new Date(2026, 11, 1)));
	});
});
