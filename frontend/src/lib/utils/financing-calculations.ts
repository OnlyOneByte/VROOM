import type {
	DerivedPaymentEntry,
	Expense,
	PaymentScheduleEntry,
	VehicleFinancing
} from '#lib/types/index.ts';
import { dateOnlyToISO, fromMinor, toMinor } from './formatters';
import { memoizeMulti } from './memoize';
import {
	addMonthsClamped,
	civilDay,
	dayNumber,
	DAYS_PER_YEAR,
	MS_PER_DAY,
	type CivilDay
} from './financing-days';
import { loanPayment, periodsPerYear, termPayments } from './loan-payments';

export interface AmortizationEntry {
	paymentNumber: number;
	paymentDate: Date;
	paymentAmount: number;
	principalAmount: number;
	interestAmount: number;
	remainingBalance: number;
	isPaid: boolean;
}

export interface ExtraPaymentImpact {
	extraPaymentAmount: number;
	newPayoffDate: Date;
	monthsSaved: number;
	periodsSaved: number;
	interestSaved: number;
	totalSavings: number;
}

export type PlanningAvailability =
	| 'available'
	| 'not-a-loan'
	| 'unsupported-frequency'
	| 'daily-interest'
	| 'no-rate'
	| 'below-minimum';

const DEV = import.meta.env.DEV;
const MONTHS_PER_YEAR = 12;

const PERIODIC_STEP_DAYS: Partial<Record<VehicleFinancing['paymentFrequency'], number>> = {
	'bi-weekly': 14,
	weekly: 7
};

function periodicStepDays(financing: VehicleFinancing): number | undefined {
	return PERIODIC_STEP_DAYS[financing.paymentFrequency];
}

function isPeriodicPlan(financing: VehicleFinancing): boolean {
	return (
		financing.financingType === 'loan' &&
		periodicStepDays(financing) !== undefined &&
		financing.interestMethod !== 'daily_simple' &&
		!!financing.apr &&
		financing.apr > 0
	);
}

export function modelledMinimumPayment(
	financing: VehicleFinancing,
	currency?: string
): number | null {
	if (
		!financing.apr ||
		financing.apr <= 0 ||
		!financing.originalAmount ||
		financing.originalAmount <= 0 ||
		!financing.termMonths ||
		financing.termMonths <= 0
	) {
		return null;
	}
	const annuity = loanPayment({
		principal: financing.originalAmount,
		apr: financing.apr,
		termMonths: financing.termMonths,
		paymentFrequency: financing.paymentFrequency,
		interestMethod: financing.interestMethod,
		startDate: financing.startDate,
		firstPaymentDate: financing.firstPaymentDate,
		currency
	});
	return isPeriodicPlan(financing) ? scheduleMinimum(financing, annuity, currency) : annuity;
}

function scheduleMinimum(
	financing: VehicleFinancing,
	annuity: number,
	currency: string | undefined
): number {
	const total = termPaymentCount(financing);
	const principal = toMinor(financing.originalAmount, currency);
	const rate = periodRate(financing);
	const clearsInTerm = (payment: number) =>
		periodicSchedule(principal, rate, payment, total, total) !== null;
	let payment = Math.max(1, toMinor(annuity, currency));
	while (payment > 1 && clearsInTerm(payment - 1)) payment--;
	while (!clearsInTerm(payment)) payment++;
	return fromMinor(payment, currency);
}

export function planningAvailability(
	financing: VehicleFinancing,
	currency?: string
): PlanningAvailability {
	if (financing.financingType !== 'loan') return 'not-a-loan';
	if (financing.paymentFrequency === 'monthly') return 'available';
	if (periodicStepDays(financing) === undefined) return 'unsupported-frequency';
	if (financing.interestMethod === 'daily_simple') return 'daily-interest';
	const minimum = modelledMinimumPayment(financing, currency);
	if (minimum === null) return 'no-rate';
	return toMinor(financing.paymentAmount, currency) < toMinor(minimum, currency)
		? 'below-minimum'
		: 'available';
}

