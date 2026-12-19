import { categoryShortLabel } from '#lib/constants/expense-categories.ts';
import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
import type { Expense, Vehicle, VehicleType } from '#lib/types/index.ts';
import { m } from '#lib/paraglide/messages.js';

export const deleteTitle = (): string => m.exp_delete_title();

export function expenseName(
	expense: Pick<Expense, 'description' | 'category'>,
	vehicleType?: VehicleType
): string {
	return expense.description?.trim() || categoryShortLabel(expense.category, vehicleType);
}

export function deleteDescription(
	expense: Expense,
	vehicle: Vehicle | null | undefined,
	kind: 'single' | 'split' | 'insurance' = 'single'
): string {
	const day = formatDate(new Date(expense.date));
	const amount = kind === 'single' ? expense.amount : (expense.groupTotal ?? expense.amount);
	const parts = {
		name: expenseName(expense, vehicle?.vehicleType),
		amount: formatCurrency(amount, expense.currency),
		date: day
	};
	const lead =
		vehicle && kind === 'single'
			? m.exp_delete_lead_vehicle({ ...parts, vehicle: getVehicleDisplayName(vehicle) })
			: m.exp_delete_lead(parts);
	const scope =
		kind === 'insurance'
			? m.exp_delete_insurance()
			: kind === 'split'
				? m.exp_delete_split()
				: '';
	return [lead, scope, m.exp_delete_tail()].filter(Boolean).join(' ');
}
