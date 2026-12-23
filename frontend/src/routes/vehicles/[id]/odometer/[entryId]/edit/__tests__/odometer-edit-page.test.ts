import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { signInAsDemo } from '../../../../../../../test-utils/demo-user';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import type {
	OdometerEntry,
	OdometerHistoryEntry,
	PaginatedResponse,
	Photo
} from '#lib/types/index.ts';
import type { odometerApi } from '#lib/services/odometer-api.ts';
import { ApiError, NetworkError, UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

type UpdateOdometerRequest = Parameters<typeof odometerApi.update>[1];

const goto = vi.fn((_url: string) => Promise.resolve());
type DraftSnapshot = { capture: () => string | null; restore: (key: string | null) => void };
const snapshots: DraftSnapshot[] = [];
vi.mock('$app/navigation', () => ({
	goto: (url: string) => goto(url),
	beforeNavigate: () => {},
	afterNavigate: () => {},
	snapshot: (registered: DraftSnapshot) => snapshots.push(registered)
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/common/date-picker.svelte', async () => ({
	default: (await import('../../../__tests__/DatePickerStub.svelte')).default
}));

const pageState = vi.hoisted(() => ({
	url: new URL('http://localhost/vehicles/v1/odometer/o1/edit')
}));
vi.mock('$app/state', () => ({ page: pageState }));

const getEntry = vi.fn<(entryId: string) => Promise<OdometerEntry | null>>();
const getEntries =
	vi.fn<
		(
			vehicleId: string,
			params: { limit: number; offset: number }
		) => Promise<PaginatedResponse<OdometerEntry>>
	>();
const update = vi.fn<(entryId: string, data: UpdateOdometerRequest) => Promise<OdometerEntry>>();
const deleteEntry = vi.fn<(entryId: string, expectedUpdatedAt?: string) => Promise<void>>();

vi.mock('#lib/services/odometer-api.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/services/odometer-api.ts')>()),
	odometerApi: {
		getEntry: (entryId: string) => getEntry(entryId),
		getEntries: (vehicleId: string, params: { limit: number; offset: number }) =>
			getEntries(vehicleId, params),
		update: (entryId: string, data: UpdateOdometerRequest) => update(entryId, data),
		delete: (entryId: string, expectedUpdatedAt?: string) => deleteEntry(entryId, expectedUpdatedAt)
	}
}));

const getHistory =
	vi.fn<
		(
			vehicleId: string,
			params: { limit: number; offset: number }
		) => Promise<PaginatedResponse<OdometerHistoryEntry>>
	>();
vi.mock('#lib/services/odometer-history-api.ts', () => ({
	CHART_READING_LIMIT: 100,
	odometerHistoryApi: {
		getHistory: (vehicleId: string, params: { limit: number; offset: number }) =>
			getHistory(vehicleId, params)
	}
}));

const queueReadingChange = vi.hoisted(() =>
	vi.fn(async (..._args: unknown[]): Promise<boolean | string> => true)
);
const loadQueuedChanges = vi.hoisted(() => vi.fn(async (_owner: string): Promise<unknown[]> => []));
const forgetQueuedReadingUpdates = vi.hoisted(() =>
	vi.fn(async (_owner: string, _entryId: string, _version?: string) => undefined)
);
vi.mock('#lib/utils/sync/odometer-outbox.ts', async importOriginal => ({
	matchesEntry: (await importOriginal<typeof import('#lib/utils/sync/odometer-outbox.ts')>())
		.matchesEntry,
	queueReadingChange,
	loadQueuedChanges,
	forgetQueuedReadingUpdates,
	DELETE_QUEUED: "This reading will be deleted when you're back online, so it can't be changed now."
}));

const photoMocks = vi.hoisted(() => ({
	getPhotos: vi.fn<(entityType: string, entityId: string) => Promise<PaginatedResponse<Photo>>>(),
	deletePhoto: vi.fn<(entityType: string, entityId: string, photoId: string) => Promise<void>>()
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getPhotos: photoMocks.getPhotos,
		deletePhoto: photoMocks.deletePhoto,
		uploadPhoto: vi.fn(),
		getPhotoThumbnailUrl: (entityType: string, entityId: string, photoId: string) =>
			`/thumbs/${entityType}/${entityId}/${photoId}`
	}
}));

import Page from '../+page.svelte';
import { loadServerMessages } from '#lib/utils/error-handling.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { markLocationsCleared } from '#lib/location/location-cleared.ts';
import { appStore } from '#lib/stores/app.svelte.ts';

await loadServerMessages();

const LATEST_NOTE = /^Your latest reading is [\d,]+\.$/;

function entry(overrides: Partial<OdometerEntry> = {}): OdometerEntry {
	return {
		id: 'o1',
		vehicleId: 'v1',
		odometer: 45000,
		recordedAt: new Date(2026, 2, 15, 12, 0, 0).toISOString(),
		note: 'Oil change visit',
		canEdit: true,
		canDelete: true,
		createdAt: '2026-03-15T12:00:00.000Z',
		updatedAt: '2026-03-15T12:00:00.000Z',
		...overrides
	};
}