export function paymentPlanningAvailable(financing: VehicleFinancing, currency?: string): boolean {
	return planningAvailability(financing, currency) === 'available';
}

interface PeriodicProjection {
	rows: PeriodicRow[];
	payoffDate: Date;
}

interface PeriodicRow {
	interest: number;
	principal: number;
	payment: number;
	balance: number;
}

function periodicSchedule(
	openingBalance: number,
	rate: number,
	payment: number,
	scheduledPeriods: number,
	maxPeriods: number
): PeriodicRow[] | null {
	const rows: PeriodicRow[] = [];
	let balance = openingBalance;
	while (balance > 0) {
		if (rows.length >= maxPeriods) return null;
		const interest = Math.round(balance * rate);
		if (payment <= interest) return null;
		const owed = balance + interest;
		const isLastScheduled = rows.length + 1 === scheduledPeriods;
		const clearsResidual =
			isLastScheduled && owed - payment < roundingResidualLimit(payment, scheduledPeriods);
		const due = clearsResidual ? owed : Math.min(payment, owed);
		balance -= due - interest;
		rows.push({ interest, principal: due - interest, payment: due, balance });
	}
	return rows;
}

function roundingResidualLimit(payment: number, scheduledPeriods: number): number {
	return Math.min(payment, scheduledPeriods);
}

function periodicProjection(
	financing: VehicleFinancing,
	paymentAmount: number,
	nextPayment: NextPaymentBasis,
	currency: string | undefined
): PeriodicProjection | null {
	const start = new Date(financing.startDate);
	if (isNaN(start.getTime())) return null;
	const firstIndex = firstUpcomingDueIndex(financing, start, nextPayment);
	const total = termPaymentCount(financing);
	const rows = periodicSchedule(
		toMinor(Math.max(0, remainingBalance(financing)), currency),
		periodRate(financing),
		toMinor(paymentAmount, currency),
		total - firstIndex + 1,
		total * 2
	);
	if (!rows) return null;
	const payoffDate = scheduledDueDate(financing, start, firstIndex + Math.max(1, rows.length) - 1);
	return calendarDay(payoffDate) >= calendarDay(new Date()) ? { rows, payoffDate } : null;
}

function sumInterest(rows: readonly PeriodicRow[]): number {
	return rows.reduce((sum, row) => sum + row.interest, 0);
}

function periodRate(financing: VehicleFinancing): number {
	return financing.apr && financing.apr > 0
		? financing.apr / 100 / periodsPerYear(financing.paymentFrequency)
		: 0;
}

function termPaymentCount(financing: VehicleFinancing): number {
	return termPayments(financing.termMonths, financing.paymentFrequency);
}

