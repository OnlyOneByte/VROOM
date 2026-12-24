import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import type { LocalTrip } from '#lib/active-trip/trip-queue.ts';
import type { User } from '#lib/types/index.ts';

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL('http://localhost/analytics') };
	},
	updated: { current: false, check: vi.fn() }
}));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	afterNavigate: vi.fn(),
	beforeNavigate: vi.fn()
}));
vi.mock('virtual:pwa-info', () => ({ pwaInfo: undefined }));
vi.mock('#lib/utils/reminder-helpers.ts', () => ({ maybeTriggerRecurringExpenses: vi.fn() }));

const loadHost = vi.hoisted(() => vi.fn());
vi.mock('#lib/active-trip/host.ts', () => ({ loadHost }));
loadHost.mockImplementation(() => import('#lib/active-trip/ActiveTripHost.svelte'));

const alice: User = {
	id: 'alice',
	email: 'alice@example.com',
	displayName: 'Alice',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

const DRAFT = {
	id: 'draft-1',
	vehicleId: 'car-1',
	startOdometer: 100,
	purpose: 'personal',
	startedAt: '2026-12-01T09:00:00.000Z',
	startLocation: null,
	startLatE6: null,
	startLngE6: null,
	note: null,
	clientId: 'c1',
	canEnd: true
};

const LOCAL: LocalTrip = {
	clientId: 'c1',
	serverId: 'draft-1',
	vehicleId: 'car-1',
	vehicleName: 'Civic',
	distanceUnit: 'miles',
	startOdometer: 100,
	purpose: 'personal',
	startedAt: '2026-12-01T09:00:00.000Z',
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false
};

let drafts: unknown[] = [];
const json = (data: unknown) =>
	new Response(JSON.stringify({ success: true, data }), {
		status: 200,
		headers: { 'content-type': 'application/json' }
	});
const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
	const url = String(input);
	if (url.includes('/auth/me')) return json({ user: alice, session: { expiresAt: '2099-01-01' } });
	if (url.includes('/trips/active')) return json(drafts);
	return json([]);
});
global.fetch = mockFetch as typeof fetch;
const windowEvents = new EventTarget();
window.addEventListener = windowEvents.addEventListener.bind(windowEvents);
window.removeEventListener = windowEvents.removeEventListener.bind(windowEvents);
window.dispatchEvent = windowEvents.dispatchEvent.bind(windowEvents);

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { tripQueueStore } = await import('#lib/active-trip/trip-queue-db.ts');
const Layout = (await import('../+layout.svelte')).default;
const { activeTrip } = await import('#lib/active-trip/active-trip.svelte.ts');
const tripInit = vi.spyOn(activeTrip, 'init');

const pageContent = createRawSnippet(() => ({ render: () => '<p>Page content</p>' }));
const askedForTrips = () =>
	mockFetch.mock.calls.filter(([input]) => String(input).includes('/trips/active')).length;

beforeEach(async () => {
	cleanup();
	globalThis.indexedDB = new IDBFactory();
	drafts = [];
	loadHost.mockClear();
	mockFetch.mockClear();
	authStore.clearUser();
	localStorage.clear();
	activeTrip.reset();
});

afterEach(async () => {
	try {
		await Promise.all(loadHost.mock.results.map(({ value }) => value));
		await act();
		await Promise.all(tripInit.mock.results.map(({ value }) => value));
	} finally {
		tripInit.mockClear();
		activeTrip.reset();
	}
});

function signIn() {
	localStorage.setItem('vroom_last_user', JSON.stringify(alice));
	render(Layout, { children: pageContent });
}

describe('the trip-in-progress host loads only when there is a trip', () => {
	it('with no trip anywhere, asks the server once and never loads the host', async () => {
		signIn();

		await waitFor(() => expect(askedForTrips()).toBe(1));
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(screen.getByText('Page content')).toBeInTheDocument();
		expect(loadHost).not.toHaveBeenCalled();
		expect(screen.queryByRole('region', { name: 'Trip in progress' })).toBeNull();
	});

	it('with a trip running, loads the host and shows the banner', async () => {
		drafts = [DRAFT];
		await tripQueueStore('alice').update(() => LOCAL);
		signIn();

		expect(await screen.findByLabelText('Trip in progress')).toBeInTheDocument();
		expect(loadHost).toHaveBeenCalledTimes(1);
	});

	it('with an ended trip still waiting to sync on this device, loads the host to send it', async () => {
		const ended = { endOdometer: 120, tripDate: '2026-12-01', endedAt: '2026-12-01T10:00:00.000Z' };
		await tripQueueStore('alice').update(() => ({ ...LOCAL, end: ended }));
		signIn();

		await waitFor(() => expect(loadHost).toHaveBeenCalledTimes(1));
	});

	it('with a trip only on the server, still loads the host', async () => {
		drafts = [DRAFT];
		signIn();

		await waitFor(() => expect(loadHost).toHaveBeenCalledTimes(1));
	});

	it('loads the host when a trip is started mid-session, and opens the start sheet', async () => {
		signIn();
		await waitFor(() => expect(askedForTrips()).toBe(1));
		expect(loadHost).not.toHaveBeenCalled();

		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);

		await waitFor(() => expect(loadHost).toHaveBeenCalledTimes(1));
		expect(await screen.findByText('Start a trip')).toBeInTheDocument();
	});
});
