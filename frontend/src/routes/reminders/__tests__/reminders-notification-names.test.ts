import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { ReminderNotification } from '#lib/types/index.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const notification = (id: string, reminderName: string | null) =>
	({
		id,
		reminderId: `r-${id}`,
		dueDate: '2026-11-15T00:00:00.000Z',
		dueOdometer: null,
		isRead: false,
		reminderName
	}) as unknown as ReminderNotification;

vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([]),
		getNotifications: () =>
			Promise.resolve([notification('n1', 'Shared car rego'), notification('n2', null)])
	}
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));

import Page from '../+page.svelte';

describe('/reminders notification names', () => {
	test('shows the name the server sends, and a generic label when it sends none', async () => {
		render(Page);

		expect(await screen.findByText('Shared car rego')).toBeInTheDocument();
		expect(screen.getByText('Reminder')).toBeInTheDocument();
	});
});
