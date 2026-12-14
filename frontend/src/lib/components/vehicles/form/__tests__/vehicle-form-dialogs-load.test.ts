import { beforeEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/svelte';
import type { Vehicle, VehicleFinancing } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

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

const ACTIVE_LOAN = {
	id: 'fin-1',
	vehicleId: EXISTING.id,
	financingType: 'loan',
	provider: 'Credit Union',
	originalAmount: 20000,
	apr: 4.5,
	termMonths: 60,
	startDate: '2024-01-15T12:00:00.000Z',
	paymentAmount: 373,
	paymentFrequency: 'monthly',
	paymentDayOfMonth: 15,
	isActive: true
} as VehicleFinancing;

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle: vi.fn(() => Promise.resolve(EXISTING)),
		getFinancing: vi.fn(() => Promise.resolve(ACTIVE_LOAN)),
		createVehicle: vi.fn(),
		updateVehicle: vi.fn(() =>
			Promise.reject(new ApiError('Units changed', 409, { requiresUnitChangeConfirmation: true }))
		),
		deleteVehicle: vi.fn(),
		createFinancing: vi.fn(),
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

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const toggleFinancing = () =>
	fireEvent.click(screen.getByRole('checkbox', { name: 'This car has a loan or lease' }));

async function expectLoadFailureReported(): Promise<void> {
	await vi.waitFor(() =>
		expect(appStore.notifications.map(n => n.message).join(' ')).toContain(
			"Couldn't open the confirmation"
		)
	);
	expect(screen.queryByRole('alertdialog')).toBeNull();
	appStore.clearNotifications();
}

async function expectDialogThenCancel(title: string): Promise<void> {
	const dialog = await screen.findByRole('alertdialog');
	expect(dialog).toHaveTextContent(title);
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

test('each confirmation says so when it fails to load, and opens once the next load works', async () => {
	render(VehicleForm, { props: { vehicleId: EXISTING.id } });
	await screen.findByRole('button', { name: 'Delete' });

	await press('Delete');
	await expectLoadFailureReported();

	await toggleFinancing();
	await press(/save changes/i);
	await expectLoadFailureReported();

	await toggleFinancing();
	await press(/save changes/i);
	await expectLoadFailureReported();
	expect(dialogsChunk.loads).toBe(3);

	dialogsChunk.fails = false;
	await press(/save changes/i);
	await expectDialogThenCancel('Change units for this vehicle?');
	expect(dialogsChunk.loads).toBe(4);

	await press('Delete');
	await expectDialogThenCancel('Delete vehicle');

	await toggleFinancing();
	await press(/save changes/i);
	await expectDialogThenCancel('Mark the loan as paid off?');
	expect(dialogsChunk.loads).toBe(4);
});
