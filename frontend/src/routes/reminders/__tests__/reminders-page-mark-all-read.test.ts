import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

vi.mock('#lib/components/reminders/MaterializedExpensesDialog.svelte', () => ({
	default: () => {}
}));

const api = vi.hoisted(() => ({
	get: vi.fn<(path: string) => Promise<unknown>>(),
	put: vi.fn<(path: string) => Promise<unknown>>(),
	post: vi.fn(),
	delete: vi.fn()
}));
const showError = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/api-client.ts', () => ({ apiClient: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: () => Promise.resolve([]) }
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showError }
}));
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

const unreadShown = () => screen.queryAllByText('(unread)').length;

beforeEach(() => {
	vi.clearAllMocks();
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
		expect(api.put).toHaveBeenCalledWith('/reminders/notifications/read');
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
