import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { cachedReads } from '#lib/stores/offline.svelte.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const { list, getVehicles, getNotifications, markNotificationRead, markAllNotificationsRead } =
	vi.hoisted(() => ({
		list: vi.fn<() => Promise<unknown[]>>(),
		getVehicles: vi.fn<() => Promise<unknown[]>>(),
		getNotifications: vi.fn<() => Promise<unknown[]>>(),
		markNotificationRead: vi.fn<(id: string) => Promise<void>>(),
		markAllNotificationsRead: vi.fn<(owner?: string) => Promise<{ count: number }>>()
	}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => list(),
		getNotifications: () => getNotifications(),
		markNotificationRead: (id: string) => markNotificationRead(id),
		markAllNotificationsRead: (owner?: string) => markAllNotificationsRead(owner)
	}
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
	getNotifications.mockResolvedValue([]);
	markNotificationRead.mockResolvedValue();
	markAllNotificationsRead.mockResolvedValue({ count: 0 });
});

const NOTICE = {
	id: 'n1',
	reminderId: 'r1',
	reminderName: 'Oil change',
	isRead: false,
	dueDate: null,
	dueOdometer: null
};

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

	test('a sync answered before a mark-read reached the server keeps it read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		let answer = () => {};
		markNotificationRead.mockImplementationOnce(() => new Promise<void>(done => (answer = done)));
		await fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
		heard('reminderssynced');
		await settle();
		answer();
		await settle();

		expect(getNotifications).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('button', { name: 'Mark as read' })).toBeNull();
	});

	test('a mark-read that fails shows the notification as new again', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		markNotificationRead.mockRejectedValueOnce(new Error('down'));
		await fireEvent.click(screen.getByRole('button', { name: 'Mark as read' }));
		await settle();

		expect(screen.getByRole('button', { name: 'Mark as read' })).toBeInTheDocument();
	});

	test('a sync answered before mark-all-read reached the server keeps them read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		let answer = () => {};
		markAllNotificationsRead.mockImplementationOnce(
			() => new Promise(done => (answer = () => done({ count: 1 })))
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		heard('reminderssynced');
		await settle();
		answer();
		await settle();

		expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
	});

	const NEW_NOTICE = { ...NOTICE, id: 'n2' };

	function pendingMarkAll(count: number) {
		let answer = () => {};
		markAllNotificationsRead.mockImplementationOnce(
			() => new Promise(done => (answer = () => done({ count })))
		);
		return () => answer();
	}

	async function expectEveryNotificationRead() {
		expect(screen.getByTestId('notification-n1')).not.toHaveTextContent('(unread)');
		expect(screen.getByTestId('notification-n2')).not.toHaveTextContent('(unread)');
		expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
		expect(markAllNotificationsRead).toHaveBeenCalledTimes(1);
	}

	test('a refresh in flight at mark-all-read that brings a new notice shows it read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		let deliver = (_rows: unknown[]) => {};
		getNotifications.mockImplementationOnce(() => new Promise(done => (deliver = done)));
		heard('reminderssynced');
		await settle();
		const answer = pendingMarkAll(2);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		deliver([NOTICE, NEW_NOTICE]);
		await settle();
		expect(screen.getByTestId('notification-n2')).toHaveTextContent('(unread)');
		getNotifications.mockResolvedValue([
			{ ...NOTICE, isRead: true },
			{ ...NEW_NOTICE, isRead: true }
		]);
		answer();
		await settle();

		await expectEveryNotificationRead();
		expect(getNotifications).toHaveBeenCalledTimes(3);
	});

	test('a refresh started during mark-all-read that brings a new notice shows it read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		const answer = pendingMarkAll(2);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		getNotifications.mockResolvedValueOnce([NOTICE, NEW_NOTICE]);
		heard('reminderssynced');
		await settle();
		expect(screen.getByTestId('notification-n2')).toHaveTextContent('(unread)');
		getNotifications.mockResolvedValue([
			{ ...NOTICE, isRead: true },
			{ ...NEW_NOTICE, isRead: true }
		]);
		answer();
		await settle();

		await expectEveryNotificationRead();
		expect(getNotifications).toHaveBeenCalledTimes(3);
	});

	test('a notice the server left unread after mark-all-read shows unread in the next feed', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		const answer = pendingMarkAll(1);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		getNotifications.mockResolvedValueOnce([{ ...NOTICE, isRead: true }, NEW_NOTICE]);
		heard('reminderssynced');
		await settle();
		getNotifications.mockResolvedValue([{ ...NOTICE, isRead: true }, NEW_NOTICE]);
		answer();
		await settle();

		expect(screen.getByTestId('notification-n1')).not.toHaveTextContent('(unread)');
		expect(screen.getByTestId('notification-n2')).toHaveTextContent('(unread)');
		expect(markAllNotificationsRead).toHaveBeenCalledTimes(1);
		expect(getNotifications).toHaveBeenCalledTimes(3);
	});

	test('a refresh that lands after mark-all-read with stale unread rows keeps them read', async () => {
		const stale = [NOTICE, NEW_NOTICE];
		getNotifications.mockResolvedValue(stale);
		render(Page);
		await settle();

		const answer = pendingMarkAll(2);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		let deliver = (_rows: unknown[]) => {};
		getNotifications.mockImplementationOnce(() => new Promise(done => (deliver = done)));
		heard('reminderssynced');
		await settle();
		answer();
		await settle();
		deliver(stale);
		await settle();

		await expectEveryNotificationRead();
	});

	test('a refresh whose vehicles fail after mark-all-read still shows its notifications read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		const answer = pendingMarkAll(2);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		getNotifications.mockResolvedValueOnce([NOTICE, NEW_NOTICE]);
		heard('reminderssynced');
		await settle();
		expect(screen.getByTestId('notification-n2')).toHaveTextContent('(unread)');
		const LATER_NOTICE = { ...NOTICE, id: 'n3', isRead: true };
		getNotifications.mockResolvedValue([
			{ ...NOTICE, isRead: true },
			{ ...NEW_NOTICE, isRead: true },
			LATER_NOTICE
		]);
		getVehicles.mockRejectedValue(new ApiError('down', 503));
		answer();
		await settle();

		await expectEveryNotificationRead();
		expect(screen.getByTestId('notification-n3')).not.toHaveTextContent('(unread)');
	});

	test('a feed still loading after its refresh failed at mark-all-read shows its notices read', async () => {
		getNotifications.mockResolvedValue([NOTICE]);
		render(Page);
		await settle();

		let deliver = (_rows: unknown[]) => {};
		getNotifications.mockImplementationOnce(() => new Promise(done => (deliver = done)));
		getVehicles.mockRejectedValueOnce(new ApiError('down', 503));
		heard('reminderssynced');
		await settle();
		getNotifications.mockResolvedValue([
			{ ...NOTICE, isRead: true },
			{ ...NEW_NOTICE, isRead: true }
		]);
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		await settle();
		deliver([NOTICE, NEW_NOTICE]);
		await settle();

		await expectEveryNotificationRead();
		expect(getNotifications).toHaveBeenCalledTimes(3);
	});

	test('a mark all read that fails shows every notification as new again', async () => {
		getNotifications.mockResolvedValue([NOTICE, { ...NOTICE, id: 'n2' }]);
		render(Page);
		await settle();

		markAllNotificationsRead.mockRejectedValueOnce(new Error('down'));
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));
		await settle();

		expect(screen.getByTestId('notification-n1')).toHaveTextContent('(unread)');
		expect(screen.getByTestId('notification-n2')).toHaveTextContent('(unread)');
		expect(markNotificationRead).not.toHaveBeenCalled();
	});

	test('a live load shows no notice', async () => {
		render(Page);
		await settle();

		expect(screen.getByText('Oil change')).toBeInTheDocument();
		expect(screen.queryByTestId('cached-data-notice')).toBeNull();
	});
});
