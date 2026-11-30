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

const people = [
	{ displayName: 'Alex', owner: true, roles: [] },
	{ displayName: 'Sam', owner: false, roles: [{ name: 'Editor' }] }
];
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
		people: () => Promise.resolve(people),
		capabilities: () => Promise.resolve(capabilities)
	}
}));

const toastError = vi.fn<(message: string) => void>();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: (message: string) => toastError(message) }
}));
vi.mock('svelte-sonner', () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import PeopleTab from '../PeopleTab.svelte';

const onShare = vi.fn();
const onLeft = vi.fn();
function mount(sharedAccess?: SharedAccess) {
	return render(PeopleTab, {
		props: { vehicleId: 'v1', vehicleName: 'Daily Driver', sharedAccess, onShare, onLeft }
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

	test('someone who manages access gets Share and the list of people and invitations', async () => {
		mount(member({ managesSharing: true }));

		await fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
		expect(onShare).toHaveBeenCalled();
		await waitFor(() => expect(listForVehicle).toHaveBeenCalledWith('v1'));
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
});
