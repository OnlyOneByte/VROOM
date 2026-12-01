import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { GrantedShare, ShareLevel, VehicleShare } from '#lib/types/index.ts';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

const listForVehicle = vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>();
const changeLevel = vi.fn<(id: string, level: ShareLevel) => Promise<VehicleShare>>();
const revoke = vi.fn<(id: string) => Promise<void>>();
type FinancialsView = { showsFinancials: boolean; financialsViaRole: boolean };
const setFinancials = vi.fn<(id: string, show: boolean) => Promise<FinancialsView>>();

vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listForVehicle: (vehicleId: string) => listForVehicle(vehicleId),
		changeLevel: (id: string, level: ShareLevel) => changeLevel(id, level),
		revoke: (id: string) => revoke(id),
		setFinancials: (id: string, show: boolean) => setFinancials(id, show)
	}
}));

vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: {
		people: () => Promise.resolve([]),
		descriptors: () => Promise.resolve([]),
		vehicleRoles: () => Promise.resolve([])
	}
}));

const toastSuccess = vi.fn<(message: string) => void>();
const toastInfo = vi.fn<(message: string) => void>();
const toastError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => toastError(message) }
}));
vi.mock('svelte-sonner', () => ({
	toast: {
		success: (message: string) => toastSuccess(message),
		info: (message: string) => toastInfo(message),
		error: (message: string) => toastError(message)
	}
}));

import ShareList from '../ShareList.svelte';

function share(overrides: Partial<GrantedShare> = {}): GrantedShare {
	return {
		id: 's1',
		vehicleId: 'v1',
		ownerId: 'owner',
		sharedWithId: 'u-friend',
		sharedWithEmail: 'friend@example.com',
		sharedWithName: '',
		level: 'viewer',
		status: 'pending',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		...overrides
	};
}

async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) {
		await new Promise(resolve => setTimeout(resolve, 0));
	}
}

function mount(props: { canAddCoOwner?: boolean; canShareFinancials?: boolean } = {}) {
	return render(ShareList, {
		props: {
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			canAddCoOwner: props.canAddCoOwner ?? true,
			canShareFinancials: props.canShareFinancials ?? true
		}
	});
}

async function pickOption(trigger: HTMLElement, optionName: string | RegExp): Promise<void> {
	await fireEvent.click(trigger);
	await settle();
	await fireEvent.pointerUp(screen.getByRole('option', { name: optionName }));
	await settle();
}

beforeEach(() => {
	vi.clearAllMocks();
	listForVehicle.mockResolvedValue([]);
	changeLevel.mockResolvedValue(share());
	revoke.mockResolvedValue();
	setFinancials.mockImplementation(async (_id, show) => ({
		showsFinancials: show,
		financialsViaRole: false
	}));
});

afterEach(() => {
	cleanup();
});

