import { beforeEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

const { dialogsChunk } = vi.hoisted(() => ({ dialogsChunk: { fails: true, loads: 0 } }));

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	refreshAll: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn()
}));

const EXISTING: Vehicle = {
	id: 'veh-1',
	make: 'Honda',
	model: 'Civic',
	year: 2019,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	initialMileage: 45000,
	unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
};

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: vi.fn(() => Promise.resolve(EXISTING)),
		getFinancing: vi.fn(() => Promise.resolve(null)),
		createVehicle: vi.fn(),
		updateVehicle: vi.fn(),
		deleteVehicle: vi.fn(),
		payOffFinancing: vi.fn()
	}
}));

vi.mock('#lib/components/vehicles/form/VehicleFormDialogs.svelte', async importOriginal => {
	dialogsChunk.loads += 1;
	if (dialogsChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
	return importOriginal();
});

const VehicleForm = (await import('../VehicleForm.svelte')).default;

beforeEach(() => {
	appStore.clearNotifications();
});

test('a confirmation that fails to load says so, and the next press opens it', async () => {
	render(VehicleForm, { props: { vehicleId: EXISTING.id } });
	const deleteButton = await screen.findByRole('button', { name: 'Delete' });

	await fireEvent.click(deleteButton);
	await vi.waitFor(() =>
		expect(appStore.notifications.map(n => n.message).join(' ')).toContain(
			"Couldn't open the confirmation"
		)
	);
	expect(screen.queryByRole('alertdialog')).toBeNull();

	dialogsChunk.fails = false;
	await fireEvent.click(deleteButton);

	const dialog = await screen.findByRole('alertdialog');
	expect(dialog).toHaveTextContent('Delete vehicle');
	expect(dialogsChunk.loads).toBe(2);
});
