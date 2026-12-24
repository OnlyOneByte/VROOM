import type { Locale } from '#lib/paraglide/runtime.js';
import type { FormCapability } from '#lib/stores/provider-catalog.svelte.ts';

export type VolumeUnit = 'gallons_us' | 'gallons_uk' | 'liters';
export type ChargeUnit = 'kwh';
export type DistanceUnit = 'miles' | 'kilometers';

export interface UnitPreferences {
	distanceUnit: DistanceUnit;
	volumeUnit: VolumeUnit;
	chargeUnit: ChargeUnit;
}

export type UnitsMetadata = UnitPreferences;

export type PhotoCategory =
	'vehicle_photos' | 'expense_receipts' | 'insurance_docs' | 'odometer_readings';

export interface CategorySetting {
	enabled: boolean;
	folderPath: string;
}

export interface StorageConfig {
	defaults: Record<PhotoCategory, string | null>;
	providerCategories: Record<string, Record<PhotoCategory, CategorySetting>>;
}

export interface ProviderBackupSettings {
	enabled: boolean;
	folderPath: string;
	retentionCount: number;
	lastBackupAt?: string;
	backupWarning?: string;
	includePhotos?: boolean;
	sheetsSyncEnabled?: boolean;
	sheetsSpreadsheetId?: string;
	sheetsAutoPausedAt?: string;
}

export interface BackupConfig {
	providers: Record<string, ProviderBackupSettings>;
}

export interface BackupFileInfo {
	providerId: string;
	providerName: string;
	providerType: string;
	fileRef: string;
	fileName: string;
	size: number;
	createdTime: string;
	isLatest: boolean;
}

export interface ProviderBackupList {
	providerId: string;
	providerName: string;
	providerType: string;
	backups: BackupFileInfo[];
	error?: string;
}

export interface RestoreProviderInfo {
	providerId: string;
	providerType: string;
	displayName: string;
	accountEmail: string;
	sourceTypes: ('zip' | 'sheets')[];
}

export interface BackupOrchestratorResult {
	timestamp: string;
	status?: 'in_progress';
	skipped?: boolean;
	outcome: 'success' | 'partial' | 'failed' | 'noop';
	failedProviders: string[];
	results: Record<
		string,
		{
			success: boolean;
			message?: string;
			unusable?: boolean;
			capabilities: Record<
				string,
				{ success: boolean; message?: string; warning?: string; metadata?: Record<string, unknown> }
			>;
		}
	>;
}

export interface RestoreResult {
	success: boolean;
	preview?: Record<string, number>;
	merge?: { imported: Record<string, number>; kept: Record<string, number> };
	imported?: Record<string, number>;
	kept?: Record<string, number>;
	skipped?: { photos?: number; trips?: number; handedOverCars?: HandedOverCar[] };
	grants?: {
		reapplied: number;
		dropped: Array<{
			kind: 'role' | 'override';
			vehicleId: string;
			reason: RestoreDroppedReason;
		}>;
	};
	photos?: PhotoRestoreStatus;
}

export interface HandedOverCar {
	id: string;
	name: string;
}

export interface PhotoRestoreStatus {
	total: number;
	restored: number;
	failed: number;
	needStorage: number;
	finished: boolean;
}

export type RestoreDroppedReason =
	| 'vehicle_not_restored'
	| 'person_not_active'
	| 'granted_by_non_member'
	| 'role_not_assignable'
	| 'permission_not_grantable';

export interface AccountSyncStatus {
	backupEnabled: boolean;
	sheetsSyncEnabled: boolean;
	providerNeedsAttention: boolean;
	syncOnInactivity: boolean;
	syncInactivityMinutes: number;
	lastSyncDate: string | null;
	lastBackupDate: string | null;
	lastDataChangeDate: string | null;
	syncInProgress: boolean;
	lastActivity?: string;
}

export type ProviderDefaults = Partial<Record<FormCapability, string | null>>;

export interface UserSettings {
	userId: string;
	unitPreferences: UnitPreferences;
	currencyUnit: string;
	businessMileageRate?: number;
	themePreference?: string;
	language?: Locale | null;
	autoBackupEnabled: boolean;
	backupFrequency: 'daily' | 'weekly' | 'monthly';
	lastBackupDate?: string;
	syncOnInactivity?: boolean;
	syncInactivityMinutes?: number;
	lastSyncDate?: string;
	storageConfig?: StorageConfig | null;
	backupConfig?: BackupConfig | null;
	providerDefaults?: ProviderDefaults | null;
	communityStatsOptIn?: boolean;
	communityStatsConsentedAt?: string | null;
	communityRegion?: string | null;
	communityStatsMode?: CommunityStatsMode;
	communityStatsMinGroup?: number;
	backupPhotosAvailable?: boolean;
	locationEnabled?: boolean;
	locationConsentedAt?: string | null;
	locationPrecision?: LocationPrecision;
	locationAutoTag?: boolean;
	checkinSettings?: CheckinSettings;
	createdAt: string;
	updatedAt: string;
}

export interface UserSettingsResponse {
	userId: string;
	unitPreferences: UnitPreferences;
	currencyUnit: string;
	themePreference: string;
	language: Locale | null;
	businessMileageRate: number;
	autoBackupEnabled: boolean;
	backupFrequency: UserSettings['backupFrequency'];
	syncOnInactivity: boolean;
	syncInactivityMinutes: number;
	storageConfig: StorageConfig | null;
	backupConfig: BackupConfig | null;
	providerDefaults: ProviderDefaults | null;
	communityStatsOptIn: boolean;
	communityStatsConsentedAt: string | null;
	communityRegion: string | null;
	communityStatsMode: CommunityStatsMode;
	communityStatsMinGroup: number;
	backupPhotosAvailable: boolean;
	locationEnabled: boolean;
	locationConsentedAt: string | null;
	locationPrecision: LocationPrecision;
	locationAutoTag: boolean;
	locationRetentionDays: number | null;
	checkinSettings: CheckinSettings;
	createdAt: string;
	updatedAt: string;
}

export type LocationPrecision = 'exact' | 'approx' | 'city';

export interface CheckinSettings {
	intervalMin: number;
	distanceM: number;
	wakeLock: boolean;
}

export type LocationSettingsUpdate = Partial<
	Pick<
		UserSettings,
		'locationEnabled' | 'locationPrecision' | 'locationAutoTag' | 'checkinSettings'
	>
>;

export type CommunityStatsMode = 'off' | 'local';

export type CommunityStatsUpdate = Partial<
	Pick<UserSettings, 'communityStatsOptIn' | 'communityRegion'>
>;
