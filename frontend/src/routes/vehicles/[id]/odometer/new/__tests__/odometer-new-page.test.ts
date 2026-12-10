import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { OdometerEntry, PaginatedResponse } from '#lib/types/index.ts';
import type { odometerApi } from '#lib/services/odometer-api.ts';
import { ApiError, UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

type CreateOdometerRequest = Parameters<typeof odometerApi.create>[1];

const goto = vi.fn((_url: string) => Promise.resolve());
vi.mock('$app/navigation', () => ({
	goto: (url: string) => goto(url),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	snapshot: vi.fn()
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/common/date-picker.svelte', async () => ({
	default: (await import('../../__tests__/DatePickerStub.svelte')).default
}));

const pageState = vi.hoisted(() => ({ url: new URL('http://localhost/vehicles/v1/odometer/new') }));
vi.mock('$app/state', () => ({ page: pageState }));

const pendingPhotoProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('#lib/components/expenses/form/PendingPhotoPreview.svelte', () => ({
	default: (_anchor: unknown, props: Record<string, unknown>) => {
		pendingPhotoProps.current = props;
	}
}));

const getEntries =
	vi.fn<
		(
			vehicleId: string,
			params: { limit: number; offset: number }
		) => Promise<PaginatedResponse<OdometerEntry>>
	>();
const create = vi.fn<(vehicleId: string, data: CreateOdometerRequest) => Promise<OdometerEntry>>();

vi.mock('#lib/services/odometer-api.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/services/odometer-api.ts')>()),
	odometerApi: {
		getEntries: (vehicleId: string, params: { limit: number; offset: number }) =>
			getEntries(vehicleId, params),
		create: (vehicleId: string, data: CreateOdometerRequest) => create(vehicleId, data),
		uploadPhoto: vi.fn()
	}
}));

const { places } = vi.hoisted(() => ({
	places: vi.fn<(point: { latE6: number; lngE6: number }) => Promise<unknown[]>>(async () => [])
}));
vi.mock('#lib/services/location-api.ts', () => ({
	locationApi: {
		places,
		reverse: async () => ({ candidates: [], attribution: null, configured: false })
	}
}));

const queueReading = vi.hoisted(() =>
	vi.fn(async (..._args: unknown[]): Promise<boolean | string> => true)
);
vi.mock('#lib/utils/sync/odometer-outbox.ts', () => ({ queueReading }));

import Page from '../+page.svelte';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { markLocationsCleared } from '#lib/location/location-cleared.ts';
import { loadServerMessages } from '#lib/utils/error-handling.ts';

await loadServerMessages();

const TODAY = new Date(2026, 10, 21, 9, 0, 0);
const LATEST_NOTE = /^Your latest reading is [\d,]+\.$/;

function entry(overrides: Partial<OdometerEntry> = {}): OdometerEntry {
	return {
		id: 'o1',
		vehicleId: 'v1',
		odometer: 50000,
		recordedAt: '2026-11-01T12:00:00.000Z',
		createdAt: '2026-11-01T12:00:00.000Z',
		updatedAt: '2026-11-01T12:00:00.000Z',
		...overrides
	};
}

function latest(entries: OdometerEntry[]): PaginatedResponse<OdometerEntry> {
	return {
		data: entries,
		pagination: { totalCount: entries.length, limit: 1, offset: 0, hasMore: false }
	};
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise(resolve => setTimeout(resolve, 0));
	}
}

function mount() {
	return render(Page, { props: { data: { vehicleId: 'v1' } } as never });
}

function odometerInput(): HTMLInputElement {
	return screen.getByLabelText('Odometer reading') as HTMLInputElement;
}

function dateInput(): HTMLInputElement {
	return screen.getByLabelText('Date') as HTMLInputElement;
}

function noteInput(): HTMLTextAreaElement {
	return screen.getByLabelText('Note (optional)') as HTMLTextAreaElement;
}

