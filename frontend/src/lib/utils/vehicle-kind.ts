import type { VehicleKind } from '#lib/types/vehicle.ts';

export const VEHICLE_KIND_LABELS: Record<VehicleKind, string> = {
	car: 'Car',
	motorcycle: 'Motorcycle',
	van: 'Van',
	truck: 'Truck',
	rv: 'RV',
	other: 'Other'
};

export function vehicleKindNote(kind: VehicleKind | undefined): string | null {
	return kind && kind !== 'car' ? (VEHICLE_KIND_LABELS[kind] ?? null) : null;
}
