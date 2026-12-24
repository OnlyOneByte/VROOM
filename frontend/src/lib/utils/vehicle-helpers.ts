interface VehicleLike {
	year: number | string;
	make: string;
	model: string;
	nickname?: string | null;
}

export function getVehicleModelName(vehicle: VehicleLike): string {
	return `${vehicle.year} ${vehicle.make} ${vehicle.model}`;
}

export function getVehicleDisplayName(vehicle: VehicleLike | null | undefined): string {
	if (!vehicle) return 'Unknown vehicle';
	return vehicle.nickname || getVehicleModelName(vehicle);
}

export function getVehicleMetaName(vehicle: VehicleLike): string | null {
	return vehicle.nickname ? getVehicleModelName(vehicle) : null;
}

const POWERTRAIN_LABELS = { gas: 'Gas', electric: 'Electric', hybrid: 'Hybrid' } as const;

export function getPowertrainLabel(
	vehicleType: keyof typeof POWERTRAIN_LABELS | undefined
): string {
	return POWERTRAIN_LABELS[vehicleType ?? 'gas'];
}
