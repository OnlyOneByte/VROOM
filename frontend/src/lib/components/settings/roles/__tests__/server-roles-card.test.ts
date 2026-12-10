import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { packRules } from '@casl/ability/extra';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CountedRole } from '#lib/services/permission-api.ts';
import type { PackedRules } from '#lib/utils/permissions.ts';

const api = vi.hoisted(() => ({
	roles: vi.fn<() => Promise<CountedRole[]>>(),
	createRole: vi.fn<() => Promise<CountedRole>>(() =>
		Promise.resolve({
			id: 'r-copy',
			key: null,
			name: 'Copy',
			builtIn: false,
			permissions: [],
			holders: 0
		})
	),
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

const role = (over: Partial<CountedRole>): CountedRole => ({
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
	api.roles.mockResolvedValue([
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
		expect(api.createRole).toHaveBeenCalledWith('server', 'Admin 2', 'builtin_admin');
	});

	test('a duplicate takes the next free name and opens with its name field focused', async () => {
		api.roles.mockResolvedValue([
			role({ id: 'builtin_admin', key: 'admin', name: 'Admin', builtIn: true }),
			role({ id: 'r-a2', name: 'admin 2' })
		]);
		api.createRole.mockResolvedValueOnce(role({ id: 'r-a3', name: 'Admin 3' }));
		const dialog = await openRole('Admin');
		api.roles.mockResolvedValue([
			role({ id: 'builtin_admin', key: 'admin', name: 'Admin', builtIn: true }),
			role({ id: 'r-a2', name: 'admin 2' }),
			role({ id: 'r-a3', name: 'Admin 3' })
		]);

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Duplicate Admin' }));
		expect(api.createRole).toHaveBeenCalledWith('server', 'Admin 3', 'builtin_admin');
		const name = await screen.findByLabelText('Name');
		await vi.waitFor(() => expect(document.activeElement).toBe(name));
		expect(name).toHaveValue('Admin 3');
	});

	test('a long name keeps its number within the 50-character limit', async () => {
		const long = 'R'.repeat(50);
		api.roles.mockResolvedValue([
			role({ id: 'builtin_long', key: 'long', name: long, builtIn: true })
		]);
		const builtIn = await openRole(long);
		await fireEvent.click(within(builtIn).getByRole('button', { name: `Duplicate ${long}` }));
		expect(api.createRole).toHaveBeenCalledWith('server', `${'R'.repeat(48)} 2`, 'builtin_long');
	});

	test('a switch flipped right after editing the name still saves, and so does the name', async () => {
		let finish = () => {};
		api.renameRole.mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)));
		const dialog = await openRole('Support');

		const name = within(dialog).getByLabelText('Name');
		await fireEvent.input(name, { target: { value: 'Helpdesk' } });
		await fireEvent.blur(name);
		await fireEvent.click(switchFor(dialog, 'See your profile'));

		expect(api.renameRole).toHaveBeenCalledWith('r-support', 'Helpdesk');
		expect(api.setRolePermissions).toHaveBeenCalledWith('r-support', [
			'server.users.manage',
			'account.profile.read'
		]);
		finish();
	});

	test('New role never repeats a name already in the list', async () => {
		api.roles.mockResolvedValue([role({ name: 'New role' })]);
		render(ServerRolesCard, { props: { rules: HELD } });

		await fireEvent.click(await screen.findByRole('button', { name: 'New role' }));
		expect(api.createRole).toHaveBeenCalledWith('server', 'New role 2', undefined);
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
		expect(implied).toHaveAttribute('aria-disabled', 'true');
		expect(implied).toHaveAccessibleDescription('Comes with "Disable accounts"');
		const unheld = switchFor(dialog, 'See the audit log');
		expect(unheld).toHaveAttribute('aria-disabled', 'true');
		expect(unheld).toHaveAccessibleDescription("You can't grant what you don't hold");
		await fireEvent.click(unheld);
		expect(api.setRolePermissions).not.toHaveBeenCalled();
	});

	test('a stored permission that another one brings stays on, locked, and keeps focus', async () => {
		api.roles.mockResolvedValue([
			role({ permissions: ['server.users.manage', 'server.users.read', 'server.audit.read'] })
		]);
		const dialog = await openRole('Support');

		const implied = switchFor(dialog, 'See accounts');
		implied.focus();
		await fireEvent.click(implied);
		expect(api.setRolePermissions).not.toHaveBeenCalled();
		expect(implied).toBeChecked();
		expect(document.activeElement).toBe(implied);
		expect(dialog).toHaveTextContent('3 of 3 on');

		const unheld = switchFor(dialog, 'See the audit log');
		unheld.focus();
		await fireEvent.click(unheld);
		expect(api.setRolePermissions).toHaveBeenCalledWith('r-support', [
			'server.users.manage',
			'server.users.read'
		]);
		await vi.waitFor(() => expect(unheld).toHaveAttribute('aria-disabled', 'true'));
		expect(unheld).not.toBeDisabled();
		expect(document.activeElement).toBe(unheld);
	});

	test('New role shows that it is working until the role exists', async () => {
		let finish = (_: CountedRole) => {};
		api.createRole.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
		render(ServerRolesCard, { props: { rules: HELD } });

		const button = await screen.findByRole('button', { name: 'New role' });
		await fireEvent.click(button);
		await fireEvent.click(button);
		expect(button).toHaveAttribute('aria-busy', 'true');
		expect(api.createRole).toHaveBeenCalledTimes(1);
		finish(role({}));
		await vi.waitFor(() => expect(button).toHaveAttribute('aria-busy', 'false'));
	});

	test('a role name saves on Enter or when the field is left, like the switches', async () => {
		const dialog = await openRole('Support');
		expect(within(dialog).queryByRole('button', { name: 'Rename' })).toBeNull();

		const name = within(dialog).getByLabelText('Name');
		await fireEvent.input(name, { target: { value: 'Helpdesk' } });
		await fireEvent.keyDown(name, { key: 'Enter' });
		expect(api.renameRole).toHaveBeenCalledWith('r-support', 'Helpdesk');
		await vi.waitFor(() => expect(api.roles).toHaveBeenCalledTimes(2));

		await fireEvent.input(name, { target: { value: 'Desk' } });
		await fireEvent.blur(name);
		await vi.waitFor(() => expect(api.renameRole).toHaveBeenCalledWith('r-support', 'Desk'));
	});

	test('Escape puts the name back, and a refused name returns to the saved one', async () => {
		const dialog = await openRole('Support');
		const name = within(dialog).getByLabelText('Name');

		await fireEvent.input(name, { target: { value: 'Oops' } });
		await fireEvent.keyDown(name, { key: 'Escape' });
		expect(name).toHaveValue('Support');
		expect(screen.getByRole('dialog', { name: 'Support' })).toBeInTheDocument();

		api.renameRole.mockRejectedValueOnce(new Error('A role with this name already exists'));
		await fireEvent.input(name, { target: { value: 'Admin' } });
		await fireEvent.blur(name);
		await vi.waitFor(() => expect(name).toHaveValue('Support'));
	});

	test('a custom role can be deleted', async () => {
		const dialog = await openRole('Support');

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Support' }));
		const confirm = await screen.findByRole('alertdialog');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
		await vi.waitFor(() => expect(api.deleteRole).toHaveBeenCalledWith('r-support'));
	});

	test('deleting says who loses the role, then puts focus on New role', async () => {
		const dialog = await openRole('Support');
		api.roles.mockResolvedValue([
			role({ id: 'builtin_admin', key: 'admin', name: 'Admin', builtIn: true, holders: 2 })
		]);

		await fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Support' }));
		const confirm = await screen.findByRole('alertdialog');
		expect(confirm).toHaveTextContent('1 person holds it and loses what it gives them.');
		await fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));

		await vi.waitFor(() => expect(screen.queryByRole('button', { name: /^Support/ })).toBeNull());
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New role' }))
		);
	});
});
