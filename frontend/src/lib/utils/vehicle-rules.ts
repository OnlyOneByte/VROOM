export type VehicleRule = readonly [actions: string, subject: string, ...rest: unknown[]];

export type RuledVehicle =
	{ rules?: readonly VehicleRule[]; sharedAccess?: unknown } | null | undefined;

export const FINANCIAL_READS = ['vehicle.financing.read', 'vehicle.insurance.read'] as const;

function ruled(rules: readonly VehicleRule[], permission: string): boolean {
	let allowed = false;
	for (const [actions, , , inverted] of rules) {
		if (!actions.split(',').includes(permission)) continue;
		allowed = inverted !== 1;
	}
	return allowed;
}

export function canOnVehicle(
	vehicle: RuledVehicle,
	permission: string,
	entry?: 'own' | 'other'
): boolean {
	if (!vehicle) return false;
	if (!vehicle.rules) return !vehicle.sharedAccess;
	if (permission.endsWith('.delete_own') && entry === 'other') return false;
	if (ruled(vehicle.rules, permission)) return true;
	return (
		entry === 'own' && permission.endsWith('.delete') && ruled(vehicle.rules, `${permission}_own`)
	);
}

export function logsExpensesOn(vehicle: NonNullable<RuledVehicle>): boolean {
	return !vehicle.sharedAccess || canOnVehicle(vehicle, 'vehicle.expense.write');
}

export function seesFinancials(vehicle: RuledVehicle): boolean {
	return FINANCIAL_READS.every(permission => canOnVehicle(vehicle, permission));
}
