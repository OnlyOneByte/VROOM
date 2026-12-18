import { formatMonthLabel, type TooltipValueFormat } from '#lib/utils/chart-formatters.ts';
import type { ChartAnnotations } from './types.ts';

export type ChartSelectHandler = (_row: Record<string, unknown>, _seriesKey: string | null) => void;

export interface ChartA11yColumn {
	key: string;
	label: string;
}

export interface ChartA11yRow {
	label: string;
	values: (number | null)[];
	cells: string[];
	datum: unknown;
}

export interface ChartA11y {
	caption: string;
	categoryLabel: string;
	columns: ChartA11yColumn[];
	rows: ChartA11yRow[];
	summary: string;
}

interface BuildOptions {
	title: string;
	description?: string | undefined;
	data: Record<string, unknown>[];
	categoryKey: string;
	categoryLabel?: string | undefined;
	series: ChartA11yColumn[];
	labelFormat: (_v: unknown) => string;
	valueFormat: TooltipValueFormat;
	notes?: string[] | undefined;
}

const MISSING = 'No data';

function numeric(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function plural(noun: string): string {
	return noun.endsWith('y') && !/[aeiou]y$/.test(noun) ? `${noun.slice(0, -1)}ies` : `${noun}s`;
}

export function chartSummary(
	title: string,
	columns: ChartA11yColumn[],
	rows: ChartA11yRow[],
	overTime = true,
	noun = 'category'
): string {
	if (rows.length === 0) return `${title}: no data.`;
	type Pick = { row: ChartA11yRow; col: number; value: number };
	let high: Pick | null = null;
	let low: Pick | null = null;
	let count = 0;
	for (const row of rows) {
		for (let col = 0; col < row.values.length; col++) {
			const value = row.values[col];
			if (value == null) continue;
			count++;
			if (!high || value > high.value) high = { row, col, value };
			if (!low || value < low.value) low = { row, col, value };
		}
	}
	const first = rows[0]!.label;
	const last = rows[rows.length - 1]!.label;
	const parts = overTime
		? [`${title}: ${rows.length === 1 ? first : `${rows.length} points, ${first} to ${last}`}.`]
		: [`${title}: ${rows.length} ${rows.length === 1 ? noun : plural(noun)}.`];
	const describe = (pick: Pick) => {
		const column = columns[pick.col]!;
		const who = columns.length > 1 ? `${column.label}, ` : '';
		return `${who}${pick.row.label}, ${pick.row.cells[pick.col]}`;
	};
	if (high && low && high.value === low.value && count > 1) {
		parts.push(`Every value: ${high.row.cells[high.col]}.`);
	} else {
		if (high) parts.push(`Highest: ${describe(high)}.`);
		if (low && count > 1) parts.push(`Lowest: ${describe(low)}.`);
	}
	return parts.join(' ');
}

export function buildChartA11y(options: BuildOptions): ChartA11y {
	const { title, description, data, categoryKey, series, labelFormat, valueFormat } = options;
	const format = (datum: Record<string, unknown>, row?: Record<string, unknown>) =>
		series.map(s => {
			const value = numeric(datum[s.key]);
			return value === null ? MISSING : valueFormat(value, s.key, row);
		});
	const rows = data.map(datum => ({
		label: labelFormat(datum[categoryKey]),
		values: series.map(s => numeric(datum[s.key])),
		cells: format(datum, datum),
		datum
	}));
	const plainRows = rows.map((row, i) => ({ ...row, cells: format(data[i]!) }));
	const isDate = data[0]?.[categoryKey] instanceof Date;
	const fallbackLabel = isDate ? (labelFormat === formatMonthLabel ? 'Month' : 'Date') : 'Category';
	return {
		caption: description ? `${title}. ${description}` : title,
		categoryLabel: options.categoryLabel ?? fallbackLabel,
		columns: series,
		rows,
		summary: [
			chartSummary(title, series, plainRows, isDate, options.categoryLabel?.toLowerCase()),
			...(options.notes ?? [])
		].join(' ')
	};
}

export function rowAnnouncement(a11y: ChartA11y, index: number): string {
	const row = a11y.rows[index];
	if (!row) return '';
	const position = `${index + 1} of ${a11y.rows.length}.`;
	if (a11y.columns.length === 1) return `${row.label}: ${row.cells[0]}. ${position}`;
	const parts = a11y.columns.map((column, i) => `${column.label}: ${row.cells[i]}`);
	return `${row.label}. ${parts.join('. ')}. ${position}`;
}

export function nextIndex(
	key: string,
	current: number | null,
	count: number
): number | null | undefined {
	if (key === 'ArrowRight') {
		return current === null ? 0 : Math.min(current + 1, count - 1);
	}
	if (key === 'ArrowLeft') {
		return current === null ? count - 1 : Math.max(current - 1, 0);
	}
	if (key === 'Home') return 0;
	if (key === 'End') return count - 1;
	if (key === 'Escape' && current !== null) return null;
	return undefined;
}

export function annotationKey(annotations: ChartAnnotations | undefined): string {
	if (!annotations) return '';
	return [
		(annotations.markers?.length ?? 0) > 0 &&
			'Rings above the chart mark services. Where rings would overlap, they merge into one showing the number of services.',
		annotations.density?.some(d => d.value > 0) && 'Grey ticks show trips.'
	]
		.filter(Boolean)
		.join(' ');
}
