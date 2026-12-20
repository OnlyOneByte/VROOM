import { tick } from 'svelte';
import { analyticsApi } from '#lib/services/analytics-api.ts';
import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	chartForm,
	exploreRequest,
	isAdditive,
	queryCache,
	type ExploreQuery
} from './query-state';

export interface CarTotals {
	readonly totals: Record<string, number | null> | null;
	readonly error: string | null;
	retry(): Promise<void>;
}

export function trackCarTotals(
	query: () => ExploreQuery,
	request: () => ReturnType<typeof exploreRequest>
): CarTotals {
	let carTotals = $state<Record<string, number | null> | null>(null);
	let carTotalsError = $state<string | null>(null);
	let carTotalsAttempt = $state(0);
	let carTotalsRequest: Promise<unknown> = Promise.resolve();
	let carTotalsKey = '';

	$effect(() => {
		void carTotalsAttempt;
		const asked = query();
		if (chartForm(asked) !== 'panels' || isAdditive(asked)) {
			carTotals = null;
			carTotalsError = null;
			carTotalsKey = '';
			return;
		}
		const params = { ...request(), interval: 'none' as const, compare: 'none' as const };
		const key = JSON.stringify(params);
		if (key !== carTotalsKey) {
			carTotalsKey = key;
			carTotalsError = null;
		}
		const totalsOf = (r: AnalyticsQueryResponse) =>
			Object.fromEntries(r.series.map(s => [s.key, s.values[0] ?? null]));
		const cached = queryCache.get(key);
		if (cached) {
			carTotals = totalsOf(cached);
			carTotalsError = null;
			return;
		}
		const totalsController = new AbortController();
		carTotals = null;
		carTotalsRequest = analyticsApi
			.query(params, { signal: totalsController.signal })
			.then(result => {
				queryCache.set(key, result);
				carTotals = totalsOf(result);
				carTotalsError = null;
			})
			.catch(e => {
				if (!totalsController.signal.aborted) carTotalsError = userFacingErrorMessage(e);
			});
		return () => totalsController.abort();
	});

	return {
		get totals() {
			return carTotals;
		},
		get error() {
			return carTotalsError;
		},
		async retry() {
			carTotalsAttempt += 1;
			await tick();
			await carTotalsRequest;
		}
	};
}
