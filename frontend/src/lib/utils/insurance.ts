import type { ClaimStatus, InsurancePolicy, InsuranceTerm } from '#lib/types/index.ts';
import { fromMinor, toMinor } from '#lib/utils/formatters.ts';
import { evenSplitAmounts } from '#lib/utils/split-allocations.ts';

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
	filed: 'Filed',
	in_progress: 'In progress',
	settled: 'Settled',
	denied: 'Denied'
};

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

interface CalendarDate {
	year: number;
	month: number;
	day: number;
}

function toLocalDate(value: string | Date): Date {
	if (value instanceof Date) return value;
	return new Date(DATE_ONLY.test(value) ? `${value}T00:00:00` : value);
}

function localDayNumber(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

function calendarDate(value: string | Date): CalendarDate {
	const dateOnly = typeof value === 'string' ? DATE_ONLY.exec(value) : null;
	if (dateOnly) {
		return { year: Number(dateOnly[1]), month: Number(dateOnly[2]) - 1, day: Number(dateOnly[3]) };
	}
	const local = toLocalDate(value);
	return { year: local.getFullYear(), month: local.getMonth(), day: local.getDate() };
}

function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
	return month === 1 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month] ?? 31);
}

export function getDaysRemaining(termEnd: string | Date, now: Date = new Date()): number {
	return localDayNumber(toLocalDate(termEnd)) - localDayNumber(now);
}

export function enteredAmount(value: string | number | null | undefined): number | undefined {
	if (value === null || value === undefined || value === '') return undefined;
	const amount = Number(value);
	return Number.isFinite(amount) ? amount : undefined;
}

export function termBillingMonths(start: string | Date, end: string | Date): number {
	const from = calendarDate(start);
	const to = calendarDate(end);
	const wholeCalendarMonths = (to.year - from.year) * 12 + (to.month - from.month);
	const lastBillingDay = Math.min(from.day, daysInMonth(to.year, to.month));
	const months = wholeCalendarMonths + (lastBillingDay < to.day ? 1 : 0);
	return Math.max(1, months);
}

export function effectiveTermCost(term: {
	totalCost: string;
	monthlyCost: string;
	startDate: string;
	endDate: string;
}): number {
	const totalCost = enteredAmount(term.totalCost) ?? 0;
	if (totalCost > 0) return totalCost;
	const monthlyCost = enteredAmount(term.monthlyCost) ?? 0;
	if (monthlyCost <= 0 || !term.startDate || !term.endDate) return 0;
	const months = termBillingMonths(term.startDate, term.endDate);
	return fromMinor(toMinor(monthlyCost) * months);
}

export function termFigures(
	term: InsuranceTerm,
	currency?: string
): { total: number | null; monthly: number | null } {
	const months = termBillingMonths(term.startDate, term.endDate);
	const total = term.totalCost ?? 0;
	const monthly = term.monthlyCost ?? 0;
	if (total > 0) return { total, monthly: total / months };
	if (monthly > 0)
		return { total: fromMinor(toMinor(monthly, currency) * months, currency), monthly };
	return {
		total: term.totalCost === 0 ? 0 : null,
		monthly: term.monthlyCost === 0 ? 0 : null
	};
}

export function termPremiumShares(
	term: InsuranceTerm,
	vehicleIds: string[]
): { custom: boolean; shares: { vehicleId: string; amount: number }[] } | undefined {
	const total = termFigures(term).total;
	if (term.premiumSplit === undefined || vehicleIds.length < 2 || !total) return undefined;
	const custom = term.premiumSplit != null && term.premiumSplit.method !== 'even';
	const stored = new Map(term.premiumShares?.map(s => [s.vehicleId, s.amount]));
	if (vehicleIds.every(id => stored.has(id))) {
		return {
			custom,
			shares: vehicleIds.map(id => ({ vehicleId: id, amount: stored.get(id) ?? 0 }))
		};
	}
	if (custom) return undefined;
	const even = evenSplitAmounts(total, vehicleIds.length);
	return {
		custom: false,
		shares: vehicleIds.map((id, i) => ({ vehicleId: id, amount: even[i] ?? 0 }))
	};
}

