import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { ReminderNotification, ReminderWithVehicles } from '#lib/types/index.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const notifications = vi.fn();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([UPCOMING]),
		getNotifications: () => notifications(),
		markNotificationRead: () => Promise.resolve({}),
		markAllNotificationsRead: () => Promise.resolve({ count: 1 })
	}
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => Promise.resolve([{ id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 }])
	}
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const UPCOMING = {
	reminder: {
		id: 'r1',
		name: 'Oil change',
		type: 'notification',
		isActive: true,
		nextDueDate: '2999-01-01T00:00:00.000Z',
		nextDueOdometer: null,
		expenseAmount: null,
		description: null
	},
	vehicleIds: ['v1']
} as unknown as ReminderWithVehicles;

const note = (isRead: boolean) =>
	({
		id: 'n1',
		reminderId: 'r1',
		dueDate: '2026-11-15T00:00:00.000Z',
		dueOdometer: null,
		isRead
	}) as unknown as ReminderNotification;

const Page = (await import('../+page.svelte')).default;

function headings(): string[] {
	return screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent?.trim() ?? '');
}

beforeEach(() => vi.clearAllMocks());

describe('/reminders section order', () => {
	test('unread notifications come first, before the reminder lists, and the help comes last', async () => {
		notifications.mockResolvedValue([note(false)]);
		render(Page);
		await screen.findByTestId('reminder-card-r1');
		const order = headings();
		const notes = order.findIndex(h => h.startsWith('Notifications'));
		expect(notes).toBeGreaterThanOrEqual(0);
		expect(notes).toBeLessThan(order.indexOf('Coming up'));
		expect(order.at(-1)).toBe('How reminders work');
	});

	test('with only read notifications, the lists come first and the read notifications follow them', async () => {
		notifications.mockResolvedValue([note(true)]);
		render(Page);
		await screen.findByTestId('reminder-card-r1');
		const order = headings();
		expect(order.indexOf('Coming up')).toBeLessThan(
			order.findIndex(h => h.startsWith('Notifications'))
		);
		expect(order.at(-1)).toBe('How reminders work');
	});

	test('marking everything read leaves Notifications where it was, above the lists', async () => {
		notifications.mockResolvedValue([note(false)]);
		render(Page);
		await screen.findByTestId('reminder-card-r1');
		const before = headings();

		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		await screen.findByRole('heading', { level: 2, name: 'Notifications' });

		const after = headings();
		expect(after.findIndex(h => h.startsWith('Notifications'))).toBe(
			before.findIndex(h => h.startsWith('Notifications'))
		);
		expect(after.findIndex(h => h.startsWith('Notifications'))).toBeLessThan(
			after.indexOf('Coming up')
		);
	});
});
