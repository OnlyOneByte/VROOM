import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import {
	makeReminderWithVehicles,
	makeVehicle
} from '../reminder-form/__tests__/reminder-form-fixtures.ts';

const update = vi.fn<(id: string, payload: unknown) => Promise<unknown>>();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		create: vi.fn(),
		update: (id: string, payload: unknown) => update(id, payload)
	}
}));

let pendingAtNavigation: boolean | null = null;
const gotoDynamic = vi.fn((_path: string) => {
	pendingAtNavigation = hasPendingSave();
	return Promise.resolve();
});
vi.mock('#lib/utils/navigation.ts', () => ({
	gotoDynamic: (path: string) => gotoDynamic(path)
}));

const ReminderForm = (await import('../ReminderForm.svelte')).default;

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe('ReminderForm save registration', () => {
	test('a save in flight counts as unsaved changes until the page is left', async () => {
		update.mockReturnValue(new Promise(() => {}));
		const { unmount } = render(ReminderForm, {
			props: {
				reminder: makeReminderWithVehicles(),
				vehicles: [makeVehicle('v1')],
				returnTo: '/reminders'
			}
		});
		expect(hasPendingSave()).toBe(false);

		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));

		expect(update).toHaveBeenCalled();
		expect(hasPendingSave()).toBe(true);
		unmount();
		expect(hasPendingSave()).toBe(false);
	});

	test('a saved reminder goes back to Reminders, with the save no longer pending', async () => {
		update.mockResolvedValue({});
		pendingAtNavigation = null;
		render(ReminderForm, {
			props: {
				reminder: makeReminderWithVehicles(),
				vehicles: [makeVehicle('v1')],
				returnTo: '/reminders'
			}
		});

		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(gotoDynamic).toHaveBeenCalledWith('/reminders'));
		expect(pendingAtNavigation).toBe(false);
	});

	test('a failed save stays on the page', async () => {
		update.mockRejectedValue(new Error('offline'));
		render(ReminderForm, {
			props: {
				reminder: makeReminderWithVehicles(),
				vehicles: [makeVehicle('v1')],
				returnTo: '/reminders'
			}
		});

		await fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
		await vi.waitFor(() => expect(update).toHaveBeenCalled());
		await new Promise(r => setTimeout(r, 0));
		expect(gotoDynamic).not.toHaveBeenCalled();
	});

	test('in the demo garage the save button explains itself and sends nothing', async () => {
		const { authStore } = await import('#lib/stores/auth.svelte.ts');
		authStore.setUser({
			id: 'demo-garage',
			email: 'demo-garage@vroom.invalid',
			displayName: 'Demo',
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z',
			demo: true
		});
		try {
			render(ReminderForm, {
				props: {
					reminder: makeReminderWithVehicles(),
					vehicles: [makeVehicle('v1')],
					returnTo: '/reminders'
				}
			});
			const save = await screen.findByRole('button', { name: 'Save changes' });
			expect(save).toHaveAttribute('aria-disabled', 'true');
			expect(save).toHaveAccessibleDescription('Saving is off in the demo garage.');
			await fireEvent.click(save);
			await new Promise(r => setTimeout(r, 0));
			expect(update).not.toHaveBeenCalled();
			expect(gotoDynamic).not.toHaveBeenCalled();
		} finally {
			authStore.clearUser();
		}
	});
});
