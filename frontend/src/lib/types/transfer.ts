export type TransferReminderMode = 'copy' | 'remove';

export interface TransferChoices {
	oldOwnerStays: boolean;
	copyRoles: boolean;
	reminders: TransferReminderMode;
	copyInsuranceCosts: boolean;
	copyPhotos: boolean;
}

export interface TransferOffer extends TransferChoices {
	id: string;
	vehicleId: string;
	vehicleName: string;
	direction: 'incoming' | 'outgoing';
	personName: string | null;
	toUserId?: string;
	expiresAt: string;
	createdAt: string | null;
	pendingInvites?: number;
}

export interface PhotoCopyStatus {
	transferId: string;
	vehicleId: string;
	vehicleName: string;
	direction: 'incoming' | 'outgoing';
	personName: string | null;
	copying: number;
	stuck: number;
}

export interface HandOverRules {
	photosNotCopied: 'delete' | 'keep';
	copiedOriginals: 'delete' | 'keep';
	pendingInvites: 'cancel' | 'move';
}

export interface TransferOverview {
	offers: TransferOffer[];
	photoCopies: PhotoCopyStatus[];
	rules: HandOverRules;
}

export interface TransferRequest extends TransferChoices {
	vehicleId: string;
	toUserId: string;
}
