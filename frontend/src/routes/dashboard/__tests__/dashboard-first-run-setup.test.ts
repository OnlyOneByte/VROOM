import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, waitFor } from '@testing-library/svelte';
import { goto } from '$app/navigation';
import type { User } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('#lib/components/dashboard/SharedWithMeCard.svelte', () => ({ default: () => {} }));

const getVehicles = vi.fn();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: (...args: unknown[]) => getVehicles(...args),
		getAllVehiclePhotos: () => Promise.resolve({}),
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

const auth = vi.hoisted(() => ({ user: null as User | null }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth }));

import Page from '../+page.svelte';

const ADMIN: User = {
	id: 'u1',
	email: 'alex@example.com',
	displayName: 'Alex',
	createdAt: '',
	updatedAt: ''
};

beforeEach(() => {
	vi.mocked(goto).mockClear();
	getVehicles.mockReset();
	getVehicles.mockResolvedValue([]);
});

describe('dashboard and the first-run setup', () => {
	test('a new server admin landing on the dashboard is sent to setup', async () => {
		auth.user = { ...ADMIN, setupPending: true };
		render(Page);
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/setup', { replaceState: true }));
	});

	test('everyone else stays on the dashboard', async () => {
		auth.user = { ...ADMIN };
		render(Page);
		await waitFor(() => expect(getVehicles).toHaveBeenCalled());
		expect(goto).not.toHaveBeenCalledWith('/setup', expect.anything());
	});
});
