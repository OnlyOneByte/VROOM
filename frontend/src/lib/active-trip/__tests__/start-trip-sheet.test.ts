import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle, VehicleStats } from '#lib/types/index.ts';

const { getVehicleStats, CAR } = vi.hoisted(() => ({
	getVehicleStats: vi.fn<(id: string, period: string) => Promise<Partial<VehicleStats>>>(),
	CAR: {
		id: 'v1',
		make: 'Toyota',
		model: 'Camry',
		year: 2020,
		initialMileage: 18_000,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	} as Vehicle
}));

vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicleStats } }));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: { locationEnabled: false },
		unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
	}
}));

vi.mock('../active-trip.svelte.ts', () => ({
	activeTrip: { startVehicles: [CAR], closeStart: vi.fn(), start: vi.fn() }
}));

import StartTripSheet from '../StartTripSheet.svelte';

beforeEach(() => getVehicleStats.mockReset());
afterEach(cleanup);

describe('StartTripSheet', () => {
	test('starts from the car’s latest reading, not its first', async () => {
		getVehicleStats.mockResolvedValue({ currentOdometer: 40_360, currentMileage: 40_100 });
		render(StartTripSheet, { side: 'bottom' });

		const field = await screen.findByLabelText('Start odometer *');
		await waitFor(() => expect(field).toHaveValue(40_360));
		expect(getVehicleStats).toHaveBeenCalledWith('v1', 'all');
	});

	test('keeps the starting mileage when the car has no readings yet', async () => {
		getVehicleStats.mockResolvedValue({ currentOdometer: null, currentMileage: null });
		render(StartTripSheet, { side: 'bottom' });

		const field = await screen.findByLabelText('Start odometer *');
		await waitFor(() => expect(getVehicleStats).toHaveBeenCalled());
		expect(field).toHaveValue(18_000);
	});
});
