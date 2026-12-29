import type { SharedVehicleToResolve } from '#lib/services/auth-api.ts';
import type { GrantedShare, TransferOffer, Vehicle } from '#lib/types/index.ts';
import { formatDate } from '#lib/utils/formatters.ts';

export type SharedCarStatus =
	| { kind: 'ready' }
	| { kind: 'archived' }
	| { kind: 'invited-only' }
	| { kind: 'offered'; person: string | null };

export interface SharedCar extends SharedVehicleToResolve {
	label: string;
	detail: string | null;
	status: SharedCarStatus;
}

export function peopleLabel(people: number): string {
	return people === 1 ? '1 person' : `${people} people`;
}

const VIN_TAIL = 6;

export function carDetail(vehicle: Vehicle | undefined): string | null {
	if (!vehicle) return null;
	const plate = vehicle.licensePlate?.trim();
	if (plate) return plate;
	const vin = vehicle.vin?.trim();
	if (vin) return `VIN ending ${vin.slice(-VIN_TAIL)}`;
	return `Added ${formatDate(vehicle.createdAt)}`;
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
	const detail = carDetail(vehicle);
	return {
		...car,
		detail,
		label: detail ? `${car.name} (${detail})` : car.name,
		status: sharedCarStatus(vehicle, shares, offer)
	};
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
		description: `${car.label} is deleted now, with its expenses, fuel and charging history, odometer readings, logged trips and check-ins, financing details, uploaded photos and insurance coverage. Insurance claims stay without the car, split expenses keep only their other cars' shares, and reminders for this car alone are turned off. The ${peopleLabel(car.people)} it's shared with lose it. Cancelling your account deletion won't restore it.`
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
