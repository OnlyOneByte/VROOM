import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { ExpenseSummary } from '#lib/types/index.ts';

const drawn = vi.hoisted(() => ({
	bar: [] as Record<string, unknown>[],
	line: [] as Record<string, unknown>[]
}));

vi.mock('#lib/components/charts/index.ts', () => ({
	AppBarChart: (_anchor: unknown, props: Record<string, unknown>) => {
		drawn.bar.push(props);
	}
}));
vi.mock('#lib/components/charts/AppLineChart.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		drawn.line.push(props);
	}
}));

const VehicleSpendCharts = (await import('../VehicleSpendCharts.svelte')).default;

const SUMMARY: ExpenseSummary = {
	totalAmount: 1200,
	expenseCount: 3,
	recentAmount: 100,
	monthlyAverage: 400,
	categoryBreakdown: [{ category: 'fuel', amount: 1200, count: 3 }],
	monthlyTrend: [{ period: '2026-01', amount: 1200, count: 3 }],
	costBuckets: { ownershipTotal: 0, runningTotal: 1200, previous: null, byVehicle: [] }
};

afterEach(() => {
	cleanup();
	drawn.bar.length = 0;
	drawn.line.length = 0;
});

describe('VehicleSpendCharts', () => {
	test('a car kept in another currency labels both charts in that currency', () => {
		render(VehicleSpendCharts, {
			summary: SUMMARY,
			loaded: true,
			isLoading: false,
			currency: 'EUR'
		});

		const bar = drawn.bar.at(-1)!;
		const barAxis = (bar['xAxisProps'] as { format: (_v: number) => string }).format;
		const barTip = bar['tooltipFormat'] as (_v: number) => string;
		expect(barAxis(1200)).toContain('€');
		expect(barTip(1200)).toContain('€');

		const line = drawn.line.at(-1)!;
		expect((line['yAxisFormat'] as (_v: number) => string)(1200)).toContain('€');
		expect((line['tooltipFormat'] as (_v: number) => string)(1200)).toContain('€');
	});
});
