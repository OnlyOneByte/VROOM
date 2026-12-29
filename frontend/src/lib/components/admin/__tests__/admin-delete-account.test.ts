import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
	AdminDeletionPreview,
	AdminScheduledDeletion,
	ServerAccount,
	SharedCarToResolve
} from '#lib/services/admin-api.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { onWideScreen } from '#lib/components/layout/__tests__/wide-screen.ts';

const { adminApi, apiClient, appStore } = vi.hoisted(() => ({
	adminApi: {
		deletionPreview: vi.fn<(id: string) => Promise<AdminDeletionPreview>>(),
		scheduleDeletion: vi.fn<(id: string, confirm: string) => Promise<AdminScheduledDeletion>>(),
		handOverCar: vi.fn<(id: string, vehicleId: string, toUserId: string) => Promise<void>>(),
		deleteCar: vi.fn<(id: string, vehicleId: string) => Promise<void>>(),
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
	appStore: { showSuccess: vi.fn(), showError: vi.fn() }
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
		sharedCars: [],
		...extra
	};
}

const ADDED_2021 = Date.UTC(2021, 2, 4, 12) / 1000;
const ADDED_2023 = Date.UTC(2023, 6, 9, 12) / 1000;

function car(id: string, extra: Partial<SharedCarToResolve> = {}): SharedCarToResolve {
	return {
		id,
		name: '2019 Honda Fit',
		addedAt: ADDED_2021,
		people: 1,
		invites: 0,
		sharedWith: [{ id: 'ana', name: 'Ana' }],
		offeredTo: null,
		archived: false,
		...extra
	};
}

const SHARED = preview({
	sharedVehicleCount: 2,
	sharedCars: [car('car-a'), car('car-b', { addedAt: ADDED_2023 })]
});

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

async function toStep(dialog: HTMLElement, step: number) {
	for (let at = 1; at < step; at++) {
		const next = await within(dialog).findByRole('button', { name: 'Continue' });
		await waitFor(() => expect(next).toBeEnabled());
		await fireEvent.click(next);
	}
}

beforeEach(() => {
	vi.clearAllMocks();
	adminApi.deletionPreview.mockResolvedValue(preview());
	adminApi.scheduleDeletion.mockResolvedValue({ id: 'sam', requestedAt: 1, dueAt: 1_800_000_000 });
	adminApi.handOverCar.mockResolvedValue();
	adminApi.deleteCar.mockResolvedValue();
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

	test('the first step shows only counts, with loading and error states', async () => {
		let answer: (value: AdminDeletionPreview) => void = () => undefined;
		adminApi.deletionPreview.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		const { dialog } = await openDeletion();

		expect(within(dialog).getByTestId('admin-delete-counts-loading')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeDisabled();
		answer(preview());
		const counts = await within(dialog).findByTestId('admin-delete-counts');
		expect(counts).toHaveTextContent('Vehicles 2');
		expect(counts).toHaveTextContent('Expenses 14');
		expect(counts).toHaveTextContent('Insurance policies 0');
		expect(adminApi.deletionPreview).toHaveBeenCalledWith('sam');
	});

	test('a failed preview says so and retries', async () => {
		adminApi.deletionPreview.mockRejectedValueOnce(new Error('offline'));
		const { dialog } = await openDeletion();

		expect(await within(dialog).findByText("Couldn't load what gets deleted")).toBeInTheDocument();
		await fireEvent.click(within(dialog).getByRole('button', { name: /try again|retry/i }));
		expect(await within(dialog).findByTestId('admin-delete-counts')).toBeInTheDocument();
	});

	test('without shared cars the second step says so and lets the admin go on', async () => {
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);

		expect(await within(dialog).findByTestId('admin-delete-no-shared')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeEnabled();
	});

	test('shared cars are told apart by model and date added, without nickname or plate', async () => {
		adminApi.deletionPreview.mockResolvedValue(SHARED);
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);

		const cars = await within(dialog).findAllByTestId('admin-delete-shared-car');
		expect(cars[0]).toHaveTextContent('2019 Honda Fit');
		expect(cars[0]).toHaveTextContent('Added Mar 4, 2021');
		expect(cars[1]).toHaveTextContent('Added Jul 9, 2023');
		expect(cars[0]).toHaveTextContent('Shared with Ana');
		expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeDisabled();
		expect(
			within(dialog).getByRole('button', { name: 'Delete 2019 Honda Fit, added Jul 9, 2023' })
		).toBeEnabled();
	});

	test('a hand-over is sent only after its consequences are shown and confirmed', async () => {
		adminApi.deletionPreview.mockResolvedValue(SHARED);
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);
		const cars = await within(dialog).findAllByTestId('admin-delete-shared-car');

		await fireEvent.click(
			within(cars[1] as HTMLElement).getByRole('button', { name: 'Hand over to Ana' })
		);
		const confirm = await screen.findByRole('alertdialog');
		expect(confirm).toHaveTextContent('including its financing and insurance costs');
		expect(confirm).toHaveTextContent("Cancelling the account deletion doesn't take the car back");
		expect(within(confirm).getByTestId('admin-delete-car-choice')).toHaveTextContent(
			"Sam's 2019 Honda Fit, added Jul 9, 2023, offered to Ana"
		);
		expect(adminApi.handOverCar).not.toHaveBeenCalled();
		adminApi.deletionPreview.mockResolvedValue(
			preview({
				sharedVehicleCount: 2,
				sharedCars: [car('car-a'), car('car-b', { addedAt: ADDED_2023, offeredTo: 'Ana' })]
			})
		);
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Send offer' }));

		await waitFor(() => expect(adminApi.handOverCar).toHaveBeenCalledWith('sam', 'car-b', 'ana'));
		expect(await within(dialog).findByText(/Offered to Ana/)).toBeInTheDocument();
	});

	test('a shared car is deleted only after its cascade is shown and confirmed', async () => {
		adminApi.deletionPreview.mockResolvedValue(
			preview({ sharedVehicleCount: 1, sharedCars: [car('car-a')] })
		);
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);

		await fireEvent.click(
			await within(dialog).findByRole('button', {
				name: 'Delete 2019 Honda Fit, added Mar 4, 2021'
			})
		);
		const confirm = await screen.findByRole('alertdialog');
		expect(confirm).toHaveTextContent('financing');
		expect(confirm).toHaveTextContent('Insurance policies stay but stop covering it');
		expect(confirm).toHaveTextContent("Cancelling the account deletion doesn't bring it back");
		expect(adminApi.deleteCar).not.toHaveBeenCalled();
		adminApi.deletionPreview.mockResolvedValue(preview());
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete car' }));

		await waitFor(() => expect(adminApi.deleteCar).toHaveBeenCalledWith('sam', 'car-a'));
		await waitFor(() =>
			expect(within(dialog).getByRole('button', { name: 'Continue' })).toBeEnabled()
		);
	});

	test('cars that look the same here cannot be deleted, so the wrong one is never removed', async () => {
		adminApi.deletionPreview.mockResolvedValue(
			preview({ sharedVehicleCount: 2, sharedCars: [car('car-a'), car('car-b')] })
		);
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);

		const cars = await within(dialog).findAllByTestId('admin-delete-shared-car');
		for (const shown of cars) {
			expect(within(shown).getByTestId('admin-delete-car-lookalike')).toBeInTheDocument();
			expect(within(shown).getByRole('button', { name: /^Delete / })).toBeDisabled();
			expect(within(shown).getByRole('button', { name: 'Hand over to Ana' })).toBeEnabled();
		}
	});

	test('a car whose sharing ended can only be deleted, and says why it still counts', async () => {
		adminApi.deletionPreview.mockResolvedValue(
			preview({
				sharedVehicleCount: 1,
				sharedCars: [car('car-a', { people: 0, sharedWith: [], addedAt: null })]
			})
		);
		const { dialog } = await openDeletion();
		await toStep(dialog, 2);

		const shown = await within(dialog).findByTestId('admin-delete-shared-car');
		expect(shown).toHaveTextContent('No longer shared');
		expect(within(shown).getByTestId('admin-delete-car-note')).toHaveTextContent(
			'old invitations still hold up the deletion'
		);
		expect(within(shown).queryByRole('button', { name: /Hand over/ })).toBeNull();
		expect(within(shown).getByRole('button', { name: 'Delete 2019 Honda Fit' })).toBeEnabled();
	});
});

