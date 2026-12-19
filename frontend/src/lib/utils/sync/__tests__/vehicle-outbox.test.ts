import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const updateVehicle = vi.hoisted(() => vi.fn());
const getVehicle = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { updateVehicle, getVehicle } }));

const AS = { headers: { 'X-Queued-For': 'user-a' } };

function told(type: string) {
	const dispatch = vi.spyOn(window, 'dispatchEvent');
	return () => dispatch.mock.calls.filter(([event]) => event.type === type).length;
}

function serverCopy(nickname: string, updatedAt: string): Vehicle {
	return {
		id: 'car-1',
		make: 'Honda',
		model: 'Fit',
		year: 2020,
		nickname,
		licensePlate: null,
		updatedAt
	} as unknown as Vehicle;
}

const edit = (nickname: string, expectedUpdatedAt = 'v1') => ({
	vehicleId: 'car-1',
	name: 'Honda Fit',
	expectedUpdatedAt,
	payload: { nickname }
});

async function signIn(owner: string) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const outbox = await import('../vehicle-outbox');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	const notify = vi.spyOn(appStore, 'addNotification');
	const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
	const { syncManager } = await import('../sync-manager');
	const { ApiError } = await import('#lib/utils/error-handling.ts');
	return { outbox, notify, onlineStatus, syncManager, ApiError, storage };
}

const changed = (ApiError: typeof import('#lib/utils/error-handling.ts').ApiError) =>
	new ApiError('This vehicle was changed elsewhere.', 409, undefined, 'VEHICLE_CHANGED');

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	updateVehicle.mockImplementation(async () => serverCopy('Daily', 'v2'));
	getVehicle.mockResolvedValue(serverCopy('Other', 'v3'));
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe('queueing vehicle edits on this device', () => {
	it('an edit is stored, announced, and asks for a sync', async () => {
		const { outbox, notify, syncManager } = await signIn('user-a');
		const requestAutoSync = vi.spyOn(syncManager, 'requestAutoSync');

		expect(await outbox.queueVehicleEdit('user-a', edit('Daily'))).toBe(true);

		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([
			expect.objectContaining({ vehicleId: 'car-1', expectedUpdatedAt: 'v1' })
		]);
		expect(notify).toHaveBeenCalledWith({
			type: 'info',
			message: "Vehicle changes saved on this device. They sync when you're back online."
		});
		expect(requestAutoSync).toHaveBeenCalledTimes(1);
	});

	it('a second edit of the same car is merged and keeps the first version', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily', 'v1'));
		await outbox.queueVehicleEdit('user-a', {
			...edit('Weekend', 'v5'),
			payload: { nickname: 'Weekend', licensePlate: 'ABC' }
		});

		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([
			expect.objectContaining({
				expectedUpdatedAt: 'v1',
				payload: { nickname: 'Weekend', licensePlate: 'ABC' }
			})
		]);
	});
});

