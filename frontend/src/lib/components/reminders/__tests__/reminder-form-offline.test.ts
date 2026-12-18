import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { ReminderWithVehicles } from '#lib/types/index.ts';
import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { makeVehicle } from '../reminder-form/__tests__/reminder-form-fixtures.ts';

const { create, update, queueReminder, forgetQueuedReminderUpdates, online, goto } = vi.hoisted(
	() => ({
		create: vi.fn(),
		forgetQueuedReminderUpdates: vi.fn(),
		update: vi.fn(),
		queueReminder: vi.fn(),
		online: { current: true },
		goto: vi.fn()
	})
);
vi.mock('#lib/services/reminder-api.ts', () => ({ reminderApi: { create, update } }));
vi.mock('#lib/utils/sync/reminder-outbox.ts', async () => ({
	queueReminder,
	forgetQueuedReminderUpdates,
	...(await import('#lib/utils/sync/may-queue.ts'))
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-a' } } }));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: goto }));
vi.mock('#lib/stores/offline.svelte.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/stores/offline.svelte.ts')>()),
	onlineStatus: online
}));

const ReminderForm = (await import('../ReminderForm.svelte')).default;

const existing = {
	reminder: {
		id: 'r1',
		name: 'Oil change',
		description: null,
		type: 'notification',
		triggerMode: 'time',
		frequency: 'monthly',
		intervalValue: null,
		intervalUnit: null,
		intervalMileage: null,
		lastServiceOdometer: null,
		startDate: '2026-11-01T12:00:00.000Z',
		endDate: null,
		expenseCategory: null,
		expenseAmount: null,
		expenseTags: null,
		expenseSplitConfig: null,
		isActive: true,
		updatedAt: 'v1'
	},
	vehicleIds: ['v1']
} as unknown as ReminderWithVehicles;

describe('ReminderForm opened from a refused reminder', () => {
	test('a new form already open fills in from the refused reminder', async () => {
		const props = { reminder: null, vehicles: [makeVehicle('v1')], returnTo: '/reminders' };
		const { rerender } = render(ReminderForm, { props });

		await rerender({ ...props, presetQuery: '?name=Oil' });

		expect(screen.getByLabelText('Name *')).toHaveValue('Oil');
	});

	test('a new form already being filled in keeps what was typed', async () => {
		const props = { reminder: null, vehicles: [makeVehicle('v1')], returnTo: '/reminders' };
		const { rerender } = render(ReminderForm, { props });
		await fireEvent.input(screen.getByLabelText('Name *'), { target: { value: 'Tyres' } });
		appStore.clearNotifications();

		await rerender({ ...props, presetQuery: '?name=Oil' });

		expect(screen.getByLabelText('Name *')).toHaveValue('Tyres');
		expect(appStore.notifications.map(n => n.message)).toEqual([
			'Kept what you typed. Clear the form, then choose Start again.'
		]);
	});

	test('a new form typed in and then cleared fills in from the refused reminder', async () => {
		const props = { reminder: null, vehicles: [makeVehicle('v1')], returnTo: '/reminders' };
		const { rerender } = render(ReminderForm, { props });
		const name = screen.getByLabelText('Name *');
		await fireEvent.input(name, { target: { value: 'Tyres' } });
		await fireEvent.input(name, { target: { value: '' } });
		appStore.clearNotifications();

		await rerender({ ...props, presetQuery: '?name=Oil' });

		expect(screen.getByLabelText('Name *')).toHaveValue('Oil');
		expect(appStore.notifications).toEqual([]);
	});
});

function renderForm(
	reminder: ReminderWithVehicles | null = null,
	shownEdit?: { owner: string }
) {
	render(ReminderForm, {
		props: { reminder, vehicles: [makeVehicle('v1')], returnTo: '/reminders', shownEdit }
	});
}

async function submitNew() {
	renderForm();
	await fireEvent.input(screen.getByLabelText('Name *'), { target: { value: 'Registration' } });
	await fireEvent.click(await screen.findByRole('button', { name: 'Create reminder' }));
}

