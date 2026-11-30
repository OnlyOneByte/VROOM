export type ShareLevel = 'viewer' | 'editor' | 'co_owner';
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
	vehicleId: string;
	kind: 'invited' | 'accepted' | 'role_changed' | 'removed';
	isRead: boolean;
	title: string;
	body: string;
	url: string | null;
	createdAt: string;
}

export interface SharedAccess {
	level: ShareLevel;
	sharedBy: string;
	seesFinancials?: boolean;
	writesTrips?: boolean;
	shareId?: string;
}
