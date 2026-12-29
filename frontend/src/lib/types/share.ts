export const SHARE_LEVELS = ['viewer', 'editor', 'co_owner'] as const;
export type ShareLevel = (typeof SHARE_LEVELS)[number];
type ShareStatus = 'pending' | 'accepted' | 'declined' | 'revoked';

export interface VehicleShare {
	id: string;
	vehicleId: string;
	ownerId: string;
	sharedWithId: string | null;
	level: ShareLevel;
	status: ShareStatus;
	expiresAt?: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface GrantedShare extends VehicleShare {
	sharedWithEmail: string | null;
	sharedWithName: string | null;
	expired?: boolean;
	photoBytes?: number;
	photoCapBytes?: number;
	showsFinancials?: boolean;
	financialsViaRole?: boolean;
	managesAccess?: boolean;
}

export interface CreateShareRequest {
	vehicleId: string;
	email: string;
	level: ShareLevel;
	showFinancials?: boolean;
}

export interface ReceivedShare extends VehicleShare {
	vehicleName: string;
	sharedBy: string;
}

export interface ShareNotification {
	id: string;
	vehicleId: string | null;
	kind:
		| 'invited'
		| 'accepted'
		| 'role_changed'
		| 'removed'
		| 'transfer_offered'
		| 'transfer_declined'
		| 'transfer_cancelled'
		| 'transfer_accepted'
		| 'storage_needed';
	isRead: boolean;
	title: string;
	body: string;
	url: string | null;
	createdAt: string;
}

export interface SharedAccess {
	level: ShareLevel;
	sharedBy: string;
	shareId?: string;
}
