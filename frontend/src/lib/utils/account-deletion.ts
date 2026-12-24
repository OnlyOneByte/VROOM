import type { DeletionPreview } from '#lib/services/auth-api.ts';

export const DELETION_CONFIRMATION = 'DELETE';

export interface DeletionCountRow {
	label: string;
	count: number;
}

export function deletionCountRows(removes: DeletionPreview['removes']): DeletionCountRow[] {
	return [
		{ label: 'Vehicles', count: removes.vehicles },
		{ label: 'Expenses', count: removes.expenses },
		{ label: 'Photos', count: removes.photos },
		{ label: 'Trips', count: removes.trips },
		{ label: 'Insurance policies', count: removes.insurancePolicies }
	];
}

export function otherSharedCars(preview: DeletionPreview): number {
	return Math.max(0, preview.sharedVehicleCount - preview.sharedVehicles.length);
}

export function peopleLabel(people: number): string {
	return people === 1 ? 'Shared with 1 person' : `Shared with ${people} people`;
}
