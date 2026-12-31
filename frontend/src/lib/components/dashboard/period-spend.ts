import { expenseApi } from '#lib/services/expense-api.ts';
import { analyticsApi } from '#lib/services/analytics-api.ts';
import type { Vehicle } from '#lib/types/index.ts';
import type { TimePeriod } from '#lib/constants/time-periods.ts';
import {
	RUNNING_CATEGORIES,
	periodStartSeconds,
	type PeriodData,
	type SharedSummary
} from './period-data';

export type { PeriodData, SharedSummary } from './period-data';

export type SharedCarSummary = SharedSummary & { vehicleId: string };

export type LoadedPeriodData = PeriodData & { shared: SharedCarSummary[] };

export function sharedSummaries(
	selected: TimePeriod,
	shared: Vehicle[]
): Promise<SharedCarSummary[]> {
	return Promise.all(
		shared.map(v =>
			expenseApi
				.getExpenseSummary({ vehicleId: v.id, period: selected })
				.then(summary => ({
					vehicleId: v.id,
					currency: summary.currency ?? v.ownerCurrency,
					summary
				}))
				.catch(() => null)
		)
	).then(rows => rows.filter((row): row is SharedCarSummary => row !== null));
}

export function ownerCurrencyMoved(rows: SharedCarSummary[], listed: Vehicle[]): boolean {
	const listedCurrency = new Map(listed.map(v => [v.id, v.ownerCurrency]));
	return rows.some(row => row.currency !== listedCurrency.get(row.vehicleId));
}

export async function loadPeriodSpend(
	selected: TimePeriod,
	shared: Vehicle[]
): Promise<LoadedPeriodData> {
	const nowSec = Math.floor(Date.now() / 1000);
	const [owned, perDistance, sharedRows] = await Promise.all([
		expenseApi.getExpenseSummary({ period: selected }),
		analyticsApi
			.query({
				metric: 'costPerDistance',
				interval: 'none',
				groupBy: 'vehicle',
				include: 'all',
				categories: RUNNING_CATEGORIES,
				start: periodStartSeconds(selected, Date.now()),
				end: nowSec
			})
			.catch(() => null),
		sharedSummaries(selected, shared)
	]);
	return { summaries: [owned], shared: sharedRows, perDistance };
}
