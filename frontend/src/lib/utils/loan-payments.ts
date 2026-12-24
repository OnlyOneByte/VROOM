import { fromMinor, toMinor } from './formatters';
import { civilDay, dayNumber, monthsAfter, DAYS_PER_YEAR, type CivilDay } from './financing-days';
import type { InterestMethod, VehicleFinancing } from '#lib/types/index.ts';

const PAYMENT_SEARCH_STEPS = 100;
const ROUNDING_TOLERANCE = 1e-6;
const MONTHS_PER_YEAR = 12;

export type PaymentFrequency = VehicleFinancing['paymentFrequency'];

const PERIODS_PER_YEAR: Record<PaymentFrequency, number> = {
	monthly: MONTHS_PER_YEAR,
	'bi-weekly': 26,
	weekly: 52,
	custom: MONTHS_PER_YEAR
};

const DAYS_BETWEEN_PAYMENTS: Partial<Record<PaymentFrequency, number>> = {
	'bi-weekly': 14,
	weekly: 7
};

export function periodsPerYear(frequency: PaymentFrequency = 'monthly'): number {
	return PERIODS_PER_YEAR[frequency] ?? MONTHS_PER_YEAR;
}

export function paymentCount(termMonths: number, frequency: PaymentFrequency = 'monthly'): number {
	return Math.round((termMonths * periodsPerYear(frequency)) / MONTHS_PER_YEAR);
}

export interface LoanPaymentTerms {
	principal: number;
	apr: number;
	termMonths: number;
	interestMethod?: InterestMethod;
	startDate?: string;
	firstPaymentDate?: string | null;
	paymentFrequency?: PaymentFrequency;
	currency?: string;
}

export function loanPayment(terms: LoanPaymentTerms): number {
	const start = terms.startDate ? civilDay(terms.startDate) : null;
	const firstDue = terms.firstPaymentDate ? civilDay(terms.firstPaymentDate) : null;
	const payments = paymentCount(terms.termMonths, terms.paymentFrequency);
	if (terms.interestMethod === 'daily_simple' && start !== null && firstDue !== null) {
		const exact = dailySimplePayment(
			terms.principal,
			terms.apr,
			payments,
			start,
			firstDue,
			terms.paymentFrequency
		);
		return fromMinor(
			Math.ceil(exact * toMinor(1, terms.currency) - ROUNDING_TOLERANCE),
			terms.currency
		);
	}
	const payment = annuityPayment(
		terms.principal,
		terms.apr,
		payments,
		periodsPerYear(terms.paymentFrequency)
	);
	return fromMinor(toMinor(payment, terms.currency), terms.currency);
}

function dueDayNumbers(
	firstPaymentDate: CivilDay,
	payments: number,
	frequency: PaymentFrequency
): number[] {
	const step = DAYS_BETWEEN_PAYMENTS[frequency];
	const first = dayNumber(firstPaymentDate);
	return Array.from({ length: payments }, (_, k) =>
		step ? first + k * step : monthsAfter(firstPaymentDate, k)
	);
}

export function dailySimplePayment(
	principal: number,
	apr: number,
	payments: number,
	startDate: CivilDay,
	firstPaymentDate: CivilDay,
	frequency: PaymentFrequency = 'monthly'
): number {
	const dailyRate = apr / 100 / DAYS_PER_YEAR;
	const start = dayNumber(startDate);
	const dueDays = dueDayNumbers(firstPaymentDate, payments, frequency);
	const balanceAfter = (payment: number) => {
		let owed = principal;
		let unpaid = 0;
		let previous = start;
		for (const due of dueDays) {
			const interest = unpaid + owed * dailyRate * Math.max(0, due - previous);
			unpaid = Math.max(0, interest - payment);
			owed -= Math.max(0, payment - interest);
			previous = Math.max(previous, due);
		}
		return owed + unpaid;
	};
	let low = 0;
	let high = principal * (1 + dailyRate * DAYS_PER_YEAR) * 2;
	for (let step = 0; step < PAYMENT_SEARCH_STEPS; step++) {
		const mid = (low + high) / 2;
		if (balanceAfter(mid) > 0) low = mid;
		else high = mid;
	}
	return high;
}

export function annuityPayment(
	principal: number,
	apr: number,
	payments: number,
	paymentsPerYear = MONTHS_PER_YEAR
): number {
	const periodRate = apr / 100 / paymentsPerYear;
	if (periodRate === 0) return principal / payments;
	const factor = Math.pow(1 + periodRate, payments);
	return (principal * (periodRate * factor)) / (factor - 1);
}