function calculateAmortizationScheduleImpl(
	financing: VehicleFinancing,
	paidPaymentCount = 0,
	currency?: string
): AmortizationEntry[] {
	try {
		if (!financing) {
			if (DEV) console.warn('calculateAmortizationSchedule: financing is null or undefined');
			return [];
		}

		if (financing.financingType !== 'loan' || !financing.apr || financing.apr <= 0) {
			return [];
		}

		if (!financing.originalAmount || financing.originalAmount <= 0) {
			if (DEV) console.warn('calculateAmortizationSchedule: invalid originalAmount');
			return [];
		}

		if (!financing.paymentAmount || financing.paymentAmount <= 0) {
			if (DEV) console.warn('calculateAmortizationSchedule: invalid paymentAmount');
			return [];
		}

		if (!financing.termMonths || financing.termMonths <= 0) {
			if (DEV) console.warn('calculateAmortizationSchedule: invalid termMonths');
			return [];
		}

		if (!financing.startDate) {
			if (DEV) console.warn('calculateAmortizationSchedule: missing startDate');
			return [];
		}

		const schedule: AmortizationEntry[] = [];
		const rate = periodRate(financing);
		const totalPayments = termPaymentCount(financing);
		let remainingBalance = financing.originalAmount;
		const startDate = new Date(financing.startDate);

		if (isNaN(startDate.getTime())) {
			if (DEV) console.warn('calculateAmortizationSchedule: invalid startDate');
			return [];
		}

		if (isPeriodicPlan(financing)) {
			return periodicAmortization(financing, startDate, paidPaymentCount, currency);
		}

		for (let i = 1; i <= totalPayments; i++) {
			const interestAmount = remainingBalance * rate;
			const principalAmount = Math.min(financing.paymentAmount - interestAmount, remainingBalance);

			if (principalAmount <= 0) {
				if (DEV) console.warn('calculateAmortizationSchedule: payment does not cover interest');
				break;
			}

			remainingBalance = Math.max(0, remainingBalance - principalAmount);
			const paymentDate = calculatePaymentDate(startDate, i, financing.paymentFrequency);

			schedule.push({
				paymentNumber: i,
				paymentDate,
				paymentAmount: financing.paymentAmount,
				principalAmount,
				interestAmount,
				remainingBalance,
				isPaid: i <= paidPaymentCount
			});

			if (remainingBalance === 0) break;
		}

		return schedule;
	} catch (error) {
		if (DEV) console.error('Error calculating amortization schedule:', error);
		return [];
	}
}

function periodicAmortization(
	financing: VehicleFinancing,
	startDate: Date,
	paidPaymentCount: number,
	currency: string | undefined
): AmortizationEntry[] {
	const total = termPaymentCount(financing);
	const rows = periodicSchedule(
		toMinor(financing.originalAmount, currency),
		periodRate(financing),
		toMinor(financing.paymentAmount, currency),
		total,
		total * 2
	);
	return (rows ?? []).map((row, index) => ({
		paymentNumber: index + 1,
		paymentDate: scheduledDueDate(financing, startDate, index + 1),
		paymentAmount: fromMinor(row.payment, currency),
		principalAmount: fromMinor(row.principal, currency),
		interestAmount: fromMinor(row.interest, currency),
		remainingBalance: fromMinor(row.balance, currency),
		isPaid: index + 1 <= paidPaymentCount
	}));
}

function calculatePaymentDate(startDate: Date, paymentNumber: number, frequency: string): Date {
	try {
		const date = new Date(startDate);

		if (isNaN(date.getTime())) {
			if (DEV) console.warn('calculatePaymentDate: invalid startDate, using current date');
			return new Date();
		}

		switch (frequency) {
			case 'monthly':
				return addMonthsClamped(date, paymentNumber);
			case 'bi-weekly':
				date.setDate(date.getDate() + paymentNumber * 14);
				break;
			case 'weekly':
				date.setDate(date.getDate() + paymentNumber * 7);
				break;
			default:
				return addMonthsClamped(date, paymentNumber);
		}

		return date;
	} catch (error) {
		if (DEV) console.error('Error calculating payment date:', error);
		return new Date();
	}
}

export function remainingBalance(financing: VehicleFinancing): number {
	return financing.computedBalance ?? financing.originalAmount;
}

function calendarDay(date: Date): number {
	return Math.round(
		Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (1000 * 60 * 60 * 24)
	);
}

function firstDueDay(financing: VehicleFinancing): CivilDay | null {
	if (financing.interestMethod !== 'daily_simple' || !financing.firstPaymentDate) return null;
	const first = civilDay(financing.firstPaymentDate);
	return Number.isNaN(first.year) ? null : first;
}

function firstPeriodicDueDay(financing: VehicleFinancing): CivilDay | null {
	if (!financing.firstPaymentDate) return null;
	const first = civilDay(financing.firstPaymentDate);
	return Number.isNaN(first.year) ? null : first;
}

