import { apiClient } from './api-client';
import { buildQueryString } from './api-utils';

export type AccountStatus = 'active' | 'disabled' | 'waiting';

export interface ServerAccount {
	id: string;
	email: string;
	displayName: string | null;
	roles: string[];
	admin: boolean;
	status: AccountStatus;
	createdAt: string | null;
	lastSeenAt: string | null;
	vehicleCount: number;
	expenseCount: number;
	sharedVehicleCount: number;
	sessionCount: number;
	signInMethods: string[];
}

export interface PersonOnCar {
	id: string;
	name: string;
}

export interface SharedCarToResolve {
	id: string;
	name: string;
	addedAt: number | null;
	people: number;
	invites: number;
	sharedWith: PersonOnCar[];
	offeredTo: string | null;
	archived: boolean;
}

export interface AdminDeletionPreview {
	graceDays: number;
	dueAt: number | null;
	sharedVehicleCount: number;
	removes: {
		vehicles: number;
		expenses: number;
		photos: number;
		trips: number;
		insurancePolicies: number;
	};
	sharedCars: SharedCarToResolve[];
}

export interface AdminScheduledDeletion {
	id: string;
	requestedAt: number;
	dueAt: number;
}

function deletionPath(id: string): string {
	return `/admin/users/${encodeURIComponent(id)}/deletion`;
}

export interface AuditEvent {
	id: string;
	occurredAt: number;
	actorUserId: string | null;
	actorKind: 'user' | 'system' | 'recovery';
	actorName: string | null;
	action: string;
	targetType: string | null;
	targetId: string | null;
	targetName: string | null;
	details: Record<string, unknown> | null;
}

export interface AuditQuery {
	action?: string;
	actor?: string;
	until?: number;
	before?: string;
}

export interface ServerHealth {
	version: string;
	uptimeSeconds: number;
	database: 'sqlite' | 'postgres';
	signIn: { id: string; displayName: string }[];
	providers: { domain: string; type: string; label: string; status: string; n: number }[];
	jobs: { name: string; running: boolean; lastRunAt: string | null; lastOk: boolean | null }[];
}

export type EnvState = 'set' | 'not_set' | 'on' | 'off';

export interface ServerFeatures {
	communityStats: { mode: 'off' | 'local'; locked: boolean };
	communityCollector: { enabled: boolean; url: string | null };
	demoGarage: { enabled: boolean; locked: boolean };
}

export interface FeaturesChange {
	communityStats?: 'off' | 'local';
	communityCollector?: boolean;
	communityCollectorUrl?: string | null;
	demoGarage?: boolean;
}

export interface PrivateNetworkList {
	locked: boolean;
	lockedBy?: string | null;
	narrowed: boolean;
	entries?: string[];
}

export interface ServerAiSettings {
	llmProviderId: string | null;
	visionProviderId: string | null;
	monthlyCap: number;
	defaultMonthlyCap: number;
	allowed: boolean;
}

export type ServerAiChange = Partial<
	Pick<ServerAiSettings, 'llmProviderId' | 'visionProviderId' | 'monthlyCap'>
>;

export interface ServerSettingsView {
	environment: { name: string; state: EnvState }[];
	features: ServerFeatures;
	privateNetwork: PrivateNetworkList;
	ai: ServerAiSettings;
}

export const adminApi = {
	health(): Promise<ServerHealth> {
		return apiClient.get<ServerHealth>('/admin/health');
	},

	serverSettings(): Promise<ServerSettingsView> {
		return apiClient.get<ServerSettingsView>('/admin/server-settings');
	},

	changeFeatures(change: FeaturesChange): Promise<ServerSettingsView> {
		return apiClient.put<ServerSettingsView>('/admin/server-settings', change);
	},

	changePrivateNetwork(entries: string[] | null): Promise<ServerSettingsView> {
		return apiClient.put<ServerSettingsView>('/admin/server-settings/private-network', {
			entries
		});
	},

	changeServerAi(change: ServerAiChange): Promise<ServerSettingsView> {
		return apiClient.put<ServerSettingsView>('/admin/server-settings/ai', change);
	},

	listAccounts(): Promise<ServerAccount[]> {
		return apiClient.get<ServerAccount[]>('/admin/users');
	},

	listAudit(query: AuditQuery): Promise<{ events: AuditEvent[]; next: string | null }> {
		return apiClient.get(`/admin/audit${buildQueryString({ ...query })}`);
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
	},

	deletionPreview(id: string): Promise<AdminDeletionPreview> {
		return apiClient.get<AdminDeletionPreview>(deletionPath(id));
	},

	scheduleDeletion(id: string, confirm: string): Promise<AdminScheduledDeletion> {
		return apiClient.post<AdminScheduledDeletion>(deletionPath(id), { confirm });
	},

	async handOverCar(id: string, vehicleId: string, toUserId: string): Promise<void> {
		await apiClient.post(`${deletionPath(id)}/hand-over`, { vehicleId, toUserId });
	},

	async deleteCar(id: string, vehicleId: string): Promise<void> {
		await apiClient.delete(`${deletionPath(id)}/car${buildQueryString({ vehicleId })}`);
	}
};