async function save(): Promise<void> {
	await fireEvent.click(screen.getByRole('button', { name: 'Save reading' }));
	await settle();
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(TODAY);
	vi.clearAllMocks();
	pageState.url = new URL('http://localhost/vehicles/v1/odometer/new');
	getEntries.mockResolvedValue(latest([]));
	create.mockResolvedValue(entry({ id: 'new' }));
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('new odometer reading page defaults', () => {
	test('the photo picker names a reading, not an expense', async () => {
		mount();
		await settle();

		expect(pendingPhotoProps.current?.['entityNoun']).toBe('reading');
	});

	test('the date defaults to today and the note counter starts at zero', async () => {
		mount();
		await settle();

		expect(dateInput().value).toBe('2026-11-21');
		expect(odometerInput()).toHaveAttribute('inputmode', 'numeric');
		expect(screen.getByText('0/500')).toBeInTheDocument();
		expect(getEntries).toHaveBeenCalledWith('v1', { limit: 1, offset: 0 });
		for (const name of ['Cancel', 'Save reading']) {
			expect(screen.getByRole('button', { name })).toHaveClass('h-10');
		}
	});

	test('the note counter tracks the typed length', async () => {
		mount();
		await settle();

		await fireEvent.input(noteInput(), { target: { value: 'Oil change' } });

		expect(screen.getByText('10/500')).toBeInTheDocument();
	});
});

describe('new odometer reading validation', () => {
	test('a field error is announced and linked to its input', async () => {
		mount();
		await settle();

		expect(odometerInput()).toHaveAttribute('aria-invalid', 'false');
		await save();

		const input = odometerInput();
		expect(input).toHaveAttribute('aria-invalid', 'true');
		const describedBy = input.getAttribute('aria-describedby');
		expect(describedBy).toBeTruthy();
		const error = document.getElementById(describedBy as string);
		expect(error).toHaveTextContent('Odometer reading is required');
		expect(error).toHaveAttribute('role', 'alert');
	});

	test('a cleared date error is linked to the date input', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await fireEvent.input(dateInput(), { target: { value: '' } });
		await save();

		const describedBy = dateInput().getAttribute('aria-describedby');
		expect(document.getElementById(describedBy as string)).toHaveTextContent('Date is required');
		expect(odometerInput()).not.toHaveAttribute('aria-describedby');
	});

	test('the latest-reading status region exists before the note and announces a fixed message', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		mount();
		await settle();

		const region = screen.getByRole('status');
		expect(region).toBeEmptyDOMElement();

		await fireEvent.input(odometerInput(), { target: { value: '49000' } });
		expect(region).toHaveTextContent('Your latest reading is 50,000.');

		await fireEvent.input(odometerInput(), { target: { value: '48000' } });
		expect(screen.getByRole('status')).toBe(region);
		expect(region).toHaveTextContent('Your latest reading is 50,000.');
		expect(region).not.toHaveTextContent('Are you sure');
	});

	test('a failed check moves focus to the first invalid field', async () => {
		mount();
		await settle();

		await fireEvent.input(dateInput(), { target: { value: '' } });
		await save();

		expect(document.activeElement).toBe(odometerInput());
	});

	test('editing a field clears its error and its aria wiring', async () => {
		mount();
		await settle();

		await save();
		expect(odometerInput()).toHaveAttribute('aria-invalid', 'true');

		await fireEvent.input(odometerInput(), { target: { value: '100' } });

		expect(odometerInput()).toHaveAttribute('aria-invalid', 'false');
		expect(odometerInput()).not.toHaveAttribute('aria-describedby');
		expect(screen.queryByText('Odometer reading is required')).toBeNull();
	});

	test('editing one field leaves the other field errors in place', async () => {
		mount();
		await settle();

		await fireEvent.input(dateInput(), { target: { value: '' } });
		await save();
		expect(screen.getByText('Odometer reading is required')).toBeInTheDocument();
		expect(screen.getByText('Date is required')).toBeInTheDocument();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });

		expect(screen.queryByText('Odometer reading is required')).toBeNull();
		expect(screen.getByText('Date is required')).toBeInTheDocument();
	});

	test('an empty reading is required and nothing is saved', async () => {
		mount();
		await settle();

		await save();

		expect(screen.getByText('Odometer reading is required')).toBeInTheDocument();
		expect(odometerInput()).toHaveClass('border-destructive');
		expect(create).not.toHaveBeenCalled();
	});

	test('a reading typed and then cleared is required instead of being saved as 0', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await fireEvent.input(odometerInput(), { target: { value: '' } });
		await save();

		expect(screen.getByText('Odometer reading is required')).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
	});

	test('a cleared reading does not show the latest reading', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '49000' } });
		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();

		await fireEvent.input(odometerInput(), { target: { value: '' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('a negative reading is rejected', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '-5' } });
		await save();

		expect(screen.getByText('Odometer must be 0 or greater')).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
	});

	test('the browser blocks submitting a fractional reading through the Save button', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100.5' } });
		await save();

		expect(odometerInput().validity.stepMismatch).toBe(true);
		expect(create).not.toHaveBeenCalled();
	});

	test('a fractional reading that reaches validation is rejected as not whole', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100.5' } });
		await fireEvent.submit(odometerInput().closest('form') as HTMLFormElement);
		await settle();

		expect(screen.getByText('Odometer must be a whole number')).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
	});

	test('a cleared date is required', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await fireEvent.input(dateInput(), { target: { value: '' } });
		await save();

		expect(screen.getByText('Date is required')).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
	});

	test('a note over 500 characters is rejected', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await fireEvent.input(noteInput(), { target: { value: 'x'.repeat(501) } });
		await save();

		expect(screen.getByText('Note must be 500 characters or less')).toBeInTheDocument();
		expect(create).not.toHaveBeenCalled();
	});

	test('fixing an error clears it on the next save', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '-5' } });
		await save();
		await fireEvent.input(odometerInput(), { target: { value: '5' } });
		await save();

		expect(screen.queryByText('Odometer must be 0 or greater')).toBeNull();
		expect(create).toHaveBeenCalledTimes(1);
	});
});

