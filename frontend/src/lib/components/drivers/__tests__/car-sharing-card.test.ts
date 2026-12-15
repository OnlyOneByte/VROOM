import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { Driver, Vehicle } from '#lib/types/index.ts';
import {
	cacheVehicles,
	currentOfflineQueueOwner,
	loadCachedVehicles,
	setOfflineQueueOwner
} from '#lib/utils/offline-storage.ts';

const list = vi.fn<(vehicleId: string) => Promise<Driver[] | null>>();
const setCarShare = vi.fn<(vehicleId: string, enabled: boolean) => Promise<unknown>>();

vi.mock('#lib/services/driver-api.ts', () => ({
	driverApi: {
		list: (vehicleId: string) => list(vehicleId),
		setCarShare: (vehicleId: string, enabled: boolean) => setCarShare(vehicleId, enabled),
		rules: async () => ({ running: { kind: 'distance' }, ownership: { kind: 'payer' } })
	}
}));

import { authStore } from '#lib/stores/auth.svelte.ts';
import CarSharingCard from '../CarSharingCard.svelte';

const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0));
};

afterEach(() => {
	cleanup();
	list.mockReset();
	setOfflineQueueOwner(null);
	localStorage.clear();
});

describe('CarSharingCard', () => {
	test('loads the drivers once and lists guests with their actions', async () => {
		list.mockResolvedValue([
			{ id: 'd-1', guest: false, name: 'Sam', color: 'chart-1', archived: false },
			{ id: 'd-2', guest: true, name: 'Riley', color: 'chart-3', archived: false }
		]);
		render(CarSharingCard, { props: { vehicleId: 'car', enabled: true } });
		await settle();
		expect(list).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('button', { name: 'Rename Riley' })).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Rename Sam' })).toBeNull();
		const swatches = screen
			.getByRole('list', { name: 'Drivers' })
			.querySelectorAll('li > span[aria-hidden="true"]');
		expect(swatches).toHaveLength(2);
		for (const swatch of swatches) {
			expect(swatch).toHaveClass('forced-colors:forced-color-adjust-none');
		}
	});

	test('a failed load says so and can be retried', async () => {
		list.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
		render(CarSharingCard, { props: { vehicleId: 'car', enabled: true } });
		await settle();
		expect(screen.getByRole('alert').textContent).toContain("Couldn't load the drivers");
		expect(screen.getByRole('alert').textContent).toContain('Offline.');
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('turning car sharing on updates the cached car, so the driver chip appears at once', async () => {
		list.mockResolvedValue([]);
		setOfflineQueueOwner('u-owner');
		cacheVehicles([{ id: 'car', carShareEnabled: false } as Vehicle], currentOfflineQueueOwner());
		render(CarSharingCard, { props: { vehicleId: 'car', enabled: false } });
		await settle();
		await fireEvent.click(screen.getByRole('switch'));
		await settle();
		expect(setCarShare).toHaveBeenCalledWith('car', true);
		expect(loadCachedVehicles().find(v => v.id === 'car')).toMatchObject({
			carShareEnabled: true,
			carShare: { enabled: true }
		});
	});

	test('only the signed-in account’s own row says “you”, and nobody does before the account is known', async () => {
		list.mockResolvedValue([
			{ id: 'd-me', userId: 'u-me', guest: false, name: 'Alex', color: 'chart-1', archived: false },
			{ id: 'd-sam', guest: false, name: 'Sam', color: 'chart-2', archived: false }
		]);
		render(CarSharingCard, { props: { vehicleId: 'car', enabled: true } });
		await settle();
		expect(screen.queryByText(/· you/)).toBeNull();
		cleanup();

		authStore.setUser({
			id: 'u-me',
			email: 'me@example.com',
			displayName: 'Alex',
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z'
		});
		try {
			render(CarSharingCard, { props: { vehicleId: 'car', enabled: true } });
			await settle();
			expect(screen.getAllByText(/· you/)).toHaveLength(1);
			expect(screen.getByText(/· you/).parentElement?.textContent).toContain('Alex');
		} finally {
			authStore.clearUser();
		}
	});

	test('with car sharing off it asks for nothing', async () => {
		render(CarSharingCard, { props: { vehicleId: 'car', enabled: false } });
		await settle();
		expect(list).not.toHaveBeenCalled();
	});
});
