import type { PersonOnCar, SharedCarToResolve } from '#lib/services/admin-api.ts';
import { carIdentity, peopleLabel } from '#lib/components/profile/delete-account-copy.ts';
import { formatDateWith } from '#lib/utils/formatters.ts';

export { peopleLabel };

export interface AccountToDelete {
	id: string;
	email: string;
	name: string;
}

export interface CarChoice {
	kind: 'hand-over' | 'delete';
	accountId: string;
	accountName: string;
	session: number;
	car: SharedCarToResolve;
	person: PersonOnCar | null;
}

const NAMED_PEOPLE = 2;

export const HAND_OVER_CONSEQUENCES =
	"Once they accept, the car is theirs and they see everything on it, including its financing and insurance costs. Its expenses, odometer readings, trips, reminders, roles and photos go with it, and it comes off this account's insurance policies. If it has photos, they need photo storage connected before they can accept. Cancelling the account deletion doesn't take the car back once they accept.";

export const DELETE_CAR_CONSEQUENCES =
	"It's deleted now, for the owner and everyone it's shared with: the car with its expenses, financing, odometer readings, trips, drivers and photos. Insurance policies stay but stop covering it, reminders for only this car turn off, and split expenses keep only their other cars. Cancelling the account deletion doesn't bring it back.";

export function emailMatches(typed: string, email: string): boolean {
	return typed.trim().toLowerCase() === email.trim().toLowerCase();
}

function namesOf(people: PersonOnCar[], total: number): string {
	const names = people.slice(0, NAMED_PEOPLE).map(person => person.name);
	const others = total - names.length;
	if (others <= 0) return names.join(' and ');
	return `${names.join(', ')} and ${others} ${others === 1 ? 'other' : 'others'}`;
}

export function carAddedOn(car: SharedCarToResolve): string | null {
	if (car.addedAt === null) return null;
	return formatDateWith(new Date(car.addedAt * 1000), { dateStyle: 'medium' });
}

export function carLabel(car: SharedCarToResolve): string {
	const added = carAddedOn(car);
	return added ? `${car.name}, added ${added}` : car.name;
}

export function carSharing(car: SharedCarToResolve): string {
	const parts: string[] = [];
	if (car.people > 0) {
		parts.push(
			car.sharedWith.length > 0
				? `Shared with ${namesOf(car.sharedWith, car.people)}`
				: `Shared with ${peopleLabel(car.people)}`
		);
	}
	if (car.invites > 0) {
		parts.push(`${car.invites} open ${car.invites === 1 ? 'invitation' : 'invitations'}`);
	}
	return parts.length > 0 ? parts.join(' · ') : 'No longer shared';
}

export function carNote(car: SharedCarToResolve): string | null {
	if (car.offeredTo) return `Offered to ${car.offeredTo}. It leaves this list once they accept.`;
	if (car.archived)
		return "Archived cars can't be handed over. Delete it, or ask them to restore it.";
	if (car.people === 0 && car.invites === 0) {
		return 'Its sharing has ended, but the old invitations still hold up the deletion. Deleting it now removes what the account deletion would remove anyway.';
	}
	if (car.sharedWith.length === 0) return "There's nobody it can be handed over to yet.";
	return null;
}

function lookOf(car: SharedCarToResolve): string {
	const people = car.sharedWith.map(person => person.id).join(',');
	return [carIdentity({ name: car.name }), carAddedOn(car), people, car.people, car.invites].join(
		'\u0000'
	);
}

export function lookalikeCars(cars: SharedCarToResolve[]): Set<string> {
	const counts = new Map<string, number>();
	for (const car of cars) counts.set(lookOf(car), (counts.get(lookOf(car)) ?? 0) + 1);
	return new Set(cars.filter(car => (counts.get(lookOf(car)) ?? 0) > 1).map(car => car.id));
}

export function choiceSummary(choice: CarChoice): string {
	const owner = `${choice.accountName}'s ${carLabel(choice.car)}`;
	return choice.kind === 'hand-over' && choice.person
		? `${owner}, offered to ${choice.person.name}`
		: `${owner}. ${carSharing(choice.car)}.`;
}
