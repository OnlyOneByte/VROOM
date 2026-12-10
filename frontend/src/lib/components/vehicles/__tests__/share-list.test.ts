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

async function openMenu(person: string): Promise<HTMLElement> {
	await fireEvent.click(screen.getByRole('button', { name: `More for ${person}` }));
	return screen.findByRole('dialog', { name: `Actions for ${person}` });
}

async function pickFromMenu(person: string, item: string): Promise<void> {
	const menu = await openMenu(person);
	await fireEvent.click(within(menu).getByRole('button', { name: `${item} for ${person}` }));
	await settle();
}

async function loanItems(person: string): Promise<string[]> {
	const menu = await openMenu(person);
	const names = ['Show', 'Hide']
		.map(verb => `${verb} loan and insurance for ${person}`)
		.filter(name => within(menu).queryByRole('button', { name }));
	expect(within(menu).queryAllByRole('button', { name: /loan and insurance/ })).toHaveLength(
		names.length
	);
	await fireEvent.keyDown(menu, { key: 'Escape' });
	await settle();
	return names;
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

	test('says it is not shared yet in one muted line, not a nested empty-state card', async () => {
		mount();
		await settle();

		const line = screen.getByText(/^Not shared yet\./);
		expect(line.tagName).toBe('P');
		expect(line).toHaveClass('text-muted-foreground');
		expect(screen.queryByRole('heading', { name: 'Not shared yet' })).toBeNull();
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
	test('access that comes from a role reads as shown through a role, with nothing to toggle', async () => {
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

		expect(screen.getByText('Loan and insurance: shown through a role')).toBeInTheDocument();
		expect(await loanItems('Sam')).toEqual([]);
	});

	test('someone who cannot share loan details sees whether a person has them, with nothing to toggle', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount({ canAddCoOwner: false, canShareFinancials: false });
		await settle();

		expect(screen.getByText('Loan and insurance: shown')).toBeInTheDocument();
		expect(await loanItems('Sam')).toEqual([]);
	});

	test('a person who does not see loan details gets no loan and insurance line', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		mount();
		await settle();

		expect(screen.queryByText(/^Loan and insurance:/)).toBeNull();
		expect(await loanItems('Sam')).toEqual(['Show loan and insurance for Sam']);
	});

	test('the row menu offers no loan and insurance item for a co-owner or someone who has it through a role', async () => {
		listForVehicle.mockResolvedValue([
			share({ id: 's1', status: 'accepted', sharedWithName: 'Kim', level: 'co_owner' }),
			share({
				id: 's2',
				sharedWithId: 'u-sam',
				status: 'accepted',
				sharedWithName: 'Sam',
				showsFinancials: true,
				financialsViaRole: true
			}),
			share({ id: 's3', sharedWithId: 'u-ada', status: 'accepted', sharedWithName: 'Ada' })
		]);
		mount();
		await settle();

		expect(await loanItems('Kim')).toEqual([]);
		expect(await loanItems('Sam')).toEqual([]);
		expect(await loanItems('Ada')).toEqual(['Show loan and insurance for Ada']);
	});

	test('the row menu offers no loan and insurance item when the viewer cannot share loan details', async () => {
		listForVehicle.mockResolvedValue([
			share({ id: 's1', status: 'accepted', sharedWithName: 'Sam', showsFinancials: false }),
			share({ id: 's2', sharedWithId: 'u-ada', status: 'accepted', sharedWithName: 'Ada' })
		]);
		mount({ canShareFinancials: false });
		await settle();

		expect(await loanItems('Sam')).toEqual([]);
		expect(await loanItems('Ada')).toEqual([]);
		expect(setFinancials).not.toHaveBeenCalled();
	});

	test('a list reply that started before a loan and insurance change does not undo it', async () => {
		const sam = share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false });
		let answerReload: (rows: GrantedShare[]) => void = () => {};
		listForVehicle.mockResolvedValueOnce([sam]);
		listForVehicle.mockReturnValueOnce(new Promise(resolve => (answerReload = resolve)));
		setFinancials.mockResolvedValueOnce({ showsFinancials: true, financialsViaRole: false });
		const { component } = mount();
		await settle();

		void component.load();
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(2));
		await pickFromMenu('Sam', 'Show loan and insurance');
		answerReload([sam]);
		await settle();

		expect(screen.getByText('Loan and insurance: shown')).toBeInTheDocument();
		expect(await loanItems('Sam')).toEqual(['Hide loan and insurance for Sam']);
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

	test.each([
		{
			status: 'accepted' as const,
			item: 'Remove access…',
			confirm: 'Remove',
			done: 'Access removed'
		},
		{
			status: 'pending' as const,
			item: 'Cancel invitation…',
			confirm: 'Cancel invitation',
			done: 'Invitation cancelled'
		}
	])(
		'removing a $status share from the row menu calls the API, confirms and reloads',
		async ({ status, item, confirm, done }) => {
			listForVehicle.mockResolvedValueOnce([share({ status })]);
			listForVehicle.mockResolvedValueOnce([]);
			mount();
			await settle();

			await pickFromMenu('friend@example.com', item);
			await fireEvent.click(
				within(await screen.findByRole('alertdialog')).getByRole('button', { name: confirm })
			);
			await settle();

			expect(revoke).toHaveBeenCalledWith('s1');
			expect(toastSuccess).toHaveBeenCalledWith(done);
			await waitFor(() => expect(screen.getByText(/^Not shared yet\./)).toBeInTheDocument());
		}
	);

	test.each([
		{
			status: 'accepted' as const,
			item: 'Remove access…',
			confirm: 'Remove',
			error: "Couldn't remove access."
		},
		{
			status: 'pending' as const,
			item: 'Cancel invitation…',
			confirm: 'Cancel invitation',
			error: "Couldn't cancel the invitation."
		}
	])(
		'a failed removal of a $status share shows an error toast and keeps the row',
		async ({ status, item, confirm, error }) => {
			listForVehicle.mockResolvedValue([share({ status })]);
			revoke.mockRejectedValue(new ApiError('Internal server error', 500));
			mount();
			await settle();

			await pickFromMenu('friend@example.com', item);
			await fireEvent.click(
				within(await screen.findByRole('alertdialog')).getByRole('button', { name: confirm })
			);
			await settle();

			expect(toastError).toHaveBeenCalledWith(`${error} ${SERVER_FAILURE_MESSAGE}`);
			expect(screen.getByText('friend@example.com')).toBeInTheDocument();
		}
	);

	test('Remove access is only in the row menu, with no destructive button on the row itself', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		mount();
		await settle();

		expect(screen.queryByRole('button', { name: /Remove|Revoke|Cancel invitation/ })).toBeNull();
		expect(screen.queryByRole('button', { name: /Permissions/ })).toBeNull();
		expect(screen.getByRole('combobox', { name: 'Change access level for Sam' })).toBeVisible();
		expect(screen.getAllByRole('button')).toEqual([
			screen.getByRole('button', { name: 'More for Sam' })
		]);

		const menu = await openMenu('Sam');
		expect(within(menu).getAllByRole('button')).toEqual([
			within(menu).getByRole('button', { name: 'Permissions… for Sam' }),
			within(menu).getByRole('button', { name: 'Show loan and insurance for Sam' }),
			within(menu).getByRole('button', { name: 'Remove access… for Sam' })
		]);
	});
});
describe('ShareList sections', () => {
	test('with only invitations and no owner row, there is no empty Members heading', async () => {
		listForVehicle.mockResolvedValue([share({ status: 'pending' })]);
		mount();
		await settle();

		expect(screen.getByRole('region', { name: 'Invitations' })).toBeInTheDocument();
		expect(screen.queryByRole('region', { name: 'Members' })).toBeNull();
	});

	test('an owner with no display name reads Someone, and the avatar shows the person icon, not an initial', async () => {
		listForVehicle.mockResolvedValue([]);
		render(ShareList, {
			props: { vehicleId: 'v1', vehicleName: 'Daily Driver', owner: { name: null, you: false } }
		});
		await settle();

		const members = screen.getByRole('region', { name: 'Members' });
		const row = within(members).getByRole('listitem');
		expect(row).toHaveTextContent('Someone');
		const avatar = row.querySelector('[data-slot="initials-avatar"]');
		expect(avatar?.textContent?.trim()).toBe('');
		expect(avatar?.querySelector('svg')).not.toBeNull();
	});
});
describe('ShareList row menus', () => {
	test("opening another row's menu while one is open leaves the new one open", async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam' }),
			share({ id: 's2', status: 'accepted', sharedWithName: 'Kim' })
		]);
		mount();
		await settle();

		await openMenu('Sam');
		await fireEvent.click(screen.getByRole('button', { name: 'More for Kim' }));
		await settle();

		expect(screen.getByRole('dialog', { name: 'Actions for Kim' })).toBeInTheDocument();
		expect(screen.queryByRole('dialog', { name: 'Actions for Sam' })).toBeNull();
	});
});
describe('ShareList loan and insurance details', () => {
	test('each person has their own menu item, saved one change at a time', async () => {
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

		expect(await loanItems('Kim')).toEqual([]);
		await pickFromMenu('Sam', 'Show loan and insurance');
		const busy = await openMenu('Sam');
		const saving = within(busy).getByRole('button', {
			name: 'Saving… loan and insurance setting for Sam'
		});
		expect(saving).toHaveAttribute('aria-disabled', 'true');
		expect(within(busy).queryByRole('button', { name: /^(Show|Hide) loan/ })).toBeNull();
		await fireEvent.click(saving);
		await settle();

		expect(setFinancials).toHaveBeenCalledTimes(1);
		expect(setFinancials).toHaveBeenCalledWith('s1', true);
		finish();
		await settle();
		expect(saving.isConnected).toBe(true);
		expect(saving).toHaveAccessibleName('Hide loan and insurance for Sam');
		expect(saving).not.toHaveAttribute('aria-disabled');
		await fireEvent.keyDown(busy, { key: 'Escape' });
		await settle();
		expect(screen.getByText('Loan and insurance: shown')).toBeInTheDocument();
		expect(await loanItems('Sam')).toEqual(['Hide loan and insurance for Sam']);
		expect(toastSuccess).toHaveBeenCalledWith('Sam can now see loan and insurance details');
	});

	test("while one person's change saves, everyone else's loan item is marked off and does nothing", async () => {
		let finish = () => {};
		setFinancials.mockImplementationOnce(
			() =>
				new Promise<FinancialsView>(
					resolve => (finish = () => resolve({ showsFinancials: true, financialsViaRole: false }))
				)
		);
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false }),
			share({ id: 's2', status: 'accepted', sharedWithName: 'Kim', showsFinancials: false })
		]);
		mount();
		await settle();

		await pickFromMenu('Sam', 'Show loan and insurance');
		const kim = await openMenu('Kim');
		const item = within(kim).getByRole('button', { name: 'Show loan and insurance for Kim' });
		expect(item).toHaveAttribute('aria-disabled', 'true');
		await fireEvent.click(item);
		await settle();
		expect(setFinancials).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('dialog', { name: 'Actions for Kim' })).toBeInTheDocument();

		finish();
		await settle();
		expect(item).not.toHaveAttribute('aria-disabled');
	});

	test('hiding loan details from the menu saves it and drops the shown line', async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount();
		await settle();

		await pickFromMenu('Sam', 'Hide loan and insurance');

		expect(setFinancials).toHaveBeenCalledWith('s1', false);
		expect(screen.queryByText(/^Loan and insurance:/)).toBeNull();
		expect(toastSuccess).toHaveBeenCalledWith('Loan and insurance details are hidden from Sam');
		expect(await loanItems('Sam')).toEqual(['Show loan and insurance for Sam']);
	});

	test('a refused change says so and leaves the setting as it was', async () => {
		setFinancials.mockRejectedValueOnce(
			new ApiError('Only the owner can change what the owner set', 403)
		);
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount();
		await settle();

		await pickFromMenu('Sam', 'Hide loan and insurance');

		expect(toastError).toHaveBeenCalledWith(
			expect.stringContaining("Couldn't change loan and insurance details.")
		);
		expect(screen.getByText('Loan and insurance: shown')).toBeInTheDocument();
		expect(await loanItems('Sam')).toEqual(['Hide loan and insurance for Sam']);
	});

	test('when a role still gives the details, hiding them says so and shows through a role', async () => {
		setFinancials.mockResolvedValueOnce({ showsFinancials: true, financialsViaRole: true });
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: true })
		]);
		mount();
		await settle();

		await pickFromMenu('Sam', 'Hide loan and insurance');

		expect(setFinancials).toHaveBeenCalledWith('s1', false);
		expect(screen.getByText('Loan and insurance: shown through a role')).toBeInTheDocument();
		expect(toastSuccess).not.toHaveBeenCalled();
		expect(toastInfo).toHaveBeenCalledWith(
			'Sam still sees loan and insurance details through a role. Change their roles in Permissions.'
		);
		expect(await loanItems('Sam')).toEqual([]);
	});

	test("closing Permissions reloads the list and puts focus back on the row's menu button", async () => {
		listForVehicle.mockResolvedValue([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		mount();
		await settle();

		screen.getByRole('button', { name: 'More for Sam' }).focus();
		await pickFromMenu('Sam', 'Permissions…');
		const sheet = await screen.findByRole('dialog', { name: 'Sam' });
		await waitFor(() => expect(sheet).toContainElement(document.activeElement as HTMLElement));
		expect(screen.queryByRole('dialog', { name: 'Actions for Sam' })).toBeNull();
		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await settle();
		await new Promise(resolve => setTimeout(resolve, 400));
		await settle();

		expect(listForVehicle).toHaveBeenCalledTimes(2);
		expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More for Sam' }));
	});

	test('a reload that fails keeps the list and focus, and says it could not refresh', async () => {
		listForVehicle.mockResolvedValueOnce([
			share({ status: 'accepted', sharedWithName: 'Sam', showsFinancials: false })
		]);
		listForVehicle.mockRejectedValueOnce(new ApiError('Server unavailable', 503));
		mount();
		await settle();

		screen.getByRole('button', { name: 'More for Sam' }).focus();
		await pickFromMenu('Sam', 'Permissions…');
		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(2));
		await settle();

		expect(toastError).toHaveBeenCalledWith(
			expect.stringContaining("Couldn't refresh who has access.")
		);
		expect(screen.queryByText("Couldn't load who has access")).toBeNull();
		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More for Sam' }))
		);
	});
});
