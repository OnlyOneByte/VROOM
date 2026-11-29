import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { ReminderWithVehicles } from '#lib/types/index.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const list = vi.fn();
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: (...args: unknown[]) => list(...args),
		getNotifications: () => Promise.resolve([])
	}
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () => Promise.resolve([{ id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 }])
	}
}));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: Record<string, string>) =>
		params ? path.replace(/\[(\w+)\]/g, (_m, key: string) => params[key] ?? '') : path
}));
const goto = vi.fn();
vi.mock('$app/navigation', () => ({ goto: (...args: unknown[]) => goto(...args) }));

import Page from '../+page.svelte';

const SAVED = {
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

beforeEach(() => {
	vi.clearAllMocks();
});

describe('/reminders opens the reminder form as its own page', () => {
	test('the empty state’s New reminder links to /reminders/new', async () => {
		list.mockResolvedValue([]);
		render(Page);
		const link = await screen.findByRole('link', { name: 'New reminder' });
		expect(link).toHaveAttribute('href', '/reminders/new');
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	test('with reminders, New reminder in the header links to /reminders/new', async () => {
		list.mockResolvedValue([SAVED]);
		render(Page);
		await screen.findByText('Oil change');
		expect(screen.getByRole('link', { name: 'New reminder' })).toHaveAttribute(
			'href',
			'/reminders/new'
		);
	});

	test('Edit in a reminder’s menu goes to that reminder’s edit page', async () => {
		list.mockResolvedValue([SAVED]);
		render(Page);
		await fireEvent.click(
			await screen.findByRole('button', { name: 'More actions for Oil change' })
		);
		await fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
		expect(goto).toHaveBeenCalledWith('/reminders/r1/edit');
		expect(screen.queryByRole('dialog', { name: 'Edit reminder' })).toBeNull();
	});
});
