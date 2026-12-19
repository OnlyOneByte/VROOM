import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const create = vi.hoisted(() => vi.fn());
const uploadPhoto = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const remove = vi.hoisted(() => vi.fn());
const getEntry = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/odometer-api.ts', () => ({
	odometerApi: { create, uploadPhoto, update, delete: remove, getEntry }
}));

const reading = (clientId: string, odometer = 45210) => ({
	clientId,
	vehicleId: 'vehicle-1',
	odometer,
	recordedAt: '2026-11-10T12:00:00.000Z',
	note: 'Oil change'
});

function photo(name: string): File {
	return new File([new Uint8Array(10)], name, { type: 'image/jpeg' });
}

async function signIn(owner: string) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const outbox = await import('../odometer-outbox');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	const notify = vi.spyOn(appStore, 'addNotification');
	const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
	const { syncManager } = await import('../sync-manager');
	const { ApiError } = await import('#lib/utils/error-handling.ts');
	const queuedPhotos = await import('../outbox-photos');
	return { storage, queuedPhotos, outbox, notify, onlineStatus, syncManager, ApiError };
}

const AS = { headers: { 'X-Queued-For': 'user-a' } };

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	create.mockImplementation(async (vehicleId: string, data: { clientId: string }) => ({
		id: `entry-${data.clientId}`,
		vehicleId
	}));
	uploadPhoto.mockResolvedValue({});
	update.mockResolvedValue({});
	remove.mockResolvedValue(undefined);
	getEntry.mockResolvedValue({
		id: 'e1',
		odometer: 47000,
		recordedAt: '2026-11-12T12:00:00.000Z',
		updatedAt: '2026-11-12T12:00:00.000Z'
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe('sending odometer readings saved on this device', () => {
	it('sends each reading with its client id, then forgets it', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r2', 200), [], { shrink: false });

		await outbox.sendReadings();

		const { vehicleId: _vehicleId, ...sent } = reading('r1', 100);
		expect(create.mock.calls).toEqual([
			['vehicle-1', sent, AS],
			['vehicle-1', expect.objectContaining({ clientId: 'r2', odometer: 200 }), AS]
		]);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
	});

	it('stops sending when someone else signs in part way through', async () => {
		const { outbox, storage } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r2', 200), [], { shrink: false });
		create.mockImplementationOnce(async (vehicleId: string) => {
			storage.setOfflineQueueOwner('user-b');
			return { id: 'entry-r1', vehicleId };
		});

		expect(await outbox.sendReadings()).toBe(true);

		expect(create).toHaveBeenCalledTimes(1);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([
			expect.objectContaining({ clientId: 'r1' }),
			expect.objectContaining({ clientId: 'r2' })
		]);
	});

	it('a queued reading is announced and asks for a sync', async () => {
		const { outbox, notify, syncManager } = await signIn('user-a');
		const requestAutoSync = vi.spyOn(syncManager, 'requestAutoSync');

		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		expect(notify).toHaveBeenCalledWith({
			type: 'info',
			message: "Reading saved on this device. It syncs when you're back online."
		});
		expect(requestAutoSync).toHaveBeenCalledTimes(1);
	});

	it('saving the same client id again replaces the queued reading', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r1', 150), [], { shrink: false });

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1', 150)]);
	});

	it('photos past the device limit are refused before anything is stored', async () => {
		const { outbox, queuedPhotos } = await signIn('user-a');
		const many = Array.from({ length: queuedPhotos.MAX_QUEUED_PHOTOS + 1 }, (_, i) =>
			photo(`${i}.jpg`)
		);

		expect(await outbox.queueReading('user-a', reading('r1'), many, { shrink: false })).toMatch(
			/^This device is already holding as many photos as it can until they upload\. Remove this reading's photos/
		);

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});

	it('when the reading cannot be written, its photos are removed again', async () => {
		const { outbox, queuedPhotos } = await signIn('user-a');
		const factory = indexedDB;
		const open = factory.open.bind(factory);
		vi.spyOn(factory, 'open').mockImplementation((name: string, version?: number) => {
			if (name === 'vroom_offline') throw new Error('quota');
			return open(name, version);
		});

		expect(
			await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg')], { shrink: false })
		).toBe(false);

		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});

	it('saving the same reading again without photos removes the earlier photos', async () => {
		const { outbox, queuedPhotos } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg')], { shrink: false });
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		await vi.waitFor(async () => expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0));
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1')]);
	});

	it('uploads the queued photos to the new entry in order, then removes them', async () => {
		const { outbox, queuedPhotos } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});

		await outbox.sendReadings();

		expect(uploadPhoto.mock.calls.map(([id, file]) => [id, (file as File).name])).toEqual([
			['entry-r1', 'a.jpg'],
			['entry-r1', 'b.jpg']
		]);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});

	it('a network failure keeps the reading and stops, so it is sent again later', async () => {
		const { outbox, notify } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r2', 200), [], { shrink: false });
		create.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		notify.mockClear();
		expect(await outbox.sendReadings()).toBe(false);

		expect(create).toHaveBeenCalledTimes(1);
		expect((await outbox.loadQueuedReadings('user-a')).map(r => r.clientId)).toEqual(['r1', 'r2']);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a refused reading is dropped with a notice naming it, and the rest still go', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 45210), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r2', 45300), [], { shrink: false });
		create.mockRejectedValueOnce(new ApiError('Vehicle not found', 404));

		notify.mockClear();
		await outbox.sendReadings();

		expect(create).toHaveBeenCalledTimes(2);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect(notify).toHaveBeenCalledTimes(1);
		const notice = notify.mock.calls[0]?.[0];
		expect(notice).toMatchObject({
			type: 'error',
			urgent: true,
			description: 'Vehicle not found.',
			duration: Number.POSITIVE_INFINITY
		});
		expect(notice?.message).toMatch(/^Your odometer reading of 45,210 from .+ wasn't saved$/);
	});

	it("a refused reading's queued photos are removed with it", async () => {
		const { outbox, ApiError, queuedPhotos } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});
		create.mockRejectedValueOnce(new ApiError('Vehicle not found', 404));

		await outbox.sendReadings();

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect(uploadPhoto).not.toHaveBeenCalled();
		await vi.waitFor(async () => expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0));
	});

	it('the refusal notice still shows while other errors are muted', async () => {
		const { outbox, ApiError } = await signIn('user-a');
		const { appStore } = await import('#lib/stores/app.svelte.ts');
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });
		create.mockRejectedValueOnce(new ApiError('Vehicle not found', 404));
		appStore.muteErrors(60_000);

		await outbox.sendReadings();

		expect(appStore.notifications.filter(n => n.type === 'error').map(n => n.message)).toEqual([
			expect.stringMatching(/wasn't saved$/)
		]);
	});

	it('an expired session keeps the reading for after sign-in, with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });
		create.mockRejectedValueOnce(
			new ApiError('Session expired', 401, undefined, 'AuthenticationError')
		);

		notify.mockClear();
		expect(await outbox.sendReadings()).toBe(false);

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1')]);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a photo that fails for a network reason keeps the reading; the resend uploads only what is left', async () => {
		const { outbox, queuedPhotos } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});
		uploadPhoto.mockResolvedValueOnce({}).mockRejectedValueOnce(new TypeError('Failed to fetch'));

		await outbox.sendReadings();
		expect(await outbox.loadQueuedReadings('user-a')).toHaveLength(1);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(1);

		await outbox.sendReadings();

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[1]?.[1]).toMatchObject({ clientId: 'r1' });
		expect(uploadPhoto.mock.calls.map(([, file]) => (file as File).name)).toEqual([
			'a.jpg',
			'b.jpg',
			'b.jpg'
		]);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect((await queuedPhotos.queuedPhotoTotals()).count).toBe(0);
	});

	it('a photo the server refuses is skipped and the reading still counts as sent', async () => {
		const { outbox, ApiError } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});
		uploadPhoto.mockRejectedValueOnce(new ApiError('Unsupported file', 415));

		await outbox.sendReadings();

		expect(uploadPhoto).toHaveBeenCalledTimes(2);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
	});

	it("only another account's readings are left alone", async () => {
		const other = await signIn('user-b');
		await other.outbox.queueReading('user-b', reading('theirs'), [], { shrink: false });
		const { outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('mine'), [], { shrink: false });

		await outbox.sendReadings();

		expect(create.mock.calls.map(([, data]) => (data as { clientId: string }).clientId)).toEqual([
			'mine'
		]);
		expect(await outbox.loadQueuedReadings('user-b')).toHaveLength(1);
	});
});

