import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { signInAsDemo } from '../../../test-utils/demo-user';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { PaginatedResponse, Trip, TripSummary, Vehicle } from '#lib/types/index.ts';
import type { TripListFilters } from '#lib/services/trip-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { cachedReads } from '#lib/stores/offline.svelte.ts';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

let formProps: Record<string, unknown> = {};
vi.mock('#lib/components/trips/TripForm.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		formProps = props;
	}
}));

let detailProps: Record<string, unknown> = {};
vi.mock('#lib/components/trips/TripDetailSheet.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		detailProps = props;
	}
}));

const list = vi.fn<(filters?: TripListFilters) => Promise<PaginatedResponse<Trip>>>();
const getSummary = vi.fn<() => Promise<TripSummary>>();
const deleteTrip = vi.fn<(id: string, keepOdometer?: boolean) => Promise<void>>();
const getVehicles = vi.fn<(opts?: { includeShared?: boolean }) => Promise<Vehicle[]>>();

vi.mock('#lib/services/trip-api.ts', () => ({
	tripApi: {
		list: (filters?: TripListFilters) => list(filters),
		getSummary: () => getSummary(),
		delete: (id: string, keepOdometer?: boolean) => deleteTrip(id, keepOdometer)
	}
}));

const openStart = vi.fn<(vehicles: Vehicle[]) => void>();
vi.mock('#lib/active-trip/events.ts', () => ({
	TRIP_SAVED_EVENT: 'vroom:trip-saved',
	loadActiveTrip: async () => ({ activeTrip: { openStart } })
}));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: (opts?: { includeShared?: boolean }) => getVehicles(opts) }
}));

import Page from '../+page.svelte';

const CAMRY = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	nickname: 'Daily',
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
} as Vehicle;

const CIVIC = {
	...CAMRY,
	id: 'v2',
	make: 'Honda',
	model: 'Civic',
	year: 2019,
	nickname: undefined,
	unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' }
} as Vehicle;

const SUMMARY: TripSummary = {
	tripCount: 2,
	totalDistance: 1234,
	distanceByPurpose: { business: 900, personal: 334, commute: 0, other: 0 },
	averageTripDistance: 617.4,
	businessDistance: 900,
	businessMileageValue: 603,
	rate: 0.67
};

function trip(overrides: Partial<Trip> = {}): Trip {
	return {
		id: 't1',
		vehicleId: 'v1',
		startOdometer: 1000,
		endOdometer: 1042,
		purpose: 'business',
		tripDate: '2026-11-10',
		startLocation: null,
		endLocation: null,
		note: null,
		canEdit: true,
		canDelete: true,
		createdAt: '2026-11-10T12:00:00.000Z',
		updatedAt: '2026-11-10T12:00:00.000Z',
		...overrides
	};
}

function tripPage(trips: Trip[], totalCount = trips.length): PaginatedResponse<Trip> {
	return {
		data: trips,
		pagination: { totalCount, limit: 100, offset: 0, hasMore: trips.length < totalCount }
	};
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise(resolve => setTimeout(resolve, 0));
	}
}

function cardText(id: string): string {
	return screen.getByTestId(`trip-card-${id}`).textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

async function openTrip(name = 'Trip'): Promise<void> {
	await fireEvent.click(screen.getByRole('button', { name }));
	await waitFor(() => expect(detailProps['open']).toBe(true));
}

async function fromSheet(action: 'onEdit' | 'onDelete', name = 'Trip'): Promise<void> {
	await openTrip(name);
	(detailProps[action] as () => void)();
	await settle();
}

let notify: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	vi.clearAllMocks();
	formProps = {};
	detailProps = {};
	list.mockResolvedValue(tripPage([]));
	getSummary.mockResolvedValue(SUMMARY);
	getVehicles.mockResolvedValue([CAMRY, CIVIC]);
	deleteTrip.mockResolvedValue();
	notify = vi.spyOn(appStore, 'addNotification').mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	cleanup();
	notify.mockRestore();
});

