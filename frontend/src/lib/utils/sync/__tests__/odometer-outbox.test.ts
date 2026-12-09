import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const create = vi.hoisted(() => vi.fn());
const uploadPhoto = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/odometer-api.ts', () => ({ odometerApi: { create, uploadPhoto } }));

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
	const storage = await import('../../offline-storage');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const outbox = await import('../odometer-outbox');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	const notify = vi.spyOn(appStore, 'addNotification');
	const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
	const { syncManager } = await import('../sync-manager');
	const { ApiError } = await import('#lib/utils/error-handling.ts');
	return { storage, outbox, notify, onlineStatus, syncManager, ApiError };
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	create.mockImplementation(async (vehicleId: string, data: { clientId: string }) => ({
		id: `entry-${data.clientId}`,
		vehicleId
	}));
	uploadPhoto.mockResolvedValue({});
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
			['vehicle-1', sent],
			['vehicle-1', expect.objectContaining({ clientId: 'r2', odometer: 200 })]
		]);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
	});

	it('saving the same client id again replaces the queued reading', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r1', 150), [], { shrink: false });

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1', 150)]);
	});

	it('photos past the device limit are refused before anything is stored', async () => {
		const { storage, outbox } = await signIn('user-a');
		const many = Array.from({ length: storage.MAX_QUEUED_PHOTOS + 1 }, (_, i) => photo(`${i}.jpg`));

		expect(await outbox.queueReading('user-a', reading('r1'), many, { shrink: false })).toMatch(
			/^This device is already holding as many photos as it can until they upload\. Remove this reading's photos/
		);

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect((await storage.queuedPhotoTotals()).count).toBe(0);
	});

	it('when the reading cannot be written, its photos are removed again', async () => {
		const { storage, outbox } = await signIn('user-a');
		const factory = indexedDB;
		const open = factory.open.bind(factory);
		vi.spyOn(factory, 'open').mockImplementation((name: string, version?: number) => {
			if (name === 'vroom_offline') throw new Error('quota');
			return open(name, version);
		});

		expect(
			await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg')], { shrink: false })
		).toBe(false);

		expect((await storage.queuedPhotoTotals()).count).toBe(0);
	});

	it('saving the same reading again without photos removes the earlier photos', async () => {
		const { storage, outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg')], { shrink: false });
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		await vi.waitFor(async () => expect((await storage.queuedPhotoTotals()).count).toBe(0));
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1')]);
	});

	it('uploads the queued photos to the new entry in order, then removes them', async () => {
		const { storage, outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});

		await outbox.sendReadings();

		expect(uploadPhoto.mock.calls.map(([id, file]) => [id, (file as File).name])).toEqual([
			['entry-r1', 'a.jpg'],
			['entry-r1', 'b.jpg']
		]);
		expect((await storage.queuedPhotoTotals()).count).toBe(0);
	});

	it('a network failure keeps the reading and stops, so it is sent again later', async () => {
		const { outbox, notify } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1', 100), [], { shrink: false });
		await outbox.queueReading('user-a', reading('r2', 200), [], { shrink: false });
		create.mockRejectedValueOnce(new TypeError('Failed to fetch'));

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

	it('the refusal notice still shows while other errors are muted', async () => {
		const { outbox, ApiError } = await signIn('user-a');
		const { appStore } = await import('#lib/stores/app.svelte.ts');
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });
		create.mockRejectedValueOnce(new ApiError('Vehicle not found', 404));
		appStore.muteErrors(60_000);

		await outbox.sendReadings();

		expect(appStore.notifications.map(n => n.message)).toEqual([
			expect.stringMatching(/wasn't saved$/)
		]);
	});

	it('an expired session keeps the reading for after sign-in, with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });
		create.mockRejectedValueOnce(
			new ApiError('Session expired', 401, undefined, 'AuthenticationError')
		);

		expect(await outbox.sendReadings()).toBe(false);

		expect(await outbox.loadQueuedReadings('user-a')).toEqual([reading('r1')]);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a photo that fails for a network reason keeps the reading; the resend uploads only what is left', async () => {
		const { storage, outbox } = await signIn('user-a');
		await outbox.queueReading('user-a', reading('r1'), [photo('a.jpg'), photo('b.jpg')], {
			shrink: false
		});
		uploadPhoto.mockResolvedValueOnce({}).mockRejectedValueOnce(new TypeError('Failed to fetch'));

		await outbox.sendReadings();
		expect(await outbox.loadQueuedReadings('user-a')).toHaveLength(1);
		expect((await storage.queuedPhotoTotals()).count).toBe(1);

		await outbox.sendReadings();

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[1]?.[1]).toMatchObject({ clientId: 'r1' });
		expect(uploadPhoto.mock.calls.map(([, file]) => (file as File).name)).toEqual([
			'a.jpg',
			'b.jpg',
			'b.jpg'
		]);
		expect(await outbox.loadQueuedReadings('user-a')).toEqual([]);
		expect((await storage.queuedPhotoTotals()).count).toBe(0);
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

describe('the sync run and queued odometer readings', () => {
	it('a sync run sends the readings queued on this device', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		await syncManager.syncAll();

		expect(create).toHaveBeenCalledWith('vehicle-1', expect.objectContaining({ clientId: 'r1' }));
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

		expect(result.success).toBe(false);
		expect(lastSyncTime.current).toBeNull();
		expect(await outbox.loadQueuedReadings('user-a')).toHaveLength(1);
	});

	it('readings left from an earlier visit are sent when the app opens online', async () => {
		const first = await signIn('user-a');
		await first.outbox.queueReading('user-a', reading('r1'), [], { shrink: false });

		vi.resetModules();
		const storage = await import('../../offline-storage');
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

		expect(create).toHaveBeenCalledWith('vehicle-1', expect.objectContaining({ clientId: 'r1' }));
	});
});
