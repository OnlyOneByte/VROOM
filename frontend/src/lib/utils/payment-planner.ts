import type { VehicleFinancing } from '#lib/types/index.ts';
import {
	calculateExtraPaymentImpact,
	type ExtraPaymentImpact,
	type NextPaymentBasis,
	paymentPlanningAvailable
} from '#lib/utils/financing-calculations.ts';
import { formatCurrency, minorUnitScale } from '#lib/utils/formatters.ts';

const TWO_DECIMAL_SCALE = 100;

export const PLANNER_UNAVAILABLE_MESSAGE =
	'The payment planner works for monthly, bi-weekly and weekly loans.';

const MONTHLY_SUMMARY_SUFFIX = '/mo';

const PERIOD_SUFFIX: Partial<Record<VehicleFinancing['paymentFrequency'], string>> = {
	'bi-weekly': ' / 2 weeks',
	weekly: ' / week'
};

export function paymentPeriodSuffix(frequency: VehicleFinancing['paymentFrequency']): string {
	return PERIOD_SUFFIX[frequency] ?? '';
}

function tolerance(currency: string | undefined): number {
	return 1 / Math.max(TWO_DECIMAL_SCALE, minorUnitScale(currency));
}

interface SecondaryDelta {
	monthsDelta: number;
	interestDelta: number;
	direction: 'better' | 'worse';
}

export type PlannerState =
	| { state: 'unavailable'; message: string }
	| { state: 'below-minimum'; error: string }
	| { state: 'at-minimum'; message: string }
	| { state: 'normal'; primaryImpact: ExtraPaymentImpact }
	| {
			state: 'with-delta';
			primaryImpact: ExtraPaymentImpact;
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
	if (!paymentPlanningAvailable(financing)) {
		return { state: 'unavailable', message: PLANNER_UNAVAILABLE_MESSAGE };
	}

	const tol = tolerance(currency);
	if (inputAmount < minimumPayment - tol) {
		return {
			state: 'below-minimum',
			error: `Minimum payment is ${formatCurrency(minimumPayment, currency)}`
		};
	}

	if (Math.abs(inputAmount - minimumPayment) <= tol) {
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

	if (Math.abs(inputAmount - savedAmount) > tol) {
		const extraSavedVsMinimum = savedAmount - baselinePayment;
		const savedImpact = calculateExtraPaymentImpact(
			financingAtMinimum,
			extraSavedVsMinimum,
			nextPayment,
			currency
		);

		const secondaryDelta: SecondaryDelta = {
			monthsDelta: primaryImpact.monthsSaved - savedImpact.monthsSaved,
			interestDelta: primaryImpact.interestSaved - savedImpact.interestSaved,
			direction: inputAmount > savedAmount ? 'better' : 'worse'
		};

		return { state: 'with-delta', primaryImpact, secondaryDelta };
	}

	return { state: 'normal', primaryImpact };
}

function formatMonths(months: number): string {
	if (months === 1) return '1 month';
	return `${months} months`;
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
	if (inputAmount <= minimumPayment + tolerance(currency)) {
		return 'This is the minimum payment. No extra savings.';
	}

	if (!secondaryDelta) {
		return `Your current payment of ${money(inputAmount)}${perPeriod} saves ${formatMonths(primaryImpact.monthsSaved)} and ${money(primaryImpact.interestSaved)} vs the minimum.`;
	}

	const base = `Paying ${money(inputAmount)}${perPeriod} saves ${formatMonths(primaryImpact.monthsSaved)} and ${money(primaryImpact.interestSaved)} vs minimum.`;
	const moreOrLess = secondaryDelta.direction === 'better' ? 'more' : 'less';
	const deltaMonths = Math.abs(secondaryDelta.monthsDelta);
	const deltaInterest = Math.abs(secondaryDelta.interestDelta);

	return `${base} That's ${formatMonths(deltaMonths)} and ${money(deltaInterest)} ${moreOrLess} than your current ${money(savedAmount)}${perPeriod}.`;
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
		inputAmount >= minimumPayment - tol &&
		Math.abs(inputAmount - savedAmount) > tol &&
		!isSaving
	);
}
