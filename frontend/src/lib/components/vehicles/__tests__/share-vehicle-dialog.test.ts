import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { CreateShareRequest, GrantedShare, VehicleShare } from '#lib/types/index.ts';
import { ApiError, UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

const listForVehicle = vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>();
const invite = vi.fn<(data: CreateShareRequest) => Promise<VehicleShare>>();

vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listForVehicle: (vehicleId: string) => listForVehicle(vehicleId),
		invite: (data: CreateShareRequest) => invite(data)
	}
}));

const toastSuccess = vi.fn<(message: string) => void>();
const toastError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => toastError(message) }
}));
vi.mock('svelte-sonner', () => ({
	toast: {
		success: (message: string) => toastSuccess(message),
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
	props: { canAddCoOwner?: boolean; canShareFinancials?: boolean; onManage?: () => void } = {}
) {
	return render(ShareVehicleDialog, {
		props: {
			open: true,
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			canAddCoOwner: props.canAddCoOwner ?? true,
			canShareFinancials: props.canShareFinancials ?? true,
			onManage: props.onManage
		}
	});
}

function emailInput(): HTMLInputElement {
	return screen.getByLabelText('Invitee email') as HTMLInputElement;
}

function sendButton(): HTMLButtonElement {
	return screen.getByRole('button', { name: /Send invitation|Sending/ }) as HTMLButtonElement;
}

beforeEach(() => {
	vi.clearAllMocks();
	listForVehicle.mockResolvedValue([]);
	invite.mockResolvedValue(share());
});

afterEach(() => {
	cleanup();
});

describe('ShareVehicleDialog focus on open', () => {
	function pointer(coarse: boolean) {
		vi.mocked(window.matchMedia).mockImplementation(
			query =>
				({
					matches: coarse && query === '(pointer: coarse)',
					addEventListener: vi.fn(),
					removeEventListener: vi.fn()
				}) as unknown as MediaQueryList
		);
	}

	afterEach(() => pointer(false));

	test('with a mouse, the email field takes focus so typing can start', async () => {
		pointer(false);
		mount();
		await settle();

		expect(emailInput()).toHaveFocus();
	});

	test('on a touch screen, the dialog takes focus so no keyboard covers the choices', async () => {
		pointer(true);
		mount();
		await settle();

		expect(emailInput()).not.toHaveFocus();
		expect(screen.getByRole('dialog')).toHaveFocus();
	});
});

describe('ShareVehicleDialog is for inviting only', () => {
	test('names the vehicle in the description', async () => {
		mount();
		await settle();

		expect(screen.getByText(/Invite another VROOM user to “Daily Driver”/)).toBeInTheDocument();
	});

	test('does not list or load who has access', async () => {
		mount({ onManage: vi.fn() });
		await settle();

		expect(listForVehicle).not.toHaveBeenCalled();
		expect(screen.queryByText('People with access')).toBeNull();
		expect(screen.queryByRole('combobox')).toBeNull();
	});

	test('Manage access closes the dialog and hands over to the People tab', async () => {
		const onManage = vi.fn();
		mount({ onManage });
		await settle();

		await fireEvent.click(screen.getByRole('button', { name: 'Manage access' }));
		await new Promise(resolve => setTimeout(resolve, 400));
		await settle();

		expect(screen.queryByRole('dialog')).toBeNull();
		expect(onManage).toHaveBeenCalledTimes(1);
	});

	test('closing the dialog with Escape does not hand over to the People tab', async () => {
		const onManage = vi.fn();
		mount({ onManage });
		await settle();

		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await new Promise(resolve => setTimeout(resolve, 400));
		await settle();

		expect(screen.queryByRole('dialog')).toBeNull();
		expect(onManage).not.toHaveBeenCalled();
	});

	test('without a People tab to go to, there is no Manage access', async () => {
		mount();
		await settle();

		expect(screen.queryByRole('button', { name: 'Manage access' })).toBeNull();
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

	test('invites as viewer by default with a trimmed email, then resets the form', async () => {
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
		mount({ canAddCoOwner: false, canShareFinancials: false });
		await settle();

		expect(screen.queryByRole('radio', { name: /^Co-owner/ })).toBeNull();
		expect(screen.queryByRole('switch', { name: 'Show loan and insurance details' })).toBeNull();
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

	test('the whole row of a role, description included, picks it', async () => {
		mount();
		await settle();

		await fireEvent.click(screen.getByText(/Also adds and edits entries/));
		expect(screen.getByRole('radio', { name: 'Editor' })).toBeChecked();
		expect(screen.getByRole('radio', { name: 'Editor' })).toHaveAccessibleDescription(
			/Also adds and edits entries/
		);
	});
});
