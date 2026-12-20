<script lang="ts">
	import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
	import {
		bucketBounds,
		bucketTotals,
		expensesNote,
		percentChange,
		type ExploreKpis,
		type ExploreSeries
	} from './explore-data';
	import type { DrillPanelComponent, ExploreFormat } from './explore-view';
	import { isAdditive, metricInfo, type ChartForm, type ExploreQuery } from './query-state';

	interface Props {
		panel: DrillPanelComponent;
		open: boolean;
		query: ExploreQuery;
		shown: ExploreQuery;
		response: AnalyticsQueryResponse | null;
		allSeries: ExploreSeries[];
		visibleSeries: ExploreSeries[];
		selectedSeries: ExploreSeries | undefined;
		selectedIndex: number;
		title: string;
		summary: ExploreKpis | null;
		intervalLabel: string;
		vehicleIds: string[] | undefined;
		format: ExploreFormat;
		form: ChartForm;
		labelOf: (_key: string) => string;
		onOnlyCar: ((_id: string) => void) | undefined;
		onQueryChange: (_query: ExploreQuery) => void;
		onClose: () => void;
	}

	let {
		panel: DrillPanel,
		open,
		query,
		shown,
		response,
		allSeries,
		visibleSeries,
		selectedSeries,
		selectedIndex,
		title,
		summary,
		intervalLabel,
		vehicleIds,
		format,
		form,
		labelOf,
		onOnlyCar,
		onQueryChange,
		onClose
	}: Props = $props();

	let selectionValue = $derived.by(() => {
		if (!response || selectedIndex < 0) return null;
		if (selectedSeries) return selectedSeries.values[selectedIndex] ?? null;
		return isAdditive(shown) && shown.split !== 'tag'
			? (bucketTotals(visibleSeries, response.buckets.length)[selectedIndex] ?? null)
			: null;
	});
	let selectionComparison = $derived.by(() => {
		const average = summary?.perBucket;
		if (selectionValue == null || average == null || average === 0 || shown.per === 'none') {
			return undefined;
		}
		const change = percentChange(selectionValue, average);
		if (change == null || selectedSeries) return undefined;
		if (change === 0) return `Same as your average per ${intervalLabel}`;
		return `${Math.abs(change)}% ${change > 0 ? 'above' : 'below'} your average per ${intervalLabel}`;
	});
	let selectionBounds = $derived(
		response && selectedIndex >= 0 && query.sel
			? bucketBounds(query.sel, shown.per, response.range)
			: null
	);
	let shownEnergy = $derived.by(() => {
		const info = metricInfo(shown.metric);
		return 'energy' in info ? info.energy : undefined;
	});
	let measuresEnergy = $derived(['volume', 'efficiency'].includes(metricInfo(shown.metric).metric));
	let selectionKeys = $derived.by(() => {
		if (selectedSeries) return [selectedSeries.sourceKey];
		if (shown.split === 'none' || visibleSeries.length === allSeries.length) return undefined;
		return visibleSeries.map(s => s.sourceKey);
	});
	let segVehicle = $derived(
		shown.split === 'vehicle' && selectionKeys?.length === 1 ? selectionKeys[0] : undefined
	);
	let selectionParams = $derived.by(() => {
		if (!selectionBounds) return null;
		return {
			...selectionBounds,
			vehicleIds,
			include: shown.inc,
			metric: metricInfo(shown.metric).metric,
			energy: shownEnergy,
			groupBy: shown.split,
			keys: selectionKeys
		};
	});
	let selectionExpenses = $derived(
		selectionBounds
			? {
					...selectionBounds,
					vehicleId: segVehicle ?? (vehicleIds?.length === 1 ? vehicleIds[0] : undefined),
					tag:
						shown.split === 'tag' && selectionKeys?.length === 1 && selectionKeys[0]
							? selectionKeys[0]
							: undefined
				}
			: null
	);
	let selectionExpensesNote = $derived(
		expensesNote({
			split: shown.split,
			keys: selectionKeys,
			cars: segVehicle
				? 1
				: shown.split === 'vehicle' && selectionKeys
					? selectionKeys.length
					: (vehicleIds?.length ?? 0),
			energy: measuresEnergy
		})
	);
	let selectionCostLabel = $derived.by(() => {
		if (measuresEnergy) {
			return shownEnergy === 'electric' ? 'What these charges cost' : 'What these fill-ups cost';
		}
		const metric = metricInfo(shown.metric).metric;
		return metric === 'distance' || metric === 'costPerDistance'
			? 'Expenses in this period'
			: undefined;
	});
	let selectionValueFromItems = $derived(
		shown.split === 'tag' && !selectedSeries
			? metricInfo(shown.metric).metric === 'count'
				? ('count' as const)
				: ('total' as const)
			: undefined
	);
	let selectionCar = $derived(
		segVehicle && selectedSeries && !(vehicleIds?.length === 1 && vehicleIds[0] === segVehicle)
			? { id: segVehicle, name: selectedSeries.label }
			: null
	);

	let selectionParts = $derived.by(() => {
		if (selectedIndex < 0 || selectedSeries || shown.split === 'none') return [];
		return visibleSeries
			.map(series => ({ series, raw: series.values[selectedIndex] ?? 0 }))
			.filter(p => p.raw !== 0)
			.sort((a, b) => b.raw - a.raw)
			.map(({ series, raw }) => ({
				key: series.key,
				label: series.label,
				value: format.full(raw),
				color: series.color,
				action: shown.split === 'vehicle' && onOnlyCar ? 'Show only' : 'Details',
				run: () =>
					shown.split === 'vehicle' && onOnlyCar
						? onOnlyCar(series.sourceKey)
						: onQueryChange({ ...query, seg: series.sourceKey })
			}));
	});
</script>

<DrillPanel
	{open}
	{title}
	value={selectionValue != null ? format.full(selectionValue) : undefined}
	comparison={selectionComparison}
	params={selectionParams}
	expenses={selectionExpenses}
	costLabel={selectionCostLabel}
	valueFromItems={selectionValueFromItems}
	expensesNote={selectionExpensesNote}
	car={selectionCar}
	parts={selectionParts}
	{onOnlyCar}
	allCars={selectedSeries && form === 'panels' && query.sel && query.sel !== 'total'
		? {
				label: `${vehicleIds?.length ? 'All selected cars' : 'All cars'} in ${labelOf(query.sel)}`,
				run: () => onQueryChange({ ...query, seg: undefined })
			}
		: null}
	{onClose}
/>
