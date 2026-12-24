import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import type { DeletionPreview, ScheduledDeletion } from '#lib/services/auth-api.ts';

const { authApi, vehicleApi, showError, showSuccess, removeVehicle } = vi.hoisted(() => ({
	authApi: {
		getDeletionPreview: vi.fn<(accountId?: string) => Promise<DeletionPreview>>(),
		scheduleDeletion: vi.fn<(accountId?: string) => Promise<ScheduledDeletion>>()
	},
	vehicleApi: { deleteVehicle: vi.fn<(id: string) => Promise<void>>() },
	showError: vi.fn<(message: string) => void>(),
	showSuccess: vi.fn<(message: string) => void>(),
	removeVehicle: vi.fn<(id: string) => void>()
}));

vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi }));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: {
		showError: (message: string) => showError(message),
		showSuccess: (message: string) => showSuccess(message),
		removeVehicle: (id: string) => removeVehicle(id)
	}
}));
vi.mock('$app/paths', () => ({
	resolve: (path: string, params?: Record<string, string>) =>
		params ? path.replace('[id]', params['id'] ?? '') : path
}));

const DeleteAccountFlow = (await import('../delete-account-flow.svelte')).default;

const SHARED = { id: 'car-1', name: '2022 Toyota Camry', people: 2 };

function preview(overrides: Partial<DeletionPreview> = {}): DeletionPreview {
	return {
		graceDays: 7,
		sharedVehicles: [],
		sharedVehicleCount: 0,
		purgeAt: null,
		removes: { vehicles: 3, expenses: 41, photos: 5, trips: 2, insurancePolicies: 1 },
		...overrides
	};
}

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

const onScheduled = vi.fn<(scheduled: ScheduledDeletion) => void>();
const onCancel = vi.fn<() => void>();

async function mount(props: { accountId?: string; accountName?: string } = {}) {
	render(DeleteAccountFlow, { ...props, onScheduled, onCancel });
	await settle();
}

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));

beforeEach(() => {
	vi.clearAllMocks();
	authApi.getDeletionPreview.mockResolvedValue(preview());
	authApi.scheduleDeletion.mockResolvedValue({ requestedAt: 100, purgeAt: 604_900 });
	vehicleApi.deleteVehicle.mockResolvedValue();
});

afterEach(() => {
	cleanup();
});

describe('step 1, what happens', () => {
	test('offers the export before anything else, then shows only the five counts', async () => {
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 1 })
		);
		await mount();
		const flow = screen.getByTestId('delete-account-flow');
		const exportLink = within(flow).getByTestId('delete-account-export');
		const counts = within(flow).getByTestId('delete-account-counts');
		expect(exportLink).toHaveAttribute('href', '/settings/data#export');
		expect(
			exportLink.compareDocumentPosition(counts) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		const rows = within(counts)
			.getAllByRole('term')
			.map(term => [term.textContent?.trim(), term.nextElementSibling?.textContent?.trim()]);
		expect(rows).toEqual([
			['Vehicles', '3'],
			['Expenses', '41'],
			['Photos', '5'],
			['Trips', '2'],
			['Insurance policies', '1']
		]);
		expect(screen.queryByText(SHARED.name)).toBeNull();
		expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
	});

	test('Cancel leaves the flow', async () => {
		await mount();
		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(onCancel).toHaveBeenCalledOnce();
	});

	test('a failed load offers a retry', async () => {
		authApi.getDeletionPreview.mockRejectedValueOnce(new ApiError('Server down', 500));
		await mount();
		expect(screen.queryByTestId('delete-account-counts')).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();
		expect(screen.getByTestId('delete-account-counts')).toBeInTheDocument();
	});
});

