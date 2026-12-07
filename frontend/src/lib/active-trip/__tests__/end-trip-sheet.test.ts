import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { flushSync } from 'svelte';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { LocalTrip } from '../trip-queue.ts';
import { fake } from './end-sheet-fixture.svelte.ts';

vi.mock('../active-trip.svelte.ts', async () => ({
	activeTrip: (await import('./end-sheet-fixture.svelte.ts')).fake
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: { locationEnabled: false },
		unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
	}
}));

import EndTripSheet from '../EndTripSheet.svelte';

const TRIP: LocalTrip = {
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

async function typeAndReopen(problem: string | null) {
	render(EndTripSheet, { side: 'bottom' });
	await fireEvent.input(await screen.findByLabelText('End odometer *'), {
		target: { value: '1050' }
	});
	await fireEvent.input(screen.getByLabelText('Notes (optional)'), {
		target: { value: 'Client visit' }
	});
	fake.endOpen = false;
	flushSync();
	fake.endProblem = problem;
	fake.endOpen = true;
	flushSync();
}

beforeEach(() => {
	fake.trip = TRIP;
	fake.endOpen = true;
	fake.endProblem = null;
});

afterEach(cleanup);

describe('EndTripSheet', () => {
	test('reopened after the server refused the end, it keeps what was typed', async () => {
		await typeAndReopen('The reading is below an earlier entry.');

		expect(await screen.findByLabelText('End odometer *')).toHaveValue(1050);
		expect(screen.getByLabelText('Notes (optional)')).toHaveValue('Client visit');
		expect(screen.getByText(/The reading is below an earlier entry/)).toBeInTheDocument();
	});

	test('opened again normally, it starts fresh', async () => {
		await typeAndReopen(null);

		expect(await screen.findByLabelText('End odometer *')).toHaveValue(1000);
		expect(screen.getByLabelText('Notes (optional)')).toHaveValue('');
	});
});
