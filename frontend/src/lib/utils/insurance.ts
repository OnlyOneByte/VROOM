import type { ClaimStatus, InsurancePolicy, InsuranceTerm, SplitConfig } from '#lib/types/index.ts';
import {
	dateOnlyToISO,
	formatCurrency,
	fromMinor,
	toDateInputValue,
	toMinor
} from '#lib/utils/formatters.ts';
import { evenSplitAmounts, type SplitAllocationDraft } from '#lib/utils/split-allocations.ts';

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
	filed: 'Filed',
	in_progress: 'In progress',
	settled: 'Settled',
	denied: 'Denied'
};

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function localDayNumber(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

export function getDaysRemaining(termEnd: string | Date, now: Date = new Date()): number {
	const end =
		termEnd instanceof Date
			? termEnd
			: new Date(DATE_ONLY.test(termEnd) ? `${termEnd}T00:00:00` : termEnd);
	return localDayNumber(end) - localDayNumber(now);
}

export function enteredAmount(value: string | number | null | undefined): number | undefined {
	if (value === null || value === undefined || value === '') return undefined;
	const amount = Number(value);
	return Number.isFinite(amount) ? amount : undefined;
}

function utcDayClampedToMonth(year: number, month: number, day: number): number {
	const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	return Date.UTC(year, month, Math.min(day, daysInMonth));
}

interface CalendarDay {
	year: number;
	month: number;
	day: number;
}

function billingCalendarDay(date: Date | string): CalendarDay {
	const typed = typeof date === 'string' ? DATE_ONLY.exec(date) : null;
	if (typed) {
		return { year: Number(typed[1]), month: Number(typed[2]) - 1, day: Number(typed[3]) };
	}
	const instant = typeof date === 'string' ? new Date(date) : date;
	return {
		year: instant.getFullYear(),
		month: instant.getMonth(),
		day: instant.getDate()
	};
}

export function termBillingMonths(startDate: Date | string, endDate: Date | string): number {
	const start = billingCalendarDay(startDate);
	const end = billingCalendarDay(endDate);
	const endDay = Date.UTC(end.year, end.month, end.day);
	const wholeCalendarMonths = (end.year - start.year) * 12 + (end.month - start.month);
	const lastBillingDay = utcDayClampedToMonth(
		start.year,
		start.month + wholeCalendarMonths,
		start.day
	);
	const months = wholeCalendarMonths + (lastBillingDay < endDay ? 1 : 0);
	return Math.max(1, months);
}

export interface TermPricingDraft {
	totalCost: string;
	monthlyCost: string;
	startDate: string;
	endDate: string;
}

export function effectiveTermCost(term: TermPricingDraft): number {
	const totalCost = enteredAmount(term.totalCost) ?? 0;
	if (totalCost > 0) return totalCost;
	const monthlyCost = enteredAmount(term.monthlyCost) ?? 0;
	if (monthlyCost <= 0 || !term.startDate || !term.endDate) return 0;
	return fromMinor(toMinor(monthlyCost) * termBillingMonths(term.startDate, term.endDate));
}

export function keepsSavedPricing(draft: TermPricingDraft, saved: InsuranceTerm): boolean {
	return (
		(enteredAmount(draft.totalCost) ?? 0) === (saved.totalCost ?? 0) &&
		(enteredAmount(draft.monthlyCost) ?? null) === (saved.monthlyCost ?? null) &&
		draft.startDate === toDateInputValue(saved.startDate) &&
		draft.endDate === toDateInputValue(saved.endDate)
	);
}

export function keepsSavedPremium(draft: TermPricingDraft, saved?: InsuranceTerm): boolean {
	return !!saved && (saved.premiumShares?.length ?? 0) > 0 && keepsSavedPricing(draft, saved);
}

export function draftTermPremium(draft: TermPricingDraft, saved?: InsuranceTerm): number {
	if (!keepsSavedPremium(draft, saved)) return effectiveTermCost(draft);
	const shares = saved?.premiumShares ?? [];
	return fromMinor(shares.reduce((sum, share) => sum + toMinor(share.amount), 0));
}

export function changedTermDate(typed: string, savedDate?: string): string | undefined {
	const unchanged = savedDate !== undefined && toDateInputValue(savedDate) === typed;
	return unchanged ? undefined : dateOnlyToISO(typed);
}

export function termFieldChanges(
	next: Record<string, unknown>,
	saved: InsuranceTerm
): Record<string, unknown> {
	const stored = new Map<string, unknown>(Object.entries(saved));
	return Object.fromEntries(
		Object.entries(next).filter(([key, value]) => value !== (stored.get(key) ?? null))
	);
}

export function savedSplitDraft(
	split: SplitConfig,
	shares: InsuranceTerm['premiumShares']
): SplitAllocationDraft[] {
	if (split.method === 'even') return [];
	if (split.method === 'percentage') return split.allocations.map(a => ({ ...a }));
	const stored = new Map(shares?.map(share => [share.vehicleId, share.amount]));
	return split.allocations.map(a => ({ ...a, amount: stored.get(a.vehicleId) ?? a.amount }));
}

export function coverageChanged(selectedIds: string[], savedIds: string[]): boolean {
	const saved = new Set(savedIds);
	return selectedIds.length !== saved.size || selectedIds.some(id => !saved.has(id));
}

function storedTermPremium(term: InsuranceTerm, currency?: string): number | null {
	const shares = term.premiumShares ?? [];
	if (shares.length === 0) return null;
	const minor = shares.reduce((sum, share) => sum + toMinor(share.amount, currency), 0);
	return minor > 0 ? fromMinor(minor, currency) : null;
}

export function termFigures(
	term: InsuranceTerm,
	currency?: string
): { total: number | null; monthly: number | null } {
	const months = termBillingMonths(term.startDate, term.endDate);
	const total = term.totalCost ?? 0;
	if (total > 0) return { total, monthly: total / months };
	const monthly = term.monthlyCost ?? 0;
	if (monthly > 0)
		return {
			total:
				storedTermPremium(term, currency) ??
				fromMinor(toMinor(monthly, currency) * months, currency),
			monthly
		};
	return {
		total: term.totalCost === 0 ? 0 : null,
		monthly: term.monthlyCost === 0 ? 0 : null
	};
}

export interface PremiumSplitGap {
	recorded: number;
	covered: number;
	recordedAmount: number;
	total: number;
}

function storedSharesFor(term: InsuranceTerm, vehicleIds: string[]) {
	const stored = new Map(term.premiumShares?.map(s => [s.vehicleId, s.amount]));
	return vehicleIds.flatMap(id => {
		const amount = stored.get(id);
		return amount === undefined ? [] : [{ vehicleId: id, amount }];
	});
}

export function premiumSplitGap(
	term: InsuranceTerm,
	vehicleIds: string[],
	currency?: string
): PremiumSplitGap | undefined {
	const total = termFigures(term, currency).total;
	if (term.premiumSplit === undefined || !total || vehicleIds.length === 0) return undefined;
	if (!term.premiumShares?.length) return undefined;
	const shares = storedSharesFor(term, vehicleIds);
	const recordedMinor = shares.reduce((sum, s) => sum + toMinor(s.amount, currency), 0);
	const complete =
		shares.length === vehicleIds.length && recordedMinor === toMinor(total, currency);
	if (complete) return undefined;
	return {
		recorded: shares.length,
		covered: vehicleIds.length,
		recordedAmount: fromMinor(recordedMinor, currency),
		total
	};
}

export function partialSplitLabel(gap: PremiumSplitGap, currency?: string): string {
	if (gap.recorded < gap.covered) {
		return `Split recorded for ${gap.recorded} of ${gap.covered} vehicles`;
	}
	return `Split recorded for ${formatCurrency(gap.recordedAmount, currency)} of ${formatCurrency(gap.total, currency)}`;
}

export function termPremiumShares(
	term: InsuranceTerm,
	vehicleIds: string[]
):
	| {
			custom: boolean;
			shares: { vehicleId: string; amount: number }[];
			partial?: PremiumSplitGap;
	  }
	| undefined {
	const total = termFigures(term).total;
	if (term.premiumSplit === undefined || vehicleIds.length < 2 || !total) return undefined;
	const custom = term.premiumSplit != null && term.premiumSplit.method !== 'even';
	if (term.premiumShares?.length) {
		const partial = premiumSplitGap(term, vehicleIds);
		const shares = storedSharesFor(term, vehicleIds);
		if (shares.length === 0) return undefined;
		return partial ? { custom, shares, partial } : { custom, shares };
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
