import type { Expense, ExpenseCategory, UnitPreferences, Vehicle } from '#lib/types/index.ts';
import {
	categoryLabels,
	compareExpenseRows,
	type SortDirection,
	type SortableRow
} from '#lib/utils/expense-helpers.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
import {
	formatDate,
	formatDateWith,
	formatNumber,
	formatNumberUpTo,
	fromMinor,
	toMinor
} from '#lib/utils/formatters.ts';
import {
	getChargeUnitLabel,
	getDistanceUnitLabel,
	getVolumeUnitLabel,
	isElectricFuelType
} from '#lib/utils/units.ts';

export function sharedCurrency(
	vehicleIds: Iterable<string>,
	vehicleMap: ReadonlyMap<string, Vehicle>
): string | undefined {
	const currencies = [...vehicleIds].map(id => vehicleMap.get(id)?.ownerCurrency);
	const first = currencies[0];
	return currencies.every(c => c === first) ? first : undefined;
}

export function rowDate(date: string | Date, underMonth: boolean): string {
	const day = new Date(date);
	return underMonth ? formatDateWith(day, { month: 'short', day: 'numeric' }) : formatDate(day);
}

export function fillLabel(expense: Expense, units: UnitPreferences): string | null {
	if (expense.category !== 'fuel') return null;
	if (isElectricFuelType(expense.fuelType) && expense.charge) {
		return `${formatNumberUpTo(expense.charge, 2)} ${getChargeUnitLabel(units.chargeUnit, true)}`;
	}
	if (expense.volume) {
		return `${formatNumberUpTo(expense.volume, 2)} ${getVolumeUnitLabel(units.volumeUnit, true)}`;
	}
	return null;
}

export function odometerLabel(expense: Expense, units: UnitPreferences): string | null {
	if (expense.mileage == null) return null;
	return `${formatNumber(expense.mileage, 0)} ${getDistanceUnitLabel(units.distanceUnit, true)}`;
}

export interface ExpenseRow {
	type: 'standalone';
	expense: Expense;
}

export interface GroupRow {
	type: 'group';
	groupId: string;
	totalAmount: number;
	category: ExpenseCategory;
	date: string;
	description: string | undefined;
	tags: string[];
	vehicleNames: string[];
	children: Expense[];
}

export type DisplayRow = ExpenseRow | GroupRow;

export type SortField = 'date' | 'amount';

interface SortOptions {
	sortBy: SortField;
	sortOrder: SortDirection;
}

export interface VisibleExpenseOptions extends SortOptions {
	sortLocally: boolean;
}

export function visibleExpenses(
	expenses: readonly Expense[],
	options: VisibleExpenseOptions
): Expense[] {
	const shown = [...expenses];
	if (!options.sortLocally) return shown;

	shown.sort((a, b) => compareExpenseRows(a, b, options.sortBy, options.sortOrder));
	return shown;
}

export function buildDisplayRows(
	expenses: readonly Expense[],
	vehicleMap: ReadonlyMap<string, Vehicle>,
	sort: SortOptions
): DisplayRow[] {
	const grouped = new Map<string, Expense[]>();
	const standalone: Expense[] = [];

	for (const expense of expenses) {
		if (expense.groupId) {
			const existing = grouped.get(expense.groupId);
			if (existing) {
				existing.push(expense);
			} else {
				grouped.set(expense.groupId, [expense]);
			}
		} else {
			standalone.push(expense);
		}
	}

	const rows: DisplayRow[] = [];

	for (const expense of standalone) {
		rows.push({ type: 'standalone' as const, expense });
	}

	for (const [groupId, children] of grouped) {
		const first = children[0];
		if (!first) continue;
		const currency = sharedCurrency(
			children.map(c => c.vehicleId),
			vehicleMap
		);
		const totalAmount = fromMinor(
			children.reduce((sum, c) => sum + toMinor(c.amount, currency), 0),
			currency
		);

		const vehicleNameSet = new Set<string>();
		for (const child of children) {
			const v = vehicleMap.get(child.vehicleId);
			if (v) vehicleNameSet.add(getVehicleDisplayName(v));
		}
		rows.push({
			type: 'group' as const,
			groupId,
			totalAmount,
			category: first.category,
			date: first.date,
			description: first.description,
			tags: first.tags || [],
			vehicleNames: [...vehicleNameSet],
			children
		});
	}

	rows.sort((a, b) => {
		const rowA: SortableRow =
			a.type === 'standalone'
				? a.expense
				: { id: a.children[0]?.id ?? a.groupId, date: a.date, amount: a.totalAmount };
		const rowB: SortableRow =
			b.type === 'standalone'
				? b.expense
				: { id: b.children[0]?.id ?? b.groupId, date: b.date, amount: b.totalAmount };
		return compareExpenseRows(rowA, rowB, sort.sortBy, sort.sortOrder);
	});

	return rows;
}

export function rowKey(row: DisplayRow): string {
	return row.type === 'standalone' ? row.expense.id : row.groupId;
}

export function tagsBesideCategory(
	tags: string[] | undefined,
	category: ExpenseCategory
): string[] {
	const repeats = new Set([category.toLowerCase(), categoryLabels[category].toLowerCase()]);
	return (tags ?? []).filter(tag => !repeats.has(tag.trim().toLowerCase()));
}

export function rowTitle(
	description: string | undefined | null,
	category: ExpenseCategory
): { title: string; categoryInMeta: boolean } {
	const text = description?.trim();
	return text
		? { title: text, categoryInMeta: true }
		: { title: categoryLabels[category], categoryInMeta: false };
}

export function rowMonth(row: DisplayRow): string {
	const date = new Date(row.type === 'standalone' ? row.expense.date : row.date);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthSections(rows: DisplayRow[]): Array<{ month: string; rows: DisplayRow[] }> {
	const sections: Array<{ month: string; rows: DisplayRow[] }> = [];
	for (const row of rows) {
		const month = rowMonth(row);
		const last = sections.at(-1);
		if (last?.month === month) last.rows.push(row);
		else sections.push({ month, rows: [row] });
	}
	return sections;
}

export function monthLabel(month: string): string {
	const [year, monthNumber] = month.split('-').map(Number);
	return formatDateWith(new Date(year ?? 1970, (monthNumber ?? 1) - 1, 1), {
		month: 'long',
		year: 'numeric'
	});
}

export function addedByFormerMember(
	entries: readonly Pick<Expense, 'createdByDeletedAt'>[]
): boolean {
	return entries.some(entry => !!entry.createdByDeletedAt);
}
