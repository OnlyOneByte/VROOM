import { vehicleApi } from '#lib/services/vehicle-api.ts';
import type { UnitPreferences } from '#lib/types/settings.ts';
import type { Vehicle } from '#lib/types/vehicle.ts';
import { getVolumeUnitName } from '#lib/utils/units.ts';

export type UnitSwitch =
	| { key: 'distanceUnit'; value: UnitPreferences['distanceUnit'] }
	| { key: 'volumeUnit'; value: UnitPreferences['volumeUnit'] };

export function changedUnit(before: UnitPreferences, after: UnitPreferences): UnitSwitch | null {
	if (before.distanceUnit !== after.distanceUnit) {
		return { key: 'distanceUnit', value: after.distanceUnit };
	}
	if (before.volumeUnit !== after.volumeUnit) {
		return { key: 'volumeUnit', value: after.volumeUnit };
	}
	return null;
}

export function vehiclesToSwitch(vehicles: readonly Vehicle[], change: UnitSwitch): Vehicle[] {
	return vehicles.filter(vehicle => {
		if (vehicle.sharedAccess) return false;
		if (change.key === 'volumeUnit' && vehicle.vehicleType === 'electric') return false;
		const current = vehicle.unitPreferences?.[change.key];
		return current !== undefined && current !== change.value;
	});
}

export function unitName(change: UnitSwitch): string {
	return change.key === 'distanceUnit' ? change.value : getVolumeUnitName(change.value, true);
}

export async function switchVehicleUnits(
	vehicles: readonly Vehicle[],
	change: UnitSwitch
): Promise<Vehicle[]> {
	const results = await Promise.allSettled(
		vehicles.map(vehicle =>
			vehicleApi.updateVehicle(vehicle.id, {
				unitPreferences: { ...vehicle.unitPreferences!, [change.key]: change.value },
				confirmUnitChange: true
			})
		)
	);
	return vehicles.filter((_vehicle, i) => results[i]?.status === 'rejected');
}
