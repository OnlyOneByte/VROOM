export interface AccountToDelete {
	id: string;
	email: string;
	name: string;
}

export const HAS_SHARED_CARS = 'has_shared_cars';

export function emailMatches(typed: string, email: string): boolean {
	return typed.trim().toLowerCase() === email.trim().toLowerCase();
}

export function stillSharesMessage(cars: number): string {
	const counted = cars === 1 ? '1 car' : `${cars} cars`;
	const them = cars === 1 ? 'it' : 'them';
	return `This user still shares ${counted}. They must hand ${them} over or delete ${them} before an admin can delete the account.`;
}

export function sharedCarsIn(details: Record<string, unknown> | undefined): number | null {
	const count = details?.['count'];
	return typeof count === 'number' && count > 0 ? count : null;
}
