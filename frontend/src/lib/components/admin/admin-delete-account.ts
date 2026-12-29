import type { SharedCarToResolve } from '#lib/services/admin-api.ts';

export { peopleLabel } from '#lib/components/profile/delete-account-copy.ts';

export interface AccountToDelete {
	id: string;
	email: string;
	name: string;
}

const NAMED_PEOPLE = 2;

export function emailMatches(typed: string, email: string): boolean {
	return typed.trim().toLowerCase() === email.trim().toLowerCase();
}

function namesOf(car: SharedCarToResolve): string {
	const names = car.sharedWith.map(person => person.name);
	if (names.length <= NAMED_PEOPLE) return names.join(' and ');
	const others = names.length - NAMED_PEOPLE;
	return `${names.slice(0, NAMED_PEOPLE).join(', ')} and ${others} ${others === 1 ? 'other' : 'others'}`;
}

export function carHeading(car: SharedCarToResolve, position: number): string {
	const ordinal = `Car ${position + 1}`;
	return car.sharedWith.length === 0
		? `${ordinal}, with invitations only`
		: `${ordinal}, shared with ${namesOf(car)}`;
}