function photo(id: string): Photo {
	return {
		id,
		entityType: 'odometer_entry',
		entityId: 'o1',
		fileName: `${id}.jpg`,
		mimeType: 'image/jpeg',
		fileSize: 1024,
		isCover: false,
		sortOrder: 0,
		createdAt: '2026-03-15T12:00:00.000Z'
	};
}

function photoPage(data: Photo[]): PaginatedResponse<Photo> {
	return { data, pagination: { totalCount: data.length, limit: 50, offset: 0, hasMore: false } };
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
	return render(Page, { props: { data: { vehicleId: 'v1', entryId: 'o1' } } as never });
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

async function openDeleteDialog(): Promise<HTMLElement> {
	await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
	return screen.findByRole('dialog');
}

beforeEach(() => {
	vi.clearAllMocks();
	pageState.url = new URL('http://localhost/vehicles/v1/odometer/o1/edit');
	getEntry.mockResolvedValue(entry());
	getEntries.mockResolvedValue(latest([entry()]));
	update.mockResolvedValue(entry());
	deleteEntry.mockResolvedValue();
	getHistory.mockRejectedValue(new NetworkError(new Error('Failed to fetch')));
	photoMocks.getPhotos.mockResolvedValue(photoPage([]));
	photoMocks.deletePhoto.mockResolvedValue();
	loadQueuedChanges.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
});

describe('edit odometer reading: who sees Delete', () => {
	test('Delete shows when the server says the reading may be deleted', async () => {
		getEntry.mockResolvedValue(entry({ canDelete: true }));
		mount();
		await settle();

		expect(await screen.findByRole('button', { name: 'Delete' })).toBeInTheDocument();
	});

	test('no Delete when the server says the reading may not be deleted', async () => {
		getEntry.mockResolvedValue(entry({ canDelete: false }));
		mount();
		await settle();

		expect(odometerInput().value).toBe('45000');
		expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
	});
});

describe('edit odometer reading load states', () => {
	test('shows a spinner and no form while the entry loads', async () => {
		getEntry.mockReturnValue(new Promise(() => {}));
		const { container } = mount();
		await settle();

		expect(container.querySelector('.animate-spin')).not.toBeNull();
		expect(screen.queryByLabelText('Odometer Reading')).toBeNull();
		expect(getEntry).toHaveBeenCalledWith('o1');
		expect(getEntries).toHaveBeenCalledWith('v1', { limit: 1, offset: 0 });
	});

	test('prefills the form from the stored entry', async () => {
		mount();
		await settle();

		expect(odometerInput().value).toBe('45000');
		expect(dateInput().value).toBe('2026-03-15');
		expect(noteInput().value).toBe('Oil change visit');
		expect(odometerInput()).toHaveAttribute('inputmode', 'numeric');
		expect(screen.getByText('16/500')).toBeInTheDocument();
	});

	test('an entry without a note prefills an empty note', async () => {
		getEntry.mockResolvedValue(entry({ note: undefined }));
		mount();
		await settle();

		expect(noteInput().value).toBe('');
	});

	test('a missing entry shows not-found instead of the form', async () => {
		getEntry.mockResolvedValue(null);
		mount();
		await settle();

		expect(screen.getByText('Odometer entry not found')).toBeInTheDocument();
		expect(screen.queryByLabelText('Odometer Reading')).toBeNull();
	});

	test('a load failure shows the error message', async () => {
		getEntry.mockRejectedValue(new Error('Forbidden'));
		mount();
		await settle();

		expect(screen.getByText("Couldn't load the reading. Forbidden.")).toBeInTheDocument();
		expect(screen.queryByLabelText('Odometer Reading')).toBeNull();
	});

	test('a non-Error load failure shows the generic message', async () => {
		getEntry.mockRejectedValue('boom');
		mount();
		await settle();

		expect(
			screen.getByText(`Couldn't load the reading. ${UNEXPECTED_FAILURE_MESSAGE}`)
		).toBeInTheDocument();
	});
});

describe('edit odometer reading offline', () => {
	afterEach(() => {
		onlineStatus.current = true;
	});

	test('a reading not saved on this device says so instead of showing a load error', async () => {
		onlineStatus.current = false;
		getEntry.mockRejectedValue(new NetworkError(new Error('Failed to fetch')));
		mount();
		await settle();

		expect(screen.getByTestId('odometer-edit-offline-notice')).toHaveTextContent(
			"This reading isn't saved on this device."
		);
		expect(screen.queryByText(/Couldn't load the reading/)).toBeNull();
		expect(screen.queryByLabelText('Odometer reading')).toBeNull();
	});

	test('loads the form once the connection comes back', async () => {
		onlineStatus.current = false;
		getEntry.mockRejectedValueOnce(new NetworkError(new Error('Failed to fetch')));
		mount();
		await settle();

		onlineStatus.current = true;
		await settle();

		expect(odometerInput().value).toBe('45000');
		expect(screen.queryByTestId('odometer-edit-offline-notice')).toBeNull();
		expect(getEntry).toHaveBeenCalledTimes(2);
	});
});

describe('edit odometer reading saved on this device', () => {
	const SAVED = '2026-03-15T12:00:00.000Z';
	const historyRow: OdometerHistoryEntry = {
		odometer: 45000,
		recordedAt: new Date(2026, 2, 15, 12).toISOString(),
		source: 'manual',
		sourceId: 'o1',
		note: 'Oil change visit',
		updatedAt: '2026-03-20T08:00:00.000Z'
	};

	beforeEach(() => {
		authStore.setUser({
			id: 'u1',
			email: 'u1@example.com',
			displayName: 'U1',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		vi.spyOn(appStore, 'addNotification');
		getHistory.mockResolvedValue({
			data: [historyRow],
			pagination: { totalCount: 1, limit: 100, offset: 0, hasMore: false }
		});
	});

	afterEach(() => {
		onlineStatus.current = true;
		authStore.clearUser();
		localStorage.clear();
		vi.restoreAllMocks();
	});

	async function openOffline(): Promise<void> {
		onlineStatus.current = false;
		getEntry.mockRejectedValue(new NetworkError(new Error('Failed to fetch')));
		mount();
		await settle();
	}

	async function confirmDelete(): Promise<void> {
		const dialog = await openDeleteDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();
	}

	test('offline, the form opens from the copy saved with the car', async () => {
		await openOffline();

		expect(getHistory).toHaveBeenCalledWith('v1', { limit: 100, offset: 0 });
		expect(odometerInput().value).toBe('45000');
		expect(noteInput().value).toBe('Oil change visit');
		expect(screen.getByTestId('odometer-edit-saved-copy')).toHaveTextContent(
			"Changes sync when you're back online."
		);
		expect(screen.queryByText('No photos or receipts yet.')).toBeNull();
		expect(photoMocks.getPhotos).not.toHaveBeenCalled();
	});

	test('offline, a save is queued against the saved version and the page returns', async () => {
		await openOffline();
		await fireEvent.input(odometerInput(), { target: { value: '45500' } });
		await save();

		expect(update).not.toHaveBeenCalled();
		expect(queueReadingChange).toHaveBeenCalledWith('u1', {
			kind: 'update',
			entryId: 'o1',
			vehicleId: 'v1',
			expectedUpdatedAt: historyRow.updatedAt,
			odometer: 45500,
			recordedAt: new Date(2026, 2, 15, 12).toISOString(),
			note: 'Oil change visit',
			base: { odometer: 45000, recordedAt: historyRow.recordedAt, note: 'Oil change visit' }
		});
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('offline, an emptied note is queued as an empty string', async () => {
		await openOffline();
		await fireEvent.input(noteInput(), { target: { value: '' } });
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({ kind: 'update', note: '' })
		);
	});

	test('offline, a queued cleared note stays cleared on a second edit', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ note: '' })]);
		await openOffline();

		expect(noteInput().value).toBe('');
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({ kind: 'update', note: '' })
		);
	});

	test('offline, a delete is queued with the reading it removes and what it showed', async () => {
		await openOffline();
		await confirmDelete();

		expect(deleteEntry).not.toHaveBeenCalled();
		expect(queueReadingChange).toHaveBeenCalledWith('u1', {
			kind: 'delete',
			entryId: 'o1',
			vehicleId: 'v1',
			expectedUpdatedAt: historyRow.updatedAt,
			odometer: 45000,
			recordedAt: historyRow.recordedAt,
			base: { odometer: 45000, recordedAt: historyRow.recordedAt, note: 'Oil change visit' }
		});
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('a save that fails for a network reason is queued against the loaded version', async () => {
		update.mockRejectedValue(new TypeError('Failed to fetch'));
		mount();
		await settle();
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({ kind: 'update', expectedUpdatedAt: SAVED, odometer: 45000 })
		);
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('a delete that fails for a network reason is queued', async () => {
		deleteEntry.mockRejectedValue(new TypeError('Failed to fetch'));
		mount();
		await settle();
		await confirmDelete();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({ kind: 'delete', expectedUpdatedAt: SAVED })
		);
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('when the device cannot store the change, the page says so and stays', async () => {
		queueReadingChange.mockResolvedValueOnce(false);
		await openOffline();
		await save();

		expect(
			screen.getByText("Couldn't save this on the device. Try again when you're online.")
		).toHaveAttribute('role', 'alert');
		expect(appStore.addNotification).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});

	test('when the device cannot store a delete, the dialog says so', async () => {
		queueReadingChange.mockResolvedValueOnce(false);
		await openOffline();
		await confirmDelete();

		expect(
			within(screen.getByRole('dialog')).getByText(
				"Couldn't save this on the device. Try again when you're online."
			)
		).toBeInTheDocument();
		expect(goto).not.toHaveBeenCalled();
	});

	test('after a failed navigation, Save only goes back and queues nothing more', async () => {
		const aborted = new Error('navigation aborted');
		goto.mockRejectedValueOnce(aborted).mockRejectedValueOnce(aborted);
		await openOffline();
		await save();

		expect(screen.getByText("It's saved. Use Back to return to the car.")).toBeVisible();
		await save();

		expect(queueReadingChange).toHaveBeenCalledTimes(1);
		expect(goto).toHaveBeenCalledTimes(3);
	});

	test('after a delete, a failed navigation says to use Back without calling it saved', async () => {
		const aborted = new Error('navigation aborted');
		goto.mockRejectedValueOnce(aborted).mockRejectedValueOnce(aborted);
		await openOffline();
		await confirmDelete();

		expect(screen.getByText('Use Back to return to the car.')).toBeVisible();
		expect(screen.queryByText(/It's saved/)).toBeNull();
	});

	test('an edit of a reading waiting to be deleted shows why and stays', async () => {
		const reason =
			"This reading will be deleted when you're back online, so it can't be changed now.";
		queueReadingChange.mockResolvedValueOnce(reason);
		await openOffline();
		await save();

		expect(screen.getByText(reason)).toHaveAttribute('role', 'alert');
		expect(goto).not.toHaveBeenCalled();
	});

	function queuedEdit(overrides: Record<string, unknown> = {}) {
		return {
			kind: 'update',
			clientId: 'c1',
			entryId: 'o1',
			vehicleId: 'v1',
			expectedUpdatedAt: historyRow.updatedAt,
			odometer: 45500,
			recordedAt: historyRow.recordedAt,
			note: 'Oil change visit',
			...overrides
		};
	}

	test('offline, a second edit opens with the first edit applied and keeps it', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit()]);
		await openOffline();

		expect(loadQueuedChanges).toHaveBeenCalledWith('u1');
		expect(odometerInput().value).toBe('45500');
		await fireEvent.input(noteInput(), { target: { value: 'New tyres' } });
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({ kind: 'update', odometer: 45500, note: 'New tyres' })
		);
	});

	test('a queued save records the shown queued change as where the edit started', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ note: 'Sent' })]);
		await openOffline();
		await fireEvent.input(noteInput(), { target: { value: 'New tyres' } });
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({
				note: 'New tyres',
				base: { odometer: 45500, recordedAt: historyRow.recordedAt, note: 'Sent' }
			})
		);
	});

	test('a save queued after a network failure records the loaded server copy as its start', async () => {
		getEntry.mockResolvedValue(entry({ driverId: 'd1', latE6: 1, lngE6: 2 }));
		update.mockRejectedValue(new TypeError('Failed to fetch'));
		mount();
		await settle();
		await save();

		expect(queueReadingChange).toHaveBeenCalledWith(
			'u1',
			expect.objectContaining({
				base: {
					odometer: 45000,
					recordedAt: entry().recordedAt,
					note: 'Oil change visit',
					driverId: 'd1',
					latE6: 1,
					lngE6: 2
				}
			})
		);
	});

	test('a queued save leaves out the starting location once locations were cleared', async () => {
		getEntry.mockResolvedValue(entry({ latE6: 1, lngE6: 2 }));
		update.mockRejectedValue(new TypeError('Failed to fetch'));
		mount();
		await settle();
		markLocationsCleared('u1', false);
		await save();

		const queued = queueReadingChange.mock.calls[0]?.[1] as { base: object };
		expect(queued.base).toMatchObject({ odometer: 45000 });
		expect(queued.base).not.toHaveProperty('latE6');
		expect(queued.base).not.toHaveProperty('lngE6');
	});

	test('a change queued against the loaded server copy is shown over it', async () => {
		loadQueuedChanges.mockResolvedValue([
			queuedEdit({ expectedUpdatedAt: SAVED, note: undefined })
		]);
		mount();
		await settle();

		expect(odometerInput().value).toBe('45500');
		expect(noteInput().value).toBe('');
	});

	test('online, saving over a shown change that left the note out keeps the stored note', async () => {
		loadQueuedChanges.mockResolvedValue([
			queuedEdit({ expectedUpdatedAt: SAVED, note: undefined })
		]);
		mount();
		await settle();
		await save();

		expect(update).toHaveBeenCalledWith('o1', expect.objectContaining({ odometer: 45500 }));
		expect(update.mock.calls[0]?.[1]?.note).toBeUndefined();
	});

	test('online, saving over a shown queued clear sends the note as an empty string', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ expectedUpdatedAt: SAVED, note: '' })]);
		mount();
		await settle();

		expect(noteInput().value).toBe('');
		await save();

		expect(update).toHaveBeenCalledWith('o1', expect.objectContaining({ note: '' }));
	});

	test('online, saving over a shown queued change sends its fields and drops it', async () => {
		loadQueuedChanges.mockResolvedValue([
			queuedEdit({ expectedUpdatedAt: SAVED, latE6: 1, lngE6: 2 })
		]);
		mount();
		await settle();
		await save();

		expect(update).toHaveBeenCalledWith(
			'o1',
			expect.objectContaining({
				odometer: 45500,
				latE6: 1,
				lngE6: 2,
				expectedUpdatedAt: SAVED
			})
		);
		expect(forgetQueuedReadingUpdates).toHaveBeenCalledWith('u1', 'o1', SAVED);
		expect(queueReadingChange).not.toHaveBeenCalled();
	});

	test('online, deleting a reading with a shown queued change drops the change', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ expectedUpdatedAt: SAVED })]);
		mount();
		await settle();
		await confirmDelete();

		expect(deleteEntry).toHaveBeenCalledWith('o1', SAVED);
		expect(forgetQueuedReadingUpdates).toHaveBeenCalledWith('u1', 'o1', SAVED);
	});

	test('a save that fails online is queued without dropping the shown change', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ expectedUpdatedAt: SAVED })]);
		update.mockRejectedValue(new TypeError('Failed to fetch'));
		mount();
		await settle();
		await save();

		expect(queueReadingChange).toHaveBeenCalled();
		expect(forgetQueuedReadingUpdates).not.toHaveBeenCalled();
	});

	test('a shown change this device already sent is saved over without a false conflict', async () => {
		loadQueuedChanges
			.mockResolvedValueOnce([queuedEdit({ expectedUpdatedAt: SAVED })])
			.mockResolvedValue([]);
		mount();
		await settle();
		update.mockRejectedValueOnce(new ApiError('changed', 409, undefined, 'ODOMETER_CHANGED'));
		getEntry.mockResolvedValue(entry({ odometer: 45500, updatedAt: 'sent-version' }));
		await fireEvent.input(noteInput(), { target: { value: 'New tyres' } });
		await save();

		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith(
			'o1',
			expect.objectContaining({ note: 'New tyres', expectedUpdatedAt: 'sent-version' })
		);
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('a shown change overtaken by another device still reports the conflict', async () => {
		loadQueuedChanges
			.mockResolvedValueOnce([queuedEdit({ expectedUpdatedAt: SAVED })])
			.mockResolvedValue([]);
		mount();
		await settle();
		update.mockRejectedValueOnce(new ApiError('changed', 409, undefined, 'ODOMETER_CHANGED'));
		getEntry.mockResolvedValue(entry({ odometer: 46000, updatedAt: 'other-device' }));
		await save();

		expect(update).toHaveBeenCalledTimes(1);
		expect(screen.getByText(/Couldn't update the reading/)).toBeVisible();
		expect(goto).not.toHaveBeenCalled();
	});

	test('a queued location is not sent once locations were cleared after the form opened', async () => {
		loadQueuedChanges.mockResolvedValue([
			queuedEdit({ expectedUpdatedAt: SAVED, driverId: null, latE6: 1, lngE6: 2 })
		]);
		mount();
		await settle();
		markLocationsCleared('u1', false);
		await save();

		const sent = update.mock.calls[0]?.[1];
		expect(sent).toMatchObject({ odometer: 45500, driverId: null });
		expect(sent).not.toHaveProperty('latE6');
		expect(sent).not.toHaveProperty('lngE6');
	});

	test('a change queued against an older copy is not shown over a newer one', async () => {
		loadQueuedChanges.mockResolvedValue([
			queuedEdit({ expectedUpdatedAt: '2026-01-01T00:00:00.000Z' })
		]);
		await openOffline();

		expect(odometerInput().value).toBe('45000');
	});

	test('a reading waiting to be deleted opens as not editable', async () => {
		loadQueuedChanges.mockResolvedValue([queuedEdit({ kind: 'delete' })]);
		await openOffline();

		expect(
			screen.getByText(
				"This reading will be deleted when you're back online, so it can't be changed now."
			)
		).toBeVisible();
		expect(screen.queryByLabelText('Odometer reading')).toBeNull();
	});

	test('an untouched copy from the device reloads from the server on reconnect', async () => {
		await openOffline();
		getEntry.mockResolvedValue(entry({ odometer: 45100 }));

		onlineStatus.current = true;
		await settle();

		expect(odometerInput().value).toBe('45100');
		expect(screen.queryByTestId('odometer-edit-saved-copy')).toBeNull();
	});

	test('a changed copy from the device is kept on reconnect and saved against its version', async () => {
		await openOffline();
		await fireEvent.input(odometerInput(), { target: { value: '45500' } });
		getEntry.mockResolvedValue(entry({ odometer: 45100 }));

		onlineStatus.current = true;
		await settle();
		expect(odometerInput().value).toBe('45500');
		await save();

		expect(update).toHaveBeenCalledWith(
			'o1',
			expect.objectContaining({ odometer: 45500, expectedUpdatedAt: historyRow.updatedAt })
		);
	});

	test('edits restored on Back over a copy from the device are kept on reconnect', async () => {
		await openOffline();
		await fireEvent.input(odometerInput(), { target: { value: '45500' } });
		const key = snapshots.at(-1)?.capture() ?? null;
		expect(key).not.toBeNull();
		cleanup();

		snapshots.length = 0;
		mount();
		snapshots.at(-1)?.restore(key);
		await settle();
		expect(odometerInput().value).toBe('45500');
		getEntry.mockResolvedValue(entry({ odometer: 45100 }));

		onlineStatus.current = true;
		await settle();

		expect(odometerInput().value).toBe('45500');
	});
});

describe('edit odometer reading latest-reading note', () => {
	test('the note is announced through a status region that is always present', async () => {
		getEntries.mockResolvedValue(latest([entry({ id: 'newest', odometer: 60000 })]));
		mount();
		await settle();

		expect(screen.getByRole('status')).toHaveTextContent('Your latest reading is 60,000.');
		expect(screen.getByRole('status')).not.toHaveTextContent('Are you sure');

		await fireEvent.input(odometerInput(), { target: { value: '61000' } });
		expect(screen.getByRole('status')).toBeEmptyDOMElement();
	});

	test('editing the reading clears its error', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '' } });
		await save();
		expect(odometerInput()).toHaveAttribute('aria-invalid', 'true');

		await fireEvent.input(odometerInput(), { target: { value: '59000' } });

		expect(odometerInput()).toHaveAttribute('aria-invalid', 'false');
		expect(screen.queryByText('Odometer reading is required')).toBeNull();
	});

	test('editing the latest entry itself never shows the note', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '100' } });

		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('no note when the entry is dated before the newest reading', async () => {
		getEntries.mockResolvedValue(
			latest([
				entry({ id: 'newest', odometer: 60000, recordedAt: new Date(2026, 3, 1, 12).toISOString() })
			])
		);
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '44000' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();

		await fireEvent.input(dateInput(), { target: { value: '2026-04-02' } });
		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();
	});

	test('shows the note when a same-day entry is edited at or below the newest reading', async () => {
		getEntries.mockResolvedValue(latest([entry({ id: 'newest', odometer: 60000 })]));
		mount();
		await settle();

		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();

		await fireEvent.input(odometerInput(), { target: { value: '61000' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();

		await fireEvent.input(odometerInput(), { target: { value: '59000' } });
		expect(screen.getByText(LATEST_NOTE)).toHaveTextContent('Your latest reading is 60,000.');
	});
});

describe('edit odometer reading validation', () => {
	test('a cleared reading is announced and linked to its input', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '' } });
		await save();

		const input = odometerInput();
		expect(input).toHaveAttribute('aria-invalid', 'true');
		const error = document.getElementById(input.getAttribute('aria-describedby') as string);
		expect(error).toHaveTextContent('Odometer reading is required');
		expect(error).toHaveAttribute('role', 'alert');
	});

	test('a cleared reading is required instead of being saved as 0', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '' } });
		await save();

		expect(screen.getByText('Odometer reading is required')).toBeInTheDocument();
		expect(odometerInput()).toHaveClass('border-destructive');
		expect(update).not.toHaveBeenCalled();
	});

	test('a cleared reading does not show the latest reading', async () => {
		getEntries.mockResolvedValue(latest([entry({ id: 'newest', odometer: 60000 })]));
		mount();
		await settle();

		expect(screen.queryByText(LATEST_NOTE)).not.toBeNull();
		await fireEvent.input(odometerInput(), { target: { value: '' } });
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('a negative reading is rejected and nothing is saved', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '-1' } });
		await save();

		expect(screen.getByText('Odometer must be 0 or greater')).toBeInTheDocument();
		expect(odometerInput()).toHaveClass('border-destructive');
		expect(update).not.toHaveBeenCalled();
	});

	test('a fractional reading that reaches validation is rejected as not whole', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '10.5' } });
		await fireEvent.submit(odometerInput().closest('form') as HTMLFormElement);
		await settle();

		expect(screen.getByText('Odometer must be a whole number')).toBeInTheDocument();
		expect(update).not.toHaveBeenCalled();
	});

	test('a cleared date is required', async () => {
		mount();
		await settle();

		await fireEvent.input(dateInput(), { target: { value: '' } });
		await save();

		expect(screen.getByText('Date is required')).toBeInTheDocument();
		expect(update).not.toHaveBeenCalled();
	});

	test('a note over 500 characters is rejected', async () => {
		mount();
		await settle();

		await fireEvent.input(noteInput(), { target: { value: 'y'.repeat(501) } });
		await save();

		expect(screen.getByText('Note must be 500 characters or less')).toBeInTheDocument();
		expect(update).not.toHaveBeenCalled();
	});
});

