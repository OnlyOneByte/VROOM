import { expect, test } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const PERMISSIONS = [
	{
		id: 'server.users.read',
		label: 'See accounts on this server',
		scope: 'server',
		grantable: true
	},
	{ id: 'server.audit.read', label: 'See the audit log', scope: 'server', grantable: true }
];

test('an admin duplicates a built-in server role and turns one permission on', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	const writes: unknown[] = [];
	type Role = {
		id: string;
		key: string | null;
		name: string;
		builtIn: boolean;
		permissions: string[];
		holders: number;
	};
	const member: Role = {
		id: 'builtin_member',
		key: 'member',
		name: 'Member',
		builtIn: true,
		permissions: [],
		holders: 3
	};
	const roles: Role[] = [member];
	await page.route('**/api/v1/auth/capabilities', route =>
		fulfillData(route, {
			permissions: PERMISSIONS,
			roles: [],
			rules: [
				['server.signup.manage', 'all'],
				['server.roles.manage', 'all'],
				['server.users.read', 'all'],
				['server.audit.read', 'all']
			]
		})
	);
	await page.route('**/api/v1/roles?scope=server', route => fulfillData(route, roles));
	await page.route('**/api/v1/roles', route => {
		writes.push(route.request().postDataJSON());
		const copy: Role = { ...member, id: 'r-copy', key: null, name: 'Member 2', builtIn: false };
		roles.push({ ...copy, holders: 0 });
		return fulfillData(route, copy, 201);
	});
	await page.route('**/api/v1/roles/r-copy/permissions', route => {
		writes.push(route.request().postDataJSON());
		const copy = roles[1];
		if (copy) roles[1] = { ...copy, permissions: ['server.audit.read'] };
		return fulfillData(route, { permissions: ['server.audit.read'] });
	});

	await page.goto('/settings/server');
	const card = page.getByRole('region', { name: 'Roles' });
	await card.getByRole('button', { name: /^Member/ }).click();
	await page.getByRole('button', { name: 'Duplicate Member' }).click();

	const editor = page.getByRole('dialog', { name: 'Member 2' });
	await expect(editor.getByLabel('Name')).toBeFocused();
	await expect(editor.getByRole('button', { name: 'Rename' })).toHaveCount(0);
	const audit = editor.getByRole('switch', { name: 'See the audit log' });
	await audit.focus();
	await page.keyboard.press('Space');

	await expect(audit).toBeChecked();
	await expect
		.poll(() => writes)
		.toEqual([
			{ scope: 'server', name: 'Member 2', copyFrom: 'builtin_member' },
			{ permissions: ['server.audit.read'] }
		]);
	await page.keyboard.press('Escape');
	await expect(card.getByRole('button', { name: /^Member 2/ })).toContainText('0 people');
});