describe('trips page load states', () => {
	test('saved trips show under the saved-data notice, and a retry clears it', async () => {
		list.mockImplementation(async () => {
			if (cachedReads.shown) cachedReads.note(Date.UTC(2026, 0, 2, 9, 30));
			return tripPage([trip()]);
		});
		render(Page);
		await settle();

		const notice = screen.getByTestId('cached-data-notice');
		expect(notice).toHaveTextContent('Showing what this device saved');
		expect(screen.getByTestId('trip-card-t1')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load trips")).toBeNull();

		list.mockResolvedValue(tripPage([trip()]));
		await fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
		await settle();

		expect(list).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('cached-data-notice')).toBeNull();
	});

	test('shows skeletons while loading', async () => {
		list.mockReturnValue(new Promise(() => {}));
		const { container } = render(Page);
		await settle();

		expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(5);
		expect(list).toHaveBeenCalledWith({ limit: 100 });
	});

	test('a load failure shows one inline error with no toast, and Retry reloads', async () => {
		list.mockRejectedValueOnce(new ApiError('SQLITE_BUSY: database is locked', 500));
		list.mockResolvedValueOnce(tripPage([trip()]));
		render(Page);
		await settle();

		expect(screen.getByText("Couldn't load trips")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.queryByText(/SQLITE_BUSY/)).toBeNull();
		expect(notify).not.toHaveBeenCalled();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();

		expect(list).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId('trip-card-t1')).toBeInTheDocument();
	});

	test('a non-Error failure uses the generic message', async () => {
		getVehicles.mockRejectedValueOnce('boom');
		render(Page);
		await settle();

		expect(screen.getByText("Couldn't load trips")).toBeInTheDocument();
		expect(screen.getByText(UNEXPECTED_FAILURE_MESSAGE)).toBeInTheDocument();
	});

	test('no trips shows the empty state and Log trip opens the form', async () => {
		render(Page);
		await settle();

		expect(screen.getByText('No trips yet')).toBeInTheDocument();
		expect(formProps).toEqual({});
		await fireEvent.click(screen.getByRole('button', { name: 'Log trip' }));

		await waitFor(() => expect(formProps['open']).toBe(true));
		expect(formProps['trip']).toBeNull();
	});

	test('with no vehicles the empty state asks for a vehicle first and links to Add vehicle', async () => {
		getVehicles.mockResolvedValue([]);
		render(Page);
		await settle();

		expect(screen.getByText('Add a vehicle first')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Add vehicle' })).toHaveAttribute(
			'href',
			'/vehicles/new'
		);
		expect(screen.queryByRole('button', { name: 'Log trip' })).toBeNull();
		expect(screen.queryByText('No trips yet')).toBeNull();
	});
});