describe('sending vehicle edits saved on this device', () => {
	it('sends each edit with its version for the account that saved it, then forgets it', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));

		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(updateVehicle).toHaveBeenCalledWith(
			'car-1',
			{ nickname: 'Daily', expectedUpdatedAt: 'v1' },
			AS
		);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('an edit refused as changed elsewhere is dropped with a notice naming the car', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockRejectedValueOnce(changed(ApiError));

		notify.mockClear();
		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(getVehicle).toHaveBeenCalledWith('car-1', { fresh: true });
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				message: "Your changes to Honda Fit weren't saved",
				description: 'It was changed on another device. Open it to check it, then try again.'
			})
		);
	});

	it('an edit that already landed before its response was lost is not reported', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockRejectedValueOnce(changed(ApiError));
		getVehicle.mockResolvedValueOnce(serverCopy('Daily', 'v2'));

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('a landed edit is recognised when dates are written differently and empty fields are missing', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', {
			...edit('Daily'),
			payload: { nickname: 'Daily', vin: null, purchaseDate: '2024-05-01T12:00:00Z' }
		});
		updateVehicle.mockRejectedValueOnce(changed(ApiError));
		getVehicle.mockResolvedValueOnce({
			...serverCopy('Daily', 'v2'),
			purchaseDate: '2024-05-01T12:00:00.000Z'
		});

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(notify).not.toHaveBeenCalled();
	});

	it('an edit whose date did not land is reported', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', {
			...edit('Daily'),
			payload: { nickname: 'Daily', purchaseDate: '2024-05-01T12:00:00Z' }
		});
		updateVehicle.mockRejectedValueOnce(changed(ApiError));
		getVehicle.mockResolvedValueOnce({
			...serverCopy('Daily', 'v2'),
			purchaseDate: '2024-06-01T12:00:00.000Z'
		});

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	});

	it('an edit to a car deleted elsewhere says so', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockRejectedValueOnce(new ApiError('Vehicle not found', 404));

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ description: "It was deleted, or you can't open it any more." })
		);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it.each([
		['a network failure', () => new TypeError('Failed to fetch')],
		['a refusal for another account', () => ({ statusCode: 412 })]
	])('%s keeps the edit for the next try, with no notice', async (_label, failure) => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		const error = failure();
		updateVehicle.mockRejectedValueOnce(
			error instanceof TypeError ? error : new ApiError('Saved for a different account.', 412)
		);

		notify.mockClear();
		expect(await outbox.sendVehicleEdits()).toBe(false);

		expect(await outbox.loadQueuedVehicleEdits('user-a')).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('an edit queued while another is sending is sent in the same run, against the version that send made', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			await outbox.queueVehicleEdit('user-a', edit('Weekend', 'v1'));
			return serverCopy('Daily', 'v2');
		});

		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(updateVehicle).toHaveBeenCalledTimes(2);
		expect(updateVehicle).toHaveBeenLastCalledWith(
			'car-1',
			{ nickname: 'Weekend', expectedUpdatedAt: 'v2' },
			AS
		);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('stops sending when someone else signs in part way through', async () => {
		const { outbox, storage } = await signIn('user-a');
		const { appStore } = await import('#lib/stores/app.svelte.ts');
		const shown = vi.spyOn(appStore, 'updateVehicle');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		await outbox.queueVehicleEdit('user-a', { ...edit('Second'), vehicleId: 'car-2' });
		updateVehicle.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			return serverCopy('Daily', 'v2');
		});

		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([
			expect.objectContaining({ vehicleId: 'car-2' })
		]);
		expect(shown).not.toHaveBeenCalled();
	});

	it('an edit refused only because the server touched other fields is resent against the new version', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', { ...edit('Daily'), seen: serverCopy('Old', 'v1') });
		updateVehicle.mockRejectedValueOnce(changed(ApiError));
		getVehicle.mockResolvedValueOnce({ ...serverCopy('Old', 'v3'), year: 2021 });

		notify.mockClear();
		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(updateVehicle).toHaveBeenLastCalledWith(
			'car-1',
			{ nickname: 'Daily', expectedUpdatedAt: 'v3' },
			AS
		);
		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('an edit whose field was changed on another device is refused, not resent', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', { ...edit('Daily'), seen: serverCopy('Old', 'v1') });
		updateVehicle.mockRejectedValueOnce(changed(ApiError));

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				description: 'It was changed on another device. Open it to check it, then try again.'
			})
		);
	});

	it('a resend that is refused again is reported once and not tried a third time', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', { ...edit('Daily'), seen: serverCopy('Old', 'v1') });
		updateVehicle.mockRejectedValue(changed(ApiError));
		getVehicle.mockResolvedValue(serverCopy('Old', 'v3'));

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(updateVehicle).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('a landed edit is recognised from the fields the user changed, not ones the server rewrote', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', {
			...edit('Daily'),
			seen: { ...serverCopy('Old', 'v1'), licensePlate: 'abc 1' } as Vehicle,
			payload: { nickname: 'Daily', licensePlate: 'abc 1' }
		});
		updateVehicle.mockRejectedValueOnce(changed(ApiError));
		getVehicle.mockResolvedValueOnce({ ...serverCopy('Daily', 'v2'), licensePlate: 'ABC1' });

		notify.mockClear();
		expect(await outbox.sendVehicleEdits()).toBe(true);

		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('an edit queued while a refused one is sending gets a single notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			await outbox.queueVehicleEdit('user-a', edit('Weekend'));
			throw changed(ApiError);
		});

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it.each([
		['a bad value', 400],
		['a value another car already has', 409],
		['a value the server cannot take', 422]
	])('a fix queued while an edit is refused for %s is still sent', async (_, status) => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			await outbox.queueVehicleEdit('user-a', edit('Weekend'));
			throw new ApiError('That value is not allowed', status);
		});

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(updateVehicle).toHaveBeenCalledTimes(2);
		expect(updateVehicle).toHaveBeenLastCalledWith(
			'car-1',
			expect.objectContaining({ nickname: 'Weekend' }),
			AS
		);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it.each([
		['is gone', 404],
		['can no longer be opened', 403]
	])('edits queued behind one for a car that %s get one notice', async (_, status) => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			await outbox.queueVehicleEdit('user-a', { ...edit('Weekend'), name: 'Weekend Fit' });
			throw new ApiError('Not available', status);
		});

		notify.mockClear();
		await outbox.sendVehicleEdits();

		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([
			[
				expect.objectContaining({
					message: "Your changes to Weekend Fit weren't saved",
					description:
						status === 404 ? "It was deleted, or you can't open it any more." : 'Not available.'
				})
			]
		]);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});

	it('an open page hears about a run that sent edits, and not about one that sent none', async () => {
		const { outbox } = await signIn('user-a');
		const heard = told('vehiclessynced');
		await outbox.sendVehicleEdits();
		expect(heard()).toBe(0);

		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		await outbox.sendVehicleEdits();
		expect(heard()).toBe(1);
	});

	it('a page is not told about a run cut short by another sign-in', async () => {
		const { outbox, storage } = await signIn('user-a');
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			return serverCopy('Daily', 'v2');
		});
		const heard = told('vehiclessynced');
		await outbox.sendVehicleEdits();
		expect(updateVehicle).toHaveBeenCalledTimes(1);
		expect(heard()).toBe(0);
	});

	it('an edit is not queued once the session has ended', async () => {
		const { outbox } = await signIn('user-a');

		expect(await outbox.queueVehicleEdit(undefined, edit('Daily'))).toBe(outbox.SIGNED_OUT);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});
});

describe('the sync run and queued vehicle edits', () => {
	it("a send cut short by another sign-in leaves the new account's edits to be sent", async () => {
		const { outbox, onlineStatus, syncManager, storage } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueVehicleEdit('user-b', { ...edit('Theirs'), vehicleId: 'car-2' });
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			await outbox.loadQueuedVehicleEdits('user-b');
			return serverCopy('Daily', 'v2');
		});

		expect(await outbox.sendVehicleEdits()).toBe(true);
		await syncManager.syncAll();

		expect(updateVehicle).toHaveBeenLastCalledWith(
			'car-2',
			{ nickname: 'Theirs', expectedUpdatedAt: 'v1' },
			{ headers: { 'X-Queued-For': 'user-b' } }
		);
	});

	it('a sync run sends the queued edits, and one left unsent is not a success', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueVehicleEdit('user-a', edit('Daily'));
		updateVehicle.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		expect(await syncManager.syncAll()).toMatchObject({ success: false, vehiclesUnsent: true });
		await syncManager.syncAll();

		expect(updateVehicle).toHaveBeenCalledTimes(2);
		expect(await outbox.loadQueuedVehicleEdits('user-a')).toEqual([]);
	});
});
