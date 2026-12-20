import { fromMinor, toMinor } from './formatters';
import { civilDay, dayNumber, monthsAfter, DAYS_PER_YEAR, type CivilDay } from './financing-days';
import type { InterestMethod } from '#lib/types/index.ts';

const PAYMENT_SEARCH_STEPS = 100;
const ROUNDING_TOLERANCE = 1e-6;

export interface LoanPaymentTerms {
	principal: number;
	apr: number;
	termMonths: number;
	interestMethod?: InterestMethod;
	startDate?: string;
	firstPaymentDate?: string | null;
	currency?: string;
}

export function loanPayment(terms: LoanPaymentTerms): number {
	const start = terms.startDate ? civilDay(terms.startDate) : null;
	const firstDue = terms.firstPaymentDate ? civilDay(terms.firstPaymentDate) : null;
	if (terms.interestMethod === 'daily_simple' && start !== null && firstDue !== null) {
		const exact = dailySimplePayment(terms.principal, terms.apr, terms.termMonths, start, firstDue);
		return fromMinor(
			Math.ceil(exact * toMinor(1, terms.currency) - ROUNDING_TOLERANCE),
			terms.currency
		);
	}
	const payment = annuityPayment(terms.principal, terms.apr, terms.termMonths);
	return fromMinor(toMinor(payment, terms.currency), terms.currency);
}

export function dailySimplePayment(
	principal: number,
	apr: number,
	termMonths: number,
	startDate: CivilDay,
	firstPaymentDate: CivilDay
): number {
	const dailyRate = apr / 100 / DAYS_PER_YEAR;
	const start = dayNumber(startDate);
	const dueDays = Array.from({ length: termMonths }, (_, k) => monthsAfter(firstPaymentDate, k));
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

export function annuityPayment(principal: number, apr: number, termMonths: number): number {
	const monthlyRate = apr / 100 / 12;
	if (monthlyRate === 0) return principal / termMonths;
	const factor = Math.pow(1 + monthlyRate, termMonths);
	return (principal * (monthlyRate * factor)) / (factor - 1);
}
