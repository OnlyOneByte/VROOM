import type { VehicleRule } from '#lib/utils/vehicle-rules.ts';
import type { SharedAccess } from './share.js';
import type { UnitPreferences } from './settings.js';

export type VehicleType = 'gas' | 'electric' | 'hybrid';

export const VEHICLE_KINDS = ['car', 'motorcycle', 'van', 'truck', 'rv', 'other'] as const;

export type VehicleKind = (typeof VEHICLE_KINDS)[number];

export interface Vehicle {
	id: string;
	userId?: string;
	make: string;
	model: string;
	year: number;
	vehicleType: VehicleType;
	vehicleKind?: VehicleKind;
	catalogModelId?: string | null;
	trackFuel: boolean;
	trackCharging: boolean;
	licensePlate?: string;
	nickname?: string;
	vin?: string;
	initialMileage?: number;
	purchasePrice?: number;
	purchaseDate?: string;
	archivedAt?: string | null;
	soldAt?: string | null;
	salePrice?: number | null;
	archiveNote?: string | null;
	financing?: VehicleFinancing;
	unitPreferences?: UnitPreferences;
	sharedAccess?: SharedAccess;
	ownerCurrency?: string;
	carShareEnabled?: boolean;
	carShare?: { enabled: boolean; manage: boolean; record: boolean };
	rules?: VehicleRule[];
	createdAt: string;
	updatedAt: string;
}

export interface UpdateVehicleRequest {
	make?: string;
	model?: string;
	year?: number;
	vehicleType?: VehicleType;
	vehicleKind?: VehicleKind;
	catalogModelId?: string | null;
	trackFuel?: boolean;
	trackCharging?: boolean;
	licensePlate?: string | null;
	nickname?: string | null;
	vin?: string | null;
	initialMileage?: number | null;
	purchasePrice?: number | null;
	purchaseDate?: string | null;
	unitPreferences?: Partial<UnitPreferences>;
	confirmUnitChange?: boolean;
	expectedUpdatedAt?: string;
}

export interface ArchiveVehicleRequest {
	soldAt?: string | null;
	salePrice?: number | null;
	note?: string | null;
}

export type InterestMethod = 'monthly' | 'daily_simple';

export interface VehicleFinancing {
	id: string;
	vehicleId: string;
	financingType: 'loan' | 'lease' | 'own';
	provider: string;
	originalAmount: number;
	apr?: number;
	termMonths: number;
	startDate: string;
	paymentAmount: number;
	paymentFrequency: 'monthly' | 'bi-weekly' | 'weekly' | 'custom';
	paymentDayOfMonth?: number;
	paymentDayOfWeek?: number;
	residualValue?: number;
	mileageLimit?: number;
	excessMileageFee?: number;
	interestMethod?: InterestMethod;
	firstPaymentDate?: string | null;
	isActive: boolean;
	endDate?: string;
	computedBalance?: number;
	eligibleForPayoff?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface VehicleStats {
	period: '7d' | '30d' | '90d' | '1y' | 'all';
	totalMileage: number;
	currentMileage: number | null;
	currentOdometer: number | null;
	totalFuelConsumed: number;
	totalChargeConsumed: number;
	averageMpg: number | null;
	averageMilesPerKwh: number | null;
	totalFuelCost: number;
	totalChargeCost: number;
	costPerMile: number | null;
	fuelExpenseCount: number;
	chargeExpenseCount: number;
}