export function sortTermsByEndDateDesc(terms: InsuranceTerm[]): InsuranceTerm[] {
	return [...terms].sort((a, b) => new Date(b.endDate).getTime() - new Date(a.endDate).getTime());
}

export function hasTermEnded(
	term: Pick<InsuranceTerm, 'endDate'>,
	now: Date = new Date()
): boolean {
	return getDaysRemaining(term.endDate, now) < 0;
}

export function isPolicyInForce(policy: InsurancePolicy, now: Date = new Date()): boolean {
	return policy.isActive && policy.terms.some(term => !hasTermEnded(term, now));
}

export function groupPoliciesByActive(
	policies: InsurancePolicy[],
	now: Date = new Date()
): {
	active: InsurancePolicy[];
	inactive: InsurancePolicy[];
} {
	const active: InsurancePolicy[] = [];
	const inactive: InsurancePolicy[] = [];
	for (const policy of policies) {
		if (isPolicyInForce(policy, now)) {
			active.push(policy);
		} else {
			inactive.push(policy);
		}
	}
	return { active, inactive };
}

export function getLatestTerm(terms: InsuranceTerm[]): InsuranceTerm | undefined {
	if (terms.length === 0) return undefined;
	let latest = terms[0] as InsuranceTerm;
	for (let i = 1; i < terms.length; i++) {
		const term = terms[i] as InsuranceTerm;
		if (new Date(term.endDate).getTime() > new Date(latest.endDate).getTime()) {
			latest = term;
		}
	}
	return latest;
}

const hasTermStarted = (term: InsuranceTerm, now: Date) =>
	getDaysRemaining(term.startDate, now) <= 0;

function termInForce(terms: InsuranceTerm[], now: Date): InsuranceTerm | undefined {
	return sortTermsByEndDateDesc(
		terms.filter(t => hasTermStarted(t, now) && !hasTermEnded(t, now))
	)[0];
}

export function getCurrentTerm(
	terms: InsuranceTerm[],
	now: Date = new Date()
): InsuranceTerm | undefined {
	return splitTermsByToday(terms, now).shown;
}

export function splitTermsByToday(
	terms: InsuranceTerm[],
	now: Date = new Date()
): {
	shown: InsuranceTerm | undefined;
	startsLater: boolean;
	upcoming: InsuranceTerm | undefined;
	others: InsuranceTerm[];
} {
	const started = (t: InsuranceTerm) => hasTermStarted(t, now);
	const byStart = (a: InsuranceTerm, b: InsuranceTerm) => a.startDate.localeCompare(b.startDate);
	const inForce = termInForce(terms, now);
	const future = terms.filter(t => !started(t)).sort(byStart);
	const shown = inForce ?? future[0] ?? getLatestTerm(terms);
	return {
		shown,
		startsLater: shown !== undefined && !started(shown),
		upcoming: future.find(t => t.id !== shown?.id),
		others: terms.filter(t => t.id !== shown?.id).sort((a, b) => byStart(b, a))
	};
}

export function prefillFromPreviousTerm(
	term: InsuranceTerm
): Omit<InsuranceTerm, 'id' | 'policyId' | 'startDate' | 'endDate' | 'createdAt' | 'updatedAt'> {
	return {
		policyNumber: term.policyNumber,
		coverageDescription: term.coverageDescription,
		deductibleAmount: term.deductibleAmount,
		coverageLimit: term.coverageLimit,
		agentName: term.agentName,
		agentPhone: term.agentPhone,
		agentEmail: term.agentEmail,
		totalCost: term.totalCost,
		monthlyCost: term.monthlyCost,
		premiumFrequency: term.premiumFrequency,
		paymentAmount: term.paymentAmount
	};
}
