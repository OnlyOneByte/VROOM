import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { ShareNotification } from '#lib/types/index.ts';

vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		markNotificationRead: vi.fn(async () => {}),
		markAllNotificationsRead: vi.fn(async () => {})
	}
}));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: { id: string }) => path.replace('[id]', params?.id ?? '')
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: vi.fn() }
}));

const SharingUpdatesCard = (await import('../SharingUpdatesCard.svelte')).default;

function notice(overrides: Partial<ShareNotification>): ShareNotification {
	return {
		id: 'n1',
		vehicleId: 'v1',
		kind: 'accepted',
		isRead: false,
		title: 'Invitation accepted',
		body: 'Alex now has access to Family Van',
		url: '/vehicles/v1?tab=people',
		createdAt: '2026-01-01T00:00:00.000Z',
		...overrides
	};
}

const STORAGE_BODY =
	'3 photos handed over to you will be removed on Jan 8, 2026. Connect storage to keep them.';

afterEach(() => cleanup());

describe('SharingUpdatesCard', () => {
	test('a storage notice links to the storage settings, and a car notice still links to its car', () => {
		render(SharingUpdatesCard, {
			notifications: [
				notice({
					id: 'storage',
					kind: 'storage_needed',
					vehicleId: null,
					title: 'Connect photo storage',
					body: STORAGE_BODY,
					url: '/settings/storage'
				}),
				notice({})
			],
			loadError: null,
			onRetry: () => {}
		});

		expect(screen.getByRole('link', { name: STORAGE_BODY }).getAttribute('href')).toBe(
			'/settings/storage'
		);
		expect(
			screen.getByRole('link', { name: 'Alex now has access to Family Van' }).getAttribute('href')
		).toBe('/vehicles/v1?tab=people');
	});

	test('mark all read leaves the storage notice up, and with one other update there is no mark all', async () => {
		const { shareApi } = await import('#lib/services/share-api.ts');
		const storage = notice({
			id: 'storage',
			kind: 'storage_needed',
			vehicleId: null,
			title: 'Connect photo storage',
			body: STORAGE_BODY,
			url: '/settings/storage'
		});
		const first = render(SharingUpdatesCard, {
			notifications: [storage, notice({})],
			loadError: null,
			onRetry: () => {}
		});
		expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
		first.unmount();

		render(SharingUpdatesCard, {
			notifications: [storage, notice({}), notice({ id: 'n2', body: 'Sam now has access to Van' })],
			loadError: null,
			onRetry: () => {}
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Mark all read' }));

		expect(shareApi.markAllNotificationsRead).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('link', { name: STORAGE_BODY })).toBeTruthy();
		expect(screen.queryByText('Alex now has access to Family Van')).toBeNull();
		expect(screen.queryByText('Sam now has access to Van')).toBeNull();
	});
});