function scheduledDueDate(financing: VehicleFinancing, start: Date, index: number): Date {
	switch (financing.paymentFrequency) {
		case 'bi-weekly':
		case 'weekly': {
			const step = financing.paymentFrequency === 'weekly' ? 7 : 14;
			const due = new Date(start);
			const first = firstPeriodicDueDay(financing);
			if (first) due.setFullYear(first.year, first.month, first.day + (index - 1) * step);
			else due.setDate(due.getDate() + index * step);
			return due;
		}
		default: {
			const first = firstDueDay(financing);
			const anchorDay = first?.day ?? financing.paymentDayOfMonth ?? start.getDate();
			const due = new Date(start);
			if (first) due.setFullYear(first.year, first.month + index - 1, 1);
			else {
				due.setDate(1);
				due.setMonth(due.getMonth() + index);
			}
			const daysInMonth = new Date(due.getFullYear(), due.getMonth() + 1, 0).getDate();
			due.setDate(Math.min(anchorDay, daysInMonth));
			return due;
		}
	}
}

function lastDueIndex(financing: VehicleFinancing, start: Date, now: Date): number {
	const periodDays =
		financing.paymentFrequency === 'weekly'
			? 7
			: financing.paymentFrequency === 'bi-weekly'
				? 14
				: 365.25 / 12;
	let index = Math.max(
		1,
		Math.floor((now.getTime() - start.getTime()) / (periodDays * MS_PER_DAY))
	);
	while (index > 1 && scheduledDueDate(financing, start, index) > now) index--;
	while (scheduledDueDate(financing, start, index + 1) <= now) index++;
	return index;
}

export interface NextPaymentBasis {
	lastPaymentDate?: Date;
	assumeLastDuePaid?: boolean;
}

function dueDateOfLastRemainingPayment(
	financing: VehicleFinancing,
	paymentsRemaining: number,
	nextPayment: NextPaymentBasis
): Date {
	const start = new Date(financing.startDate);
	if (isNaN(start.getTime())) {
		return calculatePaymentDate(new Date(), paymentsRemaining, financing.paymentFrequency);
	}
	const nextIndex = nextDueIndex(financing, start, nextPayment);
	return scheduledDueDate(financing, start, nextIndex + paymentsRemaining - 1);
}

function nextDueIndex(
	financing: VehicleFinancing,
	start: Date,
	nextPayment: NextPaymentBasis
): number {
	const nextDue = calculateNextPaymentDate(
		financing,
		nextPayment.lastPaymentDate,
		nextPayment.assumeLastDuePaid
	);
	return lastDueIndex(financing, start, nextDue);
}

function firstUpcomingDueIndex(
	financing: VehicleFinancing,
	start: Date,
	nextPayment: NextPaymentBasis
): number {
	const today = calendarDay(new Date());
	let index = nextDueIndex(financing, start, nextPayment);
	while (calendarDay(scheduledDueDate(financing, start, index)) < today) index++;
	return index;
}

export function calculateNextPaymentDate(
	financing: VehicleFinancing,
	lastPaymentDate?: Date,
	assumeLastDuePaid = false
): Date {
	try {
		if (!financing || !financing.startDate) {
			if (DEV) console.warn('calculateNextPaymentDate: invalid financing data');
			return new Date();
		}

		const start = new Date(financing.startDate);
		const now = new Date();

		if (isNaN(start.getTime())) {
			if (DEV) console.warn('calculateNextPaymentDate: invalid start date');
			return new Date();
		}

		const index = lastDueIndex(financing, start, now);
		const lastDue = scheduledDueDate(financing, start, index);
		if (lastDue > now) return lastDue;

		if (assumeLastDuePaid) return scheduledDueDate(financing, start, index + 1);
		if (lastPaymentDate === undefined) return lastDue;

		const paidDay = calendarDay(lastPaymentDate);
		let paidIndex = 1;
		let paidDistance = Math.abs(calendarDay(scheduledDueDate(financing, start, 1)) - paidDay);
		for (let candidate = 2; candidate <= index + 1; candidate++) {
			const distance = Math.abs(
				calendarDay(scheduledDueDate(financing, start, candidate)) - paidDay
			);
			if (distance < paidDistance) {
				paidIndex = candidate;
				paidDistance = distance;
			}
		}
		return scheduledDueDate(financing, start, paidIndex + 1);
	} catch (error) {
		if (DEV) console.error('Error calculating next payment date:', error);
		return new Date();
	}
}

