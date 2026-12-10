import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { NetworkError } from '#lib/utils/error-handling.ts';

const { getVehicle, getFinancing, updateVehicle, queueVehicleEdit, online, goto } = vi.hoisted(
	() => ({
		getVehicle: vi.fn(),
		getFinancing: vi.fn(),
		updateVehicle: vi.fn(),
		queueVehicleEdit: vi.fn(),
		online: { current: true },
		goto: vi.fn(() => Promise.resolve())
	})
);
vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto,
	refreshAll: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn()
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicle,
		getFinancing,
		createVehicle: vi.fn(),
		updateVehicle,
		deleteVehicle: vi.fn(),
		payOffFinancing: vi.fn()
	}
}));
vi.mock('#lib/utils/sync/vehicle-outbox.ts', () => ({ queueVehicleEdit }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-a' } } }));
vi.mock('#lib/stores/offline.svelte.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/stores/offline.svelte.ts')>()),
	onlineStatus: online
}));

const VehicleForm = (await import('../VehicleForm.svelte')).default;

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

const NEEDS_CONNECTION = 'Changes to financing or units need a connection. Try again when online.';

async function openAndRename(nickname: string): Promise<void> {
	render(VehicleForm, { props: { vehicleId: EXISTING.id } });
	await screen.findByRole('button', { name: /save changes/i });
	await fireEvent.input(screen.getByLabelText(/nickname/i), { target: { value: nickname } });
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
const messages = () => appStore.notifications.map(n => n.message);

beforeEach(() => {
	vi.clearAllMocks();
	online.current = true;
	getVehicle.mockResolvedValue(EXISTING);
	getFinancing.mockResolvedValue(null);
	queueVehicleEdit.mockResolvedValue(true);
	appStore.clearNotifications();
	appStore.setVehicles([EXISTING]);
});

afterEach(cleanup);

describe('VehicleForm edits without a connection', () => {
	test('offline, an edit is saved on the device against the version it was opened at', async () => {
		await openAndRename('Daily');
		online.current = false;
		await save();

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/vehicles/veh-1'));
		expect(updateVehicle).not.toHaveBeenCalled();
		expect(queueVehicleEdit).toHaveBeenCalledWith('user-a', {
			vehicleId: 'veh-1',
			name: 'Daily',
			expectedUpdatedAt: EXISTING.updatedAt,
			payload: expect.objectContaining({ nickname: 'Daily', make: 'Honda' })
		});
		const payload = queueVehicleEdit.mock.calls[0]?.[1].payload;
		expect(payload).not.toHaveProperty('unitPreferences');
	});

	test('a save that loses the connection part way is saved on the device', async () => {
		updateVehicle.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')));
		await openAndRename('Daily');
		await save();

		await waitFor(() => expect(queueVehicleEdit).toHaveBeenCalledTimes(1));
		expect(updateVehicle).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/vehicles/veh-1'));
	});

	test('offline, a change to financing is refused and nothing is saved', async () => {
		getFinancing.mockResolvedValue({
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
			isActive: true,
			createdAt: '2024-01-15T12:00:00.000Z',
			updatedAt: '2024-01-15T12:00:00.000Z'
		});
		await openAndRename('Daily');
		await fireEvent.click(screen.getByRole('switch', { name: 'This car has a loan or lease' }));
		online.current = false;
		await save();

		await waitFor(() => expect(messages()).toContain(NEEDS_CONNECTION));
		expect(queueVehicleEdit).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});

	test('when the device cannot store the edit, the user stays on the form', async () => {
		queueVehicleEdit.mockResolvedValue(false);
		await openAndRename('Daily');
		online.current = false;
		await save();

		await waitFor(() =>
			expect(messages()).toContain("Couldn't save this on the device. Try again when you're online.")
		);
		expect(goto).not.toHaveBeenCalled();
	});
});
