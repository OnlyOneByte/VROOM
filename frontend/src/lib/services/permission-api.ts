import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';

export interface PermissionDescriptor {
	id: string;
	label: string;
	scope: 'server' | 'account' | 'vehicle';
	grantable: boolean;
	implies?: string[];
	sensitive?: boolean;
}

export interface VehicleRole {
	id: string;
	key: string | null;
	name: string;
	builtIn: boolean;
	permissions: string[];
}

export interface CountedRole extends VehicleRole {
	holders: number;
}

export type OverrideEffect = 'allow' | 'deny';

export interface VehiclePerson {
	userId: string;
	displayName: string | null;
	owner: boolean;
	you: boolean;
	roles: { id: string; key: string | null; name: string; builtIn: boolean }[];
	overrides: { permission: string; effect: OverrideEffect }[];
	permissions: { permission: string; via: 'owner' | 'override' | 'role'; roleIds: string[] }[];
}

const target = (vehicleId: string, userId: string) => ({
	userId,
	scope: 'vehicle' as const,
	scopeId: vehicleId
});

export const permissionApi = {
	async descriptors(): Promise<PermissionDescriptor[]> {
		return (await apiClient.get<{ permissions: PermissionDescriptor[] }>('/auth/capabilities'))
			.permissions;
	},

	async capabilities(): Promise<{
		permissions: PermissionDescriptor[];
		roles: { key: string; name: string; scope: string; permissions: string[] }[];
	}> {
		return apiClient.get('/auth/capabilities');
	},

	async vehicleRoles(): Promise<VehicleRole[]> {
		return apiClient.get<VehicleRole[]>(`/roles${buildQueryString({ scope: 'vehicle' })}`);
	},

	async roles(scope: 'server' | 'vehicle'): Promise<CountedRole[]> {
		return apiClient.get<CountedRole[]>(`/roles${buildQueryString({ scope })}`);
	},

	async createRole(scope: 'server' | 'vehicle', name: string, copyFrom?: string) {
		return apiClient.post<VehicleRole>('/roles', {
			scope,
			name,
			...(copyFrom ? { copyFrom } : {})
		});
	},

	async renameRole(roleId: string, name: string) {
		await apiClient.patch(`/roles/${roleId}`, { name });
	},

	async deleteRole(roleId: string) {
		await apiClient.delete(`/roles/${roleId}`);
	},

	async setRolePermissions(roleId: string, permissions: string[]) {
		await apiClient.put(`/roles/${roleId}/permissions`, { permissions });
	},

	async people(vehicleId: string): Promise<VehiclePerson[]> {
		return apiClient.get<VehiclePerson[]>(`/vehicles/${vehicleId}/people`);
	},

	async setOverride(vehicleId: string, userId: string, permission: string, effect: OverrideEffect) {
		await apiClient.put('/overrides', { ...target(vehicleId, userId), permission, effect });
	},

	async clearOverride(vehicleId: string, userId: string, permission: string) {
		await apiClient.delete(
			`/overrides${buildQueryString({ ...target(vehicleId, userId), permission })}`
		);
	},

	async addRole(vehicleId: string, userId: string, roleId: string) {
		await apiClient.post('/role-assignments', { userId, roleId, scopeId: vehicleId });
	},

	async removeRole(vehicleId: string, userId: string, roleId: string) {
		await apiClient.delete(
			`/role-assignments${buildQueryString({ userId, roleId, scopeId: vehicleId })}`
		);
	}
};
