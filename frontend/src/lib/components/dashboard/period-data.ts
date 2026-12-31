import { m } from '#lib/paraglide/messages.js';
import { EXPENSE_CATEGORIES, type ExpenseCategory } from '#lib/constants/expense-categories.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import type { ExpenseSummary } from '#lib/types/index.ts';
import type { AnalyticsQueryResponse } from '#lib/types/analytics.ts';
import {
	bucketAmounts,
	costBucket,
	type BucketAmounts,
	type CostBucket
} from '#lib/utils/cost-bucket.ts';

export const DAY_MS = 24 * 60 * 60 * 1000;

export const RUNNING_CATEGORIES: ExpenseCategory[] = EXPENSE_CATEGORIES.filter(
	category => costBucket(category) !== 'ownership'
);

export const PERIOD_DAYS: Record<Exclude<TimePeriod, 'all'>, number> = {
	'7d': 7,
	'30d': 30,
	'90d': 90,
	'1y': 365
};

interface PeriodPhrase {
	label: string;
	chip: string;
	previous: string;
}

const phrase = (
	label: () => string,
	chip: () => string,
	previous: () => string = () => ''
): PeriodPhrase => ({
	get label() {
		return label();
	},
	get chip() {
		return chip();
	},
	get previous() {
		return previous();
	}
});

export const PERIOD_PHRASES: Record<TimePeriod, PeriodPhrase> = {
	'7d': phrase(m.dash_period_7d_label, m.dash_period_7d_chip, m.dash_period_7d_previous),
	'30d': phrase(m.dash_period_30d_label, m.dash_period_30d_chip, m.dash_period_30d_previous),
	'90d': phrase(m.dash_period_90d_label, m.dash_period_90d_chip, m.dash_period_90d_previous),
	'1y': phrase(m.dash_period_1y_label, m.dash_period_1y_chip, m.dash_period_1y_previous),
	all: phrase(m.dash_period_all_label, m.dash_period_all_chip)
};

export function noPerDistanceReason(periodChip: string): string {
	return periodChip === PERIOD_PHRASES.all.chip
		? m.dash_no_distance_all()
		: m.dash_no_distance_within({ period: periodChip });
}

export interface PeriodSpend {
	total: number;
	previousTotal: number | null;
	buckets: BucketAmounts;
	byVehicle: Map<string, number>;
}

export function periodStartSeconds(period: TimePeriod, now: number): number {
	if (period === 'all') return 1;
	return Math.floor((now - PERIOD_DAYS[period] * DAY_MS) / 1000);
}

export interface SharedSummary {
	vehicleId: string;
	currency: string | undefined;
	summary: ExpenseSummary;
}

export interface PeriodData {
	summaries: ExpenseSummary[];
	shared: SharedSummary[];
	perDistance: AnalyticsQueryResponse | null;
}

export function combinePeriodSpend(
	summaries: ExpenseSummary[],
	vehicleOnly: ExpenseSummary[] = []
): PeriodSpend {
	const buckets: BucketAmounts = { ownership: 0, energy: 0, upkeep: 0 };
	const byVehicle = new Map<string, number>();
	let total = 0;
	let previousTotal: number | null = null;
	for (const summary of summaries) {
		total += summary.totalAmount;
		const amounts = bucketAmounts(summary.categoryBreakdown);
		for (const bucket of Object.keys(buckets) as CostBucket[]) buckets[bucket] += amounts[bucket];
		const previous = summary.costBuckets?.previous;
		if (previous) {
			previousTotal = (previousTotal ?? 0) + previous.ownershipTotal + previous.runningTotal;
		}
	}
	for (const summary of [...summaries, ...vehicleOnly]) {
		for (const row of summary.costBuckets?.byVehicle ?? []) {
			byVehicle.set(
				row.vehicleId,
				(byVehicle.get(row.vehicleId) ?? 0) + row.ownershipTotal + row.runningTotal
			);
		}
	}
	return { total, previousTotal, buckets, byVehicle };
}

export interface KeptApartSpend {
	currency: string;
	amount: number;
}

function keptApartByCurrency(rows: SharedSummary[]): KeptApartSpend[] {
	const amounts = new Map<string, number>();
	for (const { currency, summary } of rows) {
		if (!currency) continue;
		amounts.set(currency, (amounts.get(currency) ?? 0) + summary.totalAmount);
	}
	return [...amounts]
		.filter(([, amount]) => amount > 0)
		.map(([currency, amount]) => ({ currency, amount }));
}

export interface PeriodSpendInCurrency extends PeriodSpend {
	currency: string;
	keptApart: KeptApartSpend[];
	currencyByVehicle: Map<string, string>;
}

function currencyByVehicle(owned: ExpenseSummary[], shared: SharedSummary[]): Map<string, string> {
	const tags = new Map<string, string>();
	for (const { currency, costBuckets } of owned) {
		if (!currency) continue;
		for (const row of costBuckets?.byVehicle ?? []) tags.set(row.vehicleId, currency);
	}
	for (const { vehicleId, currency } of shared) if (currency) tags.set(vehicleId, currency);
	return tags;
}

export function periodSpendIn(
	data: Pick<PeriodData, 'summaries' | 'shared'>,
	viewerCurrency: string
): PeriodSpendInCurrency {
	const currency = data.summaries.find(summary => summary.currency)?.currency ?? viewerCurrency;
	const inCurrency = (row: SharedSummary) => (row.currency ?? currency) === currency;
	const apart = data.shared.filter(row => !inCurrency(row));
	return {
		...combinePeriodSpend(
			[...data.summaries, ...data.shared.filter(inCurrency).map(row => row.summary)],
			apart.map(row => row.summary)
		),
		currency,
		keptApart: keptApartByCurrency(apart),
		currencyByVehicle: currencyByVehicle(data.summaries, data.shared)
	};
}
