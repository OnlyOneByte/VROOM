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
		autoCheckin: 'off' as string,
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
	activeTrip.autoCheckin = 'off';
});

describe('ActiveTripBanner', () => {
	test('says when automatic check-ins are live, and when they stopped', () => {
		activeTrip.trip = { ...TRIP };
		activeTrip.autoCheckin = 'live';
		const { unmount } = render(ActiveTripBanner);
		expect(screen.getByTestId('active-trip-auto')).toHaveTextContent('Checking in automatically');
		expect(screen.getByTestId('active-trip-auto')).toHaveClass(
			'forced-colors:bg-[CanvasText]',
			'forced-colors:forced-color-adjust-none'
		);
		expect(screen.queryByTestId('active-trip-auto-blocked')).toBeNull();
		unmount();

		activeTrip.autoCheckin = 'blocked';
		render(ActiveTripBanner);
		expect(screen.queryByTestId('active-trip-auto')).toBeNull();
		expect(screen.getByTestId('active-trip-auto-blocked')).toHaveTextContent(
			"Automatic check-ins stopped: this browser isn't sharing your location."
		);
	});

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

	test('a refused trip still running offers Try again in place of Check in, and End in the menu', async () => {
		activeTrip.trip = { ...TRIP, refused: 'A trip is already in progress.' };
		render(ActiveTripBanner);

		expect(screen.getByTestId('active-trip-refused')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Check in' })).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
		expect(activeTrip.retry).toHaveBeenCalledOnce();
		await fireEvent.click(screen.getByRole('button', { name: 'Trip actions' }));
		expect(await screen.findByRole('button', { name: 'End trip' })).toBeInTheDocument();
	});

	test('a running trip offers Check in and no Try again', () => {
		activeTrip.trip = { ...TRIP };
		render(ActiveTripBanner);

		expect(screen.getByRole('button', { name: 'Check in' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
		expect(screen.queryByTestId('active-trip-refused')).toBeNull();
	});
});
