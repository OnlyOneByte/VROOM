import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { GrantedShare, SharedAccess } from '#lib/types/index.ts';

const listForVehicle = vi.fn<(vehicleId: string) => Promise<GrantedShare[]>>();
const decline = vi.fn<(id: string) => Promise<void>>();
vi.mock('#lib/services/share-api.ts', () => ({
	shareApi: {
		listForVehicle: (vehicleId: string) => listForVehicle(vehicleId),
		decline: (id: string) => decline(id)
	}
}));

type Person = {
	displayName: string | null;
	owner: boolean;
	you: boolean;
	roles: { name: string }[];
};
const people: Person[] = [
	{ displayName: 'Alex', owner: true, you: false, roles: [] },
	{ displayName: 'Sam', owner: false, you: false, roles: [{ name: 'Editor' }] }
];
const peopleOnCar = vi.fn(() => Promise.resolve(people));
const capabilities = {
	permissions: [
		{ id: 'vehicle.read', label: 'See the vehicle', scope: 'vehicle', grantable: true },
		{ id: 'vehicle.expense.write', label: 'Add expenses', scope: 'vehicle', grantable: true },
		{ id: 'vehicle.delete', label: 'Delete the vehicle', scope: 'vehicle', grantable: false }
	],
	roles: [
		{
			key: 'co_owner',
			name: 'Co-owner',
			scope: 'vehicle',
			permissions: ['vehicle.read', 'vehicle.expense.write']
		},
		{ key: 'viewer', name: 'Viewer', scope: 'vehicle', permissions: ['vehicle.read'] },
		{
			key: 'editor',
			name: 'Editor',
			scope: 'vehicle',
			permissions: ['vehicle.read', 'vehicle.expense.write']
		}
	]
};
vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: {
		people: () => peopleOnCar(),
		capabilities: () => Promise.resolve(capabilities)
	}
}));

const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: auth }));

