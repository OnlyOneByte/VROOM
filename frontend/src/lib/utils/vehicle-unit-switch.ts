import { vehicleApi } from '#lib/services/vehicle-api.ts';
import type { UnitPreferences } from '#lib/types/settings.ts';
import type { Vehicle } from '#lib/types/vehicle.ts';
import { getVolumeUnitName } from '#lib/utils/units.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';

export type UnitSwitch =
	| { key: 'distanceUnit'; value: UnitPreferences['distanceUnit'] }
	| { key: 'volumeUnit'; value: UnitPreferences['volumeUnit'] };

export interface UnitSwitchOffer {
	change: UnitSwitch;
	vehicles: Vehicle[];
	title: string;
	description: string;
}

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

function offerText(change: UnitSwitch, vehicles: readonly Vehicle[]) {
	const [first] = vehicles;
	const which =
		vehicles.length === 1 && first
			? getVehicleDisplayName(first)
			: `your ${vehicles.length} vehicles`;
	const unit = unitName(change);
	const description =
		change.key === 'distanceUnit'
			? `Existing readings are not converted. A saved 100 ${change.value === 'kilometers' ? 'miles' : 'kilometers'} would read 100 ${unit}.`
			: `Existing fill-ups are not converted. Their amounts stay the same and are read as ${unit}.`;
	return { title: `Also switch ${which} to ${unit}?`, description };
}

export async function unitSwitchOffer(change: UnitSwitch): Promise<UnitSwitchOffer | null> {
	const vehicles = vehiclesToSwitch(
		await vehicleApi.getVehicles().catch((): Vehicle[] => []),
		change
	);
	if (vehicles.length === 0) return null;
	return { change, vehicles, ...offerText(change, vehicles) };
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

export async function switchAndReport(
	offer: UnitSwitchOffer
): Promise<{ success?: string; error?: string }> {
	const failed = await switchVehicleUnits(offer.vehicles, offer.change);
	const switched = offer.vehicles.length - failed.length;
	const unit = unitName(offer.change);
	return {
		...(switched > 0 && {
			success: `Switched ${switched === 1 ? '1 vehicle' : `${switched} vehicles`} to ${unit}`
		}),
		...(failed.length > 0 && {
			error: `Couldn't switch ${failed.map(getVehicleDisplayName).join(', ')}. Change ${failed.length === 1 ? 'it' : 'them'} from Edit vehicle.`
		})
	};
}
