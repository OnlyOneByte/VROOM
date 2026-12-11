import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { cachedReads } from '#lib/stores/offline.svelte.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const { list, getVehicles } = vi.hoisted(() => ({
	list: vi.fn<() => Promise<unknown[]>>(),
	getVehicles: vi.fn<() => Promise<unknown[]>>()
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: { list: () => list(), getNotifications: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => getVehicles() }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const Page = (await import('../+page.svelte')).default;

const VEHICLE = { id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 };
const REMINDER = {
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
};

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

const listening = new EventTarget();
const heard = (type: string) => listening.dispatchEvent(new Event(type));
const stubs = { add: window.addEventListener, remove: window.removeEventListener };

beforeEach(() => {
	vi.clearAllMocks();
	window.addEventListener = listening.addEventListener.bind(listening);
	window.removeEventListener = listening.removeEventListener.bind(listening);
	list.mockResolvedValue([REMINDER]);
	getVehicles.mockResolvedValue([VEHICLE]);
});

afterEach(() => {
	cleanup();
	window.addEventListener = stubs.add;
	window.removeEventListener = stubs.remove;
});

describe('/reminders with saved data', () => {
	test('lists saved reminders under the saved-data notice, and a retry clears it', async () => {
		list.mockImplementation(async () => {
			if (cachedReads.shown) cachedReads.note(Date.UTC(2026, 0, 2, 9, 30));
			return [REMINDER];
		});
		render(Page);
		await settle();

		const notice = screen.getByTestId('cached-data-notice');
		expect(notice).toHaveTextContent('Showing what this device saved');
		expect(screen.getByText('Oil change')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load reminders")).toBeNull();

		list.mockResolvedValue([REMINDER]);
		await fireEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
		await settle();

		expect(list).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('cached-data-notice')).toBeNull();
	});

	test('an open list shows the changes a sync just sent', async () => {
		render(Page);
		await settle();

		list.mockResolvedValue([{ ...REMINDER, reminder: { ...REMINDER.reminder, name: 'Tyres' } }]);
		heard('reminderssynced');
		await settle();

		expect(screen.getByText('Tyres')).toBeInTheDocument();
		expect(screen.queryByText('Oil change')).toBeNull();
	});

	test('a sync during the first load shows what it sent, not the older answer', async () => {
		let answerOld = (_: unknown[]) => {};
		list.mockImplementationOnce(() => new Promise(done => (answerOld = done)));
		render(Page);
		await settle();

		list.mockResolvedValue([{ ...REMINDER, reminder: { ...REMINDER.reminder, name: 'Tyres' } }]);
		heard('reminderssynced');
		await settle();
		answerOld([REMINDER]);
		await settle();

		expect(screen.getByText('Tyres')).toBeInTheDocument();
		expect(screen.queryByText('Oil change')).toBeNull();
	});

	test('a first load that fails after a sync refreshed the list shows the list', async () => {
		let failOld = (_: Error) => {};
		list.mockImplementationOnce(() => new Promise((_, fail) => (failOld = fail)));
		render(Page);
		await settle();

		heard('reminderssynced');
		await settle();
		failOld(new Error('down'));
		await settle();

		expect(screen.getByText('Oil change')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load reminders")).toBeNull();
	});

	test('a list that failed to load waits for Try again after a sync', async () => {
		list.mockRejectedValue(new Error('down'));
		render(Page);
		await settle();

		heard('reminderssynced');
		await settle();

		expect(list).toHaveBeenCalledTimes(1);
	});

	test('a live load shows no notice', async () => {
		render(Page);
		await settle();

		expect(screen.getByText('Oil change')).toBeInTheDocument();
		expect(screen.queryByTestId('cached-data-notice')).toBeNull();
	});
});