describe('step 2, who keeps each shared car', () => {
	test('each shared car is handed over through the transfer flow or deleted', async () => {
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 1 })
		);
		await mount();
		await next();
		const shared = screen.getByTestId('delete-account-shared');
		expect(within(shared).getByText(SHARED.name)).toBeInTheDocument();
		expect(within(shared).getByText('Shared with 2 people')).toBeInTheDocument();
		expect(within(shared).getByRole('link', { name: 'Hand over' })).toHaveAttribute(
			'href',
			'/vehicles/car-1?tab=people'
		);
		expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

		authApi.getDeletionPreview.mockResolvedValue(preview());
		await fireEvent.click(within(shared).getByRole('button', { name: 'Delete car' }));
		const dialog = await screen.findByRole('alertdialog');
		expect(dialog).toHaveTextContent(`Delete ${SHARED.name}?`);
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete car' }));
		await settle();
		expect(vehicleApi.deleteVehicle).toHaveBeenCalledWith('car-1');
		expect(removeVehicle).toHaveBeenCalledWith('car-1');
		expect(screen.getByTestId('delete-account-no-shared')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
	});

	test('Check again picks up a hand-over the sharee accepted', async () => {
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 1 })
		);
		await mount();
		await next();
		authApi.getDeletionPreview.mockResolvedValue(preview());
		await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
		await settle();
		expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
	});

	test('counts the shared cars past the listed ones', async () => {
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 4 })
		);
		await mount();
		await next();
		expect(screen.getByText(/And 3 more/)).toBeInTheDocument();
	});
});

describe('step 3, type DELETE', () => {
	async function atConfirm(props: { accountId?: string; accountName?: string } = {}) {
		await mount(props);
		await next();
		await next();
		return screen.getByLabelText('Type DELETE to confirm');
	}

	test('only DELETE, typed exactly, enables the deletion', async () => {
		const input = await atConfirm();
		const submit = screen.getByTestId('delete-account-submit');
		expect(submit).toBeDisabled();
		await fireEvent.input(input, { target: { value: 'delete' } });
		expect(submit).toBeDisabled();
		await fireEvent.input(input, { target: { value: 'DELETE' } });
		expect(submit).toBeEnabled();
		await fireEvent.click(submit);
		await settle();
		expect(authApi.scheduleDeletion).toHaveBeenCalledWith(undefined);
		expect(onScheduled).toHaveBeenCalledWith({ requestedAt: 100, purgeAt: 604_900 });
		expect(
			screen.getByText(
				'Your account is deleted in 7 days. Signing in again before then cancels it.'
			)
		).toBeInTheDocument();
	});

	test('a car shared in the meantime sends the flow back to step 2', async () => {
		const input = await atConfirm();
		authApi.scheduleDeletion.mockRejectedValueOnce(
			new ApiError('Hand each shared car over', 409, undefined, 'SHARED_VEHICLES')
		);
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 1 })
		);
		await fireEvent.input(input, { target: { value: 'DELETE' } });
		await fireEvent.click(screen.getByTestId('delete-account-submit'));
		await settle();
		expect(onScheduled).not.toHaveBeenCalled();
		expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
		expect(screen.getByTestId('delete-account-shared')).toBeInTheDocument();
	});
});

describe('an admin deleting someone else’s account', () => {
	test('goes through the same steps for that account, without the owner-only actions', async () => {
		authApi.getDeletionPreview.mockResolvedValue(
			preview({ sharedVehicles: [SHARED], sharedVehicleCount: 1 })
		);
		await mount({ accountId: 'u-2', accountName: 'Grace' });
		expect(authApi.getDeletionPreview).toHaveBeenCalledWith('u-2');
		expect(screen.queryByTestId('delete-account-export')).toBeNull();
		expect(screen.getByTestId('delete-account-counts')).toBeInTheDocument();
		await next();
		expect(screen.queryByRole('link', { name: 'Hand over' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Delete car' })).toBeNull();
		expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

		authApi.getDeletionPreview.mockResolvedValue(preview());
		await fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
		await settle();
		await next();
		await fireEvent.input(screen.getByLabelText('Type DELETE to confirm'), {
			target: { value: 'DELETE' }
		});
		await fireEvent.click(screen.getByTestId('delete-account-submit'));
		await settle();
		expect(authApi.scheduleDeletion).toHaveBeenCalledWith('u-2');
	});
});