describe('the car confirmation belongs to the account it was opened for', () => {
	onWideScreen();

	test('it closes when the sheet moves to another account and never acts on either', async () => {
		adminApi.deletionPreview.mockResolvedValue(SHARED);
		const { dialog, rerender } = await openDeletion();
		await toStep(dialog, 2);
		const cars = await within(dialog).findAllByTestId('admin-delete-shared-car');
		await fireEvent.click(within(cars[0] as HTMLElement).getByRole('button', { name: /^Delete / }));
		expect(await screen.findByRole('alertdialog')).toBeInTheDocument();

		await rerender(sheet(account('kim'), { canDelete: true }));

		await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		await fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
		await screen.findByTestId('admin-delete-account');
		expect(screen.queryByRole('alertdialog')).toBeNull();
		expect(adminApi.deleteCar).not.toHaveBeenCalled();
	});
});

describe('the admin deletion requests', () => {
	test('send car ids as data, so reserved characters cannot change the path', async () => {
		const { adminApi: real } = await vi.importActual<typeof import('#lib/services/admin-api.ts')>(
			'#lib/services/admin-api.ts'
		);
		apiClient.post.mockResolvedValue(undefined);
		apiClient.delete.mockResolvedValue(undefined);

		for (const vehicleId of ['..', '../other/x', 'a/b?c#d', '%2E%2E']) {
			await real.handOverCar('user/1', vehicleId, 'ana');
			expect(apiClient.post).toHaveBeenLastCalledWith('/admin/users/user%2F1/deletion/hand-over', {
				vehicleId,
				toUserId: 'ana'
			});
			await real.deleteCar('user/1', vehicleId);
			const path = apiClient.delete.mock.lastCall?.[0] ?? '';
			const url = new URL(`https://vroom.test/api/v1${path}`);
			expect(url.pathname).toBe('/api/v1/admin/users/user%2F1/deletion/car');
			expect(url.searchParams.get('vehicleId')).toBe(vehicleId);
		}
	});
});

