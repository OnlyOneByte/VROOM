import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { ReminderWithVehicles } from '#lib/types/index.ts';
import { NetworkError } from '#lib/utils/error-handling.ts';

vi.mock('#lib/components/reminders/ReminderForm.svelte', () => ({ default: () => {} }));
vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const api = vi.hoisted(() => ({
	list: vi.fn(),
	getNotifications: vi.fn(),
	trigger: vi.fn(),
	markNotificationRead: vi.fn(),
	update: vi.fn(),
	markServiced: vi.fn(),
	delete: vi.fn()
}));
const { addNotification, showError, queueReminder, online } = vi.hoisted(() => ({
	addNotification: vi.fn(),
	showError: vi.fn(),
	queueReminder: vi.fn(),
	online: { current: true }
}));

vi.mock('#lib/services/reminder-api.ts', () => ({ reminderApi: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { addNotification, showError } }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-a' } } }));
vi.mock('#lib/utils/sync/reminder-outbox.ts', async () => ({
	queueReminder,
	...(await import('#lib/utils/sync/may-queue.ts'))
}));
vi.mock('#lib/stores/offline.svelte.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/stores/offline.svelte.ts')>()),
	onlineStatus: online
}));

import Page from '../+page.svelte';

const item = {
	reminder: {
		id: 'r1',
		name: 'Oil change',
		type: 'notification',
		isActive: true,
		triggerMode: 'time',
		frequency: 'monthly',
		nextDueDate: '2999-01-01T00:00:00.000Z',
		nextDueOdometer: null,
		intervalMileage: null,
		expenseAmount: null,
		description: null,
		updatedAt: 'v1'
	},
	vehicleIds: []
} as unknown as ReminderWithVehicles;

async function openActions() {
	await fireEvent.click(await screen.findByRole('button', { name: 'More actions for Oil change' }));
}

async function confirmDelete() {
	await openActions();
	await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
	const dialog = await screen.findByRole('alertdialog');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
	return dialog;
}

beforeEach(() => {
	vi.clearAllMocks();
	online.current = true;
	api.list.mockResolvedValue([item]);
	api.getNotifications.mockResolvedValue([]);
	api.update.mockResolvedValue(item);
	api.delete.mockResolvedValue(undefined);
	queueReminder.mockResolvedValue(true);
});

describe('/reminders changes while offline', () => {
	test('online, delete and pause send the version the list was loaded with', async () => {
		render(Page);
		await confirmDelete();
		await waitFor(() => expect(api.delete).toHaveBeenCalledWith('r1', 'v1'));

		await openActions();
		await fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
		await waitFor(() =>
			expect(api.update).toHaveBeenCalledWith('r1', { isActive: false, expectedUpdatedAt: 'v1' })
		);
		expect(queueReminder).not.toHaveBeenCalled();
	});

	test('offline, a delete is saved on this device instead of sent', async () => {
		online.current = false;
		render(Page);
		await confirmDelete();

		await waitFor(() =>
			expect(queueReminder).toHaveBeenCalledWith('user-a', {
				kind: 'delete',
				reminderId: 'r1',
				name: 'Oil change',
				expectedUpdatedAt: 'v1',
				seen: expect.objectContaining({ vehicleIds: expect.any(Array) })
			})
		);
		expect(api.delete).not.toHaveBeenCalled();
		expect(addNotification).not.toHaveBeenCalledWith(
			expect.objectContaining({ message: 'Reminder deleted' })
		);
	});

	test('a pause that fails on the network is saved on this device', async () => {
		api.update.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')));
		render(Page);
		await openActions();
		await fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));

		await waitFor(() =>
			expect(queueReminder).toHaveBeenCalledWith(
				'user-a',
				expect.objectContaining({ kind: 'update', payload: { isActive: false } })
			)
		);
		expect(showError).not.toHaveBeenCalled();
	});

	test('offline, a pause is saved on this device without trying the network', async () => {
		online.current = false;
		render(Page);
		await openActions();
		await fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));

		await waitFor(() =>
			expect(queueReminder).toHaveBeenCalledWith('user-a', {
				kind: 'update',
				reminderId: 'r1',
				name: 'Oil change',
				expectedUpdatedAt: 'v1',
				payload: { isActive: false },
				seen: expect.objectContaining({ vehicleIds: expect.any(Array) })
			})
		);
		expect(api.update).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
	});

	test('a delete the device cannot hold keeps the dialog open and says why', async () => {
		online.current = false;
		queueReminder.mockResolvedValueOnce(false);
		render(Page);
		const dialog = await confirmDelete();

		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				"Couldn't save this on the device. Try again when you're online."
			)
		);
		expect(dialog).toBeInTheDocument();
	});
});