describe('odometer edits and deletes saved on this device', () => {
	const change = (kind: 'update' | 'delete', odometer = 45210) => ({
		kind,
		entryId: 'e1',
		vehicleId: 'vehicle-1',
		expectedUpdatedAt: '2026-11-10T12:00:00.000Z',
		odometer,
		recordedAt: '2026-11-10T12:00:00.000Z'
	});

	it('sends an edit with the version it was made against, in queue order', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', { ...change('update', 45500), note: 'Fixed' });
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		expect(await outbox.sendReadings()).toBe(true);

		expect(update).toHaveBeenCalledWith(
			'e1',
			{
				odometer: 45500,
				recordedAt: '2026-11-10T12:00:00.000Z',
				note: 'Fixed',
				expectedUpdatedAt: '2026-11-10T12:00:00.000Z'
			},
			AS
		);
		expect(create).toHaveBeenCalledTimes(1);
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('a queued edit or delete is announced and asks for a sync', async () => {
		const { outbox, notify, syncManager } = await signIn('user-a');
		const requestAutoSync = vi.spyOn(syncManager, 'requestAutoSync');

		await outbox.queueReadingChange('user-a', change('update'));
		await outbox.queueReadingChange('user-a', change('delete'));

		expect(notify.mock.calls.map(([notice]) => notice)).toEqual([
			{ type: 'info', message: "Change saved on this device. It syncs when you're back online." },
			{ type: 'info', message: "Reading will be deleted when you're back online." }
		]);
		expect(requestAutoSync).toHaveBeenCalledTimes(2);
	});

	it('a second edit of the same reading replaces the first and keeps its other fields', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', { ...change('update'), driverId: 'd1' });
		await outbox.queueReadingChange('user-a', { ...change('update', 46000), note: 'Again' });

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ kind: 'update', odometer: 46000, note: 'Again', driverId: 'd1' })
		]);
	});

	it('an edit made against a newer copy keeps the earlier version, so the sync sees the clash', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', { ...change('update'), driverId: 'd1' });
		await outbox.queueReadingChange('user-a', {
			...change('update', 46000),
			expectedUpdatedAt: '2026-11-12T09:00:00.000Z'
		});

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({
				odometer: 46000,
				driverId: 'd1',
				expectedUpdatedAt: '2026-11-10T12:00:00.000Z'
			})
		]);
		update.mockResolvedValueOnce({ updatedAt: '2026-11-13T00:00:00.000Z' });
		await outbox.sendReadings();
		expect(update).toHaveBeenCalledWith(
			'e1',
			expect.objectContaining({ expectedUpdatedAt: '2026-11-10T12:00:00.000Z' }),
			AS
		);
	});

	it('an online save drops the queued edits made against the version it saved over', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		await outbox.queueReadingChange('user-a', {
			...change('update', 45600),
			entryId: 'e2',
			expectedUpdatedAt: 'other'
		});
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		await outbox.forgetQueuedReadingUpdates('user-a', 'e1', '2026-11-10T12:00:00.000Z');

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ entryId: 'e2' })
		]);
		expect(await outbox.loadQueuedReadings('user-a')).toHaveLength(1);
	});

	it('clearing stored locations strips them from queued readings and edits', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReading(
			'user-a',
			{ ...reading('r1'), latE6: 1, lngE6: 2, location: 'Home' },
			[],
			{ shrink: false }
		);
		await outbox.queueReadingChange('user-a', {
			...change('update'),
			latE6: 3,
			lngE6: 4,
			base: { odometer: 45000, latE6: 5, lngE6: 6 }
		});

		await outbox.clearQueuedReadingLocations('user-a', false);
		const [queued] = await outbox.loadQueuedReadings('user-a');
		const [edit] = await outbox.loadQueuedChanges('user-a');
		expect(queued).toMatchObject({ clientId: 'r1', location: 'Home' });
		expect(queued).not.toHaveProperty('latE6');
		expect(edit).not.toHaveProperty('latE6');
		expect(edit).not.toHaveProperty('lngE6');
		expect(edit?.base).toEqual({ odometer: 45000 });

		await outbox.clearQueuedReadingLocations('user-a', true);
		expect((await outbox.loadQueuedReadings('user-a'))[0]).not.toHaveProperty('location');
	});

	it('an edit saved while an earlier edit is sending is sent in the same run, against the new version', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockImplementationOnce(async () => {
			await outbox.queueReadingChange('user-a', change('update', 45600));
			return { updatedAt: '2026-11-11T08:00:00.000Z' };
		});

		expect(await outbox.sendReadings()).toBe(true);

		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ odometer: 45600, expectedUpdatedAt: '2026-11-11T08:00:00.000Z' }),
			AS
		);
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('an edit of a reading waiting to be deleted is refused, and the delete stays', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('delete'));

		expect(await outbox.queueReadingChange('user-a', change('update', 46000))).toBe(
			"This reading will be deleted when you're back online, so it can't be changed now."
		);

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ kind: 'delete', odometer: 45210 })
		]);
	});

	it('an edit the server already has, from a send whose reply was lost, is dropped with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', { ...change('update', 45500), note: 'Fixed' });
		update.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockResolvedValueOnce({
			id: 'e1',
			odometer: 45500,
			recordedAt: '2026-11-10T12:00:00.000Z',
			note: 'Fixed',
			updatedAt: '2026-11-11T08:00:00.000Z'
		});
		notify.mockClear();

		expect(await outbox.sendReadings()).toBe(true);

		expect(getEntry).toHaveBeenCalledWith('e1');
		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('a delete replaces a queued edit of the same reading', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 46000));
		await outbox.queueReadingChange('user-a', change('delete'));

		await outbox.sendReadings();

		expect(update).not.toHaveBeenCalled();
		expect(remove).toHaveBeenCalledWith('e1', '2026-11-10T12:00:00.000Z', AS);
	});

	it('a queued delete keeps what it was deleted from, without the location', async () => {
		const { outbox } = await signIn('user-a');
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		await outbox.queueReadingChange('user-a', {
			...change('delete'),
			base: { ...start, latE6: 5, lngE6: 6 }
		});

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ kind: 'delete', base: start })
		]);
	});

	it('a delete saved while an edit is sending is kept and sent against the new version', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockImplementationOnce(async () => {
			await outbox.queueReadingChange('user-a', change('delete'));
			return { updatedAt: '2026-11-11T08:00:00.000Z' };
		});

		await outbox.sendReadings();
		await outbox.sendReadings();

		expect(remove).toHaveBeenCalledWith('e1', '2026-11-11T08:00:00.000Z', AS);
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('when the check after a conflict fails for a network reason, the change is kept with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		notify.mockClear();

		expect(await outbox.sendReadings()).toBe(false);

		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedChanges('user-a')).toHaveLength(1);
	});

	it('an edit whose reading was deleted after a conflict is dropped with a notice saying so', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockRejectedValueOnce(new ApiError('Odometer entry not found', 404));
		notify.mockClear();

		expect(await outbox.sendReadings()).toBe(true);

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringMatching(/^Your change to the odometer reading of 45,500 from /),
				description: "It was deleted, or you can't open it any more."
			})
		);
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('an edit of a reading deleted elsewhere is dropped with a notice saying so', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockRejectedValueOnce(new ApiError('Odometer entry not found', 404));
		notify.mockClear();

		await outbox.sendReadings();

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ description: "It was deleted, or you can't open it any more." })
		);
	});

	it('a reading already deleted elsewhere counts as deleted, with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('delete'));
		remove.mockRejectedValueOnce(new ApiError('Odometer entry not found', 404));

		notify.mockClear();
		expect(await outbox.sendReadings()).toBe(true);

		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('an edit to a reading changed on another device is dropped with a notice naming it', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);

		notify.mockClear();
		await outbox.sendReadings();

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				urgent: true,
				message: expect.stringMatching(
					/^Your change to the odometer reading of 45,500 from .+ wasn't saved$/
				),
				description: 'It was changed on another device. Open it to check it, then try again.',
				duration: Number.POSITIVE_INFINITY
			})
		);
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	describe('a reading changed on another device since the edit', () => {
		const V2 = '2026-11-12T09:00:00.000Z';
		const base = {
			odometer: 45210,
			recordedAt: '2026-11-10T12:00:00.000Z',
			note: 'Old',
			driverId: 'd1'
		};
		const theirs = (fields: Record<string, unknown>) => ({
			id: 'e1',
			...base,
			latE6: null,
			lngE6: null,
			...fields,
			updatedAt: V2
		});

		async function sendAfterConflict(
			edit: Record<string, unknown>,
			current: Record<string, unknown>
		) {
			const signedIn = await signIn('user-a');
			await signedIn.outbox.queueReadingChange('user-a', { ...change('update'), base, ...edit });
			update.mockRejectedValueOnce(
				new signedIn.ApiError(
					'This reading was changed elsewhere.',
					409,
					undefined,
					'ODOMETER_CHANGED'
				)
			);
			getEntry.mockResolvedValueOnce(theirs(current));
			signedIn.notify.mockClear();
			await signedIn.outbox.sendReadings();
			return signedIn;
		}

		it('is merged when the other device changed different fields, keeping both', async () => {
			const { outbox, notify } = await sendAfterConflict(
				{ odometer: 45500, note: 'Old' },
				{ driverId: 'd2', note: 'Theirs' }
			);

			expect(update).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenLastCalledWith(
				'e1',
				{
					odometer: 45500,
					recordedAt: '2026-11-10T12:00:00.000Z',
					note: 'Theirs',
					expectedUpdatedAt: V2
				},
				AS
			);
			expect(notify).not.toHaveBeenCalled();
			expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
		});

		it('is refused with a notice when both devices changed the same field differently', async () => {
			const { outbox, notify } = await sendAfterConflict({ odometer: 45500 }, { odometer: 45300 });

			expect(update).toHaveBeenCalledTimes(1);
			expect(notify).toHaveBeenCalledWith(
				expect.objectContaining({
					description: 'It was changed on another device. Open it to check it, then try again.'
				})
			);
			expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
		});

		it('is refused when it changes a field whose starting value it does not know', async () => {
			const { notify } = await sendAfterConflict(
				{ base: { odometer: 45210, recordedAt: base.recordedAt }, driverId: 'd3' },
				{ odometer: 45300 }
			);

			expect(update).toHaveBeenCalledTimes(1);
			expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
		});

		it('is merged when the other change was its own earlier edit, sent while the form was open', async () => {
			const { notify } = await sendAfterConflict(
				{ base: { ...base, note: 'Sent' }, odometer: 45210, note: 'Newer' },
				{ note: 'Sent' }
			);

			expect(update).toHaveBeenLastCalledWith(
				'e1',
				expect.objectContaining({ note: 'Newer', expectedUpdatedAt: V2 }),
				AS
			);
			expect(notify).not.toHaveBeenCalled();
		});
	});

	it('a later edit from a newer copy keeps the earlier queued change, and both reach the server', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		const V2 = '2026-11-12T09:00:00.000Z';
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		await outbox.queueReadingChange('user-a', { ...change('update'), note: 'Mine', base: start });
		await outbox.queueReadingChange('user-a', {
			...change('update', 46000),
			note: 'Old',
			expectedUpdatedAt: V2,
			base: { ...start, driverId: 'd2' }
		});
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ odometer: 46000, note: 'Mine', base: start })
		]);
		update.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockResolvedValueOnce({ id: 'e1', ...start, driverId: 'd2', updatedAt: V2 });
		notify.mockClear();

		await outbox.sendReadings();

		expect(update).toHaveBeenLastCalledWith(
			'e1',
			{ ...start, odometer: 46000, note: 'Mine', expectedUpdatedAt: V2 },
			AS
		);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a queued edit stores only the starting values of the fields it sets', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', {
			...change('update'),
			note: 'Mine',
			base: { odometer: 45210, note: 'Old', latE6: 5, lngE6: 6, driverId: 'd1' }
		});

		const [edit] = await outbox.loadQueuedChanges('user-a');
		expect(edit?.base).toEqual({ odometer: 45210, note: 'Old' });
	});

	it('a send that finishes after locations were cleared puts no location back on the device', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update', 45500));
		update.mockImplementationOnce(async () => {
			await outbox.queueReadingChange('user-a', { ...change('update', 45600), note: 'Later' });
			await outbox.clearQueuedReadingLocations('user-a', false);
			return {
				id: 'e1',
				odometer: 45500,
				recordedAt: '2026-11-10T12:00:00.000Z',
				latE6: 5,
				lngE6: 6,
				updatedAt: '2026-11-11T08:00:00.000Z'
			};
		});
		update.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		await outbox.sendReadings();

		const queued = await outbox.loadQueuedChanges('user-a');
		expect(queued).toHaveLength(1);
		expect(JSON.stringify(queued)).not.toMatch(/latE6|lngE6/);
	});

	describe('a change saved while a merged send for the same reading is in flight', () => {
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		const edit = (fields: Record<string, unknown>) => ({
			...change('update'),
			...start,
			base: start,
			...fields
		});

		async function serve(
			current: Record<string, unknown>,
			during: (outbox: Awaited<ReturnType<typeof signIn>>['outbox']) => Promise<unknown>
		) {
			const signedIn = await signIn('user-a');
			const server: Record<string, unknown> = {
				id: 'e1',
				...start,
				latE6: null,
				lngE6: null,
				...current,
				updatedAt: '2026-11-12T09:00:00.000Z'
			};
			const stale = (version: unknown) =>
				version !== server['updatedAt'] &&
				new signedIn.ApiError('changed', 409, undefined, 'ODOMETER_CHANGED');
			let calls = 0;
			getEntry.mockImplementation(async () => ({ ...server }));
			update.mockImplementation(async (_id: string, data: Record<string, unknown>) => {
				if (calls++ === 1) await during(signedIn.outbox);
				const error = stale(data['expectedUpdatedAt']);
				if (error) throw error;
				for (const [key, value] of Object.entries(data))
					if (key !== 'expectedUpdatedAt' && value !== undefined) server[key] = value;
				server['updatedAt'] = `2026-12-0${calls}T00:00:00.000Z`;
				return { ...server };
			});
			remove.mockImplementation(async (_id: string, version: string) => {
				const error = stale(version);
				if (error) throw error;
				server['deleted'] = true;
			});
			await signedIn.outbox.queueReadingChange('user-a', edit({ odometer: 45500 }));
			signedIn.notify.mockClear();
			await signedIn.outbox.sendReadings();
			const errors = signedIn.notify.mock.calls.filter(([notice]) => notice.type === 'error');
			return { server, errors, notify: signedIn.notify };
		}

		it("keeps the other device's change to a field it leaves alone", async () => {
			const { server, errors } = await serve({ note: 'Theirs' }, outbox =>
				outbox.queueReadingChange(
					'user-a',
					edit({ odometer: 45600, base: { ...start, odometer: 45500 } })
				)
			);

			expect(server).toMatchObject({ odometer: 45600, note: 'Theirs' });
			expect(errors).toEqual([]);
		});

		it('is refused with a notice when it changes the field the other device changed', async () => {
			const { server, errors } = await serve({ note: 'Theirs' }, outbox =>
				outbox.queueReadingChange(
					'user-a',
					edit({ odometer: 45500, note: 'Mine2', base: { ...start, odometer: 45500 } })
				)
			);

			expect(server['note']).toBe('Theirs');
			expect(errors).toHaveLength(1);
		});

		it("is refused with a notice when it changes a field only the other device's change set", async () => {
			const { server, errors } = await serve({ driverId: 'b' }, outbox =>
				outbox.queueReadingChange(
					'user-a',
					edit({
						odometer: 45500,
						driverId: 'c',
						base: { ...start, odometer: 45500, driverId: 'a' }
					})
				)
			);

			expect(server['driverId']).toBe('b');
			expect(errors).toHaveLength(1);
		});

		it('a delete still deletes the reading, with the notice that it removed the other change', async () => {
			const { server, notify } = await serve({ note: 'Theirs' }, outbox =>
				outbox.queueReadingChange('user-a', {
					kind: 'delete',
					entryId: 'e1',
					vehicleId: 'vehicle-1',
					expectedUpdatedAt: start.recordedAt,
					odometer: 45500,
					recordedAt: start.recordedAt
				})
			);

			expect(server['deleted']).toBe(true);
			expect(notify).toHaveBeenCalledWith(
				expect.objectContaining({
					description: 'It had been changed on another device. Deleting it removed that change too.'
				})
			);
		});

		it("an undo of its own first change is sent back, keeping the other device's change", async () => {
			const { server, errors } = await serve({ note: 'Theirs' }, outbox =>
				outbox.queueReadingChange(
					'user-a',
					edit({ odometer: 45210, base: { ...start, odometer: 45500 } })
				)
			);

			expect(server).toMatchObject({ odometer: 45210, note: 'Theirs' });
			expect(errors).toEqual([]);
		});
	});

	describe('after an edit the server already had, from a send whose reply was lost', () => {
		const changed = (ApiError: Awaited<ReturnType<typeof signIn>>['ApiError']) =>
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED');
		const sentVersion = '2026-11-11T08:00:00.000Z';
		const onServer = {
			id: 'e1',
			odometer: 45500,
			recordedAt: '2026-11-10T12:00:00.000Z',
			note: 'Old',
			updatedAt: sentVersion
		};

		it('a delete saved during that send deletes the reading with no notice about another device', async () => {
			const { outbox, notify, ApiError } = await signIn('user-a');
			const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
			await outbox.queueReadingChange('user-a', {
				...change('update', 45500),
				note: 'Old',
				base: start
			});
			update.mockImplementationOnce(async () => {
				await outbox.queueReadingChange('user-a', {
					...change('delete', 45500),
					base: { ...start, odometer: 45500, driverId: null, latE6: null, lngE6: null }
				});
				throw changed(ApiError);
			});
			remove.mockRejectedValueOnce(changed(ApiError));
			getEntry.mockResolvedValue(onServer);
			notify.mockClear();

			await outbox.sendReadings();

			expect(remove).toHaveBeenLastCalledWith('e1', sentVersion, AS);
			expect(notify.mock.calls.map(([notice]) => notice.message)).toEqual([
				"Reading will be deleted when you're back online."
			]);
			expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
		});

		it('an edit saved during that send by an older app version, with no starting values, is still sent', async () => {
			const { outbox, notify, ApiError } = await signIn('user-a');
			await outbox.queueReadingChange('user-a', { ...change('update', 45500), note: 'Old' });
			update.mockImplementationOnce(async () => {
				await outbox.queueReadingChange('user-a', { ...change('update', 45600), note: 'Old' });
				throw changed(ApiError);
			});
			update.mockRejectedValueOnce(changed(ApiError));
			getEntry.mockResolvedValue(onServer);
			notify.mockClear();

			await outbox.sendReadings();

			expect(update).toHaveBeenLastCalledWith(
				'e1',
				expect.objectContaining({ odometer: 45600, expectedUpdatedAt: sentVersion }),
				AS
			);
			expect(notify.mock.calls.filter(([notice]) => notice.type === 'error')).toEqual([]);
		});
	});

	it('setting a field back while the first edit is sending sends the field back', async () => {
		const { outbox } = await signIn('user-a');
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		await outbox.queueReadingChange('user-a', {
			...change('update', 45500),
			note: 'Mine',
			base: start
		});
		update.mockImplementationOnce(async () => {
			await outbox.queueReadingChange('user-a', {
				...change('update', 45210),
				note: 'Old',
				base: { ...start, odometer: 45500, note: 'Mine' }
			});
			return {
				id: 'e1',
				...start,
				odometer: 45500,
				note: 'Mine',
				updatedAt: '2026-11-11T08:00:00.000Z'
			};
		});

		await outbox.sendReadings();

		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith(
			'e1',
			expect.objectContaining({ odometer: 45210, note: 'Old' }),
			AS
		);
	});

	it('clearing the note in a second edit removes the queued note', async () => {
		const { outbox } = await signIn('user-a');
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		await outbox.queueReadingChange('user-a', { ...change('update'), note: 'Mine', base: start });
		await outbox.queueReadingChange('user-a', {
			...change('update'),
			note: undefined,
			base: { ...start, note: 'Mine' }
		});

		const [edit] = await outbox.loadQueuedChanges('user-a');
		expect(edit?.note).toBeUndefined();
	});

	it('a merged edit whose earlier edit had no version is sent with the newer version', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', {
			...change('update'),
			expectedUpdatedAt: undefined
		});
		await outbox.queueReadingChange('user-a', {
			...change('update', 46000),
			expectedUpdatedAt: '2026-11-12T09:00:00.000Z'
		});

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([
			expect.objectContaining({ expectedUpdatedAt: '2026-11-12T09:00:00.000Z' })
		]);
	});

	it('a delete of a reading changed on another device still deletes it, with a notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('delete'));
		remove.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockResolvedValueOnce({ id: 'e1', updatedAt: '2026-11-12T09:00:00.000Z' });
		notify.mockClear();

		expect(await outbox.sendReadings()).toBe(true);

		expect(remove).toHaveBeenLastCalledWith('e1', '2026-11-12T09:00:00.000Z', AS);
		expect(notify).toHaveBeenCalledWith({
			type: 'info',
			message: expect.stringMatching(/^The odometer reading of 45,210 from .+ was deleted$/),
			description: 'It had been changed on another device. Deleting it removed that change too.'
		});
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it.each([
		['the driver, which the copy on this device leaves out', {}, { driverId: 'b' }],
		['only the location', { driverId: null }, { latE6: 7, lngE6: 8 }]
	])('a delete says so when another device changed %s', async (_, known, theirs) => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		const start = { odometer: 45210, recordedAt: '2026-11-10T12:00:00.000Z', note: 'Old' };
		await outbox.queueReadingChange('user-a', {
			...change('delete'),
			base: { ...start, ...known }
		});
		remove.mockRejectedValueOnce(
			new ApiError('This reading was changed elsewhere.', 409, undefined, 'ODOMETER_CHANGED')
		);
		getEntry.mockResolvedValueOnce({
			id: 'e1',
			...start,
			driverId: null,
			...theirs,
			updatedAt: '2026-11-12T09:00:00.000Z'
		});
		notify.mockClear();

		await outbox.sendReadings();

		expect(remove).toHaveBeenLastCalledWith('e1', '2026-11-12T09:00:00.000Z', AS);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				description: 'It had been changed on another device. Deleting it removed that change too.'
			})
		);
	});

	it('a refused delete is dropped with a notice naming the reading', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('delete'));
		remove.mockRejectedValueOnce(new ApiError("You don't have permission to do that", 403));

		notify.mockClear();
		await outbox.sendReadings();

		expect(notify.mock.calls[0]?.[0]).toMatchObject({
			message: expect.stringMatching(/^The odometer reading of 45,210 from .+ wasn't deleted$/)
		});
		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});

	it('a network failure keeps the change for the next run', async () => {
		const { outbox, notify } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update'));
		update.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		notify.mockClear();
		expect(await outbox.sendReadings()).toBe(false);

		expect(await outbox.loadQueuedChanges('user-a')).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('removing the queue clears queued changes too', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReadingChange('user-a', change('update'));

		await outbox.clearQueuedReadings('user-a');

		expect(await outbox.loadQueuedChanges('user-a')).toEqual([]);
	});
});

