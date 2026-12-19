import Coffee from '@lucide/svelte/icons/coffee';
import CreditCard from '@lucide/svelte/icons/credit-card';
import FileText from '@lucide/svelte/icons/file-text';
import Fuel from '@lucide/svelte/icons/fuel';
import Sparkles from '@lucide/svelte/icons/sparkles';
import Wrench from '@lucide/svelte/icons/wrench';
import type { VehicleType } from '#lib/types/vehicle.ts';
import { m } from '#lib/paraglide/messages.js';

export const EXPENSE_CATEGORIES = [
	'fuel',
	'maintenance',
	'financial',
	'regulatory',
	'enhancement',
	'misc'
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export type CategoryColorToken =
	'chart-1' | 'chart-2' | 'chart-3' | 'chart-4' | 'chart-5' | 'neutral';

interface ExpenseCategoryInfo {
	label: string;
	shortLabel: string;
	description: string;
	colorToken: CategoryColorToken;
	icon: typeof Fuel;
}

export const EXPENSE_CATEGORY_INFO: Record<ExpenseCategory, ExpenseCategoryInfo> = {
	fuel: {
		get label() {
			return m.cat_fuel();
		},
		get shortLabel() {
			return m.cat_fuel_short();
		},
		get description() {
			return m.cat_fuel_desc();
		},
		colorToken: 'chart-1',
		icon: Fuel
	},
	maintenance: {
		get label() {
			return m.cat_maintenance();
		},
		get shortLabel() {
			return m.cat_maintenance();
		},
		get description() {
			return m.cat_maintenance_desc();
		},
		colorToken: 'chart-2',
		icon: Wrench
	},
	financial: {
		get label() {
			return m.cat_financial();
		},
		get shortLabel() {
			return m.cat_financial();
		},
		get description() {
			return m.cat_financial_desc();
		},
		colorToken: 'chart-3',
		icon: CreditCard
	},
	regulatory: {
		get label() {
			return m.cat_regulatory();
		},
		get shortLabel() {
			return m.cat_regulatory();
		},
		get description() {
			return m.cat_regulatory_desc();
		},
		colorToken: 'chart-4',
		icon: FileText
	},
	enhancement: {
		get label() {
			return m.cat_enhancement();
		},
		get shortLabel() {
			return m.cat_enhancement();
		},
		get description() {
			return m.cat_enhancement_desc();
		},
		colorToken: 'chart-5',
		icon: Sparkles
	},
	misc: {
		get label() {
			return m.cat_misc();
		},
		get shortLabel() {
			return m.cat_misc();
		},
		get description() {
			return m.cat_misc_desc();
		},
		colorToken: 'neutral',
		icon: Coffee
	}
};

export function categoryShortLabel(category: ExpenseCategory, vehicleType?: VehicleType): string {
	return category === 'fuel' && vehicleType === 'electric'
		? m.cat_charging()
		: EXPENSE_CATEGORY_INFO[category].shortLabel;
}

export function mapExpenseCategories<T>(
	pick: (info: ExpenseCategoryInfo, category: ExpenseCategory) => T
): Record<ExpenseCategory, T> {
	return Object.fromEntries(
		EXPENSE_CATEGORIES.map(category => [category, pick(EXPENSE_CATEGORY_INFO[category], category)])
	) as Record<ExpenseCategory, T>;
}

export function mapCategoryText(
	pick: (info: ExpenseCategoryInfo) => string
): Record<ExpenseCategory, string> {
	const text = {} as Record<ExpenseCategory, string>;
	for (const category of EXPENSE_CATEGORIES) {
		Object.defineProperty(text, category, {
			get: () => pick(EXPENSE_CATEGORY_INFO[category]),
			enumerable: true
		});
	}
	return text;
}
