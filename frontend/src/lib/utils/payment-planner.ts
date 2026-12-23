import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateExtraPaymentImpact,
	type ExtraPaymentImpact,
	type NextPaymentBasis,
	modelledMinimumPayment,
	planningAvailability,
	projectedPayoffDate
} from '#lib/utils/financing-calculations.ts';
import { formatCurrency, minorUnitScale, toMinor } from '#lib/utils/formatters.ts';

const TWO_DECIMAL_SCALE = 100;

export const PLANNER_UNAVAILABLE_MESSAGE =
	'The payment planner works for monthly, bi-weekly and weekly loans.';

const MONTHLY_SUMMARY_SUFFIX = '/mo';

const PERIOD_SUFFIX: Partial<Record<VehicleFinancing['paymentFrequency'], string>> = {
	'bi-weekly': ' / 2 weeks',
	weekly: ' / week'
};

const PERIOD_WEEKS: Partial<Record<VehicleFinancing['paymentFrequency'], number>> = {
	'bi-weekly': 2,
	weekly: 1
};

export function plannerUnavailableMessage(financing: VehicleFinancing, currency?: string): string {
	switch (planningAvailability(financing, currency)) {
		case 'daily-interest':
			return 'The payment planner works for weekly and bi-weekly loans that charge interest per payment, not daily.';
		case 'no-rate':
			return 'The payment planner needs the APR, amount and term to plan a weekly or bi-weekly loan.';
		case 'below-minimum': {
			const minimum = modelledMinimumPayment(financing, currency) ?? 0;
			return `The payment planner needs a payment of at least ${formatCurrency(minimum, currency)}${paymentPeriodSuffix(financing.paymentFrequency)} to pay this loan off in its term.`;
		}
		default:
			return PLANNER_UNAVAILABLE_MESSAGE;
	}
}

export function paymentPeriodSuffix(frequency: VehicleFinancing['paymentFrequency']): string {
	return PERIOD_SUFFIX[frequency] ?? '';
}

function tolerance(currency: string | undefined): number {
	return 1 / Math.max(TWO_DECIMAL_SCALE, minorUnitScale(currency));
}

function belowMinimum(amount: number, minimumPayment: number, currency: string | undefined) {
	return toMinor(amount, currency) < toMinor(minimumPayment, currency);
}

function atOrBelowMinimum(amount: number, minimumPayment: number, currency: string | undefined) {
	return toMinor(amount, currency) <= toMinor(minimumPayment, currency);
}

interface SecondaryDelta {
	monthsDelta: number;
	periodsDelta: number;
	interestDelta: number;
	direction: 'better' | 'worse';
}

export type PlannerState =
	| { state: 'unavailable'; message: string }
	| { state: 'below-minimum'; error: string }
	| { state: 'at-minimum'; message: string }
	| { state: 'normal'; primaryImpact: ExtraPaymentImpact; payoffDate: Date | null }
	| {
			state: 'with-delta';
			primaryImpact: ExtraPaymentImpact;
			payoffDate: Date | null;
			secondaryDelta: SecondaryDelta;
	  };