export function calculatePayoffDate(
	financing: VehicleFinancing,
	nextPayment: NextPaymentBasis = {},
	currency?: string
): Date {
	try {
		if (!financing) {
			if (DEV) console.warn('calculatePayoffDate: financing is null or undefined');
			return new Date();
		}

		if (remainingBalance(financing) <= 0) {
			return new Date();
		}

		if (!financing.paymentAmount || financing.paymentAmount <= 0) {
			if (DEV) console.warn('calculatePayoffDate: invalid paymentAmount');
			return new Date();
		}

		if (financing.financingType === 'lease') {
			const startDate = new Date(financing.startDate);
			if (!isNaN(startDate.getTime())) {
				return addMonthsClamped(startDate, financing.termMonths);
			}
			return new Date();
		}

		if (!financing.apr || financing.apr <= 0) {
			const paymentsRemaining = Math.ceil(remainingBalance(financing) / financing.paymentAmount);
			return dueDateOfLastRemainingPayment(financing, paymentsRemaining, nextPayment);
		}

		if (financing.interestMethod === 'daily_simple') {
			const last = projectedPayments(financing, nextPayment, currency)?.at(-1)?.date;
			if (last) return last;
		}

		if (isPeriodicPlan(financing)) {
			const projection = periodicProjection(
				financing,
				financing.paymentAmount,
				nextPayment,
				currency
			);
			if (!projection) {
				if (DEV) console.warn('calculatePayoffDate: payment does not cover interest');
				return new Date();
			}
			return projection.payoffDate;
		}

		const rate = periodRate(financing);
		const maxPayments = termPaymentCount(financing) * 2;
		let balance = remainingBalance(financing);
		let paymentsRemaining = 0;

		while (balance > 0 && paymentsRemaining < maxPayments) {
			const interestAmount = balance * rate;
			const principalAmount = Math.min(financing.paymentAmount - interestAmount, balance);

			if (principalAmount <= 0) {
				if (DEV) console.warn('calculatePayoffDate: payment does not cover interest');
				return new Date();
			}

			balance -= principalAmount;
			paymentsRemaining++;
		}

		return dueDateOfLastRemainingPayment(financing, paymentsRemaining, nextPayment);
	} catch (error) {
		if (DEV) console.error('Error calculating payoff date:', error);
		return new Date();
	}
}

export function projectedPayoffDate(
	financing: VehicleFinancing,
	nextPayment: NextPaymentBasis = {},
	currency?: string
): Date | null {
	if (
		!financing ||
		!isPeriodicPlan(financing) ||
		remainingBalance(financing) <= 0 ||
		!(financing.paymentAmount > 0)
	) {
		return calculatePayoffDate(financing, nextPayment, currency);
	}
	return (
		periodicProjection(financing, financing.paymentAmount, nextPayment, currency)?.payoffDate ??
		null
	);
}

export const calculateAmortizationSchedule = memoizeMulti(calculateAmortizationScheduleImpl);

function simulateAmortization(
	balance: number,
	rate: number,
	paymentAmount: number,
	maxPeriods: number
): { periods: number; totalInterest: number } {
	let periods = 0;
	let totalInterest = 0;
	while (balance > 0 && periods < maxPeriods) {
		const interestAmount = balance * rate;
		const principalAmount = Math.min(paymentAmount - interestAmount, balance);
		if (principalAmount <= 0) break;
		balance -= principalAmount;
		totalInterest += interestAmount;
		periods++;
	}
	return { periods, totalInterest };
}

