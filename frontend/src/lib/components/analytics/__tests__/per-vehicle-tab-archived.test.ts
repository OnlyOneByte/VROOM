import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const api = vi.hoisted(() => ({
	getVehicleHealth: vi.fn(),
	getVehicleTCO: vi.fn(),
	getVehicleExpenses: vi.fn(),
	query: vi.fn()
}));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
const getVehicles = vi.hoisted(() =>
	vi.fn((_opts?: { includeShared?: boolean; includeArchived?: boolean }) =>
		Promise.resolve([
			{ id: 'civic', year: 2019, make: 'Honda', model: 'Civic' },
			{
				id: 'focus',
				year: 2012,
				make: 'Ford',
				model: 'Focus',
				archivedAt: '2026-09-02T12:00:00.000Z'
			}
		])
	)
);
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles } }));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: api,
	getDefaultDateRange: () => ({ startDate: 1, endDate: 2, ytdStart: 1 })
}));

import PerVehicleTab from '../PerVehicleTab.svelte';

beforeEach(() => {
	vi.clearAllMocks();
	api.getVehicleHealth.mockResolvedValue({
		overallScore: 50,
		maintenanceRegularity: 50,
		mileageIntervalAdherence: 50,
		insuranceCoverage: 50
	});
	api.getVehicleTCO.mockResolvedValue({
		totalCost: 4000,
		costPerDistance: 0.5,
		costPerMonth: 300,
		totalDistance: 8000
	});
	api.getVehicleExpenses.mockResolvedValue({ expenseBreakdown: [] });
	api.query.mockResolvedValue({ buckets: [], series: [], totals: {} });
});

describe('PerVehicleTab and archived cars', () => {
	test('leaves archived cars out while the switch is off', async () => {
		render(PerVehicleTab, { preferredVehicleId: 'focus' });

		expect(
			await screen.findByRole('button', { name: '2019 Honda Civic', pressed: true })
		).toBeTruthy();
		expect(screen.queryByRole('button', { name: /Ford Focus/ })).toBeNull();
		expect(getVehicles).toHaveBeenCalledWith({ includeShared: true, includeArchived: true });
		await waitFor(() => expect(api.getVehicleTCO).toHaveBeenCalledWith('civic'));
		expect(api.getVehicleTCO).not.toHaveBeenCalledWith('focus');
	});

	test('with the switch on, offers the archived car, marked, and opens it when picked', async () => {
		render(PerVehicleTab, { preferredVehicleId: 'focus', includeArchived: true });

		const chip = await screen.findByRole('button', { name: /2012 Ford Focus/, pressed: true });
		expect(chip.textContent).toContain('archived');
		expect(screen.getByRole('button', { name: '2019 Honda Civic', pressed: false })).toBeTruthy();
		await waitFor(() => expect(api.getVehicleTCO).toHaveBeenCalledWith('focus'));
	});
});
