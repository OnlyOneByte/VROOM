import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';

const {
	getVehicle,
	getFinancing,
	updateVehicle,
	queueVehicleEdit,
	loadQueued,
	forgetQueued,
	online,
	goto
} = vi.hoisted(() => ({
	loadQueued: vi.fn(),
	forgetQueued: vi.fn(),
	getVehicle: vi.fn(),
	getFinancing: vi.fn(),
	updateVehicle: vi.fn(),
	queueVehicleEdit: vi.fn(),
	online: { current: true },
	goto: vi.fn(() => Promise.resolve())
}));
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
vi.mock('#lib/utils/sync/vehicle-outbox.ts', async () => ({
	...(await import('#lib/utils/sync/may-queue.ts')),
	queueVehicleEdit,
	loadQueuedVehicleEdits: loadQueued,
	forgetQueuedVehicleEdit: forgetQueued
}));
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

async function choose(id: string, name: string): Promise<void> {
	const trigger = document.getElementById(id);
	if (!trigger) throw new Error(`no select #${id}`);
	await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
	await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
	const option = await screen.findByRole('option', { name });
	await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
	await fireEvent.click(option);
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
const messages = () => appStore.notifications.map(n => n.message);

beforeEach(() => {
	vi.clearAllMocks();
	online.current = true;
	getVehicle.mockResolvedValue(EXISTING);
	getFinancing.mockResolvedValue(null);
	queueVehicleEdit.mockResolvedValue(true);
	loadQueued.mockResolvedValue([]);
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
			seen: expect.objectContaining({ id: 'veh-1', updatedAt: EXISTING.updatedAt }),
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
		await fireEvent.click(screen.getByRole('checkbox', { name: 'This car has a loan or lease' }));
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
			expect(messages()).toContain(
				"Couldn't save this on the device. Try again when you're online."
			)
		);
		expect(goto).not.toHaveBeenCalled();
	});

	test('a form reopened offline starts from the edit already saved on the device', async () => {
		loadQueued.mockResolvedValue([
			{
				clientId: 'c1',
				vehicleId: 'veh-1',
				name: 'Honda Civic',
				expectedUpdatedAt: EXISTING.updatedAt,
				payload: { licensePlate: 'NEW-1' }
			}
		]);
		await openAndRename('Daily');
		expect(screen.getByLabelText(/plate/i)).toHaveProperty('value', 'NEW-1');
		online.current = false;
		await save();

		await waitFor(() => expect(queueVehicleEdit).toHaveBeenCalledTimes(1));
		expect(queueVehicleEdit.mock.calls[0]?.[1].payload).toMatchObject({
			licensePlate: 'NEW-1',
			nickname: 'Daily'
		});
	});

	test('offline, a unit change is refused even for a car with no saved units', async () => {
		getVehicle.mockResolvedValue({ ...EXISTING, unitPreferences: undefined });
		await openAndRename('Daily');
		await fireEvent.click(screen.getByRole('button', { name: 'Change units' }));
		await choose('distanceUnit', 'Kilometers');
		online.current = false;
		await save();

		await waitFor(() => expect(messages()).toContain(NEEDS_CONNECTION));
		expect(queueVehicleEdit).not.toHaveBeenCalled();
	});

	test('a unit change that loses the connection part way is not saved on the device', async () => {
		updateVehicle.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')));
		await openAndRename('Daily');
		await fireEvent.click(screen.getByRole('button', { name: 'Change units' }));
		await choose('distanceUnit', 'Kilometers');
		await save();

		await waitFor(() => expect(messages()).toContain(NEEDS_CONNECTION));
		expect(queueVehicleEdit).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});

	const queuedPlate = (expectedUpdatedAt: string) => [
		{
			clientId: 'c1',
			vehicleId: 'veh-1',
			name: 'Honda Civic',
			expectedUpdatedAt,
			payload: { licensePlate: 'OLD-1' }
		}
	];

	test('online, an edit saved against an older version is not shown or sent again', async () => {
		getVehicle.mockResolvedValue({
			...EXISTING,
			licensePlate: 'OTHER',
			updatedAt: '2024-04-01T00:00:00.000Z'
		});
		updateVehicle.mockResolvedValue(EXISTING);
		loadQueued.mockResolvedValue(queuedPlate(EXISTING.updatedAt!));
		await openAndRename('Daily');
		expect(screen.getByLabelText(/plate/i)).toHaveProperty('value', 'OTHER');
		await save();

		await waitFor(() => expect(updateVehicle).toHaveBeenCalledTimes(1));
		expect(updateVehicle.mock.calls[0]?.[1]).toMatchObject({ licensePlate: 'OTHER' });
		expect(forgetQueued).not.toHaveBeenCalled();
	});

	test('online, saving a form that showed the device edit removes that edit', async () => {
		updateVehicle.mockResolvedValue(EXISTING);
		loadQueued.mockResolvedValue(queuedPlate(EXISTING.updatedAt!));
		await openAndRename('Daily');
		await save();

		await waitFor(() => expect(forgetQueued).toHaveBeenCalledWith('user-a', 'c1'));
		expect(updateVehicle.mock.calls[0]?.[1]).toMatchObject({ licensePlate: 'OLD-1' });
	});

	test('online, a save that fails keeps the device edit it showed', async () => {
		updateVehicle.mockRejectedValueOnce(new ApiError('Server error', 500));
		loadQueued.mockResolvedValue(queuedPlate(EXISTING.updatedAt!));
		await openAndRename('Daily');
		expect(screen.getByLabelText(/plate/i)).toHaveProperty('value', 'OLD-1');
		await save();

		await waitFor(() => expect(updateVehicle).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(messages().some(m => m.startsWith("Couldn't update"))).toBe(true));
		expect(forgetQueued).not.toHaveBeenCalled();
		expect(queueVehicleEdit).not.toHaveBeenCalled();
	});

	test('online, a save the server is too busy to take is saved on the device', async () => {
		updateVehicle.mockRejectedValueOnce(new ApiError('Service unavailable', 503));
		await openAndRename('Daily');
		await save();

		await waitFor(() => expect(queueVehicleEdit).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/vehicles/veh-1'));
	});

	test('a save on the device after the session ended says to sign in again', async () => {
		queueVehicleEdit.mockResolvedValueOnce('Your session has ended. Sign in again to save this.');
		await openAndRename('Daily');
		online.current = false;
		await save();

		await waitFor(() =>
			expect(messages()).toContain('Your session has ended. Sign in again to save this.')
		);
		expect(goto).not.toHaveBeenCalled();
	});
});

