import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { packRules } from '@casl/ability/extra';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ServerRole } from '#lib/services/permission-api.ts';
import type { PackedRules } from '#lib/utils/permissions.ts';

const api = vi.hoisted(() => ({
	serverRoles: vi.fn<() => Promise<ServerRole[]>>(),
	createRole: vi.fn(() => Promise.resolve({ id: 'r-copy' })),
	renameRole: vi.fn(() => Promise.resolve()),
	deleteRole: vi.fn(() => Promise.resolve()),
	setRolePermissions: vi.fn(() => Promise.resolve())
}));

vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: {
		...api,
		descriptors: () =>
			Promise.resolve([
				{ id: 'server.users.read', label: 'See accounts', scope: 'server', grantable: true },
				{
					id: 'server.users.manage',
					label: 'Disable accounts',
					scope: 'server',
					grantable: true,
					implies: ['server.users.read']
				},
				{ id: 'server.audit.read', label: 'See the audit log', scope: 'server', grantable: true },
				{
					id: 'account.profile.read',
					label: 'See your profile',
					scope: 'account',
					grantable: true
				},
				{ id: 'vehicle.read', label: 'See the car', scope: 'vehicle', grantable: true }
			])
	}
}));

const ServerRolesCard = (await import('../ServerRolesCard.svelte')).default;

const role = (over: Partial<ServerRole>): ServerRole => ({
	id: 'r-support',
	key: null,
	name: 'Support',
	builtIn: false,
	permissions: [],
	holders: 0,
	...over
});

const HELD = packRules(
	['server.users.read', 'server.users.manage', 'account.profile.read'].map(action => ({
		action,
		subject: 'all'
	}))
) as PackedRules;

async function openRole(name: string) {
	render(ServerRolesCard, { props: { rules: HELD } });
	await fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
	return screen.findByRole('dialog', { name });
}

const switchFor = (dialog: HTMLElement, label: string) =>
	within(dialog).getByRole('switch', { name: label });

beforeEach(() => {
	Object.values(api).forEach(fn => fn.mockClear());
	api.serverRoles.mockResolvedValue([
		role({ id: 'builtin_admin', key: 'admin', name: 'Admin', builtIn: true, holders: 2 }),
		role({ holders: 1, permissions: ['server.users.manage'] })
	]);
});
afterEach(cleanup);

describe('server roles', () => {
	test('lists each role with how many people hold it; built-ins are marked', async () => {
		render(ServerRolesCard, { props: { rules: HELD } });

		const admin = await screen.findByRole('button', { name: /^Admin/ });
		expect(admin).toHaveTextContent('2 people');
		expect(admin).toHaveTextContent('Built-in');
		expect(screen.getByRole('button', { name: /^Support/ })).toHaveTextContent('1 person');
	});

	test('a built-in role is read-only and can be duplicated', async () => {
		const dialog = await openRole('Admin');

		expect(switchFor(dialog, 'See accounts')).toBeDisabled();
		expect(within(dialog).queryByRole('button', { name: /^Delete/ })).toBeNull();
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Duplicate Admin' }));
		expect(api.createRole).toHaveBeenCalledWith('server', 'Admin copy', 'builtin_admin');
	});

	test('toggling a permission saves the whole list, one change at a time', async () => {
		let finish = () => {};
		api.setRolePermissions.mockImplementationOnce(
			() => new Promise<void>(resolve => (finish = resolve))
		);
		const dialog = await openRole('Support');

		expect(within(dialog).queryByRole('switch', { name: 'See the car' })).toBeNull();
		await fireEvent.click(switchFor(dialog, 'See your profile'));
		await fireEvent.click(switchFor(dialog, 'Disable accounts'));

		expect(api.setRolePermissions).toHaveBeenCalledTimes(1);
		expect(api.setRolePermissions).toHaveBeenCalledWith('r-support', [
			'server.users.manage',
			'account.profile.read'
		]);
		finish();
	});

	test('implied and unheld permissions are locked and say why', async () => {
		const dialog = await openRole('Support');

		const implied = switchFor(dialog, 'See accounts');
		expect(implied).toBeChecked();
		expect(implied).toBeDisabled();
		expect(dialog).toHaveTextContent('Comes with "Disable accounts"');
		expect(switchFor(dialog, 'See the audit log')).toBeDisabled();
		expect(dialog).toHaveTextContent("You can't grant what you don't hold");
	});

	test('a custom role can be renamed and deleted', async () => {
		const dialog = await openRole('Support');

		const name = within(dialog).getByLabelText('Name');
		await fireEvent.input(name, { target: { value: 'Helpdesk' } });
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));
		expect(api.renameRole).toHaveBeenCalledWith('r-support', 'Helpdesk');

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Support' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
		await vi.waitFor(() => expect(api.deleteRole).toHaveBeenCalledWith('r-support'));
	});
});