function calculateExtraPaymentImpactImpl(
	financing: VehicleFinancing,
	extraPaymentAmount: number,
	nextPayment: NextPaymentBasis = {},
	currency?: string
): ExtraPaymentImpact {
	const defaultResult: ExtraPaymentImpact = {
		extraPaymentAmount,
		newPayoffDate: new Date(),
		monthsSaved: 0,
		periodsSaved: 0,
		interestSaved: 0,
		totalSavings: 0
	};

	try {
		if (!financing) {
			if (DEV) console.warn('calculateExtraPaymentImpact: financing is null or undefined');
			return defaultResult;
		}

		if (!paymentPlanningAvailable(financing, currency) || extraPaymentAmount <= 0) {
			return {
				...defaultResult,
				newPayoffDate: calculatePayoffDate(financing, nextPayment, currency)
			};
		}

		const rate = periodRate(financing);
		const newPaymentAmount = financing.paymentAmount + extraPaymentAmount;
		if (financing.interestMethod === 'daily_simple' && rate > 0) {
			const daily = dailyExtraPaymentImpact(financing, newPaymentAmount, nextPayment, currency);
			if (daily)
				return {
					extraPaymentAmount,
					...daily,
					periodsSaved: daily.monthsSaved,
					totalSavings: daily.interestSaved
				};
		}
		if (isPeriodicPlan(financing)) {
			return (
				projectedExtraPaymentImpact(financing, extraPaymentAmount, nextPayment, currency) ?? {
					...defaultResult,
					newPayoffDate: calculatePayoffDate(financing, nextPayment, currency)
				}
			);
		}
		const balance = remainingBalance(financing);
		const maxPeriods = termPaymentCount(financing) * 2;

		const original = simulateAmortization(balance, rate, financing.paymentAmount, maxPeriods);
		const accelerated = simulateAmortization(balance, rate, newPaymentAmount, maxPeriods);

		const periodsSaved = Math.max(0, original.periods - accelerated.periods);
		const monthsSaved = Math.round(
			(periodsSaved * MONTHS_PER_YEAR) / periodsPerYear(financing.paymentFrequency)
		);
		const interestSaved = Math.max(0, original.totalInterest - accelerated.totalInterest);
		const newPayoffDate = dueDateOfLastRemainingPayment(
			financing,
			Math.max(1, accelerated.periods),
			nextPayment
		);

		return {
			extraPaymentAmount,
			newPayoffDate,
			monthsSaved,
			periodsSaved,
			interestSaved,
			totalSavings: interestSaved
		};
	} catch (error) {
		if (DEV) console.error('Error calculating extra payment impact:', error);
		return defaultResult;
	}
}

export function projectedExtraPaymentImpact(
	financing: VehicleFinancing,
	extraPaymentAmount: number,
	nextPayment: NextPaymentBasis = {},
	currency?: string
): ExtraPaymentImpact | null {
	if (!isPeriodicPlan(financing)) return null;
	const original = periodicProjection(financing, financing.paymentAmount, nextPayment, currency);
	const accelerated = periodicProjection(
		financing,
		financing.paymentAmount + extraPaymentAmount,
		nextPayment,
		currency
	);
	if (!original || !accelerated) return null;
	const periodsSaved = Math.max(0, original.rows.length - accelerated.rows.length);
	const interestSaved = fromMinor(
		Math.max(0, sumInterest(original.rows) - sumInterest(accelerated.rows)),
		currency
	);
	return {
		extraPaymentAmount,
		newPayoffDate: accelerated.payoffDate,
		monthsSaved: Math.round(
			(periodsSaved * MONTHS_PER_YEAR) / periodsPerYear(financing.paymentFrequency)
		),
		periodsSaved,
		interestSaved,
		totalSavings: interestSaved
	};
}

