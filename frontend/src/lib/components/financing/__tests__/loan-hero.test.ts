import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import LoanHero from '../LoanHero.svelte';
import { makeEntry, makeLoan } from './financing-fixtures.ts';
import { loanTimeline } from '#lib/utils/financing-calculations.ts';

const PAYOFF = new Date(2029, 10, 15);

function mount(overrides: Partial<Parameters<typeof makeLoan>[0]> = {}, loaded = true) {
	const financing = makeLoan(overrides);
	const payments = [
		makeEntry({ paymentNumber: 1 }),
		makeEntry({ paymentNumber: 2 }),
		makeEntry({ paymentNumber: 3, paymentType: 'extra', principalAmount: 500, interestAmount: 0 })
	];
	return render(LoanHero, {
		financing,
		payments: loaded ? payments : [],
		paymentsLoaded: loaded,
		payoffDate: PAYOFF,
		timeline: loaded ? loanTimeline(financing, payments) : null
	});
}

afterEach(() => cleanup());

describe('LoanHero', () => {
	test('leads with the balance left, then the payoff sentence and the paid / left split', () => {
		mount();

		expect(screen.getByText('Loan left to pay · Test Bank')).toBeInTheDocument();
		expect(document.querySelector('[data-slot="hero-figure"]')).toHaveTextContent('$15,000');
		const sentence = screen.getByTestId('loan-sentence');
		expect(sentence).toHaveTextContent(
			/^3 of 60 payments made\. At \$400\.00 a month it's paid off in Nov 2029, with \$[\d,]+ of interest still to go\.$/
		);
		expect(screen.getByRole('list')).toHaveTextContent(
			/Principal paid\s*\$1,100.*Interest paid\s*\$200.*Left to pay\s*\$15,000/
		);
	});

	test('only the Left to pay part of the split is marked as the remainder', () => {
		mount();

		const remainders = document.querySelectorAll('[data-slot="bar-segment"][data-remainder]');
		expect(document.querySelectorAll('[data-slot="bar-segment"]')).toHaveLength(3);
		expect([...remainders].map(el => el.getAttribute('data-part'))).toEqual(['left']);
	});

	test('legend dots stay visible in forced colours, the Left to pay one hollow like its bar', () => {
		mount();

		const dot = (key: string) => document.querySelector(`[data-legend-dot="${key}"]`);
		for (const key of ['principal', 'interest']) {
			expect(dot(key)).toHaveClass('forced-colors:forced-color-adjust-none');
			expect(dot(key)).toHaveClass('forced-colors:bg-[CanvasText]!');
		}
		expect(dot('left')).toHaveClass('forced-colors:bg-[Canvas]!');
		expect(dot('left')).toHaveClass('forced-colors:border-[CanvasText]');
	});

	test('without an APR it leaves out the interest still to go', () => {
		mount({ apr: undefined });

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			"3 of 60 payments made. At $400.00 a month it's paid off in Nov 2029."
		);
	});

	test.each(['weekly', 'bi-weekly'] as const)(
		'a %s loan counts its payments against the term in months, not as monthly payments',
		paymentFrequency => {
			mount({ paymentFrequency });

			expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
				/^3 payments made on a 60-month loan\. At \$400\.00 (a week|every two weeks) it's paid off in Nov 2029\.$/
			);
		}
	);

	test.each(['weekly', 'bi-weekly'] as const)(
		'a %s loan without a projected payoff says so instead of giving a date',
		paymentFrequency => {
			const financing = makeLoan({ paymentFrequency });
			render(LoanHero, { financing, payments: [], paymentsLoaded: true, payoffDate: null });

			expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
				/^0 payments made on a 60-month loan\. At \$400\.00 (a week|every two weeks) there's no projected payoff\.$/
			);
			expect(screen.getByTestId('loan-sentence')).not.toHaveTextContent(/paid off/);
		}
	);

	test('an extra or larger payment still counts as a payment made', () => {
		mount();

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(/^3 of 60 payments made/);
	});

	test('interest still to go follows the live balance at the monthly payment', () => {
		mount({ computedBalance: 1000, apr: 12, paymentAmount: 510 });

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			'with $15 of interest still to go.'
		);
	});

	test.each([
		['bi-weekly', '$400.00 every two weeks'],
		['custom', '$400.00 per payment']
	] as const)('names the period for a %s loan, with no interest estimate', (frequency, text) => {
		mount({ paymentFrequency: frequency });

		const sentence = screen.getByTestId('loan-sentence');
		expect(sentence).toHaveTextContent(text);
		expect(sentence).not.toHaveTextContent('interest still to go');
	});

	test('a loan with nothing left says it is paid off', () => {
		mount({ computedBalance: 0 });

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			'3 payments made. The loan is paid off.'
		);
	});

	test('a loan paid off in a single payment says "1 payment made"', () => {
		render(LoanHero, {
			financing: makeLoan({ computedBalance: 0 }),
			payments: [makeEntry({ paymentNumber: 1 })],
			paymentsLoaded: true,
			payoffDate: PAYOFF
		});

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			'1 payment made. The loan is paid off.'
		);
	});

	test('when the payment history could not load, it skips the count, the interest and the split', () => {
		mount({}, false);

		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			"At $400.00 a month it's paid off in Nov 2029."
		);
		expect(screen.getByTestId('loan-sentence')).not.toHaveTextContent('payments made');
		expect(screen.queryByRole('list')).toBeNull();
	});

	test('holds the sentence space while the payment history loads', () => {
		const financing = makeLoan();
		const { container } = render(LoanHero, {
			financing,
			payments: [],
			paymentsLoaded: false,
			paymentsLoading: true,
			payoffDate: PAYOFF
		});

		expect(screen.queryByTestId('loan-sentence')).toBeNull();
		expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
		expect(screen.getByText('$15,000')).toBeInTheDocument();
	});

	test('a daily interest loan shows the payoff today, with interest since the last payment', () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date(2025, 5, 11, 12));
		try {
			render(LoanHero, {
				financing: makeLoan({ apr: 7.3, interestMethod: 'daily_simple' }),
				payments: [makeEntry({ expense: { date: '2025-06-01T12:00:00' } })],
				paymentsLoaded: true,
				payoffDate: PAYOFF
			});
			expect(screen.getByTestId('loan-payoff-today')).toHaveTextContent(
				'Payoff today $15,030.00, including daily interest since your last payment'
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test('shows the projected total interest, total paid and payoff date from the timeline', () => {
		render(LoanHero, {
			financing: makeLoan(),
			payments: [makeEntry({ paymentNumber: 1 })],
			paymentsLoaded: true,
			payoffDate: PAYOFF,
			timeline: {
				rows: [],
				interestToDate: 100,
				totalInterest: 2_345.6,
				totalPaid: 22_345.6,
				payoffDate: new Date(2029, 10, 1)
			}
		});

		expect(screen.getByTestId('loan-projection')).toHaveTextContent(
			/Total interest\s*\$2,346\s*Total paid\s*\$22,346\s*Paid off\s*Nov 1, 2029/
		);
		expect(screen.getByTestId('loan-sentence')).toHaveTextContent(
			'with $2,246 of interest still to go.'
		);
	});

	test('leaves the projection out when the payment never covers the interest', () => {
		render(LoanHero, {
			financing: makeLoan(),
			payments: [],
			paymentsLoaded: true,
			payoffDate: PAYOFF,
			timeline: {
				rows: [],
				interestToDate: 0,
				totalInterest: null,
				totalPaid: null,
				payoffDate: null
			}
		});

		expect(screen.queryByTestId('loan-projection')).toBeNull();
		expect(screen.getByTestId('loan-sentence')).not.toHaveTextContent('interest still to go');
	});

	test('a monthly interest loan has no payoff today line', () => {
		mount({ interestMethod: 'monthly' });

		expect(screen.queryByTestId('loan-payoff-today')).toBeNull();
	});
});
