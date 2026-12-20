import type { ExploreSeries } from './explore-data';
import type { ExploreQuery } from './query-state';

type Row = Record<string, unknown>;

export interface ExploreView {
	query(): ExploreQuery;
	shown(): ExploreQuery;
	allSeries(): ExploreSeries[];
	buckets(): string[] | undefined;
	labels(): string[];
	hidden(): Set<string>;
	keyFor(_date: Date): string;
	onQueryChange(_query: ExploreQuery): void;
}

export function exploreActions(view: ExploreView) {
	function bucketOf(row: Row): string | undefined {
		return view.buckets()?.[view.labels().indexOf(String(row['label']))];
	}

	function select(bucket: string | undefined, seriesKey: string | null) {
		if (!bucket) return;
		const seg =
			seriesKey && view.shown().split !== 'none'
				? view.allSeries().find(s => s.key === seriesKey)?.sourceKey
				: undefined;
		view.onQueryChange({ ...view.query(), sel: bucket, seg });
	}

	return {
		selectBar(row: Row, seriesKey: string | null) {
			select(bucketOf(row), seriesKey);
		},
		selectLine(row: Row, seriesKey: string | null) {
			const date = row['date'];
			if (date instanceof Date) select(view.keyFor(date), seriesKey);
		},
		selectPanel(row: Row, car: string) {
			const date = row['date'];
			if (date instanceof Date)
				view.onQueryChange({ ...view.query(), sel: view.keyFor(date), seg: car });
		},
		selectBarPanel(row: Row, car: string) {
			const bucket = bucketOf(row);
			if (bucket) view.onQueryChange({ ...view.query(), sel: bucket, seg: car });
		},
		selectRanking(row: Row) {
			const series = view.allSeries().find(s => s.sourceKey === row['sourceKey']);
			if (series) view.onQueryChange({ ...view.query(), sel: 'total', seg: series.sourceKey });
		},
		closeSelection() {
			view.onQueryChange({ ...view.query(), sel: undefined, seg: undefined });
		},
		toggleSeries(seriesKey: string) {
			const key = view.allSeries().find(s => s.key === seriesKey)?.sourceKey;
			if (key === undefined) return;
			const hidden = view.hidden();
			const current = [...hidden];
			const next = hidden.has(key) ? current.filter(k => k !== key) : [...current, key];
			view.onQueryChange({ ...view.query(), hide: next, sel: undefined, seg: undefined });
		}
	};
}
