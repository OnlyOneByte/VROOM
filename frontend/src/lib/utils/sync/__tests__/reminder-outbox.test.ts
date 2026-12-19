import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReminderWithVehicles } from '#lib/types/index.ts';

type LocalStorageMock = Storage & { __reset: () => void };
const ls = window.localStorage as LocalStorageMock;

const create = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const remove = vi.hoisted(() => vi.fn());
const list = vi.hoisted(() => vi.fn());
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { create, update, delete: remove, list }
}));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto, preloadCode: vi.fn() }));

const payload = (name: string) => ({
	name,
	description: null,
	type: 'notification' as const,
	triggerMode: 'time' as const,
	intervalMileage: null,
	frequency: 'monthly' as const,
	intervalValue: null,
	intervalUnit: null,
	startDate: '2026-11-01',
	endDate: null,
	vehicleIds: ['vehicle-1'],
	expenseCategory: null,
	expenseAmount: null,
	expenseTags: null,
	expenseSplitConfig: null
});

function serverCopy(name: string, updatedAt: string): ReminderWithVehicles {
	return {
		reminder: {
			id: 'rem-1',
			userId: 'user-a',
			...payload(name),
			startDate: '2026-11-01T12:00:00.000Z',
			isActive: true,
			nextDueDate: '2026-12-01T12:00:00.000Z',
			createdAt: '2026-11-01T12:00:00.000Z',
			updatedAt
		},
		vehicleIds: ['vehicle-1']
	} as unknown as ReminderWithVehicles;
}

const edit = (name: string, expectedUpdatedAt = 'v1') => ({
	kind: 'update' as const,
	reminderId: 'rem-1',
	name,
	expectedUpdatedAt,
	payload: payload(name)
});

const deletion = (expectedUpdatedAt = 'v1') => ({
	kind: 'delete' as const,
	reminderId: 'rem-1',
	name: 'Oil',
	expectedUpdatedAt
});

async function signIn(owner: string) {
	vi.resetModules();
	const storage = await import('#lib/utils/sync/expense-outbox.ts');
	storage.setOfflineQueueOwner(owner);
	await storage.offlineQueueReady();
	const outbox = await import('../reminder-outbox');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	const notify = vi.spyOn(appStore, 'addNotification');
	const { onlineStatus } = await import('#lib/stores/offline.svelte.ts');
	const { syncManager } = await import('../sync-manager');
	const { ApiError } = await import('#lib/utils/error-handling.ts');
	return { outbox, notify, onlineStatus, syncManager, ApiError };
}

const changed = (ApiError: typeof import('#lib/utils/error-handling.ts').ApiError) =>
	new ApiError('This reminder was changed elsewhere.', 409, undefined, 'REMINDER_CHANGED');

const AS = { headers: { 'X-Queued-For': 'user-a' } };

function told(type: string) {
	const dispatch = vi.spyOn(window, 'dispatchEvent');
	return () => dispatch.mock.calls.filter(([event]) => event.type === type).length;
}

