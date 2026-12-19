import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const {
	clearQueuedLocations,
	clearQueuedReadingLocations,
	clearLocations,
	deleteAll,
	showError,
	showSuccess,
	mark
} = vi.hoisted(() => ({
	clearQueuedReadingLocations: vi.fn(async (_owner: string, _labels: boolean) => undefined),
	clearQueuedLocations: vi.fn<(labels: boolean) => Promise<boolean>>(),
	clearLocations: vi.fn<(account: string, labels: boolean) => Promise<boolean>>(),
	deleteAll: vi.fn<(options: { labels: boolean }) => Promise<unknown>>(),
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>(),
	mark: vi.fn<(account: string, labels: boolean) => void>()
}));

vi.mock('#lib/location/location-cleared.ts', () => ({ markLocationsCleared: mark }));
vi.mock('#lib/utils/sync/expense-outbox.ts', () => ({ clearQueuedLocations }));
vi.mock('#lib/utils/sync/odometer-outbox.ts', () => ({ clearQueuedReadingLocations }));
vi.mock('#lib/services/location-api.ts', () => ({ locationApi: { deleteAll } }));
vi.mock('#lib/active-trip/events.ts', () => ({
	loadActiveTrip: async () => ({ activeTrip: { clearLocations } })
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-1' } } }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showError, showSuccess } }));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: async () => [], getCatalog: async () => [] }
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: {
			locationEnabled: true,
			locationPrecision: 'exact',
			locationAutoTag: false,
			unitPreferences: { distanceUnit: 'kilometers' }
		},
		error: null,
		load: vi.fn(() => Promise.resolve()),
		ensureLoaded: vi.fn(() => Promise.resolve({ providerDefaults: {} })),
		update: vi.fn(() => Promise.resolve())
	}
}));

import LocationSection from '../LocationSection.svelte';

beforeEach(() => {
	clearQueuedLocations.mockReset();
	clearLocations.mockReset();
	clearLocations.mockResolvedValue(true);
	mark.mockReset();
	deleteAll.mockReset();
	showError.mockReset();
	showSuccess.mockReset();
});

afterEach(cleanup);

async function deleteEverything() {
	render(LocationSection);
	await fireEvent.click(screen.getByRole('button', { name: 'Delete all location data' }));
	await fireEvent.click(screen.getByRole('checkbox', { name: 'Also clear place names you typed' }));
	await fireEvent.click(screen.getByRole('button', { name: 'Delete points' }));
}

describe('LocationSection', () => {
	test('offers a place finder next to the location settings', async () => {
		render(LocationSection);
		const card = await screen.findByRole('region', { name: 'Place finder' });
		await waitFor(() => expect(card).toHaveTextContent('Add one to see names for places you pin.'));
		expect(screen.getByRole('button', { name: 'Add place finder' })).toBeInTheDocument();
	});

	test('says that points on vehicles you lost access to stay with their owner', async () => {
		render(LocationSection);
		await fireEvent.click(screen.getByRole('button', { name: 'Delete all location data' }));
		expect(await screen.findByRole('alertdialog')).toHaveTextContent(
			"Points you added to vehicles you no longer have access to stay with each vehicle's owner."
		);
	});
});

describe('LocationSection delete all', () => {
	test('clears queued entries on this device before the account', async () => {
		const order: string[] = [];
		clearQueuedLocations.mockImplementation(async () => {
			order.push('queue');
			return true;
		});
		deleteAll.mockImplementation(async () => {
			order.push('server');
			return { expenses: 2, odometer: 1, trips: 0, drafts: 0, checkins: 0 };
		});
		await deleteEverything();
		await waitFor(() =>
			expect(showSuccess).toHaveBeenCalledWith('Location data removed from 3 entries')
		);
		expect(clearQueuedLocations).toHaveBeenCalledWith(true);
		expect(deleteAll).toHaveBeenCalledWith({ labels: true });
		expect(order).toEqual(['queue', 'server']);
	});

	test('counts the trip in progress and its check-ins among what was removed', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		deleteAll.mockResolvedValue({ expenses: 0, odometer: 0, trips: 0, drafts: 1, checkins: 2 });
		await deleteEverything();
		await waitFor(() =>
			expect(showSuccess).toHaveBeenCalledWith('Location data removed from 3 entries')
		);
	});

	test('clears locations from odometer readings waiting to sync too', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		deleteAll.mockResolvedValue({ expenses: 0, odometer: 1, trips: 0 });
		await deleteEverything();
		await waitFor(() => expect(showSuccess).toHaveBeenCalled());
		expect(clearQueuedReadingLocations).toHaveBeenCalledWith('user-1', true);
	});

	test('says so when the queued readings could not be cleared', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		clearQueuedReadingLocations.mockRejectedValueOnce(new Error('full'));
		deleteAll.mockResolvedValue({ expenses: 0, odometer: 1, trips: 0 });
		await deleteEverything();
		await waitFor(() => expect(showError).toHaveBeenCalled());
		expect(showSuccess).not.toHaveBeenCalled();
	});

	test('clears the trip in progress on this device too', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		deleteAll.mockResolvedValue({ expenses: 0, odometer: 0, trips: 1 });
		await deleteEverything();
		await waitFor(() => expect(showSuccess).toHaveBeenCalled());
		expect(clearLocations).toHaveBeenCalledWith('user-1', true);
		expect(clearLocations.mock.invocationCallOrder[0]).toBeLessThan(
			deleteAll.mock.invocationCallOrder[0] ?? 0
		);
	});

	test('tells open forms about the delete when it starts and again once the account is cleared', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		deleteAll.mockResolvedValue({ expenses: 1, odometer: 0, trips: 0 });
		await deleteEverything();
		await waitFor(() => expect(showSuccess).toHaveBeenCalled());
		expect(mark.mock.calls).toEqual([
			['user-1', true],
			['user-1', true]
		]);
		const [first, second] = mark.mock.invocationCallOrder;
		expect(first).toBeLessThan(clearQueuedLocations.mock.invocationCallOrder[0] ?? 0);
		expect(second).toBeGreaterThan(deleteAll.mock.invocationCallOrder[0] ?? Infinity);
	});

	test('warns when the trip in progress could not be cleared', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		clearLocations.mockResolvedValue(false);
		deleteAll.mockResolvedValue({ expenses: 1, odometer: 0, trips: 0 });
		await deleteEverything();
		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				'Location data was deleted, but entries waiting to sync on this device still have it. Try again.'
			)
		);
	});

	test('says the device queue was cleared when the account delete fails', async () => {
		clearQueuedLocations.mockResolvedValue(true);
		deleteAll.mockRejectedValue(new Error('Network down'));
		await deleteEverything();
		await waitFor(() => expect(showError).toHaveBeenCalledOnce());
		expect(showError.mock.calls[0]?.[0]).toMatch(
			/^Entries waiting to sync on this device no longer have location data, but it couldn't be deleted from your account\./
		);
	});

	test('warns when the device queue could not be cleared', async () => {
		clearQueuedLocations.mockResolvedValue(false);
		deleteAll.mockResolvedValue({ expenses: 1, odometer: 0, trips: 0 });
		await deleteEverything();
		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				'Location data was deleted, but entries waiting to sync on this device still have it. Try again.'
			)
		);
		expect(showSuccess).not.toHaveBeenCalled();
	});
});
