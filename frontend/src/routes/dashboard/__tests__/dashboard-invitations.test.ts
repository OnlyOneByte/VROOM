import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { ApiError, SERVER_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';
import type { ReceivedShare, ShareNotification } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()), snapshot: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/components/charts/index.ts', () => ({ AppBarChart: () => {} }));
vi.mock('svelte-sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { listReceived, decline, listNotifications, markNotificationRead, markAllRead } = vi.hoisted(
	() => ({
		listReceived: vi.fn<() => Promise<ReceivedShare[]>>(),
		decline: vi.fn<(id: string) => Promise<void>>(),
		listNotifications: vi.fn<() => Promise<ShareNotification[]>>(),
		markNotificationRead: vi.fn<(id: string) => Promise<void>>(),
		markAllRead: vi.fn<() => Promise<void>>()
	})
);
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listReceived: () => listReceived(),
		accept: () => Promise.resolve(),
		decline: (id: string) => decline(id),
		listNotifications: () => listNotifications(),
		markNotificationRead: (id: string) => markNotificationRead(id),
		markAllNotificationsRead: () => markAllRead()
	}
}));
const fleet = vi.hoisted(() => ({ empty: false }));
vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: () =>
			Promise.resolve(
				fleet.empty
					? []
					: [{ id: 'v1', year: 2020, make: 'Toyota', model: 'Camry', vehicleType: 'gas' }]
			)
	}
}));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpenseCount: () => Promise.resolve(3),
		getExpenseSummary: () =>
			Promise.resolve({
				totalAmount: 50,
				expenseCount: 3,
				recentAmount: 50,
				monthlyAverage: 50,
				categoryBreakdown: [],
				monthlyTrend: []
			}),
		getAllExpenses: () =>
			Promise.resolve({ data: [], pagination: { totalCount: 0, limit: 4, offset: 0 } })
	}
}));
vi.mock('#lib/services/reminder-api.ts', () => ({
	reminderApi: {
		list: () => Promise.resolve([]),
		getRecurringCost: () => Promise.resolve({ count: 0, monthlyTotal: 0 })
	}
}));
vi.mock('#lib/services/insurance-api.ts', () => ({
	insuranceApi: { getAllPolicies: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve(null) }
}));

import Page from '../+page.svelte';

const INVITE: ReceivedShare = {
	id: 's1',
	vehicleId: 'v9',
	ownerId: 'other',
	sharedWithId: 'me',
	level: 'viewer',
	status: 'pending',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z',
	vehicleName: 'Camp Wagon',
	sharedBy: 'Sam'
};

const UPDATE = (id: string, over: Partial<ShareNotification> = {}): ShareNotification => ({
	id,
	vehicleId: 'v9',
	kind: 'accepted',
	isRead: false,
	title: 'Invitation accepted',
	body: `Ana ${id} now has access to Camp Wagon`,
	url: null,
	createdAt: '2026-01-02T00:00:00.000Z',
	...over
});

beforeEach(() => {
	listReceived.mockReset();
	decline.mockReset().mockResolvedValue();
	listNotifications.mockReset().mockResolvedValue([]);
	markNotificationRead.mockReset().mockResolvedValue();
	markAllRead.mockReset().mockResolvedValue();
	vi.mocked(window.matchMedia).mockReturnValue({
		matches: false,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn()
	} as unknown as MediaQueryList);
});