describe('new odometer reading latest-reading note', () => {
	test('shows the latest reading for a reading at or below it on a later date', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '49000' } });
		expect(screen.getByText(LATEST_NOTE)).toHaveTextContent('Your latest reading is 50,000.');

		await fireEvent.input(odometerInput(), { target: { value: '50000' } });
		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();
	});

	test('no note for a reading above the latest', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('no note for a backdated reading before the latest one', async () => {
		getEntries.mockResolvedValue(
			latest([entry({ odometer: 50000, recordedAt: new Date(2026, 10, 1, 12).toISOString() })])
		);
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '40000' } });
		await fireEvent.input(dateInput(), { target: { value: '2026-10-15' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();

		await fireEvent.input(dateInput(), { target: { value: '2026-11-01' } });
		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();
	});

	test('no note when the vehicle has no prior readings', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '10' } });

		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('a failed latest-reading lookup is ignored and the form still saves', async () => {
		getEntries.mockRejectedValue(new Error('offline'));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '10' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
		await save();

		expect(create).toHaveBeenCalled();
	});

	test('a below-latest reading can still be saved', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '49000' } });
		await save();

		expect(create).toHaveBeenCalledWith('v1', expect.objectContaining({ odometer: 49000 }));
	});
});

describe('new odometer reading submit', () => {
	test('saves the reading at local noon of the picked day and returns to the vehicle', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '45210' } });
		await fireEvent.input(dateInput(), { target: { value: '2026-11-10' } });
		await fireEvent.input(noteInput(), { target: { value: 'Oil change visit' } });
		await save();

		expect(create).toHaveBeenCalledWith('v1', {
			clientId: expect.any(String),
			odometer: 45210,
			recordedAt: new Date(2026, 10, 10, 12, 0, 0).toISOString(),
			note: 'Oil change visit'
		});
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('an empty note is sent as undefined', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		expect(create.mock.calls[0]?.[1].note).toBeUndefined();
	});

	test('a returnTo query parameter decides where to go after saving', async () => {
		pageState.url = new URL('http://localhost/vehicles/v1/odometer/new?returnTo=/trips');
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		expect(goto).toHaveBeenCalledWith('/trips');
	});

	test('a failed save shows the server message and stays on the page', async () => {
		create.mockRejectedValue(new ApiError('Reading must not decrease', 400));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		const error = screen.getByText("Couldn't save the reading. Reading must not decrease.");
		expect(error).toHaveAttribute('role', 'alert');
		expect(document.activeElement).toBe(error);
		expect(goto).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Save reading' })).toBeEnabled();
	});

	test('an out-of-order refusal is shown on the odometer field and focuses it', async () => {
		getEntries.mockResolvedValue(latest([entry({ odometer: 50000 })]));
		create.mockRejectedValue(
			new ApiError('Mileage must be greater than 50000 (from earlier entry)', 400, {
				messageCode: 'MILEAGE_NOT_AFTER_EARLIER',
				values: { before: 50_000 }
			})
		);
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '49000' } });
		await save();

		const input = odometerInput();
		expect(input).toHaveAttribute('aria-invalid', 'true');
		const error = document.getElementById(input.getAttribute('aria-describedby') as string);
		expect(error).toHaveTextContent('Mileage must be greater than 50,000 (from earlier entry).');
		expect(error).toHaveAttribute('role', 'alert');
		expect(document.activeElement).toBe(input);
		expect(screen.queryByText(/Couldn't save the reading/)).toBeNull();
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('another 400 stays a form-level error', async () => {
		create.mockRejectedValue(new ApiError('Date cannot be in the future', 400));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		expect(odometerInput()).toHaveAttribute('aria-invalid', 'false');
		expect(
			screen.getByText("Couldn't save the reading. Date cannot be in the future.")
		).toHaveAttribute('role', 'alert');
	});

	test('a refusal without a message shows the generic save message', async () => {
		create.mockRejectedValue(new ApiError('', 403));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		expect(
			screen.getByText(`Couldn't save the reading. ${UNEXPECTED_FAILURE_MESSAGE}`)
		).toBeInTheDocument();
	});

	test('Save is disabled while the reading is being saved', async () => {
		create.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });
		await save();

		expect(screen.getByRole('button', { name: 'Save reading' })).toBeDisabled();
	});
});

