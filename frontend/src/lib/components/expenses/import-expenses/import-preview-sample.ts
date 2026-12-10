import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';

type ImportRow = ExpenseImportResult['rows'][number];

export interface PreviewSample {
	rows: Array<{ row: number; date: string; category: string; amount: string }>;
	range: { from: string; to: string } | null;
}

const SAMPLE_SIZE = 3;

function showDate(raw: string): string {
	return Number.isFinite(Date.parse(raw)) ? formatDate(raw) : raw;
}

function showAmount(raw: string): string {
	const amount = Number(raw.replace(/^(\d+),(\d+)$/, '$1.$2'));
	return raw && Number.isFinite(amount) ? formatCurrency(amount) : raw;
}

export function previewSample(rows: ImportRow[]): PreviewSample {
	const ready = rows.filter(
		(row): row is ImportRow & { raw: NonNullable<ImportRow['raw']> } =>
			row.status === 'ready' && !!row.raw
	);
	let first: { time: number; date: string } | null = null;
	let last: { time: number; date: string } | null = null;
	for (const { raw } of ready) {
		const time = Date.parse(raw.date);
		if (!Number.isFinite(time)) continue;
		if (!first || time < first.time) first = { time, date: raw.date };
		if (!last || time > last.time) last = { time, date: raw.date };
	}
	return {
		rows: ready.slice(0, SAMPLE_SIZE).map(({ row, raw }) => ({
			row,
			date: showDate(raw.date),
			category: raw.category.toLowerCase(),
			amount: showAmount(raw.amount)
		})),
		range: first && last ? { from: showDate(first.date), to: showDate(last.date) } : null
	};
}
