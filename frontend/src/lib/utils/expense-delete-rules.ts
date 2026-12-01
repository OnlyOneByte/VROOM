import { canOnVehicle, type RuledVehicle } from './vehicle-rules.ts';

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
