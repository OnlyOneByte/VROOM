import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

const { activeTrip } = vi.hoisted(() => ({
	activeTrip: {
		trip: null as Record<string, unknown> | null,
		elapsedMs: 0,
		gpsDistanceM: 0,
		waiting: false,
		checkingIn: false,
		canCheckIn: true,
		keepAwake: false,
		endOpen: false,
		discardOpen: false,
		retry: vi.fn(),
		checkIn: vi.fn(),
		setKeepAwake: vi.fn()
	}
}));

vi.mock('../active-trip.svelte.ts', () => ({ activeTrip }));

import ActiveTripBanner from '../ActiveTripBanner.svelte';

const TRIP = {
	clientId: 'c1',
	serverId: null,
	vehicleName: 'Civic',
	distanceUnit: 'miles',
	startedAt: '2026-12-01T09:00:00.000Z',
	points: [],
	end: null,
	discarded: false
};

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('ActiveTripBanner', () => {
	test('a trip the server refused says why and offers Try again and Discard', async () => {
		activeTrip.trip = {
			...TRIP,
			end: { endOdometer: 10 },
			refused: 'A trip is already in progress.'
		};
		render(ActiveTripBanner);

		expect(screen.getByTestId('active-trip-refused')).toHaveTextContent(
			'Not synced. A trip is already in progress.'
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(activeTrip.retry).toHaveBeenCalledOnce();
		await fireEvent.click(screen.getByRole('button', { name: 'Discard trip' }));
		expect(activeTrip.discardOpen).toBe(true);
	});

	test('a running trip offers Check in and no Try again', () => {
		activeTrip.trip = { ...TRIP };
		render(ActiveTripBanner);

		expect(screen.getByRole('button', { name: 'Check in' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
		expect(screen.queryByTestId('active-trip-refused')).toBeNull();
	});
});