describe('trips page list', () => {
	test('shows the API summary figures', async () => {
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		const card = screen.getByTestId('trip-summary-card');
		const text = card.textContent?.replace(/\s+/g, ' ');
		expect(within(card).getByText('Mileage summary')).toBeInTheDocument();
		expect(within(card).getByText('Business mileage value')).toBeInTheDocument();
		expect(text).toContain('$603.00');
		expect(text).toContain('900 mi business at $0.67/mi');
		expect(text).not.toContain('Trips 2');
		expect(text).toContain('Total 1,234 mi');
		expect(text).toContain('Avg / trip 617 mi');
	});

	test('a converted rate shows its own decimals, not rounded to cents', async () => {
		getSummary.mockResolvedValue({ ...SUMMARY, rate: 0.4163, businessMileageValue: 374.67 });
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		const text = screen.getByTestId('trip-summary-card').textContent?.replace(/\s+/g, ' ');
		expect(text).toContain('900 mi business at $0.4163/mi');
	});

	test('with no mileage rate the hero shows the business distance instead of a value', async () => {
		getSummary.mockResolvedValue({ ...SUMMARY, rate: 0, businessMileageValue: 0 });
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		const card = screen.getByTestId('trip-summary-card');
		expect(within(card).getByText('Business distance')).toBeInTheDocument();
		expect(within(card).queryByText('Business mileage value')).toBeNull();
		expect(card.textContent?.replace(/\s+/g, ' ')).toContain('900 mi');
		expect(card.textContent).not.toContain('$');
		expect(
			within(card).getByRole('link', { name: 'Set a mileage rate to see what it’s worth' })
		).toHaveAttribute('href', '/settings/display#business-mileage-rate');
	});

	test('with a mileage rate there is no prompt to set one', async () => {
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		const card = screen.getByTestId('trip-summary-card');
		expect(within(card).getByText('Business mileage value')).toBeInTheDocument();
		expect(within(card).queryByRole('link', { name: /Set a mileage rate/ })).toBeNull();
	});

	test('a mixed-unit fleet keeps the fraction of its converted totals', async () => {
		getSummary.mockResolvedValue({ ...SUMMARY, totalDistance: 1234.56, businessDistance: 900.4 });
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		const text = screen.getByTestId('trip-summary-card').textContent?.replace(/\s+/g, ' ');
		expect(text).toContain('Total 1,234.6 mi');
		expect(text).toContain('900.4 mi business');
	});

	test('each trip shows purpose, date, distance from the odometer span and vehicle', async () => {
		list.mockResolvedValue(tripPage([trip({ startOdometer: 1000, endOdometer: 1042 })]));
		render(Page);
		await settle();

		expect(cardText('t1')).toBe('Trip Business Nov 10, 2026 Daily 42 mi 1,000 → 1,042');
	});

	test('the distance unit follows the trip vehicle preferences', async () => {
		list.mockResolvedValue(
			tripPage([trip({ id: 't2', vehicleId: 'v2', startOdometer: 0, endOdometer: 15 })])
		);
		render(Page);
		await settle();

		expect(cardText('t2')).toContain('15 km');
		expect(cardText('t2')).toContain('2019 Honda Civic');
	});

	test('a trip for an unknown vehicle falls back to the global unit and a generic name', async () => {
		list.mockResolvedValue(tripPage([trip({ id: 't3', vehicleId: 'gone' })]));
		render(Page);
		await settle();

		expect(cardText('t3')).toContain('42 mi');
		expect(cardText('t3')).toContain('Vehicle');
	});

	test('locations and notes are shown when present, with a dash for a missing end', async () => {
		list.mockResolvedValue(
			tripPage([trip({ startLocation: 'Home', endLocation: null, note: 'Client visit' })])
		);
		render(Page);
		await settle();

		expect(cardText('t1')).toContain('Home → —');
		expect(cardText('t1')).toContain('Client visit');
	});

	test('a long note wraps and is clamped instead of widening the row', async () => {
		const note = `https://example.com/${'a'.repeat(200)}`;
		list.mockResolvedValue(tripPage([trip({ note })]));
		render(Page);
		await settle();

		const paragraph = screen.getByText(note);
		expect(paragraph).toHaveClass('wrap-break-word', 'line-clamp-2');
	});

	test('a truncation note appears when the API holds more trips than were fetched', async () => {
		list.mockResolvedValue(tripPage([trip()], 250));
		render(Page);
		await settle();

		expect(screen.getByTestId('trip-list-truncation')).toHaveTextContent('Showing 1 of 250 trips');
	});

	test('Load more fetches the next trips after the ones shown and adds them', async () => {
		list.mockImplementation(filters =>
			Promise.resolve(
				filters?.offset
					? tripPage([trip({ id: 't2', note: 'Older one' })], 2)
					: tripPage([trip({ id: 't1' })], 2)
			)
		);
		render(Page);
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Load more trips' }));
		await settle();

		expect(list).toHaveBeenLastCalledWith({ limit: 100, offset: 1 });
		expect(screen.getByTestId('trip-card-t2')).toBeInTheDocument();
		expect(screen.getByTestId('trip-card-t1')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Load more trips' })).toBeNull();
	});

	test('a page that arrives after the list reloaded is dropped', async () => {
		let release: (value: PaginatedResponse<Trip>) => void = () => {};
		list.mockImplementation(filters =>
			filters?.offset
				? new Promise(resolve => {
						release = resolve;
					})
				: Promise.resolve(tripPage([trip({ id: 't1' })], 2))
		);
		deleteTrip.mockResolvedValue();
		render(Page);
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Load more trips' }));
		await fromSheet('onDelete');
		const dialog = await screen.findByRole('alertdialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }));
		await settle();
		release(tripPage([trip({ id: 't2' })], 2));
		await settle();

		expect(screen.queryByTestId('trip-card-t2')).toBeNull();
	});

	test('no truncation note when every trip is shown', async () => {
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		expect(screen.queryByTestId('trip-list-truncation')).toBeNull();
	});

	test('Start trip opens the start sheet with the cars you can log on', async () => {
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Start trip' }));
		await waitFor(() => expect(openStart).toHaveBeenCalledOnce());
		expect(openStart.mock.calls[0]?.[0].map(v => v.id)).toEqual(['v1', 'v2']);
	});

	test('a saved trip in progress reloads the list', async () => {
		list.mockResolvedValue(tripPage([trip()]));
		render(Page);
		await settle();
		list.mockClear();

		const registered = vi
			.mocked(window.addEventListener)
			.mock.calls.filter(([name]) => name === 'vroom:trip-saved');
		expect(registered).toHaveLength(1);
		(registered[0]?.[1] as () => void)();
		await settle();
		expect(list).toHaveBeenCalledOnce();
	});

	test('the demo garage offers no Start trip', async () => {
		const signOut = signInAsDemo();
		try {
			list.mockResolvedValue(tripPage([trip()]));
			render(Page);
			await settle();
			expect(screen.queryByRole('button', { name: 'Start trip' })).toBeNull();
		} finally {
			signOut();
		}
	});

	test('a trip row has no buttons of its own besides the one that opens the trip', async () => {
		list.mockResolvedValue(
			tripPage([trip({ id: 't1', startLocation: 'Home', endLocation: 'Lake' })])
		);
		render(Page);
		await settle();

		const row = screen.getByTestId('trip-card-t1');
		const buttons = within(row).getAllByRole('button');
		expect(buttons.map(b => b.textContent?.trim())).toEqual(['Home → Lake']);
		expect(row).toHaveClass('relative');
		expect(buttons[0]).toHaveClass('after:absolute', 'after:inset-0');
	});

	test('Edit in the trip sheet opens the form with that trip and saving reloads the list', async () => {
		const target = trip({ id: 't9' });
		list.mockResolvedValue(tripPage([target]));
		render(Page);
		await settle();

		await fromSheet('onEdit');

		await waitFor(() => expect(formProps['open']).toBe(true));
		expect(formProps['trip']).toEqual(target);

		(formProps['onSaved'] as () => void)();
		await settle();
		expect(list).toHaveBeenCalledTimes(2);
	});

	test('the form is told when the trips it edits were fetched', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const fetchedAt = new Date('2026-03-01T10:00:00Z').getTime();
		vi.setSystemTime(fetchedAt);
		list.mockImplementation(async () => {
			vi.setSystemTime(Date.now() + 5000);
			return tripPage([trip({ id: 't9' })]);
		});
		render(Page);
		await settle();
		vi.setSystemTime(fetchedAt + 60_000);
		await fromSheet('onEdit');
		await waitFor(() => expect(formProps['open']).toBe(true));
		expect(formProps['listedAt']).toBe(fetchedAt);

		vi.setSystemTime(fetchedAt + 120_000);
		(formProps['onSaved'] as () => void)();
		await settle();
		expect(formProps['listedAt']).toBe(fetchedAt + 120_000);
	});
});

describe('trips page delete', () => {
	async function openDelete(): Promise<HTMLElement> {
		list.mockResolvedValue(tripPage([trip({ id: 't5' })]));
		render(Page);
		await settle();
		await fromSheet('onDelete');
		return screen.findByRole('alertdialog');
	}

	test('confirming keeps the linked odometer reading by default and reloads', async () => {
		const dialog = await openDelete();
		expect(within(dialog).getByRole('checkbox')).toBeChecked();

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }));
		await settle();

		expect(deleteTrip).toHaveBeenCalledWith('t5', true);
		expect(notify).toHaveBeenCalledWith({ type: 'success', message: 'Trip deleted' });
		expect(list).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	test('unchecking the box deletes the odometer reading too', async () => {
		const dialog = await openDelete();

		await fireEvent.click(within(dialog).getByRole('checkbox'));
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }));
		await settle();

		expect(deleteTrip).toHaveBeenCalledWith('t5', false);
	});

	test('Cancel closes the dialog without deleting', async () => {
		const dialog = await openDelete();

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
		await settle();

		expect(deleteTrip).not.toHaveBeenCalled();
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	test('a failed delete notifies and leaves the dialog open', async () => {
		deleteTrip.mockRejectedValue(new ApiError('Trip not found', 404));
		const dialog = await openDelete();

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }));
		await settle();

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				message: "Couldn't delete the trip. Trip not found."
			})
		);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(list).toHaveBeenCalledTimes(1);
	});

	test('the confirm button shows it is working, and Cancel is disabled, while the delete is in flight', async () => {
		deleteTrip.mockReturnValue(new Promise(() => {}));
		const dialog = await openDelete();

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete trip' }));
		await settle();

		expect(within(dialog).getByRole('button', { name: 'Working…' })).toHaveAttribute(
			'aria-disabled',
			'true'
		);
		expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
	});
});