beforeEach(() => {
	ls.__reset();
	vi.stubGlobal('indexedDB', new IDBFactory());
	create.mockResolvedValue({});
	update.mockImplementation(async () => serverCopy('Oil', 'v2'));
	remove.mockResolvedValue(undefined);
	list.mockResolvedValue([]);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

describe('queueing reminder changes on this device', () => {
	it('a new reminder is stored with its client id, announced, and asks for a sync', async () => {
		const { outbox, notify, syncManager } = await signIn('user-a');
		const requestAutoSync = vi.spyOn(syncManager, 'requestAutoSync');

		expect(
			await outbox.queueReminder('user-a', {
				kind: 'create',
				clientId: 'c1',
				name: 'Oil',
				payload: payload('Oil')
			})
		).toBe(true);

		expect(await outbox.loadQueuedReminders('user-a')).toEqual([
			{ kind: 'create', clientId: 'c1', name: 'Oil', payload: payload('Oil') }
		]);
		expect(notify).toHaveBeenCalledWith({
			type: 'info',
			message: "Reminder saved on this device. It syncs when you're back online."
		});
		expect(requestAutoSync).toHaveBeenCalledTimes(1);
	});

	it('a second edit of the same reminder is merged into the first', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', {
			kind: 'update',
			reminderId: 'rem-1',
			name: 'Oil',
			payload: { isActive: false }
		});

		const rows = await outbox.loadQueuedReminders('user-a');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			kind: 'update',
			expectedUpdatedAt: 'v1',
			payload: { ...payload('Oil'), isActive: false }
		});
	});

	it('a later edit made on a newer copy still goes against the version the first edit saw', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil', 'v1'));
		await outbox.queueReminder('user-a', {
			kind: 'update',
			reminderId: 'rem-1',
			name: 'Oil',
			expectedUpdatedAt: 'v3',
			payload: { isActive: false }
		});
		await outbox.queueReminder('user-a', deletion('v4'));

		expect(await outbox.loadQueuedReminders('user-a')).toEqual([
			expect.objectContaining({ kind: 'delete', expectedUpdatedAt: 'v1' })
		]);
	});

	it('a delete replaces a queued edit, and an edit after a queued delete is refused', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', deletion());

		expect(await outbox.queueReminder('user-a', edit('Tyres'))).toBe(outbox.DELETE_QUEUED);
		const rows = await outbox.loadQueuedReminders('user-a');
		expect(rows).toEqual([expect.objectContaining({ kind: 'delete', expectedUpdatedAt: 'v1' })]);
	});

	it('an online save drops the queued edit made against its version, whatever its id', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', { ...edit('Tyres'), clientId: 'other-tab' });

		await outbox.forgetQueuedReminderUpdates('user-a', 'rem-1', 'v2');
		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);

		await outbox.forgetQueuedReminderUpdates('user-a', 'rem-1', 'v1');
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('an online save leaves a queued delete in place', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', deletion());

		await outbox.forgetQueuedReminderUpdates('user-a', 'rem-1', 'v1');
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([
			expect.objectContaining({ kind: 'delete' })
		]);
	});
});

