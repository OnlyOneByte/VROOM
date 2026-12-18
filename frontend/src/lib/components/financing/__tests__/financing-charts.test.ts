import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { VehicleFinancing } from '#lib/types/index.ts';
import type { LoanTimelineRow } from '#lib/utils/financing-calculations.ts';
import { makeLease, makeLoan } from './financing-fixtures';

interface ChartRow {
	key: string;
	label: string;
	principal: number;
	interest: number;
}

interface CapturedChartProps {
	data: ChartRow[];
	x: string;
	y?: string[];
	seriesLayout?: string;
	series: Array<{ key: string }>;
	props: { xAxis: { ticks: string[]; format: (v: string) => string } };
}

const gate = vi.hoisted(() => ({ visible: true }));
const captured = vi.hoisted(() => ({ props: null as CapturedChartProps | null }));

vi.mock('#lib/utils/visibility-watch.svelte.ts', () => ({
	createVisibilityWatch: () => ({
		el: undefined,
		get visible() {
			return gate.visible;
		}
	})
}));

vi.mock('layerchart', () => ({
	BarChart: (_anchor: unknown, props: CapturedChartProps) => {
		captured.props = props;
	},
	getChartContext: () => ({}),
	Tooltip: {}
}));

import FinancingCharts from '../FinancingCharts.svelte';

function row(
	month: number,
	day: number,
	projected: boolean,
	extra = false,
	principal = 400,
	interest = 100
): LoanTimelineRow {
	return {
		date: new Date(2026, month, day, 12),
		principal,
		interest,
		payment: principal + interest,
		balance: 10_000,
		projected,
		extra
	};
}

const TIMELINE = [
	row(0, 1, false),
	row(0, 20, false, true, 1_000, 30),
	row(1, 3, false),
	row(2, 1, true),
	row(3, 1, true)
];

function mount(financing: VehicleFinancing, timeline?: LoanTimelineRow[]) {
	return render(FinancingCharts, { props: { financing, timeline } });
}

beforeEach(() => {
	gate.visible = true;
	captured.props = null;
});

afterEach(() => {
	cleanup();
});

describe('FinancingCharts', () => {
	test('charts each logged payment on its own date, then the projected payments', () => {
		mount(makeLoan(), TIMELINE);
		expect(screen.getByText('Payment schedule')).toBeTruthy();
		expect(screen.getByText(/of 3 logged payments on their real dates/)).toBeTruthy();
		expect(captured.props?.seriesLayout).toBe('stack');
		expect(captured.props?.series.map(s => s.key)).toEqual(['principal', 'interest']);
		const rows = captured.props!.data;
		expect(rows.map(r => r.label)).toEqual([
			'Jan 1, 2026 (paid)',
			'Jan 20, 2026 (paid, extra payment)',
			'Feb 3, 2026 (paid)',
			'Mar 1, 2026 (projected)',
			'Apr 1, 2026 (projected)'
		]);
		expect(rows[1]).toMatchObject({ principal: 1_000, interest: 30 });
		expect(captured.props!.props.xAxis.format('2')).toBe('Feb 2026');
	});

	test('marks where the projection starts with a label and a note, not colour alone', () => {
		mount(makeLoan(), TIMELINE);
		expect(
			screen.getByText('Bars after the dashed line are projected, so they are lighter.')
		).toBeTruthy();
	});

	test('a loan with no payments logged yet is all projection, with no paid divider', () => {
		mount(makeLoan(), [row(2, 1, true), row(3, 1, true)]);
		expect(captured.props!.data.map(r => r.label)).toEqual([
			'Mar 1, 2026 (projected)',
			'Apr 1, 2026 (projected)'
		]);
		expect(screen.queryByText(/after the dashed line/)).toBeNull();
	});

	test('samples a long projection to about 100 bars, keeping every logged payment and the last one', () => {
		const projected = Array.from({ length: 250 }, (_, i) => row(3 + i, 1, true));
		mount(makeLoan(), [row(0, 1, false), row(1, 1, false), ...projected]);
		const rows = captured.props!.data;
		expect(rows).toHaveLength(2 + 84);
		expect(rows[0]?.label).toMatch(/\(paid\)$/);
		expect(rows[1]?.label).toMatch(/\(paid\)$/);
		expect(rows.at(-1)?.label).toBe(
			`${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(projected.at(-1)!.date)} (projected)`
		);
	});

	test('keeps the card but defers the chart until it scrolls into view', () => {
		gate.visible = false;
		mount(makeLoan(), TIMELINE);
		expect(screen.getByText('Payment schedule')).toBeTruthy();
		expect(captured.props).toBeNull();
	});

	test.each<[string, VehicleFinancing, LoanTimelineRow[] | undefined]>([
		['a zero-APR loan', makeLoan({ apr: 0 }), TIMELINE],
		['a lease', makeLease(), TIMELINE],
		['an empty timeline', makeLoan(), []],
		['no timeline', makeLoan(), undefined]
	])('renders nothing for %s', (_label, financing, timeline) => {
		mount(financing, timeline);
		expect(screen.queryByText('Payment schedule')).toBeNull();
		expect(captured.props).toBeNull();
	});
});

describe('FinancingCharts currency', () => {
	test("formats the value axis in the car owner's currency", () => {
		render(FinancingCharts, {
			props: { financing: makeLoan(), timeline: TIMELINE, currency: 'EUR' }
		});
		const props = captured.props as unknown as {
			props: { yAxis: { format: (v: number) => string } };
		};
		expect(props.props.yAxis.format(1500)).toContain('€');
		expect(props.props.yAxis.format(1500)).not.toContain('$');
	});

	test("lists each payment's values in the car owner's currency", async () => {
		render(FinancingCharts, {
			props: { financing: makeLoan(), timeline: TIMELINE, currency: 'EUR' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Table' }));
		const table = screen.getByRole('table');
		expect(table).toHaveTextContent('€1,000.00');
		expect(table).toHaveTextContent('€30.00');
		expect(table.textContent).not.toContain('$');
	});
});
