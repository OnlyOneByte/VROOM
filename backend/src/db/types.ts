export const EXPENSE_CATEGORIES = [
  'fuel',
  'maintenance',
  'financial',
  'regulatory',
  'enhancement',
  'misc',
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const VEHICLE_TYPES = ['gas', 'electric', 'hybrid'] as const;

export const VEHICLE_KINDS = ['car', 'motorcycle', 'van', 'truck', 'rv', 'other'] as const;

export type VehicleKind = (typeof VEHICLE_KINDS)[number];

export function isVehicleKind(value: unknown): value is VehicleKind {
  return typeof value === 'string' && (VEHICLE_KINDS as readonly string[]).includes(value);
}

export type PaymentFrequency = 'monthly' | 'bi-weekly' | 'weekly' | 'custom';

export type SplitConfig =
  | { method: 'even'; vehicleIds: string[] }
  | { method: 'absolute'; allocations: { vehicleId: string; amount: number }[] }
  | { method: 'percentage'; allocations: { vehicleId: string; percentage: number }[] };

export const ELECTRIC_FUEL_TYPES = [
  'Electric',
  'Level 1 (Home)',
  'Level 2 (AC)',
  'DC Fast Charging',
] as const;

export const CHARGER_TYPES = ['home', 'workplace', 'public_l2', 'dc_fast'] as const;
export type ChargerType = (typeof CHARGER_TYPES)[number];

export const LOCATION_PRECISIONS = ['exact', 'approx', 'city'] as const;
export type LocationPrecision = (typeof LOCATION_PRECISIONS)[number];

export const SHARE_NOTIFICATION_KINDS = [
  'invited',
  'accepted',
  'role_changed',
  'removed',
  'transfer_offered',
  'transfer_declined',
  'transfer_cancelled',
  'transfer_accepted',
] as const;

export const TRANSFER_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'cancelled',
  'expired',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_REMINDER_MODES = ['copy', 'remove'] as const;

export const COVERAGE_CODES = [
  'bi',
  'pd',
  'csl',
  'um_bi',
  'um_pd',
  'uim',
  'medpay',
  'pip',
  'collision',
  'comprehensive',
  'glass',
  'rental',
  'roadside',
  'gap',
  'custom_equipment',
  'rideshare',
  'other',
] as const;
export type CoverageCode = (typeof COVERAGE_CODES)[number];

export const PAYMENT_PLANS = ['full', 'monthly', 'quarterly', 'two_pay', 'other'] as const;
export type PaymentPlan = (typeof PAYMENT_PLANS)[number];

export const TERM_STATUSES = ['active', 'cancelled'] as const;
export type TermStatus = (typeof TERM_STATUSES)[number];

export const CHECKIN_KINDS = ['manual', 'auto', 'resume', 'end'] as const;
export type CheckinKind = (typeof CHECKIN_KINDS)[number];

export interface CheckinSettings {
  intervalMin: number;
  distanceM: number;
  wakeLock: boolean;
}

export const DEFAULT_CHECKIN_SETTINGS: CheckinSettings = {
  intervalMin: 5,
  distanceM: 1000,
  wakeLock: false,
};

export const CHECKIN_LIMITS = {
  intervalMin: { min: 1, max: 60 },
  distanceM: { min: 100, max: 10_000 },
} as const;

export function isElectricFuelType(fuelType: string | null): boolean {
  return (
    fuelType !== null &&
    ELECTRIC_FUEL_TYPES.includes(fuelType as (typeof ELECTRIC_FUEL_TYPES)[number])
  );
}
