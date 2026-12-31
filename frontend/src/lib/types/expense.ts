import { m } from '#lib/paraglide/messages.js';
import type { ExpenseCategory } from '#lib/constants/expense-categories.ts';
import type { LocationPrecision } from './settings.js';

export type { ExpenseCategory };

export const CHARGER_TYPES = ['home', 'workplace', 'public_l2', 'dc_fast'] as const;
export type ChargerType = (typeof CHARGER_TYPES)[number];
export const CHARGER_TYPE_LABELS: Record<ChargerType, string> = {
	get home() {
		return m.expf_charger_home();
	},
	get workplace() {
		return m.expf_charger_workplace();
	},
	get public_l2() {
		return m.expf_charger_public_l2();
	},
	get dc_fast() {
		return m.expf_charger_dc_fast();
	}
};

export const COMMON_EXPENSE_TAGS = [
	'fuel',
	'tolls',
	'parking',
	'maintenance',
	'repairs',
	'tires',
	'oil-change',
	'insurance',
	'loan-payment',
	'registration',
	'inspection',
	'emissions',
	'tickets',
	'modifications',
	'accessories',
	'detailing',
	'car-wash',
	'wax',
	'interior-cleaning',
	'emergency',
	'routine'
] as const;

export type SplitConfig =
	| { method: 'even'; vehicleIds: string[] }
	| { method: 'absolute'; allocations: Array<{ vehicleId: string; amount: number }> }
	| { method: 'percentage'; allocations: Array<{ vehicleId: string; percentage: number }> };

export interface Expense {
	id: string;
	vehicleId: string;
	userId: string;
	tags: string[];
	canEdit?: boolean;
	canDelete?: boolean;
	canEditLocation?: boolean;
	category: ExpenseCategory;
	amount: number;
	currency?: string;
	date: string;
	mileage?: number;
	volume?: number;
	charge?: number;
	fuelType?: string;
	chargerType?: ChargerType | null;
	description?: string;
	location?: string;
	latE6?: number | null;
	lngE6?: number | null;
	locPrecision?: LocationPrecision | null;
	missedFillup?: boolean;
	sourceType?: string;
	sourceId?: string;
	groupId?: string;
	groupTotal?: number;
	splitMethod?: string;
	paidByDriverId?: string | null;
	createdByDeletedAt?: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface SplitExpenseGroup {
	siblings: Expense[];
	groupId: string;
	groupTotal: number;
	splitMethod: string;
}

export interface ExpenseSummary {
	totalAmount: number;
	expenseCount: number;
	monthlyAverage: number;
	recentAmount: number;
	categoryBreakdown: Array<{ category: string; amount: number; count: number }>;
	monthlyTrend: Array<{ period: string; amount: number; count: number }>;
	costBuckets: ExpenseCostBuckets;
	currency?: string;
}

export interface CostBucketTotals {
	ownershipTotal: number;
	runningTotal: number;
}

export interface ExpenseCostBuckets extends CostBucketTotals {
	previous: CostBucketTotals | null;
	byVehicle: Array<CostBucketTotals & { vehicleId: string; previous: CostBucketTotals | null }>;
}

export interface ExpenseCountResponse {
	expenseCount: number;
}

export interface BackendExpenseResponse {
	id: string;
	vehicleId: string;
	userId: string;
	tags: string[] | null;
	canEdit?: boolean;
	canDelete?: boolean;
	canEditLocation?: boolean;
	category: string;
	expenseAmount: number;
	date: string;
	mileage?: number;
	volume?: number;
	fuelType?: string | null;
	chargerType?: ChargerType | null;
	description?: string | null;
	location?: string | null;
	latE6?: number | null;
	lngE6?: number | null;
	locPrecision?: LocationPrecision | null;
	missedFillup?: boolean;
	paidByDriverId?: string | null;
	createdByDeletedAt?: string | null;
	sourceType?: string | null;
	sourceId?: string | null;
	groupId?: string;
	groupTotal?: number;
	splitMethod?: string;
	clientId?: string | null;
	createdAt: string;
	updatedAt: string;
}