const toastError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => toastError(message) }
}));
vi.mock('svelte-sonner', () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import PeopleTab from '../PeopleTab.svelte';

const onShare = vi.fn();
const onLeft = vi.fn();
function mount(
	sharedAccess?: SharedAccess,
	managesSharing = !sharedAccess,
	seesFinancials = false
) {
	return render(PeopleTab, {
		props: {
			vehicleId: 'v1',
			vehicleName: 'Daily Driver',
			sharedAccess,
			onShare,
			onLeft,
			shareOpen: false,
			managesSharing,
			seesFinancials
		}
	});
}

const member = (extra: Partial<SharedAccess> = {}): SharedAccess => ({
	level: 'viewer',
	sharedBy: 'Alex',
	shareId: 'share-me',
	...extra
});

beforeEach(() => {
	listForVehicle.mockResolvedValue([]);
	decline.mockResolvedValue();
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	auth.user = null;
});

describe('People tab', () => {
	test('a member sees who has access and their roles, with no way to share', async () => {
		mount(member());

		const sam = (await screen.findByText('Sam')).closest('li');
		expect(sam).toHaveTextContent('Sam Editor');
		expect(screen.getByText('Alex').parentElement).toHaveTextContent('Alex Owner');
		expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
		expect(listForVehicle).not.toHaveBeenCalled();
	});

	test("a member's own row is marked (you) from the server's you flag", async () => {
		peopleOnCar.mockResolvedValueOnce([people[0]!, { ...people[1]!, you: true }]);
		mount(member());

		const sam = (await screen.findByText('Sam (you)')).closest('li');
		expect(sam).toHaveTextContent('Sam (you) Editor');
		expect(screen.getByText('Alex').closest('li')).not.toHaveTextContent('(you)');
	});

	test('a co-owner who manages access sees their own row marked (you)', async () => {
		auth.user = { id: 'u-sam' };
		listForVehicle.mockResolvedValue([
			{
				id: 's-sam',
				vehicleId: 'v1',
				ownerId: 'u-alex',
				sharedWithId: 'u-sam',
				sharedWithEmail: 'sam@example.com',
				sharedWithName: 'Sam',
				level: 'co_owner',
				status: 'accepted',
				createdAt: '2026-01-01T00:00:00.000Z',
				updatedAt: '2026-01-01T00:00:00.000Z'
			} as GrantedShare
		]);
		mount(member({ level: 'co_owner' }), true);

		const sam = (await screen.findByText('Sam (you)')).closest('li');
		expect(sam).toHaveTextContent('Co-owner');
		expect(screen.getByText('Alex').closest('li')).not.toHaveTextContent('(you)');
	});

	test.each([
		['a member', false],
		['someone who manages access', true]
	])('for %s, an owner with no name reads Someone with the icon avatar', async (_who, manages) => {
		peopleOnCar.mockResolvedValueOnce([{ ...people[0]!, displayName: null }, people[1]!]);
		mount(member(), manages);

		const owner = (await screen.findByText(/^Someone/)).closest('li') as HTMLElement;
		const avatar = owner.querySelector('[data-slot="initials-avatar"]');
		expect(avatar?.textContent?.trim()).toBe('');
		expect(avatar?.querySelector('svg')).not.toBeNull();
	});

	test('someone who manages access gets Share and the list of people and invitations', async () => {
		mount(member(), true);

		await fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
		expect(onShare).toHaveBeenCalled();
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledWith('v1'));
	});

	test('closing the Share dialog reloads the list', async () => {
		const view = mount(member(), true);
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(1));

		await view.rerender({ shareOpen: true });
		await new Promise(resolve => setTimeout(resolve, 0));
		const beforeClose = listForVehicle.mock.calls.length;
		await view.rerender({ shareOpen: false });

		await waitFor(() => expect(listForVehicle).toHaveBeenCalledTimes(beforeClose + 1));
	});

	test("a manager who isn't the owner gets no controls for co-owners or other managers", async () => {
		const row = (id: string, name: string, extra: Partial<GrantedShare>): GrantedShare => ({
			id,
			vehicleId: 'v1',
			ownerId: 'owner',
			sharedWithId: `u-${id}`,
			sharedWithEmail: `${id}@example.com`,
			sharedWithName: name,
			level: 'editor',
			status: 'accepted',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			...extra
		});
		listForVehicle.mockResolvedValue([
			row('co', 'Kim', { level: 'co_owner', showsFinancials: true, financialsViaRole: true }),
			row('mgr', 'Lee', { managesAccess: true }),
			row('ed', 'Sam', {})
		]);
		mount(member(), true, true);

		await fireEvent.click(await screen.findByRole('button', { name: 'More for Sam' }));
		const menu = await screen.findByRole('dialog', { name: 'Actions for Sam' });
		expect(
			within(menu).getByRole('button', { name: 'Remove access… for Sam' })
		).toBeInTheDocument();
		expect(
			within(menu).getByRole('button', { name: 'Show loan and insurance for Sam' })
		).toBeInTheDocument();
		for (const name of ['Kim', 'Lee']) {
			expect(screen.queryByRole('button', { name: `More for ${name}` })).toBeNull();
			expect(
				screen.queryByRole('combobox', { name: `Change access level for ${name}` })
			).toBeNull();
		}
		expect(screen.queryByText(/^Loan and insurance:/)).toBeNull();
	});

	test.each([
		['viewer', "You're a Viewer. Viewers can see this car's entries, but not change them."],
		['editor', "You're an Editor. Editors can add and edit entries, log trips and add photos."],
		[
			'co_owner',
			"You're a Co-owner. Co-owners can do almost everything here, but can't add co-owners or delete the car."
		]
	] as const)('a %s member gets one line about what their level allows', async (level, line) => {
		mount(member({ level }));

		expect(await screen.findByTestId('own-access')).toHaveTextContent(line);
	});

	test('the owner sees no line about their own access', async () => {
		mount();

		expect(await screen.findByRole('button', { name: 'Share' })).toBeInTheDocument();
		expect(screen.queryByTestId('own-access')).toBeNull();
	});

	test('leaving asks first, then declines the share', async () => {
		mount(member());

		await fireEvent.click(await screen.findByRole('button', { name: 'Leave this car' }));
		const dialog = await screen.findByRole('alertdialog');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

		await waitFor(() => expect(onLeft).toHaveBeenCalled());
		expect(decline).toHaveBeenCalledWith('share-me');
	});

	test('the owner has no Leave button', async () => {
		mount();

		expect(await screen.findByRole('button', { name: 'Share' })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Leave this car' })).toBeNull();
	});

	test('"What each role can do" lists what each share role grants, in role order', async () => {
		mount(member());

		await fireEvent.click(await screen.findByRole('button', { name: 'What each role can do' }));
		const table = await screen.findByRole('table');
		const headers = within(table)
			.getAllByRole('columnheader')
			.map(h => h.textContent?.trim());
		expect(headers).toEqual(['Can', 'Viewer', 'Editor', 'Co-owner']);
		const expenses = within(table).getByRole('row', { name: /Add expenses/ });
		expect(
			within(expenses)
				.getAllByRole('cell')
				.map(c => c.textContent?.trim())
		).toEqual(['No', 'Yes', 'Yes']);
		expect(within(table).queryByText('Delete the vehicle')).toBeNull();
	});

	test('the role table groups rows by area, like the permissions sheet, each under its own heading', async () => {
		mount(member());

		await fireEvent.click(await screen.findByRole('button', { name: 'What each role can do' }));
		const table = await screen.findByRole('table');
		const groups = within(table)
			.getAllByRole('rowgroup')
			.slice(1)
			.map(group =>
				within(group)
					.getAllByRole('row')
					.map(row => [...row.children].map(cell => cell.textContent?.trim()).join('|'))
			);
		expect(groups).toEqual([
			['Expenses', 'Add expenses|No|Yes|Yes'],
			['Car', 'See the vehicle|Yes|Yes|Yes']
		]);
	});
});
