import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
	AdminDeletionPreview,
	AdminScheduledDeletion,
	ServerAccount
} from '#lib/services/admin-api.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { onWideScreen } from '#lib/components/layout/__tests__/wide-screen.ts';

const { adminApi, apiClient, appStore } = vi.hoisted(() => ({
	adminApi: {
		deletionPreview: vi.fn<(id: string) => Promise<AdminDeletionPreview>>(),
		scheduleDeletion: vi.fn<(id: string, confirm: string) => Promise<AdminScheduledDeletion>>(),
		disable: vi.fn(),
		enable: vi.fn(),
		endSessions: vi.fn(),
		addServerRole: vi.fn(),
		removeServerRole: vi.fn()
	},
	apiClient: {
		get: vi.fn(),
		post: vi.fn<(path: string, body?: unknown) => Promise<unknown>>(),
		delete: vi.fn<(path: string) => Promise<unknown>>()
	},
	appStore: { showSuccess: vi.fn(), showError: vi.fn(), addNotification: vi.fn() }
}));

vi.mock('#lib/services/admin-api.ts', () => ({ adminApi }));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));
vi.mock('#lib/services/api-client.ts', () => ({ apiClient }));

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
		expenseCount: 4,
		sharedVehicleCount: 0,
		sessionCount: 1,
		signInMethods: ['google'],
		...extra
	};
}

function preview(extra: Partial<AdminDeletionPreview> = {}): AdminDeletionPreview {
	return {
		graceDays: 7,
		dueAt: null,
		sharedVehicleCount: 0,
		removes: { vehicles: 2, expenses: 14, photos: 3, trips: 1, insurancePolicies: 0 },
		...extra
	};
}

const onChanged = vi.fn<() => Promise<void>>();
const onClose = vi.fn<() => void>();

function sheet(
	shown: ServerAccount | null,
	rights: { canManage?: boolean; canDelete?: boolean } = {}
) {
	return {
		account: shown,
		adminRole: null,
		canManage: rights.canManage ?? false,
		canManageRoles: false,
		canDelete: rights.canDelete ?? false,
		onClose,
		onChanged
	};
}

async function openDeletion(shown = account('sam'), rights = { canDelete: true }) {
	const rendered = render(ManageAccountSheet, sheet(shown, rights));
	await fireEvent.click(await screen.findByRole('button', { name: 'Delete account' }));
	return { ...rendered, dialog: await screen.findByTestId('admin-delete-account') };
}

function deleteButton(dialog: HTMLElement): HTMLElement {
	return within(dialog).getByRole('button', { name: 'Delete account' });
}

async function typeEmail(dialog: HTMLElement, value: string) {
	const input = await within(dialog).findByLabelText(/^Type .* to confirm$/);
	await fireEvent.input(input, { target: { value } });
}

beforeEach(() => {
	vi.clearAllMocks();
	adminApi.deletionPreview.mockResolvedValue(preview());
	adminApi.scheduleDeletion.mockResolvedValue({ id: 'sam', requestedAt: 1, dueAt: 1_800_000_000 });
	onChanged.mockResolvedValue();
});
afterEach(cleanup);

