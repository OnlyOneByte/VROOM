import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { FuelAdvancedResponse, FuelStatsResponse } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

const getAllExpenses = vi.fn();
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getAllExpenses: (...args: unknown[]) => getAllExpenses(...args) }
}));

import FuelStatsTab from '../FuelStatsTab.svelte';

function fuelExpenseCount(totalCount: number) {
	getAllExpenses.mockResolvedValue({ data: [], pagination: { totalCount } });
}

beforeEach(() => {
	getAllExpenses.mockReset();
	fuelExpenseCount(0);
});

const zero = { currentYear: 0, previousYear: 0, currentMonth: 0, previousMonth: 0 };

function stats(over: Partial<FuelStatsResponse>): FuelStatsResponse {
	return {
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
		fillupCostByVehicle: [],
		odometerProgression: [],
		costPerDistance: [],
		units: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
		...over
	};
}

const advanced = {
	maintenanceTimeline: [],
	seasonalEfficiency: [],
	vehicleRadar: [],
	dayOfWeekPatterns: [],
	monthlyCostHeatmap: [],
	fillupIntervals: []
} as unknown as FuelAdvancedResponse;

const charging: NonNullable<FuelStatsResponse['charging']> = {
	sessions: { currentYear: 3, previousYear: 1, currentMonth: 1, previousMonth: 0 },
	energy: { currentYear: 45, previousYear: 50, currentMonth: 15, previousMonth: 0 },
	efficiency: { avgEfficiency: 4, bestEfficiency: 4.5, worstEfficiency: 3.5 },
	sessionDetails: { avgEnergy: 15, minEnergy: 12, maxEnergy: 18 },
	averageCost: { perSession: 7, perEnergyUnit: 0.467 },
	priceHistory: [
		{
			month: '2024-01',
			fuelType: 'Level 2 (AC)',
			count: 1,
			minPrice: 0.467,
			maxPrice: 0.467,
			meanPrice: 0.467,
			weightedPrice: 0.467,
			volume: 15,
			lastDate: '2024-01-05'
		}
	],
	byChargerType: []
};

describe('FuelStatsTab with nothing in the window', () => {
	test('with older fill-ups, says the window is 12 months and points to the expenses that are still there', async () => {
		fuelExpenseCount(3);
		render(FuelStatsTab, { fuelStats: stats({}), fuelAdvanced: advanced });
		expect(await screen.findByText('No fill-ups in the last 12 months')).toBeTruthy();
		expect(getAllExpenses).toHaveBeenCalledWith({ category: 'fuel', limit: 1 });
		expect(screen.queryByText(/No fuel data yet/)).toBeNull();
		expect(screen.getByRole('link', { name: 'View expenses' })).toHaveAttribute(
			'href',
			'/expenses'
		);
		expect(screen.getByRole('button', { name: 'Log a fill-up' })).toBeTruthy();
	});

	test('with no fill-up ever logged, keeps the first-run empty state', async () => {
		render(FuelStatsTab, { fuelStats: stats({}), fuelAdvanced: advanced });
		expect(await screen.findByText('No fuel data yet')).toBeTruthy();
		expect(screen.queryByText('No fill-ups in the last 12 months')).toBeNull();
		expect(screen.queryByRole('heading', { name: /fill-ups/i })).toBeNull();
		expect(screen.queryByRole('link', { name: 'View expenses' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Log a fill-up' })).toHaveClass('h-10');
	});

	test('shows neither empty state until the history check answers', async () => {
		getAllExpenses.mockReturnValue(new Promise(() => {}));
		render(FuelStatsTab, { fuelStats: stats({}), fuelAdvanced: advanced });
		await vi.waitFor(() => expect(getAllExpenses).toHaveBeenCalled());
		expect(screen.queryByText('No fuel data yet')).toBeNull();
		expect(screen.queryByText('No fill-ups in the last 12 months')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Log a fill-up' })).toBeNull();
	});

	test('when the history check fails, falls back to the 12-month wording, which is always true', async () => {
		getAllExpenses.mockRejectedValue(new ApiError('boom', 500));
		render(FuelStatsTab, { fuelStats: stats({}), fuelAdvanced: advanced });
		expect(await screen.findByText('No fill-ups in the last 12 months')).toBeTruthy();
	});

	test('a fleet with fuel data in the window never asks for its history', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				fillups: { currentYear: 4, previousYear: 0, currentMonth: 0, previousMonth: 0 }
			}),
			fuelAdvanced: advanced
		});
		expect(screen.getByText('Fill-ups')).toBeTruthy();
		expect(getAllExpenses).not.toHaveBeenCalled();
	});
});

