import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Trip, UserSettings, Vehicle } from '#lib/types/index.ts';
import type { CreateTripRequest, UpdateTripRequest } from '#lib/services/trip-api.ts';

const { create, update, store } = vi.hoisted(() => ({
	create: vi.fn<(data: CreateTripRequest) => Promise<unknown>>(async () => ({})),
	update: vi.fn<(id: string, data: UpdateTripRequest) => Promise<unknown>>(async () => ({})),
	store: {
		settings: null as Partial<UserSettings> | null,
		unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
	}
}));

vi.mock('#lib/services/trip-api.ts', () => ({
	tripApi: {
		create: (data: CreateTripRequest) => create(data),
		update: (id: string, data: UpdateTripRequest) => update(id, data)
	}
}));
vi.mock('#lib/services/driver-api.ts', () => ({ driverApi: { list: async () => null } }));
vi.mock('#lib/services/location-api.ts', () => ({
	locationApi: {
		places: async () => [],
		reverse: async () => ({ candidates: [], attribution: null, configured: false })
	}
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({ settingsStore: store }));

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { markLocationsCleared } = await import('#lib/location/location-cleared.ts');
const TripForm = (await import('../TripForm.svelte')).default;

const CAMRY = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
} as Vehicle;

const TRIP: Trip = {
	id: 't1',
	vehicleId: 'v1',
	userId: 'u1',
	canEditLocation: true,
	startOdometer: 1000,
	endOdometer: 1042,
	purpose: 'commute',
	tripDate: '2026-01-10T12:00:00.000Z',
	startLatE6: 10_000_000,
	startLngE6: 20_000_000,
	endLatE6: 11_000_000,
	endLngE6: 21_000_000,
	createdAt: '2026-01-10T12:00:00.000Z',
	updatedAt: '2026-01-10T12:00:00.000Z'
};

function mount(trip: Trip | null = null, listedAt?: number) {
	render(TripForm, {
		props: { open: true, vehicles: [CAMRY], trip, onSaved: vi.fn(), listedAt }
	});
}

async function submit() {
	const form = document.getElementById('trip-start')?.closest('form') as HTMLFormElement;
	await fireEvent.submit(form);
}

beforeEach(() => {
	vi.clearAllMocks();
	store.settings = { locationEnabled: true, locationPrecision: 'exact', locationAutoTag: false };
	authStore.setUser({
		id: 'u1',
		email: 'ada@example.com',
		displayName: 'Ada',
		demo: true,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	});
});

afterEach(() => {
	vi.useRealTimers();
	cleanup();
	authStore.clearUser();
	localStorage.clear();
});

describe('TripForm location points', () => {
	test('hidden while location tags are off', async () => {
		store.settings = { locationEnabled: false };
		mount();
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(screen.queryByTestId('trip-points')).toBeNull();
	});

	test('a new trip sends the pinned end with an empty start, all four keys together', async () => {
		mount();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add end location' }));
		await screen.findByText('End pinned');
		await fireEvent.input(document.getElementById('trip-start')!, { target: { value: '100' } });
		await fireEvent.input(document.getElementById('trip-end')!, { target: { value: '120' } });
		await submit();
		await waitFor(() => expect(create).toHaveBeenCalledOnce());
		expect(create.mock.calls[0]?.[0]).toMatchObject({
			startLatE6: null,
			startLngE6: null,
			endLatE6: 45_000_000,
			endLngE6: -100_000_000
		});
	});

	test('editing other fields leaves the points out of the update', async () => {
		mount(TRIP);
		await screen.findByText('Start pinned');
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(update.mock.calls[0]?.[1]).not.toHaveProperty('startLatE6');
	});

	test('removing one end on edit still sends all four keys', async () => {
		mount(TRIP);
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove start location' }));
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(update.mock.calls[0]?.[1]).toMatchObject({
			startLatE6: null,
			startLngE6: null,
			endLatE6: 11_000_000,
			endLngE6: 21_000_000
		});
	});

	test('a new trip pinned before a delete is logged without its points or place names', async () => {
		mount();
		await fireEvent.click(await screen.findByRole('button', { name: 'Add end location' }));
		await screen.findByText('End pinned');
		await fireEvent.input(document.getElementById('trip-start')!, { target: { value: '100' } });
		await fireEvent.input(document.getElementById('trip-end')!, { target: { value: '120' } });
		await fireEvent.input(document.getElementById('trip-end-loc')!, { target: { value: 'Depot' } });
		markLocationsCleared('u1', true);
		await submit();
		await waitFor(() => expect(create).toHaveBeenCalledOnce());
		const sent = create.mock.calls[0]?.[0];
		expect(sent).not.toHaveProperty('endLatE6');
		expect(sent?.endLocation).toBeUndefined();
	});

	test('an edit opened before a delete sends no points and clears the place names', async () => {
		mount({ ...TRIP, startLocation: 'Home', endLocation: 'Depot' });
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove start location' }));
		markLocationsCleared('u1', true);
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		const sent = update.mock.calls[0]?.[1];
		expect(sent).not.toHaveProperty('endLatE6');
		expect(sent).toMatchObject({ startLocation: null, endLocation: null });
	});

	test('a form opened well after a delete keeps what is picked in it', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
		markLocationsCleared('u1', true);
		vi.setSystemTime(new Date('2026-03-01T10:05:00Z'));
		mount(TRIP);
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove start location' }));
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(update.mock.calls[0]?.[1]).toMatchObject({ startLatE6: null, endLatE6: 11_000_000 });
	});

	test('an edit of a trip listed before a delete sends none of its old location, even opened later', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const listedAt = new Date('2026-03-01T10:00:00Z').getTime();
		vi.setSystemTime(listedAt + 1000);
		markLocationsCleared('u1', true);
		vi.setSystemTime(listedAt + 5 * 60_000);
		mount({ ...TRIP, startLocation: 'Home', endLocation: 'Depot' }, listedAt);
		await fireEvent.click(await screen.findByRole('button', { name: 'Remove start location' }));
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		const sent = update.mock.calls[0]?.[1];
		expect(sent).not.toHaveProperty('endLatE6');
		expect(sent).toMatchObject({ startLocation: null, endLocation: null });
	});

	test('a list reload while the edit is open does not move its cut-off', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const listedAt = new Date('2026-03-01T10:00:00Z').getTime();
		vi.setSystemTime(listedAt + 1000);
		markLocationsCleared('u1', true);
		vi.setSystemTime(listedAt + 5 * 60_000);
		const { rerender } = render(TripForm, {
			props: {
				open: true,
				vehicles: [CAMRY],
				trip: { ...TRIP, startLocation: 'Home', endLocation: 'Depot' },
				onSaved: vi.fn(),
				listedAt
			}
		});
		await screen.findByRole('button', { name: 'Remove start location' });
		await rerender({ listedAt: listedAt + 5 * 60_000 });
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(update.mock.calls[0]?.[1]).toMatchObject({ startLocation: null, endLocation: null });
	});

	test('a delete without place names keeps them on an edit', async () => {
		mount({ ...TRIP, startLocation: 'Home' });
		await screen.findByRole('button', { name: 'Remove start location' });
		markLocationsCleared('u1', false);
		await submit();
		await waitFor(() => expect(update).toHaveBeenCalledOnce());
		expect(update.mock.calls[0]?.[1]).toMatchObject({ startLocation: 'Home' });
	});

	test('the points follow the server’s canEditLocation, not the trip’s owner', async () => {
		const { userId: _userId, ...shared } = TRIP;
		mount(shared);
		await screen.findByText('Start pinned');

		cleanup();
		mount({ ...TRIP, canEditLocation: false });
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(screen.queryByTestId('trip-points')).toBeNull();
	});
});
