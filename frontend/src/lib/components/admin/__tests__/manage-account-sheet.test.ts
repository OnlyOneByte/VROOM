import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ServerAccount } from '#lib/services/admin-api.ts';
import type { AccountDeletionPlan } from '../account-deletion.ts';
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
		expenseCount: 5,
		sharedVehicleCount: 1,
		sessionCount: 1,
		signInMethods: ['google'],
		...extra
	};
}

function plan(extra: Partial<AccountDeletionPlan> = {}): AccountDeletionPlan {
	return {
		refusal: null,
		handedOver: { vehicles: 1, expenses: 4 },
		deleted: { vehicles: 1, expenses: 1 },
		accessEnds: 1,
		...extra
	};
}

const onClose = vi.fn();
const onChanged = vi.fn<() => Promise<void>>();
const onDelete = vi.fn<(id: string) => Promise<void>>();

interface OpenOptions {
	deletionPlan?: AccountDeletionPlan | null;
	withDelete?: boolean;
}

function props(target: ServerAccount | null, extra: OpenOptions = {}) {
	return {
		account: target,
		adminRole: { id: 'role-admin', name: 'Admin' },
		canManageRoles: true,
		deletionPlan: extra.deletionPlan === undefined ? plan() : extra.deletionPlan,
		onClose,
		onChanged,
		onDelete: extra.withDelete === false ? undefined : onDelete
	};
}

function open(target: ServerAccount, extra: OpenOptions = {}) {
	const view = render(ManageAccountSheet, props(target, extra));
	return { view, sheet: screen.findByTestId('manage-account') };
}

async function openConfirm(target: ServerAccount, extra: OpenOptions = {}) {
	const { view, sheet } = open(target, extra);
	await fireEvent.click(within(await sheet).getByRole('button', { name: 'Delete account' }));
	return { view, confirm: await screen.findByRole('alertdialog') };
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
		const sheet = await open(account('sam'), { withDelete: false }).sheet;
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(within(sheet).queryByRole('heading', { name: 'Delete account' })).toBeNull();
	});

	test('offers no Delete account action until the server sends the deletion plan', async () => {
		const sheet = await open(account('sam'), { deletionPlan: null }).sheet;
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
	});

	test('the opener is a secondary button and only the final confirm is destructive', async () => {
		const sheet = await open(account('sam')).sheet;
		const opener = within(sheet).getByRole('button', { name: 'Delete account' });
		expect(opener.className).not.toMatch(/bg-destructive/);
		await fireEvent.click(opener);
		const confirm = await screen.findByRole('alertdialog');
		expect(within(confirm).getByRole('button', { name: 'Delete account' }).className).toMatch(
			/bg-destructive/
		);
	});

	test('the question splits counts into handed over, deleted and access ending', async () => {
		const { confirm } = await openConfirm(account('sam'));
		expect(onDelete).not.toHaveBeenCalled();
		expect(confirm).toHaveTextContent('handed over first');
		expect(confirm).toHaveTextContent('grace period');
		expect(within(confirm).getByTestId('deletion-handed-over')).toHaveTextContent(
			/^Handed over 1 vehicle · 4 expenses$/
		);
		expect(within(confirm).getByTestId('deletion-deleted')).toHaveTextContent(
			/^Deleted 1 vehicle · 1 expense$/
		);
		expect(within(confirm).getByTestId('deletion-access-ends')).toHaveTextContent(
			/^Access ends 1 shared vehicle$/
		);
		expect(confirm).not.toHaveTextContent('2 vehicles');
	});

	test('deletes only after confirming, then closes the sheet', async () => {
		const { confirm } = await openConfirm(account('sam'));
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		await waitFor(() => expect(onDelete).toHaveBeenCalledWith('sam'));
		expect(showSuccess).toHaveBeenCalledWith("Sam's account will be deleted");
		expect(onChanged).toHaveBeenCalled();
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	test('a failed delete stays open and says what happened and what to do next', async () => {
		onDelete.mockRejectedValueOnce(new Error('offline'));
		const { confirm } = await openConfirm(account('sam'));
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		const alert = await within(confirm).findByRole('alert');
		expect(alert).toHaveTextContent("Couldn't delete the account");
		expect(alert).toHaveTextContent('Check the account list, then try again.');
		expect(addNotification).toHaveBeenCalled();
		expect(screen.getByRole('alertdialog')).toBeInTheDocument();
		expect(onChanged).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();

		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	});

	test('a slow delete does not close the sheet once it shows another account', async () => {
		let finish: () => void = () => {};
		onDelete.mockReturnValueOnce(new Promise<void>(resolve => (finish = resolve)));
		const { view, confirm } = await openConfirm(account('sam'));
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete account' }));
		await waitFor(() => expect(onDelete).toHaveBeenCalledWith('sam'));
		await view.rerender(props(account('morgan')));
		finish();
		await waitFor(() => expect(showSuccess).toHaveBeenCalledWith("Sam's account will be deleted"));
		expect(onClose).not.toHaveBeenCalled();
	});

	test('a long unbroken name wraps in the question', async () => {
		const longName = 'W'.repeat(100);
		const { confirm } = await openConfirm(account('sam', { displayName: longName }));
		const line = within(confirm).getByText(longName);
		expect(line.className).toMatch(/break-words/);
		expect(within(confirm).getByRole('heading', { name: 'Delete this account?' })).toBeVisible();
	});

	test("an admin can't delete their own account from here", async () => {
		const sheet = await open(account('me', { admin: true, roles: ['Admin'] })).sheet;
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(sheet).toHaveTextContent("You can't delete your own account from here.");
	});

	test("the server's self refusal hides the action too", async () => {
		const sheet = await open(account('sam'), { deletionPlan: plan({ refusal: 'self' }) }).sheet;
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(sheet).toHaveTextContent("You can't delete your own account from here.");
	});

	test("the last admin can't be deleted when the server refuses it", async () => {
		const sheet = await open(account('jordan', { admin: true, roles: ['Admin'] }), {
			deletionPlan: plan({ refusal: 'last_admin' })
		}).sheet;
		expect(within(sheet).queryByRole('button', { name: 'Delete account' })).toBeNull();
		expect(sheet).toHaveTextContent(
			'This is the last account that can manage roles. Give someone else that first.'
		);
		expect(onDelete).not.toHaveBeenCalled();
	});
});
