export type ChartProps = Record<string, unknown> & {
	title?: string;
	series?: Array<{ key: string; sourceKey: string; label: string }>;
	onSelect?: (row: Record<string, unknown>, seriesKey: string | null) => void;
};

export const mounted: Array<{ kind: 'bar' | 'line'; props: ChartProps }> = [];

export const live = (kind: 'bar' | 'line'): ChartProps[] =>
	mounted.filter(chart => chart.kind === kind).map(chart => chart.props);