describe('sending reminder changes saved on this device', () => {
	it('sends creates with their client id, edits and deletes with their version, then forgets them', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Oil',
			payload: payload('Oil')
		});
		await outbox.queueReminder('user-a', edit('Oil'));

		expect(await outbox.sendReminders()).toBe(true);

		expect(create).toHaveBeenCalledWith({ ...payload('Oil'), clientId: 'c1' }, AS);
		expect(update).toHaveBeenCalledWith(
			'rem-1',
			{ ...payload('Oil'), expectedUpdatedAt: 'v1' },
			AS
		);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);

		await outbox.queueReminder('user-a', deletion('v2'));
		await outbox.sendReminders();
		expect(remove).toHaveBeenCalledWith('rem-1', 'v2', AS);
	});

	it('stops sending when someone else signs in part way through', async () => {
		const { outbox } = await signIn('user-a');
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Tyres',
			payload: payload('Tyres')
		});
		update.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			return serverCopy('Oil', 'v2');
		});

		expect(await outbox.sendReminders()).toBe(true);

		expect(create).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([
			expect.objectContaining({ kind: 'create', clientId: 'c1' })
		]);
	});

	it('a refusal that arrives after someone else signed in is kept, not looked up', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			throw changed(ApiError);
		});

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(true);

		expect(list).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);
	});

	it('a new reminder the server refuses is dropped with a notice naming it', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Oil',
			payload: payload('Oil')
		});
		create.mockRejectedValueOnce(new ApiError('Name is required', 400));

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(true);

		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: expect.stringContaining('"Oil"') })
		);
	});

	it('a refused new reminder offers a new form filled in from it', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Oil',
			payload: {
				...payload('Oil'),
				frequency: 'custom',
				intervalValue: 6,
				intervalUnit: 'month',
				triggerMode: 'both',
				intervalMileage: 5000,
				lastServiceOdometer: 12000
			}
		});
		create.mockRejectedValueOnce(new ApiError('Name is required', 400));
		notify.mockClear();

		await outbox.sendReminders();
		const action = notify.mock.calls[0]?.[0].action;
		action?.onClick();

		expect(action?.label).toBe('Start again');
		expect(goto).toHaveBeenCalledWith(
			'/reminders/new?name=Oil&vehicleId=vehicle-1&everyMonths=6&everyDistance=5000&lastOdometer=12000&start=2026-11-01'
		);
	});

	it.each([
		[
			'distance-only',
			{ triggerMode: 'mileage' as const, intervalMileage: 5000, lastServiceOdometer: 12000 },
			'/reminders/new?name=Oil&vehicleId=vehicle-1&everyDistance=5000&lastOdometer=12000&start=2026-11-01'
		],
		[
			'time-only',
			{ triggerMode: 'time' as const, intervalMileage: 5000, lastServiceOdometer: 12000 },
			'/reminders/new?name=Oil&vehicleId=vehicle-1&everyMonths=1&start=2026-11-01'
		],
		[
			'yearly-and-distance',
			{
				triggerMode: 'both' as const,
				frequency: 'yearly' as const,
				intervalMileage: 5000,
				lastServiceOdometer: 12000
			},
			'/reminders/new?name=Oil&vehicleId=vehicle-1&everyMonths=12&everyDistance=5000&lastOdometer=12000&start=2026-11-01'
		],
		[
			'two-car',
			{ vehicleIds: ['vehicle-1', 'vehicle-2'] },
			'/reminders/new?name=Oil&everyMonths=1&start=2026-11-01'
		],
		[
			'distance-only, no last odometer,',
			{ triggerMode: 'mileage' as const, intervalMileage: 5000, lastServiceOdometer: null },
			'/reminders/new?name=Oil&vehicleId=vehicle-1&start=2026-11-01'
		]
	])(
		'starting a refused %s reminder again presets what the new form can hold',
		async (_, schedule, url) => {
			const { outbox, notify, ApiError } = await signIn('user-a');
			await outbox.queueReminder('user-a', {
				kind: 'create',
				clientId: 'c1',
				name: 'Oil',
				payload: { ...payload('Oil'), ...schedule }
			});
			create.mockRejectedValueOnce(new ApiError('Name is required', 400));
			notify.mockClear();

			await outbox.sendReminders();
			notify.mock.calls[0]?.[0].action?.onClick();

			expect(goto).toHaveBeenCalledWith(url);
		}
	);

	it('start again does nothing once another account is signed in', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Oil',
			payload: payload('Oil')
		});
		create.mockRejectedValueOnce(new ApiError('Name is required', 400));
		notify.mockClear();
		await outbox.sendReminders();

		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		storage.setOfflineQueueOwner('user-b');
		notify.mock.calls[0]?.[0].action?.onClick();

		expect(goto).not.toHaveBeenCalled();
	});

	it('only a refused new reminder offers to start again', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(new ApiError('Name is required', 400));
		notify.mockClear();

		await outbox.sendReminders();

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0]?.[0].action).toBeUndefined();
	});

	it("sends only the signed-in account's changes and leaves another account's alone", async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-b', { ...edit('Tyres'), reminderId: 'rem-b' });
		await outbox.queueReminder('user-a', edit('Oil'));

		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith('rem-1', expect.anything(), AS);
		expect(await outbox.loadQueuedReminders('user-b')).toEqual([
			expect.objectContaining({ reminderId: 'rem-b' })
		]);
	});

	it('a network failure keeps everything for the next try, with no notice', async () => {
		const { outbox, notify } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(false);

		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a change the server says belongs to another account is kept, with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(new ApiError('Saved for a different account.', 412));

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(false);

		expect(list).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);
		expect(notify).not.toHaveBeenCalled();
	});

	it('an edit refused as changed elsewhere is dropped with a notice naming the reminder', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(changed(ApiError));
		list.mockResolvedValueOnce([serverCopy('Brakes', 'v3')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(list).toHaveBeenCalledWith(undefined, { fresh: true });
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				message: 'Your change to the reminder "Oil" wasn\'t saved',
				description: 'It was changed on another device. Open it to check it, then try again.'
			})
		);
	});

	it('an edit that already landed before its response was lost is not reported', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', {
			kind: 'delete',
			reminderId: 'rem-2',
			name: 'Tyres',
			expectedUpdatedAt: 'w1'
		});
		update.mockRejectedValueOnce(changed(ApiError));
		list.mockResolvedValueOnce([serverCopy('Oil', 'v2')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a change queued while an edit is sending is sent in the same run, against the version the edit made', async () => {
		const { outbox } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', deletion('v1'));
			return serverCopy('Oil', 'v2');
		});

		expect(await outbox.sendReminders()).toBe(true);

		expect(remove).toHaveBeenCalledWith('rem-1', 'v2', AS);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a change to a reminder deleted elsewhere says so, and a delete of one is silent', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(new ApiError('Reminder not found', 404));

		notify.mockClear();
		await outbox.sendReminders();
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ description: "It was deleted, or you can't open it any more." })
		);

		await outbox.queueReminder('user-a', deletion());
		remove.mockRejectedValueOnce(new ApiError('Reminder not found', 404));
		notify.mockClear();
		await outbox.sendReminders();
		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a lookup that fails on the network keeps the edit for retry', async () => {
		const { outbox, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(changed(ApiError));
		list.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		expect(await outbox.sendReminders()).toBe(false);
		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);
	});

	it('a change refused only because the server moved the reminder on is resent against the new version', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'update',
			reminderId: 'rem-1',
			name: 'Oil',
			expectedUpdatedAt: 'v1',
			seen: serverCopy('Oil', 'v1'),
			payload: { isActive: false }
		});
		update.mockRejectedValueOnce(changed(ApiError));
		const fired = serverCopy('Oil', 'v3');
		fired.reminder.nextDueDate = '2027-01-01T12:00:00.000Z';
		list.mockResolvedValueOnce([fired]);

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(true);

		expect(update).toHaveBeenLastCalledWith(
			'rem-1',
			{ isActive: false, expectedUpdatedAt: 'v3' },
			AS
		);
		expect(notify).not.toHaveBeenCalled();
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a delete refused only because the server moved the reminder on is resent with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', { ...deletion(), seen: serverCopy('Oil', 'v1') });
		remove.mockRejectedValueOnce(changed(ApiError));
		const fired = serverCopy('Oil', 'v3');
		fired.reminder.nextDueDate = '2027-01-01T12:00:00.000Z';
		list.mockResolvedValueOnce([fired]);
		notify.mockClear();

		await outbox.sendReminders();

		expect(remove).toHaveBeenLastCalledWith('rem-1', 'v3', AS);
		expect(notify).not.toHaveBeenCalled();
	});

	it('a delete of a reminder changed on another device still deletes it, with a notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', { ...deletion(), seen: serverCopy('Oil', 'v1') });
		remove.mockRejectedValueOnce(changed(ApiError));
		list.mockResolvedValueOnce([serverCopy('Brakes', 'v3')]);
		notify.mockClear();

		expect(await outbox.sendReminders()).toBe(true);

		expect(remove).toHaveBeenLastCalledWith('rem-1', 'v3', AS);
		expect(notify).toHaveBeenCalledWith({
			type: 'info',
			message: 'The reminder "Oil" was deleted',
			description: 'It had been changed on another device. Deleting it removed that change too.'
		});
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([]);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a resend that is refused again is reported once and not tried a third time', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			...edit('Oil'),
			seen: serverCopy('Oil', 'v1'),
			payload: { isActive: false }
		});
		update.mockRejectedValue(changed(ApiError));
		list.mockResolvedValue([serverCopy('Oil', 'v3')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a change queued while a refused one is sending gets a single notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', { ...edit('Oil'), payload: { isActive: false } });
			throw changed(ApiError);
		});
		list.mockResolvedValueOnce([serverCopy('Brakes', 'v3')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a new reminder refused with a conflict was not saved, and says so', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', {
			kind: 'create',
			clientId: 'c1',
			name: 'Oil',
			payload: payload('Oil')
		});
		create.mockRejectedValueOnce(new ApiError('This reminder was already saved', 409));

		notify.mockClear();
		expect(await outbox.sendReminders()).toBe(true);

		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: 'Your reminder "Oil" wasn\'t saved' })
		);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it.each([400, 422])(
		'a fix queued while an edit is refused with %i is still sent',
		async status => {
			const { outbox, notify, ApiError } = await signIn('user-a');
			await outbox.queueReminder('user-a', edit(''));
			update.mockImplementationOnce(async () => {
				await outbox.queueReminder('user-a', { ...edit('Oil'), payload: { name: 'Oil' } });
				throw new ApiError('Name is required', status);
			});

			notify.mockClear();
			await outbox.sendReminders();

			expect(update).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenLastCalledWith(
				'rem-1',
				expect.objectContaining({ name: 'Oil', expectedUpdatedAt: 'v1' }),
				AS
			);
			expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
			expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
		}
	);

	it.each([
		['is gone', 404],
		['can no longer be opened', 403]
	])('changes queued behind an edit of a reminder that %s get one notice', async (_, status) => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', {
				...edit('Oil'),
				name: 'Oil change',
				payload: { isActive: false }
			});
			throw new ApiError('Not available', status);
		});

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([
			[
				expect.objectContaining({
					message: 'Your change to the reminder "Oil change" wasn\'t saved',
					description:
						status === 404 ? "It was deleted, or you can't open it any more." : 'Not available.'
				})
			]
		]);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a delete queued behind an edit of a reminder that is gone counts as done, with no notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', deletion());
			throw new ApiError('Reminder not found', 404);
		});

		notify.mockClear();
		await outbox.sendReminders();

		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([]);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a queued delete is only dropped when the reminder is confirmed gone', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', deletion());
			throw new ApiError('Reminder not found', 404);
		});
		list.mockResolvedValueOnce([serverCopy('Oil', 'v1')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(list).toHaveBeenCalledWith(undefined, { fresh: true });
		expect(remove).toHaveBeenCalledWith('rem-1', 'v1', AS);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([
			[expect.objectContaining({ message: 'Your change to the reminder "Oil" wasn\'t saved' })]
		]);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a change of cars queued while an edit is refused for its cars is still sent', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', {
				...edit('Oil'),
				payload: { vehicleIds: ['vehicle-2'] }
			});
			throw new ApiError('Not available', 403);
		});

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenLastCalledWith(
			'rem-1',
			expect.objectContaining({ vehicleIds: ['vehicle-2'] }),
			AS
		);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a change of cars queued behind an edit refused for another reason is dropped with it', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', { ...edit('Oil'), payload: { name: 'Oil' } });
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', {
				...edit('Oil'),
				payload: { vehicleIds: ['vehicle-2'] }
			});
			throw new ApiError('Not available', 403);
		});

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(1);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('a value refused again after a change that does not fix it gets its own notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit(''));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', { ...edit(''), payload: { isActive: false } });
			throw new ApiError('Name is required', 400);
		});
		update.mockRejectedValueOnce(new ApiError('Name is required', 400));

		notify.mockClear();
		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(2);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toHaveLength(2);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('an open page hears about a run that sent changes, and not about one that sent none', async () => {
		const { outbox } = await signIn('user-a');
		const heard = told('reminderssynced');
		await outbox.sendReminders();
		expect(heard()).toBe(0);

		await outbox.queueReminder('user-a', edit('Oil'));
		await outbox.queueReminder('user-a', { ...deletion(), reminderId: 'rem-2' });
		await outbox.sendReminders();
		expect(heard()).toBe(1);
	});

	it('a page is not told about a run cut short by another sign-in', async () => {
		const { outbox } = await signIn('user-a');
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			return serverCopy('Oil', 'v2');
		});
		const heard = told('reminderssynced');
		await outbox.sendReminders();
		expect(update).toHaveBeenCalledTimes(1);
		expect(heard()).toBe(0);
	});

	it('a delete queued behind an edit refused as changed elsewhere is still sent, with a notice', async () => {
		const { outbox, notify, ApiError } = await signIn('user-a');
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			await outbox.queueReminder('user-a', deletion());
			throw changed(ApiError);
		});
		remove.mockRejectedValueOnce(changed(ApiError));
		list.mockResolvedValue([serverCopy('Brakes', 'v3')]);

		notify.mockClear();
		await outbox.sendReminders();

		expect(remove).toHaveBeenLastCalledWith('rem-1', 'v3', AS);
		expect(notify.mock.calls.filter(([n]) => n.type === 'error')).toEqual([
			[expect.objectContaining({ message: 'Your change to the reminder "Oil" wasn\'t saved' })]
		]);
		expect(notify).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'info', message: 'The reminder "Oil" was deleted' })
		);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});

	it('an edit merged into an older row with no saved copy is not resent over a newer version', async () => {
		const { outbox, ApiError } = await signIn('user-a');
		const { updateOutbox } = await import('#lib/utils/offline-outbox-db.ts');
		await updateOutbox('reminders:user-a', () => [{ ...edit('Oil'), clientId: 'old' }]);
		await outbox.queueReminder('user-a', {
			...edit('Oil', 'v3'),
			seen: serverCopy('Oil', 'v3'),
			payload: { isActive: false }
		});
		update.mockRejectedValueOnce(changed(ApiError));
		list.mockResolvedValueOnce([serverCopy('Oil', 'v3')]);

		await outbox.sendReminders();

		expect(update).toHaveBeenCalledTimes(1);
	});

	it("a send cut short by another sign-in leaves the new account's changes to be sent", async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		onlineStatus.current = true;
		await outbox.queueReminder('user-b', deletion());
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			await outbox.loadQueuedReminders('user-b');
			return serverCopy('Oil', 'v2');
		});

		expect(await outbox.sendReminders()).toBe(true);
		await syncManager.syncAll();

		expect(remove).toHaveBeenCalledWith('rem-1', 'v1', { headers: { 'X-Queued-For': 'user-b' } });
	});

	it('a change is not queued once the session has ended', async () => {
		const { outbox } = await signIn('user-a');

		expect(await outbox.queueReminder(undefined, edit('Oil'))).toBe(outbox.SIGNED_OUT);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});
});

