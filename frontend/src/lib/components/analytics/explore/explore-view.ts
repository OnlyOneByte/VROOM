import type { AnalyticsQueryInterval, AnalyticsQueryResponse } from '#lib/types/index.ts';
import { isInProgressPeriod, soFar } from '#lib/utils/chart-formatters.ts';
import {
	bucketDate,
	emptyBuckets,
	isAdditive,
	numbersTable,
	plainDay,
	type ExploreSeries,
	type valueFormatter
} from './explore-data';
import { metricLabel, type ChartForm, type ExploreQuery } from './query-state';

export type ExploreFormat = ReturnType<typeof valueFormatter>;
export type BarChartModule = typeof import('./explore-bar-chart.ts');
export type LineChart = (typeof import('./explore-line-chart.ts'))['AppLineChart'];
export type RankingChart = (typeof import('./explore-ranking-chart.ts'))['AppBarChart'];
export type DrillPanelComponent = (typeof import('./DrillPanel.svelte'))['default'];

export function dateBucketKey(date: Date, per: AnalyticsQueryInterval): string {
	const y = date.getFullYear();
	const m = date.getMonth();
	if (per === 'year') return String(y);
	if (per === 'quarter') return `${y}-Q${Math.floor(m / 3) + 1}`;
	const pad = (n: number) => String(n).padStart(2, '0');
	if (per === 'week') return `${y}-${pad(m + 1)}-${pad(date.getDate())}`;
	return `${y}-${pad(m + 1)}`;
}

export function barRowsFor(
	labels: string[],
	allSeries: ExploreSeries[],
	empty: boolean[]
): Array<Record<string, string | number | null>> {
	return labels.map((label, i) => {
		const row: Record<string, string | number | null> = { label };
		for (const s of allSeries) row[s.key] = empty[i] ? null : (s.values[i] ?? 0);
		return row;
	});
}

export function lineRowsFor(
	buckets: string[],
	allSeries: ExploreSeries[],
	empty: boolean[]
): Array<Record<string, Date | number | null>> {
	return buckets.map((bucket, i) => {
		const row: Record<string, Date | number | null> = { date: bucketDate(bucket) };
		for (const s of allSeries) row[s.key] = empty[i] ? null : (s.values[i] ?? null);
		return row;
	});
}

export function partialIndexFor(
	response: AnalyticsQueryResponse | null,
	per: AnalyticsQueryInterval
): number {
	if (!response || per === 'none') return -1;
	return response.buckets.findIndex(key => isInProgressPeriod(bucketDate(key), per));
}

export function exploreNumbers(
	response: AnalyticsQueryResponse | null,
	form: ChartForm,
	shown: ExploreQuery,
	visibleSeries: ExploreSeries[],
	labels: string[],
	partialIndex: number
) {
	if (!response || !['bars', 'stacked', 'grouped', 'line', 'panels'].includes(form)) return null;
	const gaps = emptyBuckets(visibleSeries, labels.length, isAdditive(shown));
	return numbersTable(
		response.buckets.map((key, i) => ({
			key,
			label: soFar(labels[i] ?? key, i === partialIndex)
		})),
		visibleSeries.map(s => ({
			label: s.label,
			values: s.values.map((v, i) => (gaps[i] ? null : v))
		})),
		isAdditive(shown) && shown.split !== 'tag'
	);
}

export function numbersFileName(
	shown: ExploreQuery,
	distanceWord: string,
	response: AnalyticsQueryResponse | null,
	endDate: number
): string {
	const metric = metricLabel(shown.metric, distanceWord, shown.inc)
		.toLowerCase()
		.replaceAll(' ', '-');
	const range = response
		? `${response.buckets[0] ?? ''}-to-${response.buckets.at(-1) ?? ''}`
		: `to-${plainDay(endDate - 1)}`;
	return `vroom-${metric}-by-${shown.per}-${range}.csv`;
}

export function heroFigure(
	total: number | null | undefined,
	metric: ExploreQuery['metric'],
	format: ExploreFormat
): string {
	return total == null ? 'N/A' : metric === 'cost' ? format.axis(total) : format.full(total);
}