describe('FuelStatsTab charging series', () => {
	test('an EV-only fleet sees its charging cards instead of the empty state or zeroed gas cards', () => {
		render(FuelStatsTab, { fuelStats: stats({ charging }), fuelAdvanced: advanced });
		expect(screen.queryByText('No fill-ups in the last 12 months')).toBeNull();
		expect(screen.getByText('Charging sessions')).toBeTruthy();
		expect(screen.getByText('Energy (kWh)')).toBeTruthy();
		expect(screen.getAllByText('Average mi/kWh')).toHaveLength(2);
		expect(screen.getByText('Worst mi/kWh')).toBeTruthy();
		expect(screen.getByText('Largest session').nextElementSibling?.textContent).toBe('18.0 kWh');
		expect(screen.getAllByText('$0.467')).toHaveLength(2);
		expect(screen.getByRole('region', { name: 'Fuel and charging overview' }).textContent).toMatch(
			/\$0\.467\s+per kWh on average across/
		);
		expect(screen.getByText('Cost per session').nextElementSibling?.textContent).toBe('$7.00');
		expect(screen.queryByText('Cost per fill-up')).toBeNull();
		expect(screen.queryByText('Fill-ups')).toBeNull();
		expect(screen.queryByText('Average fill-up')).toBeNull();
	});

	test('an EV-only fleet does not get empty gas-only charts', () => {
		render(FuelStatsTab, { fuelStats: stats({ charging }), fuelAdvanced: advanced });
		expect(screen.getByText('Charging price')).toBeTruthy();
		expect(screen.queryByText('Gas price on fill-up')).toBeNull();
		expect(screen.queryByText('Fill-up cost by vehicle')).toBeNull();
		expect(screen.queryByText('Fill-up patterns by day of week')).toBeNull();
		expect(screen.queryByText('Fuel efficiency')).toBeNull();
		expect(screen.queryByText('Fuel bought')).toBeNull();
	});

	test('a plug-in hybrid fleet sees both the gas and the charging cards', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				fillups: { currentYear: 4, previousYear: 0, currentMonth: 0, previousMonth: 0 },
				charging
			}),
			fuelAdvanced: advanced
		});
		expect(screen.getByText('Fill-ups')).toBeTruthy();
		expect(screen.getByText('Charging sessions')).toBeTruthy();
		expect(screen.getByText('Gas price on fill-up')).toBeTruthy();
		expect(screen.getByText('Charging price')).toBeTruthy();
	});

	test('a gas-only fleet shows no charging cards', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				fillups: { currentYear: 4, previousYear: 0, currentMonth: 0, previousMonth: 0 },
				charging: { ...charging, sessions: zero, energy: zero }
			}),
			fuelAdvanced: advanced
		});
		expect(screen.getByText('Fill-ups')).toBeTruthy();
		expect(screen.getByText('Average fill-up')).toBeTruthy();
		expect(screen.queryByText('Charging sessions')).toBeNull();
		expect(screen.queryByText('Cost per session')).toBeNull();
	});
});