describe('edit odometer reading save', () => {
	test('the form actions meet the 40px tap target', async () => {
		mount();
		await settle();

		for (const name of ['Delete', 'Cancel', 'Save reading']) {
			expect(screen.getByRole('button', { name })).toHaveClass('h-10');
		}
	});

	test('saves changed values at local noon and returns to the vehicle', async () => {
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '45500' } });
		await fireEvent.input(dateInput(), { target: { value: '2026-03-16' } });
		await fireEvent.input(noteInput(), { target: { value: '' } });
		await save();

		expect(update).toHaveBeenCalledWith('o1', {
			odometer: 45500,
			recordedAt: new Date(2026, 2, 16, 12, 0, 0).toISOString(),
			note: '',
			expectedUpdatedAt: '2026-03-15T12:00:00.000Z'
		});
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('an emptied note is sent as an empty string so the server clears it', async () => {
		mount();
		await settle();

		await fireEvent.input(noteInput(), { target: { value: '' } });
		await save();

		expect(update).toHaveBeenCalledWith('o1', expect.objectContaining({ note: '' }));
	});

	test.each([
		{ stored: 'absent', note: undefined },
		{ stored: 'an empty string', note: '' }
	])(
		'an entry that had no note still omits the note on save (stored as $stored)',
		async ({ note }) => {
			getEntry.mockResolvedValue(entry({ note }));
			mount();
			await settle();

			expect(noteInput().value).toBe('');
			await fireEvent.input(odometerInput(), { target: { value: '45500' } });
			await save();

			expect(update).toHaveBeenCalledTimes(1);
			expect(update.mock.calls[0]?.[1]).toMatchObject({ odometer: 45500 });
			expect(update.mock.calls[0]?.[1]?.note).toBeUndefined();
		}
	);

	test('a cleared note is still empty after a reload and is not sent again', async () => {
		let stored = entry();
		update.mockImplementation(async (_id, changes) => {
			const { expectedUpdatedAt: _version, ...sent } = changes;
			const kept = Object.entries(sent).filter(([, value]) => value !== undefined);
			stored = { ...stored, ...Object.fromEntries(kept), updatedAt: 'cleared-version' };
			return stored;
		});
		getEntry.mockImplementation(async () => stored);
		mount();
		await settle();

		await fireEvent.input(noteInput(), { target: { value: '' } });
		await save();
		cleanup();
		mount();
		await settle();

		expect(stored.note).toBe('');
		expect(noteInput().value).toBe('');
		await fireEvent.input(odometerInput(), { target: { value: '45500' } });
		await save();

		expect(update).toHaveBeenCalledTimes(2);
		expect(update.mock.calls[1]?.[1]).toMatchObject({
			odometer: 45500,
			expectedUpdatedAt: 'cleared-version'
		});
		expect(update.mock.calls[1]?.[1]?.note).toBeUndefined();
	});

	test('returns to the returnTo target after saving', async () => {
		pageState.url = new URL('http://localhost/vehicles/v1/odometer/o1/edit?returnTo=/trips');
		mount();
		await settle();

		await save();

		expect(goto).toHaveBeenCalledWith('/trips');
	});

	test('a failed save shows the server message and stays on the page', async () => {
		update.mockRejectedValue(new ApiError('Reading conflicts with a later trip', 400));
		mount();
		await settle();

		await save();

		const error = screen.getByText(
			"Couldn't update the reading. Reading conflicts with a later trip."
		);
		expect(error).toHaveAttribute('role', 'alert');
		expect(document.activeElement).toBe(error);
		expect(goto).not.toHaveBeenCalled();
	});

	test('an out-of-order refusal is shown on the odometer field and focuses it', async () => {
		getEntries.mockResolvedValue(latest([entry({ id: 'newest', odometer: 60000 })]));
		update.mockRejectedValue(
			new ApiError('Mileage must be less than 50000 (from later entry)', 400, {
				messageCode: 'MILEAGE_NOT_BEFORE_LATER',
				values: { after: 50_000 }
			})
		);
		mount();
		await settle();

		await fireEvent.input(odometerInput(), { target: { value: '55000' } });
		await save();

		const input = odometerInput();
		expect(input).toHaveAttribute('aria-invalid', 'true');
		const error = document.getElementById(input.getAttribute('aria-describedby') as string);
		expect(error).toHaveTextContent('Mileage must be less than 50,000 (from later entry).');
		expect(error).toHaveAttribute('role', 'alert');
		expect(document.activeElement).toBe(input);
		expect(screen.queryByText(/Couldn't update the reading/)).toBeNull();
		expect(screen.queryByText(LATEST_NOTE)).toBeNull();
	});

	test('a failed check moves focus to the first invalid field', async () => {
		mount();
		await settle();

		await fireEvent.input(dateInput(), { target: { value: '' } });
		await fireEvent.input(noteInput(), { target: { value: 'y'.repeat(501) } });
		await save();

		expect(document.activeElement).toBe(dateInput());
	});

	test('a server refusal without a message shows the generic message', async () => {
		update.mockRejectedValue(new ApiError('', 400));
		mount();
		await settle();

		await save();

		expect(screen.getByText(/^Couldn't update the reading\./)).toBeInTheDocument();
		expect(queueReadingChange).not.toHaveBeenCalled();
	});

	test('Save reading is disabled while saving', async () => {
		update.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();

		await save();

		expect(screen.getByRole('button', { name: 'Save reading' })).toBeDisabled();
	});

	test('Cancel and Back return without saving', async () => {
		mount();
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Back' }));

		expect(goto).toHaveBeenCalledTimes(2);
		expect(goto).toHaveBeenNthCalledWith(1, '/vehicles/v1?tab=odometer');
		expect(update).not.toHaveBeenCalled();
	});
});

describe('edit odometer reading delete', () => {
	test('Cancel in the confirmation keeps the entry', async () => {
		mount();
		await settle();

		const dialog = await openDeleteDialog();
		expect(dialog).toHaveTextContent(
			"Delete the 45,000 reading from Mar 15, 2026? This can't be undone."
		);
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
		await settle();

		expect(deleteEntry).not.toHaveBeenCalled();
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	test('confirming deletes the entry, at the version that was loaded, and navigates back', async () => {
		mount();
		await settle();

		const dialog = await openDeleteDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();

		expect(deleteEntry).toHaveBeenCalledWith('o1', '2026-03-15T12:00:00.000Z');
		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer');
	});

	test('a failed delete shows the error inside the dialog', async () => {
		deleteEntry.mockRejectedValue(new ApiError('Linked to a trip', 409));
		mount();
		await settle();

		const dialog = await openDeleteDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();

		expect(
			within(screen.getByRole('dialog')).getByText("Couldn't delete the reading. Linked to a trip.")
		).toBeInTheDocument();
		expect(goto).not.toHaveBeenCalled();
	});

	test('a delete refusal without a message shows the generic message', async () => {
		deleteEntry.mockRejectedValue(new ApiError('', 403));
		mount();
		await settle();

		const dialog = await openDeleteDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();

		expect(screen.getByText(/^Couldn't delete the reading\./)).toBeInTheDocument();
		expect(queueReadingChange).not.toHaveBeenCalled();
	});

	test('the confirm button is disabled while deleting', async () => {
		deleteEntry.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();

		const dialog = await openDeleteDialog();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await settle();

		expect(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
		).toBeDisabled();
	});

	test('a save in flight counts as unsaved changes', async () => {
		update.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();

		await save();

		expect(hasPendingSave()).toBe(true);
	});
});

describe('edit odometer reading photos', () => {
	test("shows the reading's photos", async () => {
		photoMocks.getPhotos.mockResolvedValue(photoPage([photo('p1'), photo('p2')]));
		mount();
		await settle();

		expect(photoMocks.getPhotos).toHaveBeenCalledWith('odometer_entry', 'o1');
		expect(screen.getByAltText('p1.jpg')).toHaveAttribute('src', '/thumbs/odometer_entry/o1/p1');
		expect(screen.getByAltText('p2.jpg')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument();
	});

	test('a reading without photos shows the empty state', async () => {
		mount();
		await settle();

		expect(screen.getByText('No photos or receipts yet.')).toBeInTheDocument();
	});

	test('a confirmed photo delete removes only that photo and keeps the reading', async () => {
		photoMocks.getPhotos.mockResolvedValue(photoPage([photo('p1'), photo('p2')]));
		mount();
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Delete p2.jpg' }));
		await settle();
		const confirm = screen.getByRole('alertdialog');
		expect(within(confirm).getByText('Delete photo?')).toBeInTheDocument();
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
		await settle();

		expect(photoMocks.deletePhoto).toHaveBeenCalledWith('odometer_entry', 'o1', 'p2');
		expect(screen.queryByAltText('p2.jpg')).toBeNull();
		expect(screen.getByAltText('p1.jpg')).toBeInTheDocument();
		expect(deleteEntry).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
	});
});

describe('odometer edit page in the demo', () => {
	test('the form has no Delete button', async () => {
		getEntry.mockResolvedValue(entry());
		const signOut = signInAsDemo();
		try {
			mount();
			await settle();

			expect(screen.getByRole('button', { name: /save/i })).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
		} finally {
			signOut();
		}
	});
});

describe('edit odometer reading location', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		authStore.clearUser();
		localStorage.clear();
	});

	test('a point change made before a delete is not sent', async () => {
		vi.spyOn(settingsStore, 'settings', 'get').mockReturnValue({
			locationEnabled: true,
			locationPrecision: 'exact'
		} as never);
		authStore.setUser({
			id: 'u1',
			email: 'a@example.com',
			displayName: 'A',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z'
		});
		getEntry.mockResolvedValue(
			entry({ canEditLocation: true, latE6: 47_606_200, lngE6: -122_332_100 })
		);
		mount();
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Remove location' }, { timeout: 5000 })
		);
		markLocationsCleared('u1', false);
		await save();
		expect(update).toHaveBeenCalledOnce();
		expect(update.mock.calls[0]?.[1]).not.toHaveProperty('latE6');
	});
});
