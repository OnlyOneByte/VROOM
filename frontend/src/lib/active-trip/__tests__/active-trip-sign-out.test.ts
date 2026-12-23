import { describe, expect, test, vi } from 'vitest';
import { flushSync } from 'svelte';
import type { LocalTrip } from '../trip-queue.ts';
import { auth } from './auth-fixture.svelte.ts';

const { stored, hold } = vi.hoisted(() => ({
	stored: { current: null as LocalTrip | null },
	hold: { current: null as Promise<void> | null }
}));

vi.mock('#lib/services/active-trip-api.ts', () => ({
	activeTripApi: { list: vi.fn(async () => [{ id: 'd1', clientId: 'c1', canEnd: true }]) }
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles: vi.fn() } }));
vi.mock('../trip-queue-db.ts', () => ({
	hasTripQueueDb: () => true,
	tripQueueStore: () => ({
		read: async () => {
			await hold.current;
			return stored.current;
		},
		update: async (change: (s: LocalTrip | null) => LocalTrip | null | undefined) => {
			await hold.current;
			const next = change(stored.current);
			if (next !== undefined) stored.current = next;
			return stored.current;
		}
	})
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showError: vi.fn() }
}));
vi.mock('#lib/stores/auth.svelte.ts', async () => ({
	authStore: (await import('./auth-fixture.svelte.ts')).auth
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: { locationEnabled: false },
		unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
	}
}));

import { activeTrip } from '../active-trip.svelte.ts';

function savedTrip(): LocalTrip {
	return {
		clientId: 'c1',
		serverId: 'd1',
		vehicleId: 'car-1',
		vehicleName: 'Civic',
		distanceUnit: 'miles',
		startOdometer: 1000,
		purpose: 'business',
		startedAt: '2026-12-01T09:00:00.000Z',
		points: [],
		sentPoints: 0,
		end: null,
		discarded: false
	};
}

describe('activeTrip and the signed-in account', () => {
	test('keeps the trip while signed in, and forgets it and stops listening on sign-out', async () => {
		auth.user = { id: 'u1' };
		stored.current = savedTrip();
		await activeTrip.init('u1');
		flushSync();
		expect(activeTrip.trip).not.toBeNull();

		auth.user = null;
		flushSync();

		expect(activeTrip.trip).toBeNull();
		expect(stored.current).not.toBeNull();
		expect(vi.mocked(window.removeEventListener)).toHaveBeenCalledWith(
			'online',
			expect.any(Function)
		);
	});

	test('a save still running at sign-out does not bring the trip back', async () => {
		auth.user = { id: 'u1' };
		stored.current = savedTrip();
		await activeTrip.init('u1');
		flushSync();
		expect(activeTrip.trip).not.toBeNull();

		let release = () => {};
		hold.current = new Promise<void>(resolve => (release = resolve));
		const saving = activeTrip.retry();
		auth.user = null;
		flushSync();
		release();
		await saving;
		hold.current = null;

		expect(activeTrip.trip).toBeNull();
	});

	test('a refresh still reading at sign-out does not bring the trip back', async () => {
		auth.user = { id: 'u1' };
		stored.current = savedTrip();
		await activeTrip.init('u1');
		flushSync();
		expect(activeTrip.trip).not.toBeNull();

		let release = () => {};
		hold.current = new Promise<void>(resolve => (release = resolve));
		const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
		document.dispatchEvent(new Event('visibilitychange'));
		auth.user = null;
		flushSync();
		release();
		await hold.current;
		await Promise.resolve();
		hold.current = null;
		visible.mockRestore();

		expect(activeTrip.trip).toBeNull();
	});
});