describe('VehicleForm after a sync', () => {
	const listening = new EventTarget();
	const heard = (type: string) => listening.dispatchEvent(new Event(type));
	const stubs = { add: window.addEventListener, remove: window.removeEventListener };
	const synced = { ...EXISTING, nickname: 'Weekend', updatedAt: '2024-03-16T12:00:00.000Z' };

	beforeEach(() => {
		window.addEventListener = listening.addEventListener.bind(listening);
		window.removeEventListener = listening.removeEventListener.bind(listening);
	});

	afterEach(() => {
		cleanup();
		window.addEventListener = stubs.add;
		window.removeEventListener = stubs.remove;
	});

	test('a form with no changes shows what the sync sent', async () => {
		render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		getVehicle.mockResolvedValue(synced);
		heard('vehiclessynced');

		await waitFor(() => expect(screen.getByLabelText(/nickname/i)).toHaveValue('Weekend'));
	});

	test('a form being changed keeps what was typed', async () => {
		await openAndRename('Daily');

		getVehicle.mockResolvedValue(synced);
		heard('vehiclessynced');
		await new Promise(r => setTimeout(r, 0));

		expect(getVehicle).toHaveBeenCalledTimes(1);
		expect(screen.getByLabelText(/nickname/i)).toHaveValue('Daily');
	});

	test('a refresh whose financing fails to load leaves the form as it was', async () => {
		render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		getVehicle.mockResolvedValue(synced);
		getFinancing.mockRejectedValueOnce(new Error('down'));
		heard('vehiclessynced');
		await waitFor(() => expect(getFinancing).toHaveBeenCalledTimes(2));
		await new Promise(r => setTimeout(r, 0));

		expect(screen.getByLabelText(/nickname/i)).toHaveValue('');
	});

	test('of two refreshes, the later one is what the form shows', async () => {
		render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		let answerOld = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		heard('vehiclessynced');
		getVehicle.mockResolvedValue(synced);
		heard('vehiclessynced');
		await waitFor(() => expect(screen.getByLabelText(/nickname/i)).toHaveValue('Weekend'));
		answerOld({ ...EXISTING, nickname: 'Old' });
		await waitFor(() => expect(getFinancing).toHaveBeenCalledTimes(3));
		await new Promise(r => setTimeout(r, 0));

		expect(screen.getByLabelText(/nickname/i)).toHaveValue('Weekend');
	});

	test('a refresh still loading when the form moves to another vehicle is not shown', async () => {
		const other = { ...EXISTING, id: 'veh-2', nickname: 'Other' };
		const { rerender } = render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		let answerOld = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		heard('vehiclessynced');
		getVehicle.mockResolvedValue(other);
		await rerender({ vehicleId: 'veh-2' });
		await waitFor(() => expect(screen.getByLabelText(/nickname/i)).toHaveValue('Other'));
		answerOld(synced);
		await waitFor(() => expect(getFinancing).toHaveBeenCalledTimes(3));
		await new Promise(r => setTimeout(r, 0));

		expect(getFinancing).toHaveBeenLastCalledWith(EXISTING.id);
		expect(screen.getByLabelText(/nickname/i)).toHaveValue('Other');
	});

	test('a form moved to another vehicle while the first still loads shows the second', async () => {
		const other = { ...EXISTING, id: 'veh-2', nickname: 'Other' };
		let answerFirst = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerFirst = done)));
		const { rerender } = render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await waitFor(() => expect(getVehicle).toHaveBeenCalledTimes(1));

		getVehicle.mockResolvedValue(other);
		await rerender({ vehicleId: 'veh-2' });
		await waitFor(() => expect(screen.getByLabelText(/nickname/i)).toHaveValue('Other'));
		answerFirst(synced);
		await new Promise(r => setTimeout(r, 0));

		expect(getFinancing).toHaveBeenCalledTimes(1);
		expect(screen.getByLabelText(/nickname/i)).toHaveValue('Other');
	});

	test('a sync heard while the form first loads is shown once it has loaded', async () => {
		let answerFirst = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answerFirst = done)));
		render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await waitFor(() => expect(getVehicle).toHaveBeenCalledTimes(1));

		heard('vehiclessynced');
		getVehicle.mockResolvedValue(synced);
		answerFirst(EXISTING);

		await waitFor(() => expect(screen.getByLabelText(/nickname/i)).toHaveValue('Weekend'));
		expect(getVehicle).toHaveBeenCalledTimes(2);
	});

	test('a sync heard during a load that fails does not reload the last vehicle', async () => {
		const other = { ...EXISTING, id: 'veh-2', nickname: 'Other' };
		const { rerender } = render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		let failSecond = (_: unknown) => {};
		getVehicle.mockImplementationOnce(() => new Promise((_, reject) => (failSecond = reject)));
		await rerender({ vehicleId: other.id });
		heard('vehiclessynced');
		failSecond(new Error('down'));
		await new Promise(r => setTimeout(r, 0));

		expect(getVehicle).toHaveBeenCalledTimes(2);
	});

	test('a change typed while the sync answer loads is kept', async () => {
		render(VehicleForm, { props: { vehicleId: EXISTING.id } });
		await screen.findByRole('button', { name: /save changes/i });

		let answer = (_: Vehicle) => {};
		getVehicle.mockImplementationOnce(() => new Promise(done => (answer = done)));
		heard('vehiclessynced');
		await fireEvent.input(screen.getByLabelText(/nickname/i), { target: { value: 'Daily' } });
		answer(synced);
		await waitFor(() => expect(getFinancing).toHaveBeenCalledTimes(2));
		await new Promise(r => setTimeout(r, 0));

		expect(screen.getByLabelText(/nickname/i)).toHaveValue('Daily');
	});
});
