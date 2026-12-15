import { describe, expect, test, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import type { FuelStatsResponse } from '#lib/types/index.ts';

type Series = { key: string; label: string; color: string };

const { charts } = vi.hoisted(() => ({
	charts: [] as { title: string; series?: Series[] }[]
}));

vi.mock('#lib/components/charts/index.ts', () => {
	const stub = (_anchor: unknown, props: { title: string; series?: Series[] }) => {
		charts.push({ title: props.title, series: props.series });
	};
	return { AppLineChart: stub, AppAreaChart: stub, AppBarChart: stub };
});

import FuelCharts from '../FuelCharts.svelte';

const zero = { currentYear: 0, previousYear: 0, currentMonth: 0, previousMonth: 0 };
const civic = { vehicleId: 'v-civic', vehicleName: 'Civic' };
const niro = { vehicleId: 'v-niro', vehicleName: 'Niro' };

const fuelStats: FuelStatsResponse = {
	fillups: zero,
	volume: zero,
	fuelConsumption: { avgEfficiency: null, bestEfficiency: null, worstEfficiency: null },
	fillupDetails: { avgVolume: null, minVolume: null, maxVolume: null },
	averageCost: {
		perFillup: null,
		bestCostPerDistance: null,
		worstCostPerDistance: null,
		avgCostPerDay: null
	},
	distance: { totalDistance: 0, avgPerDay: null, avgPerMonth: null },
	monthlyConsumption: [],
	gasPriceHistory: [],
	fillupCostByVehicle: [
		{ month: '2026-06', ...niro, avgCost: 20 },
		{ month: '2026-06', ...civic, avgCost: 45 }
	],
	odometerProgression: [],
	costPerDistance: [],
	units: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
};

const title = 'Fill-up cost by vehicle';

describe('FuelCharts vehicle colours', () => {
	test('a vehicle keeps its page colour whatever order a chart lists it in', () => {
		charts.length = 0;
		const vehicleColors = { 'v-civic': 'var(--chart-1)', 'v-niro': 'var(--chart-2)' };
		render(FuelCharts, { props: { fuelStats, group: 'primary', vehicleColors } });

		const series = charts.find(c => c.title === title)?.series ?? [];
		expect(Object.fromEntries(series.map(s => [s.key, s.color]))).toEqual(vehicleColors);
	});

	test('two vehicles with the same nickname get two series, each labelled with the name', () => {
		charts.length = 0;
		const twin = { vehicleId: 'v-civic-2', vehicleName: 'Civic' };
		render(FuelCharts, {
			props: {
				fuelStats: {
					...fuelStats,
					fillupCostByVehicle: [
						{ month: '2026-06', ...civic, avgCost: 45 },
						{ month: '2026-06', ...twin, avgCost: 50 }
					]
				},
				group: 'primary'
			}
		});
		const series = charts.find(c => c.title === title)?.series ?? [];
		expect(series.map(s => [s.key, s.label])).toEqual([
			['v-civic', 'Civic'],
			['v-civic-2', 'Civic']
		]);
		expect(new Set(series.map(s => s.color)).size).toBe(2);
	});
});
