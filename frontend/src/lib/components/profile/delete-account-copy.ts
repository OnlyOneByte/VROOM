import type { SharedVehicleToResolve } from '#lib/services/auth-api.ts';
import type { GrantedShare, TransferOffer, Vehicle } from '#lib/types/index.ts';
import { getVehicleModelName } from '#lib/utils/vehicle-helpers.ts';

export type SharedCarStatus =
	| { kind: 'ready' }
	| { kind: 'archived' }
	| { kind: 'invited-only' }
	| { kind: 'offered'; person: string | null };

export interface SharedCar extends SharedVehicleToResolve {
	label: string;
	detail: string | null;
	status: SharedCarStatus;
	lookalike: boolean;
}

export function peopleLabel(people: number): string {
	return people === 1 ? '1 person' : `${people} people`;
}

const VIN_TAIL = 4;

function plateOrVin(vehicle: Vehicle): string | null {
	const plate = vehicle.licensePlate?.trim();
	if (plate) return plate;
	const vin = vehicle.vin?.trim();
	return vin ? `VIN ending ${vin.slice(-VIN_TAIL)}` : null;
}

export function carDetail(name: string, vehicle: Vehicle | undefined): string | null {
	if (!vehicle) return null;
	const modelName = getVehicleModelName(vehicle);
	const parts = [modelName === name ? null : modelName, plateOrVin(vehicle)].filter(
		(part): part is string => part !== null
	);
	return parts.length > 0 ? parts.join(' · ') : null;
}

export function sharedCarStatus(
	vehicle: Vehicle | undefined,
	shares: GrantedShare[],
	offer: TransferOffer | undefined
): SharedCarStatus {
	if (vehicle?.archivedAt) return { kind: 'archived' };
	if (offer) return { kind: 'offered', person: offer.personName };
	if (!shares.some(share => share.status === 'accepted')) return { kind: 'invited-only' };
	return { kind: 'ready' };
}

export function describeSharedCar(
	car: SharedVehicleToResolve,
	vehicle: Vehicle | undefined,
	shares: GrantedShare[],
	offer: TransferOffer | undefined
): SharedCar {
	const detail = carDetail(car.name, vehicle);
	return {
		...car,
		detail,
		label: detail ? `${car.name} (${detail})` : car.name,
		status: sharedCarStatus(vehicle, shares, offer),
		lookalike: false
	};
}

export function markLookalikes(cars: SharedCar[]): SharedCar[] {
	const seen = new Map<string, number>();
	for (const car of cars) seen.set(car.label, (seen.get(car.label) ?? 0) + 1);
	return cars.map(car => ({ ...car, lookalike: (seen.get(car.label) ?? 0) > 1 }));
}

export function sharedCarNote(car: SharedCar): string | null {
	switch (car.status.kind) {
		case 'archived':
			return "Archived cars can't be handed over. Unarchive it on its page first, or delete it.";
		case 'invited-only':
			return "Nobody has accepted an invitation to it yet, so there's nobody to hand it over to. Cancel the invitations in its People tab, or wait until someone accepts.";
		case 'offered':
			return `Handed over to ${car.status.person ?? 'someone'}. It leaves this list once they accept.`;
		case 'ready':
			return null;
	}
}

export function deleteCarConfirmation(car: SharedCar): {
	title: string;
	description: string;
} {
	return {
		title: `Delete ${car.label}?`,
		description: `${car.label} is deleted now, for you and everyone it's shared with or invited to: its expenses, photos, reminders, insurance terms, odometer and trip records. Cancelling account deletion won't restore it.`
	};
}

export function peopleAction(car: SharedCar): { text: string; label: string } {
	switch (car.status.kind) {
		case 'offered':
			return { text: 'See hand-over', label: `See hand-over of ${car.label}` };
		case 'invited-only':
			return { text: 'Manage invitations', label: `Manage invitations to ${car.label}` };
		default:
			return { text: 'Hand over', label: `Hand over ${car.label}` };
	}
}
