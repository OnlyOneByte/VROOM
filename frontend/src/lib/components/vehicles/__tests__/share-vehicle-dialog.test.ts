import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type {
	CreateShareRequest,
	GrantedShare,
	ShareLevel,
	VehicleShare
} from '#lib/types/index.ts';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

const listForVehicle = vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>();
const invite = vi.fn<(data: CreateShareRequest) => Promise<VehicleShare>>();
const changeLevel = vi.fn<(id: string, level: ShareLevel) => Promise<VehicleShare>>();
const revoke = vi.fn<(id: string) => Promise<void>>();
type FinancialsView = { showsFinancials: boolean; financialsViaRole: boolean };
const setFinancials = vi.fn<(id: string, show: boolean) => Promise<FinancialsView>>();

vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listForVehicle: (vehicleId: string) => listForVehicle(vehicleId),
		invite: (data: CreateShareRequest) => invite(data),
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

import ShareVehicleDialog from '../ShareVehicleDialog.svelte';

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

function mount(
	props: {
		open?: boolean;
		vehicleId?: string | null;
		canAddCoOwner?: boolean;
		canShareFinancials?: boolean;
	} = {}
) {
	return render(ShareVehicleDialog, {
		props: {
			open: props.open ?? true,
			vehicleId: props.vehicleId === undefined ? 'v1' : props.vehicleId,
			vehicleName: 'Daily Driver',
			canAddCoOwner: props.canAddCoOwner ?? true,
			canShareFinancials: props.canShareFinancials ?? true
		}
	});
}

function emailInput(): HTMLInputElement {
	return screen.getByLabelText('Invitee email') as HTMLInputElement;
}

function sendButton(): HTMLButtonElement {
	return screen.getByRole('button', { name: /Send invitation|Sending/ }) as HTMLButtonElement;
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
	invite.mockResolvedValue(share());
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

describe('ShareVehicleDialog loading the share list', () => {
	test('does not load shares while closed', async () => {
		mount({ open: false });
		await settle();

		expect(listForVehicle).not.toHaveBeenCalled();
	});

	test('does not load shares without a vehicle id', async () => {
		mount({ vehicleId: null });
		await settle();

		expect(listForVehicle).not.toHaveBeenCalled();
	});

	test('names the vehicle in the description', async () => {
		mount();
		await settle();

		expect(screen.getByText(/Invite another VROOM user to “Daily Driver”/)).toBeInTheDocument();
	});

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

describe('ShareVehicleDialog inviting', () => {
	test('Send invitation stays reachable, and an empty or partial email is explained on the field', async () => {
		mount();
		await settle();

		expect(sendButton()).toBeEnabled();
		await fireEvent.click(sendButton());
		await settle();
		expect(emailInput()).toHaveAttribute('aria-invalid', 'true');
		expect(emailInput()).toHaveAccessibleDescription(
			'Enter the email address of the person to invite'
		);
		expect(document.activeElement).toBe(emailInput());

		await fireEvent.input(emailInput(), { target: { value: 'pat' } });
		expect(emailInput()).toHaveAttribute('aria-invalid', 'false');
		await fireEvent.click(sendButton());
		await settle();
		expect(emailInput()).toHaveAccessibleDescription(
			'Enter a full email address, like person@example.com'
		);
		expect(invite).not.toHaveBeenCalled();
	});

	test('after an invitation is sent, focus is back on the email field for the next one', async () => {
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		sendButton().focus();
		await fireEvent.click(sendButton());
		await settle();

		expect(invite).toHaveBeenCalled();
		expect(document.activeElement).toBe(emailInput());
	});

	test('a whitespace-only email never reaches the API', async () => {
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: '   ' } });
		await fireEvent.submit(emailInput().closest('form') as HTMLFormElement);
		await settle();

		expect(invite).not.toHaveBeenCalled();
	});

	test('invites as viewer by default with a trimmed email, then resets and reloads', async () => {
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: '  pat@example.com  ' } });
		await fireEvent.click(sendButton());
		await settle();

		expect(invite).toHaveBeenCalledWith({
			vehicleId: 'v1',
			email: 'pat@example.com',
			level: 'viewer',
			showFinancials: false
		});
		expect(toastSuccess).toHaveBeenCalledWith('Invited pat@example.com as viewer');
		expect(emailInput().value).toBe('');
		expect(listForVehicle).toHaveBeenCalledTimes(2);
	});

	test('the editor permission level is sent when chosen', async () => {
		mount();
		await settle();

		await fireEvent.click(screen.getByRole('radio', { name: /^Editor/ }));
		expect(screen.getByRole('radio', { name: /^Editor/ })).toBeChecked();

		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		await fireEvent.click(sendButton());
		await settle();

		expect(invite).toHaveBeenCalledWith({
			vehicleId: 'v1',
			email: 'pat@example.com',
			level: 'editor',
			showFinancials: false
		});
		expect(toastSuccess).toHaveBeenCalledWith('Invited pat@example.com as editor');
		expect(screen.getByRole('radio', { name: /^Viewer/ })).toBeChecked();
	});

	test('the three roles are described; a co-owner always sees loan details', async () => {
		mount();
		await settle();

		const roles = screen.getAllByRole('radio').map(r => r.getAttribute('data-value'));
		expect(roles).toEqual(['viewer', 'editor', 'co_owner']);
		expect(screen.getByText(/except deleting or transferring the car/)).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('radio', { name: /^Co-owner/ }));
		expect(screen.queryByRole('switch', { name: 'Show loan and insurance details' })).toBeNull();
		expect(
			screen.getByText('Co-owners always see loan and insurance details.')
		).toBeInTheDocument();
		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		await fireEvent.click(sendButton());
		await settle();
		expect(invite).toHaveBeenCalledWith(
			expect.objectContaining({ level: 'co_owner', showFinancials: false })
		);
	});

	test('someone who cannot add a co-owner or share loan details is not offered either', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount({ canAddCoOwner: false, canShareFinancials: false });
		await settle();

		expect(screen.queryByRole('radio', { name: /^Co-owner/ })).toBeNull();
		expect(screen.queryByRole('switch', { name: 'Show loan and insurance details' })).toBeNull();
		expect(screen.queryByRole('switch', { name: /for Sam/ })).toBeNull();
		expect(screen.getByText('On')).toBeInTheDocument();
	});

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

	test('shows Sending… while the invitation is in flight', async () => {
		let release: (value: VehicleShare) => void = () => {};
		invite.mockReturnValue(
			new Promise<VehicleShare>(resolve => {
				release = resolve;
			})
		);
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		await fireEvent.click(sendButton());
		await settle();

		expect(sendButton()).toHaveTextContent('Sending…');
		expect(sendButton()).toHaveAttribute('aria-disabled', 'true');
		await fireEvent.click(sendButton());
		expect(invite).toHaveBeenCalledTimes(1);

		release(share());
		await settle();
		expect(sendButton()).toHaveTextContent('Send invitation');
	});

	test('an API error message from the server is shown verbatim and the email is kept', async () => {
		invite.mockRejectedValue(new ApiError('No VROOM user with that email', 404));
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: 'nobody@example.com' } });
		await fireEvent.click(sendButton());
		await settle();

		expect(toastError).toHaveBeenCalledWith(
			"Couldn't send the invitation. No VROOM user with that email."
		);
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(emailInput().value).toBe('nobody@example.com');
	});

	test('a non-API failure shows a generic retry message', async () => {
		invite.mockRejectedValue(new TypeError('socket hang up'));
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		await fireEvent.click(sendButton());
		await settle();

		expect(toastError).toHaveBeenCalledWith(
			`Couldn't send the invitation. ${UNEXPECTED_FAILURE_MESSAGE}`
		);
	});
});

