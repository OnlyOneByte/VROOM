import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { clearQueuedLocations, deleteAll, showError, showSuccess } = vi.hoisted(() => ({
	clearQueuedLocations: vi.fn<(labels: boolean) => Promise<boolean>>(),
	deleteAll: vi.fn<(options: { labels: boolean }) => Promise<unknown>>(),
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>()
}));

vi.mock('#lib/utils/offline-storage.ts', () => ({ clearQueuedLocations }));
vi.mock('#lib/services/location-api.ts', () => ({ locationApi: { deleteAll } }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showError, showSuccess } }));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: async () => [], getCatalog: async () => [] }
}));
vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: { getSettings: async () => ({ providerDefaults: {} }) }
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: { locationEnabled: true, locationPrecision: 'exact', locationAutoTag: false },
		error: null,
		load: vi.fn(() => Promise.resolve()),
		update: vi.fn(() => Promise.resolve())
	}
}));

import LocationSection from '../LocationSection.svelte';

beforeEach(() => {
	clearQueuedLocations.mockReset();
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
		await waitFor(() =>
			expect(card).toHaveTextContent('Add one to see names for places you pin.')
		);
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
			return { expenses: 2, odometer: 1, trips: 0 };
		});
		await deleteEverything();
		await waitFor(() =>
			expect(showSuccess).toHaveBeenCalledWith('Location data removed from 3 entries')
		);
		expect(clearQueuedLocations).toHaveBeenCalledWith(true);
		expect(deleteAll).toHaveBeenCalledWith({ labels: true });
		expect(order).toEqual(['queue', 'server']);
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
