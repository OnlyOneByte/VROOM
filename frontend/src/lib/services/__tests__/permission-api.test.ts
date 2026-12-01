import { beforeEach, describe, expect, test, vi } from 'vitest';

const client = vi.hoisted(() => ({
	get: vi.fn(),
	post: vi.fn(),
	put: vi.fn(),
	patch: vi.fn(),
	delete: vi.fn()
}));
vi.mock('../api-client', () => ({ apiClient: client }));

const { permissionApi } = await import('../permission-api');

function split(url: string): { path: string; query: Record<string, string> } {
	const parsed = new URL(url, 'http://x');
	return { path: parsed.pathname, query: Object.fromEntries(parsed.searchParams) };
}

beforeEach(() => {
	for (const fn of Object.values(client)) fn.mockReset();
});

describe('permissionApi reads', () => {
	test('descriptors unwraps the permission list from /auth/capabilities', async () => {
		const permissions = [{ id: 'vehicle.read', label: 'See', scope: 'vehicle', grantable: true }];
		client.get.mockResolvedValue({ permissions, roles: [] });

		await expect(permissionApi.descriptors()).resolves.toEqual(permissions);
		expect(client.get).toHaveBeenCalledWith('/auth/capabilities');
	});

	test('capabilities returns the whole /auth/capabilities answer', async () => {
		const answer = { permissions: [], roles: [{ key: 'viewer', name: 'Viewer' }] };
		client.get.mockResolvedValue(answer);

		await expect(permissionApi.capabilities()).resolves.toBe(answer);
	});

	test.each([
		['vehicleRoles', () => permissionApi.vehicleRoles(), 'vehicle'],
		['roles(server)', () => permissionApi.roles('server'), 'server'],
		['roles(vehicle)', () => permissionApi.roles('vehicle'), 'vehicle']
	])('%s lists roles for one scope', async (_name, call, scope) => {
		client.get.mockResolvedValue([]);

		await call();

		expect(split(client.get.mock.calls[0]![0])).toEqual({ path: '/roles', query: { scope } });
	});

	test("people lists a vehicle's people", async () => {
		client.get.mockResolvedValue([]);

		await permissionApi.people('v1');

		expect(client.get).toHaveBeenCalledWith('/vehicles/v1/people');
	});
});

describe('permissionApi role changes', () => {
	test('createRole sends copyFrom only when a role is copied', async () => {
		client.post.mockResolvedValue({ id: 'r1' });

		await permissionApi.createRole('vehicle', 'Helper');
		await permissionApi.createRole('server', 'Ops', 'r0');

		expect(client.post.mock.calls).toEqual([
			['/roles', { scope: 'vehicle', name: 'Helper' }],
			['/roles', { scope: 'server', name: 'Ops', copyFrom: 'r0' }]
		]);
	});

	test('renameRole, deleteRole and setRolePermissions target the role by id', async () => {
		await permissionApi.renameRole('r1', 'Driver');
		await permissionApi.deleteRole('r2');
		await permissionApi.setRolePermissions('r3', ['vehicle.read']);

		expect(client.patch).toHaveBeenCalledWith('/roles/r1', { name: 'Driver' });
		expect(client.delete).toHaveBeenCalledWith('/roles/r2');
		expect(client.put).toHaveBeenCalledWith('/roles/r3/permissions', {
			permissions: ['vehicle.read']
		});
	});
});

describe('permissionApi per-person changes on a vehicle', () => {
	test('setOverride scopes the override to the vehicle and the person', async () => {
		await permissionApi.setOverride('v1', 'u1', 'expense.write', 'deny');

		expect(client.put).toHaveBeenCalledWith('/overrides', {
			userId: 'u1',
			scope: 'vehicle',
			scopeId: 'v1',
			permission: 'expense.write',
			effect: 'deny'
		});
	});

	test('clearOverride sends the same target and the permission as query fields', async () => {
		await permissionApi.clearOverride('v1', 'u1', 'expense.write');

		expect(split(client.delete.mock.calls[0]![0])).toEqual({
			path: '/overrides',
			query: { userId: 'u1', scope: 'vehicle', scopeId: 'v1', permission: 'expense.write' }
		});
	});

	test('addRole and removeRole assign on the vehicle, never server-wide', async () => {
		await permissionApi.addRole('v1', 'u1', 'r1');
		await permissionApi.removeRole('v1', 'u1', 'r1');

		expect(client.post).toHaveBeenCalledWith('/role-assignments', {
			userId: 'u1',
			roleId: 'r1',
			scopeId: 'v1'
		});
		expect(split(client.delete.mock.calls[0]![0])).toEqual({
			path: '/role-assignments',
			query: { userId: 'u1', roleId: 'r1', scopeId: 'v1' }
		});
	});

	test('a failed change reaches the caller', async () => {
		client.put.mockRejectedValue(new Error('403'));

		await expect(permissionApi.setOverride('v1', 'u1', 'expense.write', 'allow')).rejects.toThrow(
			'403'
		);
	});
});