describe('the deletion confirmation', () => {
	onWideScreen();

	test('stays disabled until the account’s own email is typed, then deletes that account', async () => {
		const { dialog } = await openDeletion();
		await toStep(dialog, 3);
		const deleteButton = within(dialog).getByRole('button', { name: 'Delete account' });
		const input = within(dialog).getByLabelText('Type sam@example.com to confirm');

		await fireEvent.input(input, { target: { value: 'kim@example.com' } });
		expect(deleteButton).toBeDisabled();
		await fireEvent.input(input, { target: { value: ' SAM@example.com ' } });
		expect(deleteButton).toBeEnabled();
		await fireEvent.click(deleteButton);

		await waitFor(() =>
			expect(adminApi.scheduleDeletion).toHaveBeenCalledWith('sam', 'SAM@example.com')
		);
		await waitFor(() => expect(onChanged).toHaveBeenCalled());
		expect(onClose).toHaveBeenCalled();
	});

	test('closes and resets when the sheet moves to another account', async () => {
		const { dialog, rerender } = await openDeletion();
		await toStep(dialog, 3);
		await fireEvent.input(within(dialog).getByLabelText('Type sam@example.com to confirm'), {
			target: { value: 'sam@example.com' }
		});

		await rerender(sheet(account('kim'), { canDelete: true }));

		await waitFor(() => expect(screen.queryByTestId('admin-delete-account')).toBeNull());
		expect(adminApi.scheduleDeletion).not.toHaveBeenCalled();
		await fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
		const reopened = await screen.findByTestId('admin-delete-account');
		expect(within(reopened).getByTestId('admin-delete-step')).toHaveTextContent('Step 1 of 3');
		await waitFor(() => expect(adminApi.deletionPreview).toHaveBeenLastCalledWith('kim'));
		expect(within(reopened).getByText('kim@example.com')).toBeInTheDocument();
	});

	async function submitThenMoveOn(answer: Promise<AdminScheduledDeletion>) {
		adminApi.scheduleDeletion.mockReturnValueOnce(answer);
		const { dialog, rerender } = await openDeletion();
		await toStep(dialog, 3);
		await fireEvent.input(within(dialog).getByLabelText('Type sam@example.com to confirm'), {
			target: { value: 'sam@example.com' }
		});
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));
		await waitFor(() =>
			expect(adminApi.scheduleDeletion).toHaveBeenCalledWith('sam', 'sam@example.com')
		);
		await rerender(sheet(account('kim'), { canDelete: true }));
		await waitFor(() => expect(screen.queryByTestId('admin-delete-account')).toBeNull());
		await fireEvent.click(screen.getByRole('button', { name: 'Delete account' }));
		return screen.findByTestId('admin-delete-account');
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
		expect(within(reopened).getByTestId('admin-delete-step')).toHaveTextContent('Step 1 of 3');
		expect(within(reopened).getByText('kim@example.com')).toBeInTheDocument();
	});

	test('an earlier account’s shared-cars refusal does not move the next account’s dialog', async () => {
		let refuse: (error: Error) => void = () => undefined;
		const reopened = await submitThenMoveOn(new Promise((_, reject) => (refuse = reject)));

		refuse(new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES'));

		await new Promise(resolve => setTimeout(resolve, 0));
		expect(within(reopened).getByTestId('admin-delete-step')).toHaveTextContent('Step 1 of 3');
		expect(within(reopened).queryByTestId('admin-delete-still-shared')).toBeNull();
		expect(onChanged).not.toHaveBeenCalled();
	});

	test('a car shared in the meantime sends the admin back to the shared cars', async () => {
		const { dialog } = await openDeletion();
		await toStep(dialog, 3);
		adminApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES')
		);
		adminApi.deletionPreview.mockResolvedValue(
			preview({ sharedVehicleCount: 1, sharedCars: [SHARED.sharedCars[0]!] })
		);
		await fireEvent.input(within(dialog).getByLabelText('Type sam@example.com to confirm'), {
			target: { value: 'sam@example.com' }
		});
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete account' }));

		expect(await within(dialog).findByTestId('admin-delete-still-shared')).toBeInTheDocument();
		expect(within(dialog).getByTestId('admin-delete-step')).toHaveTextContent('Step 2 of 3');
		expect(onChanged).not.toHaveBeenCalled();
	});
});