describe('the sync run and queued reminders', () => {
	it('a run stopped by another sign-in is neither a success nor a failure', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		const storage = await import('#lib/utils/sync/expense-outbox.ts');
		const state = await import('../sync-state.svelte');
		const { syncState } = await import('#lib/stores/offline.svelte.ts');
		onlineStatus.current = true;
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockImplementationOnce(async () => {
			storage.setOfflineQueueOwner('user-b');
			return serverCopy('Oil', 'v2');
		});
		const before = state.lastSyncTime.current;

		const result = await syncManager.syncAll();

		expect(result).toMatchObject({ success: false });
		expect(result.remindersUnsent).toBeUndefined();
		expect(syncState.current).toBe('idle');
		expect(state.lastSyncTime.current).toBe(before);
	});

	it('a run that leaves a reminder change unsent is not a success', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueReminder('user-a', edit('Oil'));
		update.mockRejectedValueOnce(new TypeError('Failed to fetch'));

		const result = await syncManager.syncAll();

		expect(result).toMatchObject({ success: false, remindersUnsent: true });
		expect(await outbox.loadQueuedReminders('user-a')).toHaveLength(1);
	});

	it('a sync run sends the queued reminder changes', async () => {
		const { outbox, onlineStatus, syncManager } = await signIn('user-a');
		onlineStatus.current = true;
		await outbox.queueReminder('user-a', deletion());

		await syncManager.syncAll();

		expect(remove).toHaveBeenCalledWith('rem-1', 'v1', AS);
		expect(await outbox.loadQueuedReminders('user-a')).toEqual([]);
	});
});
