import type { SharedVehicleToResolve } from '#lib/services/auth-api.ts';

export function peopleLabel(people: number): string {
	return people === 1 ? '1 person' : `${people} people`;
}

export function deleteCarConfirmation(car: SharedVehicleToResolve): {
	title: string;
	description: string;
} {
	return {
		title: `Delete ${car.name}?`,
		description: `${car.name} and everything attached to it (expenses, fuel and charging history, odometer readings, financing details and uploaded photos) are deleted now, and it's gone for the ${peopleLabel(car.people)} it's shared with. Cancelling your account deletion won't restore it.`
	};
}