describe('ShareList loading the share list', () => {
	test('shows skeletons while the list is loading', async () => {
		listForVehicle.mockReturnValue(new Promise(() => {}));
		mount();
		await settle();

		expect(document.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
	});

	test("asks for this vehicle's people", async () => {
		listForVehicle.mockResolvedValue([
			share({ id: 's1', sharedWithEmail: 'friend@example.com', status: 'accepted' })
		]);
		mount();
		await settle();

		expect(listForVehicle).toHaveBeenCalledWith('v1');
		expect(screen.getByText('Accepted · friend@example.com')).toBeInTheDocument();
	});

	test('shows the not-shared empty state when nobody has access', async () => {
		mount();
		await settle();

		expect(screen.getByText('Not shared yet')).toBeInTheDocument();
	});

	test('a load failure shows the error and Retry refetches', async () => {
		listForVehicle.mockRejectedValueOnce(new ApiError('Server unavailable', 503));
		listForVehicle.mockResolvedValueOnce([share()]);
		mount();
		await settle();

		expect(screen.getByText("Couldn't load who has access")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.queryByText('Server unavailable')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await settle();

		expect(listForVehicle).toHaveBeenCalledTimes(2);
		expect(screen.getByText('friend@example.com')).toBeInTheDocument();
	});

	test('a Retry that fails again keeps the error card and focus on Retry, with no skeleton in between', async () => {
		listForVehicle.mockRejectedValueOnce(new ApiError('Server unavailable', 503));
		let rejectRetry: (reason: unknown) => void = () => {};
		listForVehicle.mockReturnValueOnce(new Promise((_, reject) => (rejectRetry = reject)));
		mount();
		await settle();
		const retry = screen.getByRole('button', { name: 'Retry' });
		retry.focus();

		await fireEvent.click(retry);

		expect(screen.getByRole('button', { name: /Retrying/ })).toBe(retry);
		expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
		rejectRetry(new ApiError('Server unavailable', 503));
		await settle();
		expect(screen.getByRole('button', { name: 'Retry' })).toBe(retry);
		expect(document.activeElement).toBe(retry);
	});

	test('a non-Error load failure falls back to a generic message', async () => {
		listForVehicle.mockRejectedValueOnce('boom');
		mount();
		await settle();

		expect(screen.getAllByText("Couldn't load who has access")).toHaveLength(1);
		expect(screen.getByText(UNEXPECTED_FAILURE_MESSAGE)).toBeInTheDocument();
	});
});

describe('ShareList loan and insurance details from a role', () => {
	test('access that comes from a role reads as on, marked via role, with no switch', async () => {
		listForVehicle.mockResolvedValue([
			share({
				status: 'accepted',
				sharedWithName: 'Sam',
				showsFinancials: true,
				financialsViaRole: true
			})
		]);
		mount();
		await settle();

		expect(screen.getByText('On · via role')).toBeInTheDocument();
		expect(screen.queryByRole('switch', { name: /for Sam/ })).toBeNull();
	});

	test('someone who cannot share loan details sees whether a person has them, with no switch', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount({ canAddCoOwner: false, canShareFinancials: false });
		await settle();

		expect(screen.queryByRole('switch', { name: /for Sam/ })).toBeNull();
		expect(screen.getByText('On')).toBeInTheDocument();
	});

	test('a list reply that started before a switch change does not undo it', async () => {
		const sam = share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false });
		let answerReload: (rows: GrantedShare[]) => void = () => {};
		listForVehicle.mockResolvedValueOnce([sam]);
		listForVehicle.mockReturnValueOnce(new Promise(resolve => (answerReload = resolve)));
		setFinancials.mockResolvedValueOnce({ showsFinancials: true, financialsViaRole: false });
		const { component } = mount();
		await settle();

		void component.load();
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(2));
		await fireEvent.click(
			screen.getByRole('switch', { name: 'Loan and insurance details for Sam' })
		);
		await settle();
		answerReload([sam]);
		await settle();

		expect(
			screen.getByRole('switch', { name: 'Loan and insurance details for Sam' })
		).toBeChecked();
	});
});