describe('FuelStatsTab summary and groups', () => {
	const gas = {
		fillups: { currentYear: 4, previousYear: 0, currentMonth: 1, previousMonth: 2 },
		fuelConsumption: { avgEfficiency: 32.14, bestEfficiency: 36, worstEfficiency: 29 },
		averageCost: {
			perFillup: 35,
			bestCostPerDistance: 0.1,
			worstCostPerDistance: 0.14,
			avgCostPerDay: 5.2,
			costPerDistance: 0.13
		},
		monthlySpend: { months: 6, fuel: 45.5, charging: null },
		distance: { totalDistance: 16000, avgPerDay: 40, avgPerMonth: 1200 }
	};

	test('leads with cost per distance, monthly fuel spend and average efficiency', () => {
		render(FuelStatsTab, { fuelStats: stats(gas), fuelAdvanced: advanced });
		expect(screen.getByText('Fuel cost per mi')).toBeTruthy();
		expect(screen.getByText('$0.13')).toBeTruthy();
		expect(screen.getByText('Fuel spend per month')).toBeTruthy();
		expect(screen.getByText('$45.50')).toBeTruthy();
		expect(screen.getByText('Averaged over 6 months')).toBeTruthy();
		expect(screen.getAllByText('32.1').length).toBeGreaterThan(0);
	});

	test('each summary tile shows its change against the 12 months before', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				...gas,
				previous: {
					costPerDistance: 0.1,
					monthlySpend: { months: 12, fuel: 35, charging: null },
					avgEfficiency: 30,
					chargeAvgEfficiency: null
				}
			}),
			fuelAdvanced: advanced
		});
		const lines = screen.getAllByText('vs the 12 months before').map(l => l.parentElement);
		expect(lines.map(l => l?.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
			'+30% vs the 12 months before',
			'+30% vs the 12 months before',
			'+7% vs the 12 months before'
		]);
		const tones = lines.map(l => l?.querySelector('svg')?.getAttribute('class') ?? '');
		expect(tones[0]).toContain('text-destructive');
		expect(tones[1]).toContain('text-destructive');
		expect(tones[2]).toContain('text-chart-2');
	});

	test('a tile shows no change without previous data', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				...gas,
				previous: {
					costPerDistance: null,
					monthlySpend: null,
					avgEfficiency: null,
					chargeAvgEfficiency: null
				}
			}),
			fuelAdvanced: advanced
		});
		expect(screen.queryByText('vs the 12 months before')).toBeNull();
	});

	test('a mixed fleet labels the monthly spend for both and splits it in the subtitle', () => {
		render(FuelStatsTab, {
			fuelStats: stats({ ...gas, monthlySpend: { months: 6, fuel: 45.5, charging: 14.5 } }),
			fuelAdvanced: advanced
		});
		expect(screen.getByText('Fuel & charging spend per month')).toBeTruthy();
		expect(screen.getByText('$60.00')).toBeTruthy();
		expect(screen.getByText('Fuel $45.50, charging $14.50, over 6 months')).toBeTruthy();
	});

	test('charging alone is labelled as charging spend', () => {
		render(FuelStatsTab, {
			fuelStats: stats({ ...gas, monthlySpend: { months: 1, fuel: null, charging: 14.5 } }),
			fuelAdvanced: advanced
		});
		expect(screen.getByText('Charging spend per month')).toBeTruthy();
		expect(screen.getByText('Averaged over 1 month')).toBeTruthy();
	});

	test('shows N/A in the summary when there is no distance to divide by', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				...gas,
				averageCost: { ...gas.averageCost, costPerDistance: null },
				distance: { totalDistance: 0, avgPerDay: null, avgPerMonth: null }
			}),
			fuelAdvanced: advanced
		});
		expect(screen.getAllByText('N/A').length).toBeGreaterThan(0);
	});

	test('puts this period, last period and the change in one table row per metric', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				...gas,
				fillups: { currentYear: 12, previousYear: 10, currentMonth: 1, previousMonth: 2 },
				volume: { currentYear: 150, previousYear: 0, currentMonth: 10, previousMonth: 12 }
			}),
			fuelAdvanced: advanced
		});
		const table = screen.getByRole('table', { name: 'Compared with the period before' });
		const rows = [...table.querySelectorAll('tbody tr')].map(row =>
			[...row.children].map(cell => cell.textContent?.replace(/\s+/g, ' ').trim())
		);
		expect(rows).toEqual([
			['Fill-ups', '12', '10', '+20%'],
			['Gallons (US)', '150.0', '0.0', '– No comparison'],
			['Average mi/gal', '32.1', 'N/A', '– No comparison']
		]);
	});

	test('puts the tiles and charts under More detail, with details and patterns nested, all closed below lg', () => {
		const { container } = render(FuelStatsTab, { fuelStats: stats(gas), fuelAdvanced: advanced });
		const groups = [...container.querySelectorAll('details[data-slot="chart-group"]')];
		const title = (g: Element) => g.querySelector(':scope > summary > :is(h2, h3)');
		expect(groups.map(g => [title(g)?.tagName, title(g)?.textContent?.trim()])).toEqual([
			['H2', 'More detail'],
			['H3', 'Fill-up details'],
			['H3', 'Patterns']
		]);
		const moreDetail = groups[0] as HTMLDetailsElement;
		expect(groups.slice(1).every(g => moreDetail.contains(g))).toBe(true);
		expect(moreDetail.textContent).toContain('Fuel cost per');
		expect(groups.every(g => !(g as HTMLDetailsElement).open)).toBe(true);
	});

	test('at lg opens only More detail', () => {
		const matchMedia = vi.spyOn(window, 'matchMedia').mockReturnValue({
			matches: true
		} as MediaQueryList);
		const { container } = render(FuelStatsTab, { fuelStats: stats(gas), fuelAdvanced: advanced });
		const groups = [...container.querySelectorAll('details[data-slot="chart-group"]')];
		expect(groups.map(g => (g as HTMLDetailsElement).open)).toEqual([true, false, false]);
		matchMedia.mockRestore();
	});

	test('points to Cross-vehicle for comparing cars instead of repeating its charts', () => {
		const onCompareCars = vi.fn();
		render(FuelStatsTab, {
			fuelStats: stats({
				...gas,
				fillupCostByVehicle: [
					{ month: '2026-06', vehicleId: 'a', vehicleName: 'Civic', avgCost: 40 },
					{ month: '2026-06', vehicleId: 'b', vehicleName: 'Niro', avgCost: 30 }
				]
			}),
			fuelAdvanced: advanced,
			onCompareCars
		});
		expect(screen.queryByText('Comparisons')).toBeNull();
		expect(screen.queryByText('Total odometer')).toBeNull();
		expect(screen.queryByText('Vehicle performance comparison')).toBeNull();
		screen.getByRole('button', { name: 'Compare cars in Cross-vehicle' }).click();
		expect(onCompareCars).toHaveBeenCalledOnce();
	});

	test('a single car gets no compare link', () => {
		render(FuelStatsTab, { fuelStats: stats(gas), fuelAdvanced: advanced, onCompareCars: vi.fn() });
		expect(screen.queryByRole('button', { name: 'Compare cars in Cross-vehicle' })).toBeNull();
	});

	test('every heading inside a group sits below that group in the outline', () => {
		const { container } = render(FuelStatsTab, { fuelStats: stats(gas), fuelAdvanced: advanced });
		const rank = (h: Element) => Number(h.tagName.slice(1));
		const groups = [...container.querySelectorAll('details[data-slot="chart-group"]')];
		for (const group of groups) {
			const own = group.querySelector(':scope > summary > :is(h2, h3)') as Element;
			const inner = [...group.querySelectorAll(':scope > div :is(h1, h2, h3, h4, h5, h6)')];
			expect(inner.length).toBeGreaterThan(0);
			expect(inner.filter(h => rank(h) <= rank(own)).map(h => h.textContent?.trim())).toEqual([]);
		}
	});
});

