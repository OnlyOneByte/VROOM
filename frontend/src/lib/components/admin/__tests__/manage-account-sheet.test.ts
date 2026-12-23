import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ServerAccount } from '#lib/services/admin-api.ts';
import { onWideScreen } from '#lib/components/layout/__tests__/wide-screen.ts';

const showSuccess = vi.hoisted(() => vi.fn());
const addNotification = vi.hoisted(() => vi.fn());

vi.mock('#lib/services/admin-api.ts', () => ({ adminApi: {} }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showSuccess, addNotification } }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'me' } } }));

const ManageAccountSheet = (await import('../ManageAccountSheet.svelte')).default;

function account(id: string, extra: Partial<ServerAccount> = {}): ServerAccount {
	return {
		id,
		email: `${id}@example.com`,
		displayName: id.charAt(0).toUpperCase() + id.slice(1),
		roles: ['Member'],
		admin: false,
		status: 'active',
		createdAt: null,
		lastSeenAt: null,
		vehicleCount: 2,
		expenseCount: 1,
		sharedVehicleCount: 3,
		sessionCount: 1,
		signInMethods: ['google'],
		...extra
	};
}

const onClose = vi.fn();
const onChanged = vi.fn<() => Promise<void>>();
const onDelete = vi.fn<(id: string) => Promise<void>>();

function open(target: ServerAccount, extra: { lastAdmin?: boolean; withDelete?: boolean } = {}) {
	render(ManageAccountSheet, {
		account: target,
		adminRole: { id: 'role-admin', name: 'Admin' },
		canManageRoles: true,
		lastAdmin: extra.lastAdmin ?? false,
		onClose,
		onChanged,
		onDelete: extra.withDelete === false ? undefined : onDelete
	});
	return screen.findByTestId('manage-account');
}

beforeEach(() => {
	vi.clearAllMocks();
	onChanged.mockResolvedValue();
	onDelete.mockResolvedValue();
});

afterEach(() => cleanup());

describe('ManageAccountSheet delete account', () => {
	onWideScreen();

	test('offers no Delete account action without the delete flow', async () => {
		const sheet = await open(account('sam'), { withDelete: false });
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(within(sheet).queryByRole('heading', { name: 'Delete account' })).toBeNull();
	});

	test('deletes only after confirming, and the question shows counts only', async () => {
		const sheet = await open(account('sam'));
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Delete account' }));
		expect(onDelete).not.toHaveBeenCalled();
		const confirm = await screen.findByRole('alertdialog');
		expect(confirm).toHaveTextContent('handed over first');
		expect(confirm).toHaveTextContent('grace period');
		expect(confirm).toHaveTextContent('2 vehicles · 3 shared with them · 1 expense');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		await waitFor(() => expect(onDelete).toHaveBeenCalledWith('sam'));
		expect(showSuccess).toHaveBeenCalledWith("Sam's account will be deleted");
		expect(onChanged).toHaveBeenCalled();
		expect(onClose).toHaveBeenCalled();
	});

	test('a failed delete keeps the question open for another try', async () => {
		onDelete.mockRejectedValue(new Error('offline'));
		const sheet = await open(account('sam'));
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Delete account' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		await waitFor(() =>
			expect(addNotification).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					message: expect.stringMatching(/^Couldn't delete the account/)
				})
			)
		);
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(onChanged).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	test("an admin can't delete their own account from here", async () => {
		const sheet = await open(account('me', { admin: true, roles: ['Admin'] }));
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(sheet).toHaveTextContent("You can't delete your own account from here.");
	});

	test("the last admin can't be deleted", async () => {
		const sheet = await open(account('jordan', { admin: true, roles: ['Admin'] }), {
			lastAdmin: true
		});
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(sheet).toHaveTextContent('This is the last admin. Make someone else an admin first.');
		expect(onDelete).not.toHaveBeenCalled();
	});
});
