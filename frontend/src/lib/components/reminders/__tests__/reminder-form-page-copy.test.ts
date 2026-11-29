import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import {
	makeReminderWithVehicles,
	makeVehicle
} from '../reminder-form/__tests__/reminder-form-fixtures.ts';

const create = vi.fn();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { create: (...args: unknown[]) => create(...args), update: vi.fn() }
}));
const gotoDynamic = vi.fn((_path: string) => Promise.resolve());
vi.mock('#lib/utils/navigation.ts', () => ({
	gotoDynamic: (path: string) => gotoDynamic(path)
}));

const ReminderForm = (await import('../ReminderForm.svelte')).default;

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

function show(reminder: ReturnType<typeof makeReminderWithVehicles> | null) {
	render(ReminderForm, {
		props: { reminder, vehicles: [makeVehicle('v1')], returnTo: '/reminders' }
	});
}

describe('ReminderForm as a page', () => {
	test('a new reminder is a page with its own heading, not a dialog, and says what a reminder can do', async () => {
		show(null);
		expect(await screen.findByRole('heading', { level: 1, name: 'New reminder' })).toBeTruthy();
		expect(
			screen.getByText(
				'Remind yourself about maintenance and renewals, or have a recurring cost added for you.'
			)
		).toBeTruthy();
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	test('editing says it changes this reminder, not that it only notifies', async () => {
		show(makeReminderWithVehicles());
		expect(await screen.findByRole('heading', { level: 1, name: 'Edit reminder' })).toBeTruthy();
		expect(screen.getByText('Change what this reminder does and when it’s due.')).toBeTruthy();
		expect(document.body.textContent).not.toContain('Get notified');
	});

	test('Cancel and the back arrow return to Reminders without saving', async () => {
		show(null);
		await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
		await fireEvent.click(screen.getByRole('button', { name: 'Back to Reminders' }));
		expect(gotoDynamic).toHaveBeenNthCalledWith(1, '/reminders');
		expect(gotoDynamic).toHaveBeenNthCalledWith(2, '/reminders');
		expect(create).not.toHaveBeenCalled();
	});
});
