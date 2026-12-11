import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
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

const ReminderFormPage = (await import('../ReminderFormPage.svelte')).default;

beforeEach(() => {
	vi.clearAllMocks();
	getVehicles.mockResolvedValue([makeVehicle('v1')]);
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
});
