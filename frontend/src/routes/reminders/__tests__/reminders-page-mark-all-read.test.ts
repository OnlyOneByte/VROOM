import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const api = vi.hoisted(() => ({
	get: vi.fn<(path: string) => Promise<unknown>>(),
	put: vi.fn<(path: string, body?: unknown, options?: unknown) => Promise<unknown>>(),
	post: vi.fn(),
	delete: vi.fn()
}));
const showError = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { id: 'user-a' } as { id: string } | null }));

vi.mock('#lib/services/api-client.ts', () => ({ apiClient: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showError }
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const Page = (await import('../+page.svelte')).default;

const UNREAD_COUNT = 100;
const NOTICES = Array.from({ length: UNREAD_COUNT }, (_, i) => ({
	id: `n${i}`,
	reminderId: 'r1',
	reminderName: 'Oil change',
	isRead: false,
	dueDate: null,
	dueOdometer: 1000 + i
}));
const NOTICE_IDS = NOTICES.map(n => n.id);
const BOUND_TO_USER_A = { headers: { 'X-Queued-For': 'user-a' } };

const unreadShown = () => screen.queryAllByText('(unread)').length;
const shownIds = () =>
	screen
		.getAllByTestId(/^notification-/)
		.map(row => row.getAttribute('data-testid')?.replace('notification-', ''));
const notificationReads = () =>
	api.get.mock.calls.filter(([path]) => path.startsWith('/reminders/notifications')).length;

beforeEach(() => {
	vi.clearAllMocks();
	auth.user = { id: 'user-a' };
	api.get.mockImplementation(async path =>
		path.startsWith('/reminders/notifications') ? NOTICES : []
	);
	api.put.mockResolvedValue({ count: UNREAD_COUNT });
});

describe('/reminders Mark all read', () => {
	test(`marks ${UNREAD_COUNT} unread notifications read with one request`, async () => {
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));

		await waitFor(() => expect(unreadShown()).toBe(0));
		expect(api.put).toHaveBeenCalledTimes(1);
		expect(api.put).toHaveBeenCalledWith(
			'/reminders/notifications/read',
			undefined,
			BOUND_TO_USER_A
		);
		expect(notificationReads()).toBe(1);
	});

	test(`keeps all ${UNREAD_COUNT} notifications on screen and clears each unread marker`, async () => {
		render(Page);
		const markAll = await screen.findByRole('button', { name: 'Mark all read' });
		expect(shownIds()).toEqual(NOTICE_IDS);
		for (const id of NOTICE_IDS)
			expect(screen.getByTestId(`notification-${id}`)).toHaveTextContent('(unread)');

		await fireEvent.click(markAll);

		await waitFor(() => expect(unreadShown()).toBe(0));
		expect(shownIds()).toEqual(NOTICE_IDS);
		for (const id of NOTICE_IDS) {
			expect(screen.getByTestId(`notification-${id}`)).not.toHaveTextContent('(unread)');
		}
	});

	test('binds the request to the account whose inbox was loaded, not a later sign-in', async () => {
		render(Page);
		const markAll = await screen.findByRole('button', { name: 'Mark all read' });
		auth.user = { id: 'user-b' };

		await fireEvent.click(markAll);

		await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
		expect(api.put).toHaveBeenCalledWith(
			'/reminders/notifications/read',
			undefined,
			BOUND_TO_USER_A
		);
	});

	test('loads the inbox bound to the signed-in account', async () => {
		render(Page);
		await screen.findByRole('button', { name: 'Mark all read' });

		expect(api.get).toHaveBeenCalledWith('/reminders/notifications', BOUND_TO_USER_A);
	});

	test('binds the request to the account of the inbox shown after a refresh', async () => {
		const listening = new EventTarget();
		const subscribe = vi
			.spyOn(window, 'addEventListener')
			.mockImplementation(listening.addEventListener.bind(listening));
		onTestFinished(() => subscribe.mockRestore());
		render(Page);
		const markAll = await screen.findByRole('button', { name: 'Mark all read' });
		auth.user = { id: 'user-b' };
		listening.dispatchEvent(new Event('reminderssynced'));
		await waitFor(() => expect(notificationReads()).toBe(2));
		await waitFor(() => expect(unreadShown()).toBe(UNREAD_COUNT));

		await fireEvent.click(markAll);

		await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
		expect(api.get).toHaveBeenLastCalledWith('/reminders/notifications', {
			headers: { 'X-Queued-For': 'user-b' }
		});
		expect(api.put).toHaveBeenCalledWith('/reminders/notifications/read', undefined, {
			headers: { 'X-Queued-For': 'user-b' }
		});
	});

	test('sends nothing when the inbox has no bound owner and says why', async () => {
		auth.user = null;
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));

		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				`Couldn't mark the notifications as read. ${UNEXPECTED_FAILURE_MESSAGE}`
			)
		);
		await waitFor(() => expect(unreadShown()).toBe(UNREAD_COUNT));
		expect(api.put).not.toHaveBeenCalled();
	});

	test('a refusal for another account leaves every notification unread and says why', async () => {
		const refusal = new ApiError(
			'These changes were saved for a different account. Sign in to that account to send them.',
			412,
			undefined,
			'QUEUED_FOR_OTHER_ACCOUNT'
		);
		api.put.mockRejectedValue(refusal);
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));

		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				`Couldn't mark the notifications as read. ${userFacingErrorMessage(refusal)}`
			)
		);
		await waitFor(() => expect(unreadShown()).toBe(UNREAD_COUNT));
		expect(shownIds()).toEqual(NOTICE_IDS);
		expect(api.put).toHaveBeenCalledTimes(1);
	});

	test('a failed request leaves every notification unread and says why', async () => {
		api.put.mockRejectedValue(new ApiError('boom', 500));
		render(Page);
		await fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));

		await waitFor(() =>
			expect(showError).toHaveBeenCalledWith(
				`Couldn't mark the notifications as read. ${SERVER_FAILURE_MESSAGE}`
			)
		);
		await waitFor(() => expect(unreadShown()).toBe(UNREAD_COUNT));
		expect(api.put).toHaveBeenCalledTimes(1);
	});
});