describe('FuelStatsTab best and worst efficiency', () => {
	const fillups = { currentYear: 4, previousYear: 0, currentMonth: 1, previousMonth: 2 };

	function tones(label: RegExp) {
		return screen.getAllByText(label).map(span => span.nextElementSibling?.className ?? '');
	}

	test.each([
		[
			'gas',
			{
				fillups,
				fuelConsumption: { avgEfficiency: 30.5, bestEfficiency: 30.5, worstEfficiency: 30.5 }
			},
			/^(Best|Worst) mi\/gal$/
		],
		[
			'electric',
			{
				charging: {
					...charging,
					efficiency: { avgEfficiency: 4, bestEfficiency: 4.04, worstEfficiency: 3.96 }
				}
			},
			/^(Best|Worst) mi\/kWh$/
		]
	] as const)('equal %s best and worst are not coloured good and bad', (_kind, over, label) => {
		render(FuelStatsTab, {
			fuelStats: stats(over as Partial<FuelStatsResponse>),
			fuelAdvanced: advanced
		});

		for (const tone of tones(label)) {
			expect(tone).toContain('text-foreground');
			expect(tone).not.toMatch(/text-chart-2|text-destructive/);
		}
	});

	test('different best and worst keep green and red', () => {
		render(FuelStatsTab, {
			fuelStats: stats({
				fillups,
				fuelConsumption: { avgEfficiency: 32, bestEfficiency: 36, worstEfficiency: 29 }
			}),
			fuelAdvanced: advanced
		});

		expect(tones(/^(Best|Worst) mi\/gal$/)).toEqual([
			expect.stringContaining('text-chart-2'),
			expect.stringContaining('text-destructive')
		]);
	});
});