describe('Manage sheet: Delete account', () => {
	onWideScreen();

	test('shows Delete account with server.users.delete alone, and no manage-only actions', async () => {
		render(ManageAccountSheet, sheet(account('sam'), { canDelete: true }));

		expect(await screen.findByRole('button', { name: 'Delete account' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();
	});

	test('a caller who can only manage accounts gets no Delete account', async () => {
		render(ManageAccountSheet, sheet(account('sam'), { canManage: true }));

		expect(await screen.findByRole('button', { name: 'Turn off' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Delete account' })).toBeNull();
	});

	test('shows only counts, with a loading state that keeps Delete off', async () => {
		let answer: (value: AdminDeletionPreview) => void = () => undefined;
		adminApi.deletionPreview.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		const { dialog } = await openDeletion();

		expect(within(dialog).getByTestId('admin-delete-counts-loading')).toBeInTheDocument();
		expect(deleteButton(dialog)).toBeDisabled();
		answer(preview());
		const counts = await within(dialog).findByTestId('admin-delete-counts');
		expect(counts).toHaveTextContent('Vehicles 2');
		expect(counts).toHaveTextContent('Expenses 14');
		expect(counts).toHaveTextContent('Photos 3');
		expect(counts).toHaveTextContent('Trips 1');
		expect(counts).toHaveTextContent('Insurance policies 0');
		expect(within(dialog).queryByRole('list')).toBeNull();
		expect(adminApi.deletionPreview).toHaveBeenCalledWith('sam');
	});

	test('a confirmation that fails to download says so and opens nothing', async () => {
		vi.doMock('../AdminDeleteAccountDialog.svelte', () => {
			throw new Error('Failed to fetch dynamically imported module');
		});
		try {
			render(ManageAccountSheet, sheet(account('sam'), { canDelete: true }));
			await fireEvent.click(await screen.findByRole('button', { name: 'Delete account' }));

			await waitFor(() =>
				expect(appStore.addNotification).toHaveBeenCalledWith(
					expect.objectContaining({
						type: 'error',
						message: expect.stringContaining("Couldn't open the delete confirmation")
					})
				)
			);
			expect(screen.queryByTestId('admin-delete-account')).toBeNull();
			expect(adminApi.deletionPreview).not.toHaveBeenCalled();
		} finally {
			vi.doUnmock('../AdminDeleteAccountDialog.svelte');
		}
	});

	test('a failed preview says so, keeps Delete off and retries', async () => {
		adminApi.deletionPreview.mockRejectedValueOnce(new Error('offline'));
		const { dialog } = await openDeletion();

		expect(await within(dialog).findByText("Couldn't load what gets deleted")).toBeInTheDocument();
		expect(deleteButton(dialog)).toBeDisabled();
		await fireEvent.click(within(dialog).getByRole('button', { name: /try again|retry/i }));
		expect(await within(dialog).findByTestId('admin-delete-counts')).toBeInTheDocument();
	});

	test.each([
		[
			1,
			'This user still shares 1 car. They must hand it over or delete it before an admin can delete the account.'
		],
		[
			3,
			'This user still shares 3 cars. They must hand them over or delete them before an admin can delete the account.'
		]
	])('with %i shared cars it says so and Delete stays off', async (cars, message) => {
		adminApi.deletionPreview.mockResolvedValue(preview({ sharedVehicleCount: cars }));
		const { dialog } = await openDeletion();

		expect(await within(dialog).findByTestId('admin-delete-still-shared')).toHaveTextContent(
			message
		);
		expect(within(dialog).queryByLabelText('Type sam@example.com to confirm')).toBeNull();
		expect(deleteButton(dialog)).toBeDisabled();
		expect(adminApi.scheduleDeletion).not.toHaveBeenCalled();
	});
});

describe('the deletion confirmation', () => {
	onWideScreen();

	test('names the account by display name and email', async () => {
		const { dialog } = await openDeletion(account('sam', { displayName: 'Sam Rivera' }));

		await within(dialog).findByTestId('admin-delete-counts');
		expect(within(dialog).getByRole('heading', { name: 'Delete Sam Rivera?' })).toBeInTheDocument();
		expect(within(dialog).getByText('sam@example.com')).toBeInTheDocument();
		expect(within(dialog).getByLabelText('Type sam@example.com to confirm')).toBeInTheDocument();
	});

	test('the Delete account control is named by its visible label', async () => {
		const { dialog } = await openDeletion();

		const button = deleteButton(dialog);
		expect(button).toHaveAccessibleName('Delete account');
		expect(button).toHaveTextContent('Delete account');
	});

	test('stays disabled until the account’s own email is typed, then deletes that account', async () => {
		const { dialog } = await openDeletion();
		const input = await within(dialog).findByLabelText('Type sam@example.com to confirm');

		await fireEvent.input(input, { target: { value: 'kim@example.com' } });
		expect(deleteButton(dialog)).toBeDisabled();
		await fireEvent.input(input, { target: { value: ' SAM@example.com ' } });
		expect(deleteButton(dialog)).toBeEnabled();
		await fireEvent.click(deleteButton(dialog));

		await waitFor(() =>
			expect(adminApi.scheduleDeletion).toHaveBeenCalledWith('sam', 'SAM@example.com')
		);
		await waitFor(() => expect(onChanged).toHaveBeenCalled());
		expect(onClose).toHaveBeenCalled();
	});

	test('closes and resets when the sheet moves to another account', async () => {
		const { dialog, rerender } = await openDeletion();
		await typeEmail(dialog, 'sam@example.com');

		await rerender(sheet(account('kim'), { canDelete: true }));

		await waitFor(() => expect(screen.queryByTestId('admin-delete-account')).toBeNull());
		expect(adminApi.scheduleDeletion).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
		const reopened = await screen.findByTestId('admin-delete-account');
		await waitFor(() => expect(adminApi.deletionPreview).toHaveBeenLastCalledWith('kim'));
		expect(within(reopened).getByText('kim@example.com')).toBeInTheDocument();
		const input = await within(reopened).findByLabelText('Type kim@example.com to confirm');
		expect(input).toHaveValue('');
		expect(deleteButton(reopened)).toBeDisabled();
	});

	async function submitThenMoveOn(answer: Promise<AdminScheduledDeletion>) {
		adminApi.scheduleDeletion.mockReturnValueOnce(answer);
		const { dialog, rerender } = await openDeletion();
		await typeEmail(dialog, 'sam@example.com');
		await fireEvent.click(deleteButton(dialog));
		await waitFor(() =>
			expect(adminApi.scheduleDeletion).toHaveBeenCalledWith('sam', 'sam@example.com')
		);
		await rerender(sheet(account('kim'), { canDelete: true }));
		await waitFor(() => expect(screen.queryByTestId('admin-delete-account')).toBeNull());
		await fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
		const reopened = await screen.findByTestId('admin-delete-account');
		await within(reopened).findByLabelText('Type kim@example.com to confirm');
		return reopened;
	}

	test('an earlier account’s schedule answered later leaves the next account’s dialog alone', async () => {
		let answer: (value: AdminScheduledDeletion) => void = () => undefined;
		const reopened = await submitThenMoveOn(new Promise(resolve => (answer = resolve)));

		answer({ id: 'sam', requestedAt: 1, dueAt: 1_800_000_000 });

		await waitFor(() => expect(onChanged).toHaveBeenCalled());
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.getByTestId('admin-delete-account')).toBe(reopened);
		expect(reopened).toHaveAttribute('data-state', 'open');
		expect(within(reopened).getByText('kim@example.com')).toBeInTheDocument();
		await typeEmail(reopened, 'kim@example.com');
		expect(deleteButton(reopened)).toBeEnabled();
	});

	test('an earlier account’s shared-cars refusal does not touch the next account’s dialog', async () => {
		let refuse: (error: Error) => void = () => undefined;
		const reopened = await submitThenMoveOn(new Promise((_, reject) => (refuse = reject)));

		refuse(new ApiError('Still shared', 409, { count: 2 }, 'has_shared_cars'));

		await new Promise(resolve => setTimeout(resolve, 0));
		expect(within(reopened).queryByTestId('admin-delete-still-shared')).toBeNull();
		expect(within(reopened).getByLabelText('Type kim@example.com to confirm')).toBeInTheDocument();
		expect(onChanged).not.toHaveBeenCalled();
	});

	test('a car shared in the meantime is refused by the server, said so, and Delete turns off', async () => {
		const { dialog } = await openDeletion();
		adminApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Still shared', 409, { count: 2 }, 'has_shared_cars')
		);
		await typeEmail(dialog, 'sam@example.com');
		await fireEvent.click(deleteButton(dialog));

		expect(await within(dialog).findByTestId('admin-delete-still-shared')).toHaveTextContent(
			'This user still shares 2 cars.'
		);
		expect(deleteButton(dialog)).toBeDisabled();
		expect(onChanged).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe('the admin deletion requests', () => {
	test('keep the account id inside its own path segment', async () => {
		const { adminApi: real } = await vi.importActual<typeof import('#lib/services/admin-api.ts')>(
			'#lib/services/admin-api.ts'
		);
		apiClient.get.mockResolvedValue(preview());
		apiClient.post.mockResolvedValue({ id: 'x', requestedAt: 1, dueAt: 2 });

		await real.deletionPreview('user/../1?x#y');
		expect(apiClient.get).toHaveBeenLastCalledWith('/admin/users/user%2F..%2F1%3Fx%23y/deletion');
		await real.scheduleDeletion('user/1', 'a@example.com');
		expect(apiClient.post).toHaveBeenLastCalledWith('/admin/users/user%2F1/deletion', {
			confirm: 'a@example.com'
		});
	});
});