beforeEach(() => {
	online.current = true;
	create.mockResolvedValue({});
	update.mockResolvedValue(existing);
	queueReminder.mockResolvedValue(true);
	forgetQueuedReminderUpdates.mockResolvedValue(undefined);
	goto.mockResolvedValue(undefined);
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('ReminderForm while offline', () => {
	test('online, a new reminder is sent with a client id', async () => {
		await submitNew();
		await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
		expect(create.mock.calls[0]?.[0]).toMatchObject({
			name: 'Registration',
			clientId: expect.any(String)
		});
		expect(queueReminder).not.toHaveBeenCalled();
	});

	test('offline, a new reminder is saved on this device and the form closes', async () => {
		online.current = false;
		await submitNew();

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/reminders'));
		expect(create).not.toHaveBeenCalled();
		expect(queueReminder).toHaveBeenCalledWith(
			'user-a',
			expect.objectContaining({
				kind: 'create',
				name: 'Registration',
				clientId: expect.any(String),
				payload: expect.objectContaining({ name: 'Registration' })
			})
		);
	});

	test('a create that fails on the network is queued under the same client id', async () => {
		create.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')));
		await submitNew();

		await waitFor(() => expect(queueReminder).toHaveBeenCalledTimes(1));
		const sentId = (create.mock.calls[0]?.[0] as { clientId: string }).clientId;
		expect(queueReminder.mock.calls[0]?.[1]).toMatchObject({ kind: 'create', clientId: sentId });
	});

	test('an edit sends its version online, and is queued with it offline', async () => {
		renderForm(existing);
		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
		await waitFor(() =>
			expect(update).toHaveBeenCalledWith(
				'r1',
				expect.objectContaining({ name: 'Oil change', expectedUpdatedAt: 'v1' })
			)
		);
		cleanup();

		online.current = false;
		renderForm(existing);
		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
		await waitFor(() =>
			expect(queueReminder).toHaveBeenCalledWith(
				'user-a',
				expect.objectContaining({
					kind: 'update',
					reminderId: 'r1',
					expectedUpdatedAt: 'v1',
					seen: existing
				})
			)
		);
	});

	test('a save the device cannot hold says why and keeps the form open', async () => {
		online.current = false;
		queueReminder.mockResolvedValueOnce(false);
		await submitNew();

		await waitFor(() => expect(queueReminder).toHaveBeenCalled());
		expect(goto).not.toHaveBeenCalled();
	});

	test('a create the server is too busy to take is queued, but a server fault is not', async () => {
		create.mockRejectedValueOnce(new ApiError('Bad gateway', 502));
		await submitNew();
		await waitFor(() => expect(queueReminder).toHaveBeenCalledTimes(1));
		cleanup();

		create.mockRejectedValueOnce(new ApiError('Server error', 500));
		await submitNew();
		await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
		expect(queueReminder).toHaveBeenCalledTimes(1);
	});

	test('a save on the device after the session ended says to sign in again', async () => {
		const notify = vi.spyOn(appStore, 'addNotification');
		online.current = false;
		queueReminder.mockResolvedValueOnce('Your session has ended. Sign in again to save this.');
		await submitNew();

		await waitFor(() =>
			expect(notify).toHaveBeenCalledWith({
				type: 'error',
				message: 'Your session has ended. Sign in again to save this.'
			})
		);
		expect(goto).not.toHaveBeenCalled();
	});

	test('online, saving over a shown queued edit drops that edit from the device', async () => {
		renderForm(existing, { owner: 'user-a' });
		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));

		await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(forgetQueuedReminderUpdates).toHaveBeenCalledWith(
				'user-a',
				existing.reminder.id,
				existing.reminder.updatedAt
			)
		);
		expect(queueReminder).not.toHaveBeenCalled();
	});

	test('offline, saving over a shown queued edit keeps it to merge with', async () => {
		online.current = false;
		renderForm(existing, { owner: 'user-a' });
		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));

		await waitFor(() => expect(queueReminder).toHaveBeenCalledTimes(1));
		expect(forgetQueuedReminderUpdates).not.toHaveBeenCalled();
	});
});