describe('new odometer reading saved on the device', () => {
	beforeEach(() => {
		authStore.setUser({
			id: 'u1',
			email: 'u1@example.com',
			displayName: 'U1',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		vi.spyOn(appStore, 'addNotification');
	});

	afterEach(() => {
		onlineStatus.current = true;
		authStore.clearUser();
		vi.restoreAllMocks();
	});

	async function enterReading(): Promise<void> {
		mount();
		await settle();
		await fireEvent.input(odometerInput(), { target: { value: '45210' } });
		await fireEvent.input(dateInput(), { target: { value: '2026-11-10' } });
		await save();
	}

	test('offline, the reading and its photos are queued and the page returns', async () => {
		onlineStatus.current = false;
		const photo = new File(['x'], 'dash.jpg', { type: 'image/jpeg' });
		mount();
		await settle();
		(pendingPhotoProps.current?.['onAdd'] as (file: File) => void)(photo);
		await fireEvent.input(odometerInput(), { target: { value: '45210' } });
		await fireEvent.input(dateInput(), { target: { value: '2026-11-10' } });
		await save();

		expect(create).not.toHaveBeenCalled();
		expect(queueReading).toHaveBeenCalledWith(
			'u1',
			{
				clientId: expect.any(String),
				vehicleId: 'v1',
				odometer: 45210,
				recordedAt: new Date(2026, 10, 10, 12, 0, 0).toISOString()
			},
			[photo],
			{ shrink: true }
		);
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('a send that fails for a network reason is queued with the same client id', async () => {
		create.mockRejectedValue(new TypeError('Failed to fetch'));
		await enterReading();

		const sentId = create.mock.calls[0]?.[1].clientId;
		expect(sentId).toEqual(expect.any(String));
		expect(queueReading.mock.calls[0]?.[1]).toMatchObject({ clientId: sentId, vehicleId: 'v1' });
		expect(queueReading.mock.calls[0]?.[3]).toEqual({ shrink: false });
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('pressing Save again after a failed device save sends the same client id', async () => {
		create.mockRejectedValue(new TypeError('Failed to fetch'));
		queueReading.mockResolvedValueOnce(false);
		await enterReading();
		create.mockResolvedValue(entry({ id: 'new' }));

		await save();

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[1]?.[1].clientId).toBe(create.mock.calls[0]?.[1].clientId);
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('when the device is full of waiting photos, the page says so and keeps the photos', async () => {
		onlineStatus.current = false;
		queueReading.mockResolvedValueOnce(
			'This device is already holding as many photos as it can until they upload.'
		);
		await enterReading();

		expect(
			screen.getByText(/^This device is already holding as many photos as it can/)
		).toHaveAttribute('role', 'alert');
		expect(pendingPhotoProps.current?.['files']).toBeDefined();
		expect(goto).not.toHaveBeenCalled();
	});

	test('a failed navigation after saving on the device does not queue the reading twice', async () => {
		onlineStatus.current = false;
		goto.mockRejectedValueOnce(new Error('navigation aborted'));
		mount();
		await settle();
		await fireEvent.input(odometerInput(), { target: { value: '45210' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save reading' }));
		await settle().catch(() => undefined);

		expect(queueReading).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('button', { name: 'Save reading' })).toBeEnabled();
	});

	test('after a failed navigation, the page says it is saved and Save only goes back', async () => {
		onlineStatus.current = false;
		const aborted = new Error('navigation aborted');
		goto.mockRejectedValueOnce(aborted).mockRejectedValueOnce(aborted);
		await enterReading();

		expect(screen.getByText("It's saved. Use Back to return to the car.")).toHaveAttribute(
			'role',
			'alert'
		);
		await save();

		expect(queueReading).toHaveBeenCalledTimes(1);
		expect(goto).toHaveBeenCalledTimes(3);
		expect(screen.queryByText(/It's saved/)).toBeNull();
	});

	test('a server refusal is not queued', async () => {
		create.mockRejectedValue(new ApiError('Date cannot be in the future', 400));
		await enterReading();

		expect(queueReading).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});

	test('when the device cannot store it, the page says so and stays', async () => {
		onlineStatus.current = false;
		queueReading.mockResolvedValueOnce(false);
		await enterReading();

		const error = screen.getByText(
			"Couldn't save the reading on this device. Try again when you're online."
		);
		expect(error).toHaveAttribute('role', 'alert');
		expect(appStore.addNotification).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Save reading' })).toBeEnabled();
	});
});

describe('new odometer reading navigation', () => {
	test('Cancel returns without saving', async () => {
		mount();
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
		expect(create).not.toHaveBeenCalled();
	});

	test('Back returns to the returnTo target', async () => {
		pageState.url = new URL('http://localhost/vehicles/v1/odometer/new?returnTo=/dashboard');
		mount();
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Back' }));

		expect(goto).toHaveBeenCalledWith('/dashboard');
	});

	test('a save in flight counts as unsaved changes', async () => {
		create.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();
		await fireEvent.input(odometerInput(), { target: { value: '12345' } });

		await save();

		expect(hasPendingSave()).toBe(true);
	});
});

describe('new odometer reading location', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		authStore.clearUser();
		localStorage.clear();
	});

	test('with location tags off there is no chip and no point is sent', async () => {
		mount();
		await settle();
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();

		expect(screen.queryByRole('button', { name: 'Add location' })).toBeNull();
		expect(create.mock.calls[0]?.[1]).not.toHaveProperty('latE6');
	});

	test('a pinned point is sent with the reading', async () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			locationEnabled: true,
			locationPrecision: 'exact'
		} as never);
		authStore.setUser({
			id: 'demo',
			email: 'demo@example.com',
			displayName: 'Demo',
			demo: true,
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Add location' }, { timeout: 5000 })
		);
		await screen.findByText('Pinned location');
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();

		expect(create.mock.calls[0]?.[1]).toMatchObject({ latE6: 45_000_000, lngE6: -100_000_000 });
		expect(places).not.toHaveBeenCalled();
	});

	test('a picked nearby place is sent, and removing the pin drops it', async () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			locationEnabled: true,
			locationPrecision: 'exact'
		} as never);
		vi.stubGlobal('navigator', {
			...navigator,
			geolocation: {
				getCurrentPosition: (ok: (p: object) => void) =>
					ok({ coords: { latitude: 47.6062, longitude: -122.3321, accuracy: 9 } })
			}
		});
		places.mockResolvedValue([{ label: 'Home', distanceM: 10, uses: 4 }]);
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Add location' }, { timeout: 5000 })
		);
		await fireEvent.click(await screen.findByRole('button', { name: /Home/ }));
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();
		expect(create.mock.calls[0]?.[1]).toMatchObject({ location: 'Home', latE6: 47_606_200 });

		cleanup();
		create.mockClear();
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Add location' }, { timeout: 5000 })
		);
		await fireEvent.click(await screen.findByRole('button', { name: /Home/ }));
		await fireEvent.click(screen.getByRole('button', { name: 'Remove location' }));
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();
		expect(create.mock.calls[0]?.[1]).not.toHaveProperty('location');
		expect(create.mock.calls[0]?.[1]).not.toHaveProperty('latE6');

		cleanup();
		create.mockClear();
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Add location' }, { timeout: 5000 })
		);
		await fireEvent.click(await screen.findByRole('button', { name: /Home/ }));
		await fireEvent.click(screen.getByRole('button', { name: 'Change' }));
		await screen.findByText('Pinned location');
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();
		expect(create.mock.calls[0]?.[1]).not.toHaveProperty('location');
		expect(create.mock.calls[0]?.[1]).toMatchObject({ latE6: 47_606_200 });
		vi.unstubAllGlobals();
	});

	test.each([
		{ labels: true, place: undefined },
		{ labels: false, place: 'Home' }
	])('a pin picked before a delete (labels: $labels) is not sent', async ({ labels, place }) => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			locationEnabled: true,
			locationPrecision: 'exact'
		} as never);
		vi.stubGlobal('navigator', {
			...navigator,
			geolocation: {
				getCurrentPosition: (ok: (p: object) => void) =>
					ok({ coords: { latitude: 47.6062, longitude: -122.3321, accuracy: 9 } })
			}
		});
		authStore.setUser({
			id: 'u1',
			email: 'a@example.com',
			displayName: 'A',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		places.mockResolvedValue([{ label: 'Home', distanceM: 10, uses: 4 }]);
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Add location' }, { timeout: 5000 })
		);
		await fireEvent.click(await screen.findByRole('button', { name: /Home/ }));
		markLocationsCleared('u1', labels);
		await fireEvent.input(odometerInput(), { target: { value: '51000' } });
		await save();
		const sent = create.mock.calls[0]?.[1];
		expect(sent).not.toHaveProperty('latE6');
		expect(sent?.location).toBe(place);
	});
});