describe('ShareVehicleDialog managing existing shares', () => {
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

describe('ShareVehicleDialog email check matches the server', () => {
	test.each(['a@b.c', 'pat..x@example.com', 'pat@example', '.pat@example.com', 'pat@-example.com'])(
		'%s is explained on the field and never sent',
		async address => {
			mount();
			await settle();
			await fireEvent.input(emailInput(), { target: { value: address } });
			await fireEvent.click(sendButton());
			await settle();
			expect(emailInput()).toHaveAccessibleDescription(
				'Enter a full email address, like person@example.com'
			);
			expect(invite).not.toHaveBeenCalled();
		}
	);

	test.each(["pat.o'neil+cars@mail.example.co", 'p_9-x@sub.example.io'])(
		'%s is sent',
		async address => {
			mount();
			await settle();
			await fireEvent.input(emailInput(), { target: { value: address } });
			await fireEvent.click(sendButton());
			await settle();
			expect(invite).toHaveBeenCalledWith(expect.objectContaining({ email: address }));
		}
	);
});

describe('ShareVehicleDialog loan and insurance details', () => {
	test('an invitation can turn them on; they are off unless chosen', async () => {
		mount();
		await settle();
		const toggle = screen.getByRole('switch', { name: 'Show loan and insurance details' });
		expect(toggle).not.toBeChecked();

		await fireEvent.input(emailInput(), { target: { value: 'pat@example.com' } });
		await fireEvent.click(toggle);
		await fireEvent.click(sendButton());
		await settle();

		expect(invite).toHaveBeenCalledWith(expect.objectContaining({ showFinancials: true }));
		expect(
			screen.getByRole('switch', { name: 'Show loan and insurance details' })
		).not.toBeChecked();
	});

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

	test('the whole row of a role, description included, picks it', async () => {
		mount();
		await settle();

		await fireEvent.click(screen.getByText(/Also adds and edits entries/));
		expect(screen.getByRole('radio', { name: 'Editor' })).toBeChecked();
		expect(screen.getByRole('radio', { name: 'Editor' })).toHaveAccessibleDescription(
			/Also adds and edits entries/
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

	test('a list reply that started before a switch change does not undo it', async () => {
		const sam = share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false });
		let answerReload: (rows: GrantedShare[]) => void = () => {};
		listForVehicle.mockResolvedValueOnce([sam]);
		listForVehicle.mockReturnValueOnce(new Promise(resolve => (answerReload = resolve)));
		invite.mockResolvedValueOnce(share({ id: 's2' }));
		setFinancials.mockResolvedValueOnce({ showsFinancials: true, financialsViaRole: false });
		mount();
		await settle();

		await fireEvent.input(emailInput(), { target: { value: 'new@example.com' } });
		await fireEvent.click(sendButton());
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(2));
		const toggle = screen.getByRole('switch', { name: 'Loan and insurance details for Sam' });
		await fireEvent.click(toggle);
		await settle();
		answerReload([sam]);
		await settle();

		expect(
			screen.getByRole('switch', { name: 'Loan and insurance details for Sam' })
		).toBeChecked();
	});
});