describe('trips page in the demo', () => {
	test('a trip keeps Edit but has no Delete', async () => {
		list.mockResolvedValue(tripPage([trip({ id: 't5' })]));
		const signOut = signInAsDemo();
		try {
			render(Page);
			await settle();
			await openTrip();

			expect(detailProps['onEdit']).toBeTypeOf('function');
			expect(detailProps['onDelete']).toBeUndefined();
		} finally {
			signOut();
		}
	});
});

describe('trips on cars shared with you', () => {
	const SHARED_VIEW = {
		...CAMRY,
		id: 'v9',
		nickname: 'Family van',
		sharedAccess: { level: 'viewer', sharedBy: 'Sam' },
		rules: [['vehicle.trip.read', 'all']]
	} as Vehicle;

	test('the page loads shared cars along with your own', async () => {
		render(Page);
		await settle();

		expect(getVehicles).toHaveBeenCalledWith({ includeShared: true });
	});

	test('a trip on a car you can only view has no Edit or Delete, and the form leaves that car out', async () => {
		getVehicles.mockResolvedValue([CAMRY, SHARED_VIEW]);
		list.mockResolvedValue(
			tripPage([trip({ id: 't9', vehicleId: 'v9', canEdit: false, canDelete: false })])
		);
		render(Page);
		await settle();

		expect(cardText('t9')).toContain('Family van');
		await openTrip();
		expect(detailProps['onEdit']).toBeUndefined();
		expect(detailProps['onDelete']).toBeUndefined();
		await fireEvent.click(screen.getByRole('button', { name: 'Log trip' }));
		await waitFor(() => expect(formProps['open']).toBe(true));
		expect((formProps['vehicles'] as Vehicle[]).map(v => v.id)).toEqual(['v1']);
	});

	test('the route name opens the trip detail, with expenses only where you can read them', async () => {
		getVehicles.mockResolvedValue([CAMRY, SHARED_VIEW]);
		list.mockResolvedValue(
			tripPage([
				trip({ id: 't1', startLocation: 'Home', endLocation: 'Office' }),
				trip({ id: 't9', vehicleId: 'v9', startLocation: 'School' })
			])
		);
		render(Page);
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Home → Office' }));
		await waitFor(() => expect(detailProps['open']).toBe(true));
		expect(detailProps).toMatchObject({
			vehicleName: 'Daily',
			seesExpenses: true,
			distanceUnit: 'miles'
		});
		expect((detailProps['trip'] as Trip).id).toBe('t1');

		await fireEvent.click(screen.getByRole('button', { name: 'School → —' }));
		await waitFor(() => expect((detailProps['trip'] as Trip).id).toBe('t9'));
		expect(detailProps).toMatchObject({ vehicleName: 'Family van', seesExpenses: false });
	});

	test('with only view access there is nothing to log a trip on', async () => {
		getVehicles.mockResolvedValue([SHARED_VIEW]);
		list.mockResolvedValue(tripPage([trip({ id: 't9', vehicleId: 'v9' })]));
		render(Page);
		await settle();

		expect(screen.queryByRole('button', { name: /Log trip/ })).toBeNull();
	});

	test("each trip sheet's actions follow the server's flags for that trip, not your share level", async () => {
		const viewerWhoLogs = {
			...SHARED_VIEW,
			rules: [
				['vehicle.trip.read', 'all'],
				['vehicle.trip.write', 'all']
			]
		} as Vehicle;
		getVehicles.mockResolvedValue([viewerWhoLogs]);
		list.mockResolvedValue(
			tripPage([
				trip({ id: 't9', vehicleId: 'v9', canEdit: true, canDelete: false, startLocation: 'A' }),
				trip({ id: 't8', vehicleId: 'v9', canEdit: true, canDelete: true, startLocation: 'B' })
			])
		);
		render(Page);
		await settle();

		await openTrip('A → —');
		expect(detailProps['onEdit']).toBeTypeOf('function');
		expect(detailProps['onDelete']).toBeUndefined();
		await fireEvent.click(screen.getByRole('button', { name: 'B → —' }));
		await waitFor(() => expect((detailProps['trip'] as Trip).id).toBe('t8'));
		expect(detailProps['onDelete']).toBeTypeOf('function');
		expect(screen.getByRole('button', { name: /Log trip/ })).toBeInTheDocument();
	});
});