describe('dashboard invitations', () => {
	test('declining the only invitation leaves no invitations block behind', async () => {
		listReceived.mockResolvedValue([INVITE]);
		render(Page);

		await fireEvent.click(
			await screen.findByRole('button', { name: 'Decline the invitation to Camp Wagon' })
		);

		await waitFor(() => expect(screen.queryByTestId('shared-with-you')).toBeNull());
		expect(screen.queryByText("Couldn't load your invitations")).toBeNull();
		expect(listReceived).toHaveBeenCalledTimes(1);
	});

	test('a garage row names the powertrain instead of repeating the car', async () => {
		listReceived.mockResolvedValue([]);
		render(Page);

		await screen.findByText('2020 Toyota Camry');
		expect(screen.getAllByText('2020 Toyota Camry')).toHaveLength(1);
		expect(screen.getByText('Gas')).toBeInTheDocument();
	});

	test.each([
		{ narrow: true, order: ['Shared with you', 'Your garage', 'Recent'] },
		{ narrow: false, order: ['Shared with you', 'Your garage', 'Recent'] }
	])('sections are read in screen order (narrow: $narrow)', async ({ narrow, order }) => {
		vi.mocked(window.matchMedia).mockReturnValue({
			matches: narrow,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		} as unknown as MediaQueryList);
		listReceived.mockResolvedValue([INVITE]);
		render(Page);

		await screen.findByText('Camp Wagon');
		const headings = screen
			.getAllByRole('heading', { level: 2 })
			.map(h => h.textContent?.trim())
			.filter(text => order.includes(text ?? ''));
		expect(headings).toEqual(order);
	});

	test('a failed load says why, and Retry shows the invitation in its place', async () => {
		listReceived
			.mockRejectedValueOnce(new ApiError('SQLITE_BUSY', 500))
			.mockResolvedValueOnce([INVITE]);
		render(Page);

		expect(await screen.findByText("Couldn't load your invitations")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		expect(await screen.findByText('Camp Wagon')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load your invitations")).toBeNull();
	});

	test('for a new user, a pending invitation comes before the checklist and is not repeated as an update', async () => {
		fleet.empty = true;
		listReceived.mockResolvedValue([INVITE]);
		listNotifications.mockResolvedValue([
			UPDATE('n-invite', {
				kind: 'invited',
				title: 'New invitation',
				body: 'Sam invited you to share Camp Wagon'
			}),
			UPDATE('n-other', { vehicleId: 'v8', body: 'Ana now has access to Road Trip' })
		]);
		try {
			render(Page);

			const shared = await screen.findByTestId('shared-with-you');
			const checklist = await screen.findByRole('list', { name: 'Getting started' });
			expect(
				shared.compareDocumentPosition(checklist) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
			expect(await screen.findByText('Ana now has access to Road Trip')).toBeInTheDocument();
			expect(screen.queryByText('Sam invited you to share Camp Wagon')).toBeNull();
		} finally {
			fleet.empty = false;
		}
	});

	test('for a new user with no invitation, the checklist comes first', async () => {
		fleet.empty = true;
		listReceived.mockResolvedValue([]);
		listNotifications.mockResolvedValue([UPDATE('n-other')]);
		try {
			render(Page);

			const checklist = await screen.findByRole('list', { name: 'Getting started' });
			const updates = await screen.findByTestId('sharing-updates');
			expect(
				checklist.compareDocumentPosition(updates) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		} finally {
			fleet.empty = false;
		}
	});

	test('for a new user, an invitation list that failed to load says so before the checklist', async () => {
		fleet.empty = true;
		listReceived.mockRejectedValue(new ApiError('SQLITE_BUSY', 500));
		try {
			render(Page);

			const error = await screen.findByText("Couldn't load your invitations");
			const checklist = await screen.findByRole('list', { name: 'Getting started' });
			expect(
				error.compareDocumentPosition(checklist) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		} finally {
			fleet.empty = false;
		}
	});

	test('for a new user, an update marked read stays gone after declining the invitation', async () => {
		fleet.empty = true;
		listReceived.mockResolvedValue([INVITE]);
		listNotifications.mockResolvedValue([
			UPDATE('n-other', { vehicleId: 'v8', body: 'Ana now has access to Road Trip' })
		]);
		try {
			render(Page);

			await fireEvent.click(
				await screen.findByRole('button', {
					name: 'Mark as read: Ana now has access to Road Trip'
				})
			);
			await waitFor(() => expect(screen.queryByText('Ana now has access to Road Trip')).toBeNull());
			await fireEvent.click(
				screen.getByRole('button', { name: 'Decline the invitation to Camp Wagon' })
			);

			await waitFor(() => expect(screen.queryByTestId('shared-with-you')).toBeNull());
			expect(screen.queryByText('Ana now has access to Road Trip')).toBeNull();
		} finally {
			fleet.empty = false;
		}
	});
});

describe('dashboard sharing updates', () => {
	test('shows unread updates with a link to the car, and leaves read ones out', async () => {
		listReceived.mockResolvedValue([]);
		listNotifications.mockResolvedValue([
			UPDATE('n1'),
			UPDATE('n2', {
				kind: 'removed',
				title: 'Access removed',
				body: 'You no longer have access to Van'
			}),
			UPDATE('n3', { isRead: true, body: 'Already seen' })
		]);
		render(Page);

		const card = await screen.findByTestId('sharing-updates');
		expect(screen.getByRole('heading', { level: 2, name: 'Sharing updates' })).toBeInTheDocument();
		expect(
			screen.getByRole('link', { name: 'Ana n1 now has access to Camp Wagon' })
		).toHaveAttribute('href', '/vehicles/[id]?tab=people');
		expect(screen.queryByRole('link', { name: 'You no longer have access to Van' })).toBeNull();
		expect(card).toHaveTextContent('You no longer have access to Van');
		expect(card).not.toHaveTextContent('Already seen');
	});

	test('an ownership offer links to the car, where it can be answered', async () => {
		listReceived.mockResolvedValue([]);
		listNotifications.mockResolvedValue([
			UPDATE('n1', {
				kind: 'transfer_offered',
				title: 'Ownership offer',
				body: 'Ana wants to make you the owner of Camp Wagon'
			}),
			UPDATE('n2', {
				kind: 'transfer_declined',
				title: 'Offer declined',
				body: 'Ana declined to take over Van'
			})
		]);
		render(Page);

		expect(
			await screen.findByRole('link', { name: 'Ana wants to make you the owner of Camp Wagon' })
		).toHaveAttribute('href', '/vehicles/[id]?tab=people');
		expect(screen.queryByRole('link', { name: 'Ana declined to take over Van' })).toBeNull();
	});

	test('marking one read removes it, and a failed request brings it back', async () => {
		listReceived.mockResolvedValue([]);
		listNotifications.mockResolvedValue([UPDATE('n1'), UPDATE('n2')]);
		markNotificationRead.mockRejectedValueOnce(new ApiError('down', 500));
		render(Page);

		const markFirst = await screen.findByRole('button', {
			name: 'Mark as read: Ana n1 now has access to Camp Wagon'
		});
		await fireEvent.click(markFirst);
		await waitFor(() => expect(markNotificationRead).toHaveBeenCalledWith('n1'));
		expect(
			await screen.findByRole('button', {
				name: 'Mark as read: Ana n1 now has access to Camp Wagon'
			})
		).toBeInTheDocument();

		await fireEvent.click(
			screen.getByRole('button', { name: 'Mark as read: Ana n2 now has access to Camp Wagon' })
		);
		await waitFor(() =>
			expect(screen.queryByText('Ana n2 now has access to Camp Wagon')).toBeNull()
		);
		expect(screen.getByText('Ana n1 now has access to Camp Wagon')).toBeInTheDocument();
	});

	test('a failed load says why, and Retry shows the updates in its place', async () => {
		listReceived.mockResolvedValue([]);
		listNotifications
			.mockRejectedValueOnce(new ApiError('SQLITE_BUSY', 500))
			.mockResolvedValueOnce([UPDATE('n1')]);
		render(Page);

		expect(await screen.findByText("Couldn't load your sharing updates")).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		expect(await screen.findByTestId('sharing-updates')).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load your sharing updates")).toBeNull();
	});

	test('a declined invitation does not come back as a "New invitation" update', async () => {
		listReceived.mockResolvedValue([INVITE]);
		listNotifications.mockResolvedValue([
			UPDATE('n1', {
				kind: 'invited',
				vehicleId: INVITE.vehicleId,
				title: 'New invitation',
				body: 'Sam invited you to share Camp Wagon'
			}),
			UPDATE('n2')
		]);
		render(Page);

		await fireEvent.click(
			await screen.findByRole('button', { name: 'Decline the invitation to Camp Wagon' })
		);

		await waitFor(() => expect(screen.queryByTestId('shared-with-you')).toBeNull());
		expect(screen.getByText('Ana n2 now has access to Camp Wagon')).toBeInTheDocument();
		expect(screen.queryByText('Sam invited you to share Camp Wagon')).toBeNull();
	});

	test('Mark all read clears the card', async () => {
		listReceived.mockResolvedValue([]);
		listNotifications.mockResolvedValue([UPDATE('n1'), UPDATE('n2')]);
		render(Page);

		await fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }));
		expect(markAllRead).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByTestId('sharing-updates')).toBeNull());
	});
});
