import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { GrantedShare } from '#lib/types/index.ts';

const SHARE = {
	id: 's1',
	vehicleId: 'v1',
	ownerId: 'u1',
	sharedWithId: 'u-friend',
	sharedWithEmail: 'friend@example.com',
	sharedWithName: '',
	level: 'viewer',
	status: 'accepted',
	createdAt: '2026-01-01T00:00:00.000Z',
	updatedAt: '2026-01-01T00:00:00.000Z'
} as unknown as GrantedShare;

const listForVehicle = vi.fn(() => Promise.resolve([SHARE]));
const revoke = vi.fn((_id: string) => Promise.resolve());
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listForVehicle: () => listForVehicle(),
		invite: vi.fn(),
		changeLevel: vi.fn(),
		revoke: (id: string) => revoke(id)
	}
}));

const ShareList = (await import('../ShareList.svelte')).default;

beforeEach(() => {
	listForVehicle.mockClear();
	revoke.mockClear();
});

async function pickFromMenu(item: string): Promise<void> {
	await fireEvent.click(await screen.findByRole('button', { name: 'More for friend@example.com' }));
	const menu = await screen.findByRole('dialog', { name: 'Actions for friend@example.com' });
	await fireEvent.click(
		within(menu).getByRole('button', { name: `${item} for friend@example.com` })
	);
}

describe('ShareList revoke', () => {
	test('asks before removing access and names who loses it', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await pickFromMenu('Remove access…');

		const dialog = await screen.findByRole('alertdialog');
		expect(dialog).toHaveTextContent('Remove access?');
		expect(dialog).toHaveTextContent('friend@example.com will no longer see “Daily Driver”');
		expect(revoke).not.toHaveBeenCalled();

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
		await waitFor(() => expect(revoke).toHaveBeenCalledWith('s1'));
	});

	test('revoking a pending invitation says it will be cancelled, not that they lose access', async () => {
		listForVehicle.mockResolvedValueOnce([{ ...SHARE, status: 'pending' }]);
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await pickFromMenu('Cancel invitation…');

		const dialog = await screen.findByRole('alertdialog');
		expect(dialog).toHaveTextContent('Cancel invitation?');
		expect(dialog).toHaveTextContent(
			"The invitation to friend@example.com will be cancelled, so it can't be accepted."
		);
		expect(dialog).not.toHaveTextContent('will no longer see');
		expect(within(dialog).getByRole('button', { name: 'Cancel invitation' })).toBeInTheDocument();
	});

	test('Cancel in the confirm dialog puts focus back on the row’s ⋯ button', async () => {
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await pickFromMenu('Remove access…');
		const dialog = await screen.findByRole('alertdialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole('button', { name: 'More for friend@example.com' })
			)
		);
		expect(revoke).not.toHaveBeenCalled();
	});

	test('a failed revoke keeps the dialog open so the user can retry', async () => {
		revoke.mockRejectedValueOnce(new Error('boom'));
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver' }
		});

		await pickFromMenu('Remove access…');
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove' })
		);

		await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(screen.getByRole('button', { name: 'Remove' })).toBeEnabled());
		await new Promise(resolve => setTimeout(resolve, 300));
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
	});
});
