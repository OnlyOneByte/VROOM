export type VehicleRule = readonly [actions: string, subject: string, ...rest: unknown[]];

type RuledVehicle = { rules?: readonly VehicleRule[]; sharedAccess?: unknown } | null | undefined;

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

type Entry = {
	vehicleId: string;
	ownEntry?: boolean;
	groupId?: string;
	groupTotal?: number;
	amount?: number;
};

export function mayDeleteExpenses(
	vehicles: readonly ({ id: string } & NonNullable<RuledVehicle>)[],
	entries: readonly Entry[]
): boolean {
	return (
		entries.length > 0 &&
		entries.every(entry =>
			canOnVehicle(
				vehicles.find(vehicle => vehicle.id === entry.vehicleId),
				'vehicle.expense.delete',
				entry.ownEntry ? 'own' : 'other'
			)
		)
	);
}

export function spansOtherCars(entry: Entry): boolean {
	return (
		!!entry.groupId &&
		entry.groupTotal !== undefined &&
		Math.abs(entry.groupTotal - (entry.amount ?? 0)) > 0.005
	);
}

export function seesFinancials(vehicle: RuledVehicle): boolean {
	return FINANCIAL_READS.every(permission => canOnVehicle(vehicle, permission));
}