function dailyExtraPaymentImpact(
	financing: VehicleFinancing,
	newPaymentAmount: number,
	nextPayment: NextPaymentBasis,
	currency?: string
): Pick<ExtraPaymentImpact, 'newPayoffDate' | 'monthsSaved' | 'interestSaved'> | null {
	const original = projectedPayments(financing, nextPayment, currency);
	const accelerated = projectedPayments(
		{ ...financing, paymentAmount: newPaymentAmount },
		nextPayment,
		currency
	);
	const before = original?.at(-1)?.date;
	const after = accelerated?.at(-1)?.date;
	if (!original || !accelerated || !before || !after) return null;
	const monthsSaved =
		(before.getFullYear() - after.getFullYear()) * MONTHS_PER_YEAR +
		before.getMonth() -
		after.getMonth();
	const interestSaved =
		sumMinor(original, 'interest', currency) - sumMinor(accelerated, 'interest', currency);
	return {
		newPayoffDate: after,
		monthsSaved: Math.max(0, monthsSaved),
		interestSaved: fromMinor(Math.max(0, interestSaved), currency)
	};
}

export const calculateExtraPaymentImpact = memoizeMulti(calculateExtraPaymentImpactImpl);

export { resolveCurrentOdometer } from './current-odometer';
export {
	annuityPayment,
	dailySimplePayment,
	loanPayment,
	type LoanPaymentTerms
} from './loan-payments';
export {
	calculateLeaseMetrics,
	calculateLeaseOverage,
	leaseTotalMileageAllowance
} from './lease-calculations';

export function formatPaymentFrequency(frequency: string): string {
	const frequencyMap: Record<string, string> = {
		monthly: 'Monthly',
		'bi-weekly': 'Bi-weekly',
		weekly: 'Weekly',
		custom: 'Custom'
	};

	return frequencyMap[frequency] || frequency;
}

export function calculateDaysUntil(targetDate: Date): number {
	return calendarDay(targetDate) - calendarDay(new Date());
}
export function calculateMinimumPayment(
	financing: VehicleFinancing,
	currency?: string
): number | null {
	if (!paymentPlanningAvailable(financing, currency)) return null;
	return modelledMinimumPayment(financing, currency);
}

export function payoffToday(
	financing: VehicleFinancing,
	lastPaymentDate?: string,
	today: Date = new Date(),
	currency?: string
): number | null {
	if (
		financing.financingType !== 'loan' ||
		financing.interestMethod !== 'daily_simple' ||
		!financing.apr ||
		financing.apr <= 0
	) {
		return null;
	}
	const balance = remainingBalance(financing);
	if (balance <= 0) return null;
	const from = dayNumber(civilDay(lastPaymentDate ?? financing.startDate));
	const days = Math.max(0, dayNumber(civilDay(today)) - from);
	const accrued = toMinor((balance * financing.apr * days) / 100 / DAYS_PER_YEAR, currency);
	return fromMinor(toMinor(balance, currency) + accrued, currency);
}

export interface LoanTimelineRow {
	date: Date;
	principal: number;
	interest: number;
	payment: number;
	balance: number;
	projected: boolean;
	extra: boolean;
}

export interface LoanTimeline {
	rows: LoanTimelineRow[];
	interestToDate: number;
	totalInterest: number | null;
	totalPaid: number | null;
	payoffDate: Date | null;
}

const MAX_PROJECTED_PAYMENTS = 1200;

function sumMinor(
	rows: LoanTimelineRow[],
	key: 'interest' | 'payment',
	currency: string | undefined
): number {
	return rows.reduce((sum, row) => sum + toMinor(row[key], currency), 0);
}

