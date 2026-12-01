import Car from '@lucide/svelte/icons/car';
import Caravan from '@lucide/svelte/icons/caravan';
import Motorbike from '@lucide/svelte/icons/motorbike';
import Truck from '@lucide/svelte/icons/truck';
import Van from '@lucide/svelte/icons/van';
import type { VehicleKind } from '#lib/types/vehicle.ts';

export const VEHICLE_KIND_LABELS: Record<VehicleKind, string> = {
	car: 'Car',
	motorcycle: 'Motorcycle',
	van: 'Van',
	truck: 'Truck',
	rv: 'RV',
	other: 'Other'
};

const VEHICLE_KIND_ICONS: Record<VehicleKind, typeof Car> = {
	car: Car,
	motorcycle: Motorbike,
	van: Van,
	truck: Truck,
	rv: Caravan,
	other: Car
};

export function vehicleKindIcon(kind: VehicleKind | undefined): typeof Car {
	return VEHICLE_KIND_ICONS[kind ?? 'car'] ?? Car;
}

export function vehicleKindNote(kind: VehicleKind | undefined): string | null {
	return kind && kind !== 'car' ? (VEHICLE_KIND_LABELS[kind] ?? null) : null;
}
