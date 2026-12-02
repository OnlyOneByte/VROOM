import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';

export type AccountStatus = 'active' | 'disabled' | 'waiting';

export interface ServerAccount {
	id: string;
	email: string;
	displayName: string | null;
	roles: string[];
	status: AccountStatus;
	createdAt: string | null;
	lastSeenAt: string | null;
	vehicleCount: number;
	expenseCount: number;
	sharedVehicleCount: number;
	sessionCount: number;
	signInMethods: string[];
}

export const adminApi = {
	listAccounts(): Promise<ServerAccount[]> {
		return apiClient.get<ServerAccount[]>('/admin/users');
	},

	disable(id: string): Promise<void> {
		return apiClient.post<void>(`/admin/users/${id}/disable`);
	},

	enable(id: string): Promise<void> {
		return apiClient.post<void>(`/admin/users/${id}/enable`);
	},

	async endSessions(id: string): Promise<number> {
		return (await apiClient.post<{ ended: number }>(`/admin/users/${id}/sessions/end`)).ended;
	},

	async addServerRole(userId: string, roleId: string): Promise<void> {
		await apiClient.post('/role-assignments', { userId, roleId });
	},

	async removeServerRole(userId: string, roleId: string): Promise<void> {
		await apiClient.delete(`/role-assignments${buildQueryString({ userId, roleId })}`);
	}
};
