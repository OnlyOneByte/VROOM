import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, '..', '+page.svelte'), 'utf8');

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

let barRendered = false;
let barProps: Record<string, unknown> = {};
function chartsModule() {
	return {
		AppBarChart: (_anchor: unknown, props: Record<string, unknown>) => {
			barRendered = true;
			barProps = props;
		}
	};
}
vi.mock('#lib/components/charts/index.ts', () => chartsModule());
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({ default: () => {} }));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => vehiclesResponse,
		getPhotoThumbnailUrl: () => ''
	}
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getVehicleStats: () => Promise.resolve([]),
		getExpenseCount: () => Promise.resolve(1),
		getExpenseSummary: () =>
			Promise.resolve({
				totalAmount: 0,
				expenseCount: 1,
				recentAmount: 0,
				monthlyAverage: 0,
				categoryBreakdown: [],
				monthlyTrend: []
			}),
		getAllExpenses: () =>
			Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 5, offset: 0 } })
	}
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([]),
		getRecurringCost: () => Promise.resolve({ count: 0, monthlyTotal: 0 })
	}
}));

vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getAllPolicies: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve(null) }
}));

import Page from '../+page.svelte';

let releaseVehicles: () => void = () => {};
let vehiclesResponse: Promise<Vehicle[]>;

beforeEach(() => {
	barRendered = false;
	barProps = {};
	vehiclesResponse = new Promise<Vehicle[]>(resolve => {
		releaseVehicles = () =>
			resolve([{ id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 } as Vehicle]);
	});
});

describe('dashboard chart row', () => {
	test('chart components are not imported statically, so layerchart stays out of the route chunk', () => {
		expect(SRC).not.toMatch(/^\s*import\s[^;]*['"]#lib\/components\/charts\/index\.ts['"]/m);
		expect(SRC).toMatch(/import\('#lib\/components\/charts\/index\.ts'\)/);
	});

	test('the chart chunk is requested on mount, before the dashboard data arrives', async () => {
		vi.resetModules();
		let chartModuleRequests = 0;
		vi.doMock('#lib/components/charts/index.ts', () => {
			chartModuleRequests += 1;
			return chartsModule();
		});
		onTestFinished(() => {
			vi.doMock('#lib/components/charts/index.ts', chartsModule);
		});
		const testingLibrary = await import('@testing-library/svelte');
		const { default: FreshPage } = await import('../+page.svelte');
		onTestFinished(() => testingLibrary.cleanup());

		testingLibrary.render(FreshPage);

		await testingLibrary.waitFor(() => expect(chartModuleRequests).toBe(1));
		expect(barRendered).toBe(false);
	});

	test('the running-cost bars render once the data and their module arrive', async () => {
		releaseVehicles();
		render(Page);

		await waitFor(() => expect(barRendered).toBe(true));
		expect(barProps['title']).toBe('Running cost by month');
		expect(screen.queryByText("Charts couldn't be loaded", { exact: false })).toBeNull();
	});
});
