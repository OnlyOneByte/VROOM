import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const mocks = vi.hoisted(() => ({
	barRequested: vi.fn(),
	lineRequested: vi.fn(),
	url: new URL('https://vroom.test/analytics')
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseCount: () => new Promise(() => {}) }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return mocks.url;
		}
	}
}));
vi.mock('#lib/components/analytics/explore/explore-bar-chart.ts', () => {
	mocks.barRequested();
	throw new Error('chunk failed to load');
});
vi.mock('#lib/components/analytics/explore/explore-line-chart.ts', () => {
	mocks.lineRequested();
	throw new Error('chunk failed to load');
});
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: {
		query: () => new Promise(() => {}),
		insights: () => new Promise(() => {}),
		getSummary: () => new Promise(() => {})
	},
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

import Page from '../+page.svelte';

beforeEach(() => {
	mocks.barRequested.mockClear();
	mocks.lineRequested.mockClear();
});

async function settled(requested: ReturnType<typeof vi.fn>) {
	await waitFor(() => expect(requested).toHaveBeenCalledTimes(1));
	await new Promise(r => setTimeout(r, 0));
}

describe("Explore's chart prefetch, before the Explore tab draws", () => {
	test('a bar view prefetches the bar chart once, and its failure is silent', async () => {
		mocks.url = new URL('https://vroom.test/analytics');
		render(Page);

		await settled(mocks.barRequested);
		expect(mocks.barRequested).toHaveBeenCalledTimes(1);
		expect(mocks.lineRequested).not.toHaveBeenCalled();
		expect(screen.queryByText("Couldn't load this chart")).toBeNull();
	});

	test('a line view prefetches the line chart once, and only that chart', async () => {
		mocks.url = new URL('https://vroom.test/analytics?metric=costPerDistance');
		render(Page);

		await settled(mocks.lineRequested);
		expect(mocks.lineRequested).toHaveBeenCalledTimes(1);
		expect(mocks.barRequested).not.toHaveBeenCalled();
		expect(screen.queryByText("Couldn't load this chart")).toBeNull();
	});
});