function projectedPayments(
	financing: VehicleFinancing,
	nextPayment: NextPaymentBasis,
	currency: string | undefined
): LoanTimelineRow[] | null {
	const payment = toMinor(financing.paymentAmount, currency);
	let balance = toMinor(Math.max(0, remainingBalance(financing)), currency);
	const start = new Date(financing.startDate);
	if (financing.financingType !== 'loan' || payment <= 0 || isNaN(start.getTime())) return null;
	const daily = financing.interestMethod === 'daily_simple';
	if (!daily && financing.paymentFrequency !== 'monthly') return null;
	const rate = (financing.apr ?? 0) / 100;
	const firstDue = calculateNextPaymentDate(
		financing,
		nextPayment.lastPaymentDate,
		nextPayment.assumeLastDuePaid
	);
	const now = new Date();
	const nextIndex = lastDueIndex(financing, start, firstDue);
	let firstIndex = nextIndex;
	while (scheduledDueDate(financing, start, firstIndex + 1) < now) firstIndex++;
	let previous = dayNumber(civilDay(nextPayment.lastPaymentDate ?? financing.startDate));
	let unpaidInterest = 0;
	const rows: LoanTimelineRow[] = [];
	for (let k = 0; balance > 0; k++) {
		if (k >= MAX_PROJECTED_PAYMENTS) return null;
		const date = scheduledDueDate(financing, start, firstIndex + k);
		const day = dayNumber(civilDay(date));
		const months = k === 0 ? firstIndex - nextIndex + 1 : 1;
		const interest = Math.round(
			daily
				? (balance * rate * Math.max(0, day - previous)) / DAYS_PER_YEAR
				: (balance * rate * months) / MONTHS_PER_YEAR
		);
		const neverPaysOff = k > 0 && interest >= payment;
		if (neverPaysOff) return null;
		previous = Math.max(previous, day);
		unpaidInterest += interest;
		const due = Math.min(payment, balance + unpaidInterest);
		const interestPaid = Math.min(due, unpaidInterest);
		unpaidInterest -= interestPaid;
		balance -= due - interestPaid;
		rows.push({
			date,
			principal: fromMinor(due - interestPaid, currency),
			interest: fromMinor(interestPaid, currency),
			payment: fromMinor(due, currency),
			balance: fromMinor(balance, currency),
			projected: true,
			extra: false
		});
	}
	return rows;
}

export function loanTimeline(
	financing: VehicleFinancing,
	payments: readonly DerivedPaymentEntry[],
	nextPayment: NextPaymentBasis = {},
	currency?: string
): LoanTimeline {
	const actual = payments.map(entry => ({
		date: new Date(entry.expense.date),
		principal: entry.principalAmount,
		interest: entry.interestAmount,
		payment: entry.expense.amount,
		balance: entry.remainingBalance,
		projected: false,
		extra: entry.paymentType === 'extra'
	}));
	const interestToDate = fromMinor(sumMinor(actual, 'interest', currency), currency);
	const projected = projectedPayments(financing, nextPayment, currency);
	if (projected === null) {
		return { rows: actual, interestToDate, totalInterest: null, totalPaid: null, payoffDate: null };
	}
	const rows = [...actual, ...projected];
	return {
		rows,
		interestToDate,
		totalInterest: fromMinor(sumMinor(rows, 'interest', currency), currency),
		totalPaid: fromMinor(sumMinor(rows, 'payment', currency), currency),
		payoffDate: rows.at(-1)?.date ?? null
	};
}

export function paymentEntriesFromSchedule(
	schedule: PaymentScheduleEntry[],
	expenses: Expense[],
	financing: VehicleFinancing
): DerivedPaymentEntry[] {
	const byId = new Map(expenses.map(expense => [expense.id, expense]));
	return schedule.flatMap(entry => {
		const expense = byId.get(entry.expenseId);
		if (!expense) return [];
		return [
			{
				expense,
				paymentNumber: entry.paymentNumber,
				remainingBalance: entry.remainingBalance,
				principalAmount: entry.principalAmount,
				interestAmount: entry.interestAmount,
				paymentType: expense.amount > financing.paymentAmount ? 'extra' : 'standard'
			}
		];
	});
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function parseStartDate(value: string | undefined): Date {
	if (!value) return new Date();
	if (!DATE_ONLY.test(value)) return new Date(value);
	return new Date(dateOnlyToISO(value));
}

export function calculatePayoffDateFromStart(
	startDateStr: string | undefined,
	numPayments: number
): Date {
	return addMonthsClamped(parseStartDate(startDateStr), numPayments);
}