describe('ShareList managing existing shares', () => {
	test('changing a share to editor calls the API and reloads', async () => {
		listForVehicle.mockResolvedValue([share()]);
		mount();
		await settle();

		await pickOption(
			screen.getByRole('combobox', { name: 'Change access level for friend@example.com' }),
			'Editor'
		);

		expect(changeLevel).toHaveBeenCalledWith('s1', 'editor');
		expect(toastSuccess).toHaveBeenCalledWith('Changed to editor');
		expect(listForVehicle).toHaveBeenCalledTimes(2);
	});

	test('picking the level a share already has makes no API call', async () => {
		listForVehicle.mockResolvedValue([share({ level: 'editor' })]);
		mount();
		await settle();

		const trigger = screen.getByRole('combobox', {
			name: 'Change access level for friend@example.com'
		});
		await fireEvent.click(trigger);
		await settle();
		await fireEvent.pointerUp(screen.getByRole('option', { name: 'Editor' }));
		await settle();

		expect(changeLevel).not.toHaveBeenCalled();
	});

	test('a failed level change shows an error toast', async () => {
		listForVehicle.mockResolvedValue([share()]);
		changeLevel.mockRejectedValue(new ApiError('Internal server error', 500));
		mount();
		await settle();

		await pickOption(
			screen.getByRole('combobox', { name: 'Change access level for friend@example.com' }),
			'Editor'
		);

		expect(toastError).toHaveBeenCalledWith(
			`Couldn't change the access level. ${SERVER_FAILURE_MESSAGE}`
		);
	});

	test('revoking access calls the API, confirms and reloads', async () => {
		listForVehicle.mockResolvedValueOnce([share()]);
		listForVehicle.mockResolvedValueOnce([]);
		mount();
		await settle();

		await fireEvent.click(
			screen.getByRole('button', { name: 'Revoke access for friend@example.com' })
		);
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' })
		);
		await settle();

		expect(revoke).toHaveBeenCalledWith('s1');
		expect(toastSuccess).toHaveBeenCalledWith('Access revoked');
		await waitFor(() => expect(screen.getByText('Not shared yet')).toBeInTheDocument());
	});

	test('a failed revoke shows an error toast and keeps the row', async () => {
		listForVehicle.mockResolvedValue([share()]);
		revoke.mockRejectedValue(new ApiError('Internal server error', 500));
		mount();
		await settle();

		await fireEvent.click(
			screen.getByRole('button', { name: 'Revoke access for friend@example.com' })
		);
		await fireEvent.click(
			within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' })
		);
		await settle();

		expect(toastError).toHaveBeenCalledWith(`Couldn't revoke access. ${SERVER_FAILURE_MESSAGE}`);
		expect(screen.getByText('friend@example.com')).toBeInTheDocument();
	});
});
describe('ShareList loan and insurance details', () => {
	test('each person has their own switch, saved one change at a time', async () => {
		let finish = () => {};
		setFinancials.mockImplementationOnce(
			() =>
				new Promise<FinancialsView>(
					resolve => (finish = () => resolve({ showsFinancials: true, financialsViaRole: false }))
				)
		);
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false }),
			share({ id: 's2', status: 'accepted', sharedWithName: 'Kim', level: 'co_owner' })
		]);
		mount();
		await settle();

		const sam = screen.getByRole('switch', { name: 'Loan and insurance details for Sam' });
		expect(screen.queryByRole('switch', { name: /for Kim/ })).toBeNull();
		await fireEvent.click(sam);
		await fireEvent.click(sam);

		expect(setFinancials).toHaveBeenCalledTimes(1);
		expect(setFinancials).toHaveBeenCalledWith('s1', true);
		finish();
		await settle();
		expect(sam).toBeChecked();
		expect(toastSuccess).toHaveBeenCalledWith('Sam can now see loan and insurance details');
	});

	test('a refused change says so and leaves the switch as it was', async () => {
		setFinancials.mockRejectedValueOnce(
			new ApiError('Only the owner can change what the owner set', 403)
		);
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount();
		await settle();

		const sam = screen.getByRole('switch', { name: 'Loan and insurance details for Sam' });
		await fireEvent.click(sam);
		await settle();

		expect(toastError).toHaveBeenCalledWith(
			expect.stringContaining("Couldn't change loan and insurance details.")
		);
		expect(sam).toBeChecked();
	});

	test('when a role still gives the details, turning the switch off says so and shows via role', async () => {
		setFinancials.mockResolvedValueOnce({ showsFinancials: true, financialsViaRole: true });
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount();
		await settle();

		await fireEvent.click(
			screen.getByRole('switch', { name: 'Loan and insurance details for Sam' })
		);
		await settle();

		expect(screen.getByText('On · via role')).toBeInTheDocument();
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(toastInfo).toHaveBeenCalledWith(
			'Sam still sees loan and insurance details through a role. Change their roles in Permissions.'
		);
	});

	test('closing Permissions reloads the list and puts focus back on its button', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		mount();
		await settle();

		const button = screen.getByRole('button', { name: 'Permissions for Sam' });
		button.focus();
		await fireEvent.click(button);
		await settle();
		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await settle();
		await new Promise(resolve => setTimeout(resolve, 400));
		await settle();

		expect(listForVehicle).toHaveBeenCalledTimes(2);
		expect(document.activeElement).toBe(
			screen.getByRole('button', { name: 'Permissions for Sam' })
		);
	});

	test('a reload that fails keeps the list and focus, and says it could not refresh', async () => {
		listForVehicle.mockResolvedValueOnce([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		listForVehicle.mockRejectedValueOnce(new ApiError('Server unavailable', 503));
		mount();
		await settle();

		const button = screen.getByRole('button', { name: 'Permissions for Sam' });
		button.focus();
		await fireEvent.click(button);
		await settle();
		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(2));
		await settle();

		expect(toastError).toHaveBeenCalledWith(
			expect.stringContaining("Couldn't refresh who has access.")
		);
		expect(screen.queryByText("Couldn't load who has access")).toBeNull();
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole('button', { name: 'Permissions for Sam' })
			)
		);
	});
});