describe('the sync run and queued odometer readings', () => {
	it('a sync run sends the readings queued on this device', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		await syncManager.syncAll();

		expect(create).toHaveBeenCalledWith(
			'vehicle-1',
			expect.objectContaining({ clientId: 'r1' }),
			AS
		);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
	});

	it('a run that leaves a reading unsent is not reported as a success', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		const { lastSyncTime } = await import('../sync-state.svelte');
		onlineStatus.current = true;
		lastSyncTime.current = null;
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });
		create.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		const result = await syncManager.syncAll();

		expect(result).toMatchObject({ success: false, failed: 0, readingsUnsent: true });
		expect(lastSyncTime.current).toBeNull();
		expect(await outbox.loadQueuedReadings('user-a')).toHaveLength(1);
	});

	it('readings left from an earlier visit are sent when the app opens online', async () => {
		const first = await signIn('user-a');
		await first.outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		vi.resetModules();
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
		const { syncManager } = await import('../sync-manager');
		onlineStatus.current = true;
		vi.useFakeTimers();
		try {
			syncManager.setupAutoSync();
			storage.setOfflineQueueOwner('user-a');
			await vi.advanceTimersByTimeAsync(5000);
		} finally {
			vi.useRealTimers();
		}

		expect(create).toHaveBeenCalledWith(
			'vehicle-1',
			expect.objectContaining({ clientId: 'r1' }),
			AS
		);
	});
});