export function computePlannerState(
	financing: VehicleFinancing,
	inputAmount: number,
	minimumPayment: number,
	savedAmount: number,
	nextPayment: NextPaymentBasis = {},
	currency?: string
): PlannerState {
	if (planningAvailability(financing, currency) !== 'available') {
		return { state: 'unavailable', message: plannerUnavailableMessage(financing, currency) };
	}

	if (belowMinimum(inputAmount, minimumPayment, currency)) {
		return {
			state: 'below-minimum',
			error: `Minimum payment is ${formatCurrency(minimumPayment, currency)}`
		};
	}

	if (atOrBelowMinimum(inputAmount, minimumPayment, currency)) {
		return {
			state: 'at-minimum',
			message: 'This is the minimum payment. No extra savings.'
		};
	}

	const baselinePayment = minimumPayment > 0 ? minimumPayment : financing.paymentAmount;

	const extraVsMinimum = inputAmount - baselinePayment;
	const financingAtMinimum = { ...financing, paymentAmount: baselinePayment };
	const primaryImpact = calculateExtraPaymentImpact(
		financingAtMinimum,
		extraVsMinimum,
		nextPayment,
		currency
	);

	const payoffDate =
		financing.paymentFrequency === 'monthly'
			? primaryImpact.newPayoffDate
			: projectedPayoffDate({ ...financing, paymentAmount: inputAmount }, nextPayment, currency);

	if (Math.abs(inputAmount - savedAmount) > tolerance(currency)) {
		const extraSavedVsMinimum = savedAmount - baselinePayment;
		const savedImpact = calculateExtraPaymentImpact(
			financingAtMinimum,
			extraSavedVsMinimum,
			nextPayment,
			currency
		);

		const secondaryDelta: SecondaryDelta = {
			monthsDelta: primaryImpact.monthsSaved - savedImpact.monthsSaved,
			periodsDelta: primaryImpact.periodsSaved - savedImpact.periodsSaved,
			interestDelta: primaryImpact.interestSaved - savedImpact.interestSaved,
			direction: inputAmount > savedAmount ? 'better' : 'worse'
		};

		return { state: 'with-delta', primaryImpact, payoffDate, secondaryDelta };
	}

	return { state: 'normal', primaryImpact, payoffDate };
}

function formatMonths(months: number): string {
	if (months === 1) return '1 month';
	return `${months} months`;
}

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

export function formatTimeSaved(
	months: number,
	periods: number,
	frequency: VehicleFinancing['paymentFrequency'],
	style: 'long' | 'short' | 'delta' = 'long'
): string {
	const weeksPerPeriod = PERIOD_WEEKS[frequency];
	if (weeksPerPeriod === undefined) {
		if (style === 'delta') return `${months} mo`;
		return style === 'long' ? formatMonths(months) : plural(months, 'mo', 'mos');
	}
	const weeks = periods * weeksPerPeriod;
	return style === 'long' ? plural(weeks, 'week', 'weeks') : plural(weeks, 'wk', 'wks');
}

export function buildSummary(
	inputAmount: number,
	savedAmount: number,
	minimumPayment: number,
	primaryImpact: ExtraPaymentImpact,
	secondaryDelta: SecondaryDelta | null,
	currency?: string,
	frequency: VehicleFinancing['paymentFrequency'] = 'monthly'
): string {
	const money = (amount: number) => formatCurrency(amount, currency);
	const perPeriod =
		frequency === 'monthly' ? MONTHLY_SUMMARY_SUFFIX : paymentPeriodSuffix(frequency);
	if (atOrBelowMinimum(inputAmount, minimumPayment, currency)) {
		return 'This is the minimum payment. No extra savings.';
	}

	const saved = formatTimeSaved(primaryImpact.monthsSaved, primaryImpact.periodsSaved, frequency);
	if (!secondaryDelta) {
		return `Your current payment of ${money(inputAmount)}${perPeriod} saves ${saved} and ${money(primaryImpact.interestSaved)} vs the minimum.`;
	}

	const base = `Paying ${money(inputAmount)}${perPeriod} saves ${saved} and ${money(primaryImpact.interestSaved)} vs minimum.`;
	const moreOrLess = secondaryDelta.direction === 'better' ? 'more' : 'less';
	const deltaTime = formatTimeSaved(
		Math.abs(secondaryDelta.monthsDelta),
		Math.abs(secondaryDelta.periodsDelta),
		frequency
	);
	const deltaInterest = Math.abs(secondaryDelta.interestDelta);

	return `${base} That's ${deltaTime} and ${money(deltaInterest)} ${moreOrLess} than your current ${money(savedAmount)}${perPeriod}.`;
}

export function canSave(
	inputAmount: number,
	minimumPayment: number,
	savedAmount: number,
	isSaving: boolean,
	currency?: string
): boolean {
	const tol = tolerance(currency);
	return (
		inputAmount > 0 &&
		!belowMinimum(inputAmount, minimumPayment, currency) &&
		Math.abs(inputAmount - savedAmount) > tol &&
		!isSaving
	);
}
