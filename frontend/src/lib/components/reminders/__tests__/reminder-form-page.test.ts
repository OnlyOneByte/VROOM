import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import { cachedReads } from '#lib/stores/offline.svelte.ts';
import {
	makeReminderWithVehicles,
	makeVehicle
} from '../reminder-form/__tests__/reminder-form-fixtures.ts';

const list = vi.fn();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { list: () => list(), create: vi.fn(), update: vi.fn() }
}));
const getVehicles = vi.fn();
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));
vi.mock('#lib/utils/navigation.ts', () => ({ gotoDynamic: () => Promise.resolve() }));
const { auth, loadQueuedReminders, forgetQueuedReminderUpdates } = vi.hoisted(() => ({
	forgetQueuedReminderUpdates: vi.fn(async () => undefined),
	auth: { user: { id: 'user-a' } as { id: string } | null },
	loadQueuedReminders: vi.fn()
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth }));
vi.mock('#lib/utils/sync/reminder-outbox.ts', () => ({
	loadQueuedReminders,
	forgetQueuedReminderUpdates,
	DELETE_QUEUED:
		"This reminder will be deleted when you're back online, so it can't be changed now."
}));

const ReminderFormPage = (await import('../ReminderFormPage.svelte')).default;

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockResolvedValue([makeVehicle('v1')]);
	loadQueuedReminders.mockResolvedValue([]);
	auth.user = { id: 'user-a' };
});
afterEach(() => cleanup());

describe('ReminderFormPage', () => {
	test('a new reminder loads the vehicles but not the reminder list', async () => {
		render(ReminderFormPage, { props: { returnTo: '/reminders' } });
		expect(await screen.findByRole('heading', { level: 1, name: 'New reminder' })).toBeTruthy();
		expect(getVehicles).toHaveBeenCalledTimes(1);
		expect(list).not.toHaveBeenCalled();
	});

	test('editing finds the reminder by id and fills the form', async () => {
		const reminder = makeReminderWithVehicles();
		list.mockResolvedValue([reminder]);
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(screen.getByLabelText('Name *')).toHaveValue(reminder.reminder.name);
	});

	test('offline, the edit form opens from what this device saved', async () => {
		const reminder = makeReminderWithVehicles();
		const reads: boolean[] = [];
		list.mockImplementation(async () => {
			reads.push(cachedReads.shown);
			return [reminder];
		});
		getVehicles.mockImplementation(async () => {
			reads.push(cachedReads.shown);
			return [makeVehicle('v1')];
		});
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(reads).toEqual([true, true]);

		cleanup();
		expect(cachedReads.shown).toBe(false);
	});

	test('an id that is not in the list says the reminder no longer exists', async () => {
		list.mockResolvedValue([]);
		render(ReminderFormPage, { props: { reminderId: 'gone', returnTo: '/reminders' } });
		expect(await screen.findByText("Couldn't load this reminder")).toBeTruthy();
		expect(
			screen.getByText('This reminder no longer exists. It may have been deleted.')
		).toBeTruthy();
		expect(screen.queryByRole('heading', { name: 'Edit reminder' })).toBeNull();
	});

	test('a failed load can be retried', async () => {
		getVehicles.mockRejectedValueOnce(new ApiError('down', 503));
		render(ReminderFormPage, { props: { returnTo: '/reminders' } });
		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
		expect(await screen.findByRole('heading', { level: 1, name: 'New reminder' })).toBeTruthy();
		expect(getVehicles).toHaveBeenCalledTimes(2);
	});
	test('a reminder with a queued edit opens with it applied, and an online save drops it', async () => {
		const reminder = makeReminderWithVehicles({ name: 'Oil' });
		list.mockResolvedValue([reminder]);
		loadQueuedReminders.mockResolvedValue([
			{
				kind: 'update',
				clientId: 'c1',
				reminderId: reminder.reminder.id,
				name: 'Oil and filter',
				expectedUpdatedAt: reminder.reminder.updatedAt,
				payload: { name: 'Oil and filter', vehicleIds: ['v1'], timeZone: 'UTC' }
			}
		]);
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(screen.getByLabelText('Name *')).toHaveValue('Oil and filter');
		expect(loadQueuedReminders).toHaveBeenCalledWith('user-a');

		await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
		await waitFor(() =>
			expect(forgetQueuedReminderUpdates).toHaveBeenCalledWith(
				'user-a',
				reminder.reminder.id,
				reminder.reminder.updatedAt
			)
		);
	});

	test('a queued edit made against an older copy is not shown over a newer one', async () => {
		const reminder = makeReminderWithVehicles({ name: 'Oil' });
		list.mockResolvedValue([reminder]);
		loadQueuedReminders.mockResolvedValue([
			{
				kind: 'update',
				clientId: 'c1',
				reminderId: reminder.reminder.id,
				name: 'Old',
				expectedUpdatedAt: '2025-06-01T00:00:00.000Z',
				payload: { name: 'Old', vehicleIds: ['v1'] }
			}
		]);
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(screen.getByLabelText('Name *')).toHaveValue('Oil');
	});

	test('a reminder queued for deletion opens as not editable', async () => {
		const reminder = makeReminderWithVehicles();
		list.mockResolvedValue([reminder]);
		loadQueuedReminders.mockResolvedValue([
			{
				kind: 'delete',
				clientId: 'c1',
				reminderId: reminder.reminder.id,
				name: reminder.reminder.name,
				expectedUpdatedAt: reminder.reminder.updatedAt
			}
		]);
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByText("Couldn't load this reminder")).toBeTruthy();
		expect(screen.getByText(/will be deleted when you're back online/)).toBeTruthy();
		expect(screen.queryByRole('heading', { name: 'Edit reminder' })).toBeNull();
	});

	test('signed out, the outbox is not read', async () => {
		auth.user = null;
		const reminder = makeReminderWithVehicles();
		list.mockResolvedValue([reminder]);
		render(ReminderFormPage, {
			props: { reminderId: reminder.reminder.id, returnTo: '/reminders' }
		});
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(loadQueuedReminders).not.toHaveBeenCalled();
	});
});
