import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '#lib/services/api-client.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { clearOfflineCaches } from '#lib/utils/offline-owner.ts';
import { authStore } from '../auth.svelte';

const savedWhileWanted = vi.hoisted(() => [] as string[]);
const finishRead = vi.hoisted(() => ({ current: () => {} }));

vi.mock('#lib/utils/push.ts', () => ({ releasePushForSignOut: () => Promise.resolve(null) }));
vi.mock('#lib/utils/read-cache.ts', () => ({
	keepRead: (_owner: string, url: string, _body: unknown, stillWanted: () => boolean) => {
		if (stillWanted()) savedWhileWanted.push(url);
		return Promise.resolve();
	},
	clearReadCache: () => Promise.resolve(),
	savedRead: () => Promise.resolve(undefined)
}));
vi.mock('#lib/utils/device-data.ts', () => ({
	removeDeviceData: async (owner: string) => {
		clearOfflineCaches(owner);
		finishRead.current();
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const json = (data: unknown) => ({
	ok: true,
	status: 200,
	headers: new Headers({ 'content-type': 'application/json' }),
	json: () => Promise.resolve({ success: true, data })
});

describe('sign-out and the offline read cache', () => {
	it('stops cache writes before device data is cleared', async () => {
		authStore.setUser({
			id: '1',
			email: 'test@example.com',
			displayName: 'Test User',
			createdAt: '2024-01-01T00:00:00Z',
			updatedAt: '2024-01-01T00:00:00Z'
		});
		mockFetch.mockImplementation((url: string) =>
			String(url).includes('/auth/logout')
				? Promise.resolve(json(null))
				: new Promise(resolve => (finishRead.current = () => resolve(json([{ id: 'v1' }]))))
		);
		const read = apiClient.get('/vehicles');

		await authStore.logout();
		await read;
		await new Promise(resolve => setTimeout(resolve, 20));

		expect(authStore.isAuthenticated).toBe(false);
		expect(savedWhileWanted).toEqual([]);
	});

	it('leaves no vehicle list on the device after sign-out', async () => {
		authStore.setUser({
			id: '2',
			email: 'test@example.com',
			displayName: 'Test User',
			createdAt: '2024-01-01T00:00:00Z',
			updatedAt: '2024-01-01T00:00:00Z'
		});
		mockFetch.mockImplementation((url: string) =>
			String(url).includes('/auth/logout')
				? Promise.resolve(json(null))
				: new Promise(resolve => (finishRead.current = () => resolve(json([{ id: 'v1' }]))))
		);
		const read = vehicleApi.getVehicles();

		await authStore.logout();
		await read;

		expect(authStore.isAuthenticated).toBe(false);
		expect(localStorage.getItem('vroom_offline_vehicles:2')).toBeNull();
	});
});
