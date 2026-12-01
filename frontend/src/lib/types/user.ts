export interface User {
	id: string;
	email: string;
	displayName: string;
	createdAt: string;
	updatedAt: string;
	pendingApproval?: boolean;
	setupPending?: boolean;
	demo?: boolean;
}

export interface LinkedAuthProvider {
	id: string;
	providerType: string;
	displayName: string;
	email: string;
	avatarUrl?: string;
	createdAt: string;
}