describe('FuelStatsTab with shared cars in another currency', () => {
	const coverage = (currencies: string[]) => ({
		vehicleIds: ['civic'],
		otherCurrency: currencies.map((currency, i) => ({ vehicleId: `shared-${i}`, currency })),
		unavailable: 0
	});
	const fillups = { currentYear: 4, previousYear: 0, currentMonth: 1, previousMonth: 2 };

	test('says which currencies were left out of the figures', () => {
		render(FuelStatsTab, {
			fuelStats: stats({ fillups }),
			fuelAdvanced: advanced,
			coverage: coverage(['EUR', 'GBP', 'EUR'])
		});
		expect(
			screen.getByText(
				'Not included: cars shared with you in EUR and GBP. These figures are in USD.'
			)
		).toBeTruthy();
	});

	test('explains an empty filter whose only car is in another currency', async () => {
		render(FuelStatsTab, {
			fuelStats: stats({}),
			fuelAdvanced: advanced,
			filterLabel: 'year to date, 2020 vw golf',
			onClearFilters: vi.fn(),
			coverage: { ...coverage(['EUR']), vehicleIds: [] }
		});
		expect(await screen.findByText(/No fill-ups or charging for/)).toBeTruthy();
		expect(screen.getByText(/Not included: cars shared with you in EUR\./)).toBeTruthy();
	});

	test('shows no note when every car is in the same currency', () => {
		render(FuelStatsTab, {
			fuelStats: stats({ fillups }),
			fuelAdvanced: advanced,
			coverage: coverage([])
		});
		expect(screen.queryByText(/Not included/)).toBeNull();
	});
});

describe('FuelStatsTab under a filter that matches nothing', () => {
	test('names the filter and offers Clear filters instead of the first-run empty state', async () => {
		const onClearFilters = vi.fn();
		render(FuelStatsTab, {
			fuelStats: stats({}),
			fuelAdvanced: advanced,
			filterLabel: 'last 3 months, 2019 honda civic',
			onClearFilters
		});
		expect(
			await screen.findByText('No fill-ups or charging for last 3 months, 2019 honda civic')
		).toBeTruthy();
		expect(getAllExpenses).not.toHaveBeenCalled();
		screen.getByRole('button', { name: 'Clear filters' }).click();
		expect(onClearFilters).toHaveBeenCalledOnce();
	});
});
