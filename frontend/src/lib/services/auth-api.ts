import type { LinkedAuthProvider, User } from '#lib/types/index.ts';
import { apiClient } from '#lib/services/api-client.ts';
import type { SignupMode } from '#lib/services/signup-api.ts';
import { DELETION_CONFIRMATION } from '#lib/utils/account-deletion.ts';

export interface PublicSignupInfo {
	mode: SignupMode;
	domainRestricted: boolean;
}

export interface SignInSession {
	id: string;
	current: boolean;
	createdAt: number | null;
	lastSeenAt: number | null;
	device: string | null;
	network: string | null;
	signInMethod: string | null;
	installedApp: boolean;
}

export type AccountEventKind =
	| 'signed_in_new_browser'
	| 'method_linked'
	| 'method_unlinked'
	| 'session_ended'
	| 'other_sessions_ended'
	| 'account_disabled'
	| 'account_enabled'
	| 'signed_out_by_admin';

export interface AccountEvent {
	id: string;
	kind: AccountEventKind;
	occurredAt: number;
	device: string | null;
	network: string | null;
	signInMethod: string | null;
	count: number | null;
	session: { id: string; current: boolean } | null;
}

export interface DeletionSharedVehicle {
	id: string;
	name: string;
	people: number;
}

export interface DeletionPreview {
	graceDays: number;
	sharedVehicles: DeletionSharedVehicle[];
	sharedVehicleCount: number;
	purgeAt: number | null;
	removes: {
		vehicles: number;
		expenses: number;
		photos: number;
		trips: number;
		insurancePolicies: number;
	};
}

export interface ScheduledDeletion {
	requestedAt: number;
	purgeAt: number;
}

const deletionPath = (accountId?: string) =>
	accountId ? `/auth/deletion/accounts/${encodeURIComponent(accountId)}` : '/auth/deletion';

export const authApi = {
	getProviders(): Promise<{ id: string; displayName: string }[]> {
		return apiClient.get<{ id: string; displayName: string }[]>('/auth/providers');
	},

	getSignupInfo(): Promise<PublicSignupInfo> {
		return apiClient.get<PublicSignupInfo>('/auth/signup');
	},

	async isDemoAvailable(): Promise<boolean> {
		return (await apiClient.get<{ available: boolean }>('/auth/demo')).available;
	},

	startDemo(): Promise<{ session: { expiresAt: string } }> {
		return apiClient.post<{ session: { expiresAt: string } }>('/auth/demo');
	},

	updateProfile(data: { displayName: string }): Promise<{ user: User }> {
		return apiClient.patch<{ user: User }>('/auth/me', data);
	},

	getLinkedAccounts(): Promise<LinkedAuthProvider[]> {
		return apiClient.get<LinkedAuthProvider[]>('/auth/accounts');
	},

	unlinkAccount(id: string): Promise<void> {
		return apiClient.delete<void>(`/auth/accounts/${id}`);
	},

	getSessions(): Promise<SignInSession[]> {
		return apiClient.get<SignInSession[]>('/auth/sessions');
	},

	endSession(id: string): Promise<void> {
		return apiClient.delete<void>(`/auth/sessions/${encodeURIComponent(id)}`);
	},

	getAccountEvents(): Promise<AccountEvent[]> {
		return apiClient.get<AccountEvent[]>('/auth/events');
	},

	async endOtherSessions(): Promise<number> {
		return (await apiClient.delete<{ ended: number }>('/auth/sessions')).ended;
	},

	getDeletionPreview(accountId?: string): Promise<DeletionPreview> {
		return apiClient.get<DeletionPreview>(deletionPath(accountId));
	},

	scheduleDeletion(accountId?: string): Promise<ScheduledDeletion> {
		return apiClient.post<ScheduledDeletion>(deletionPath(accountId), {
			confirm: DELETION_CONFIRMATION
		});
	}
};
