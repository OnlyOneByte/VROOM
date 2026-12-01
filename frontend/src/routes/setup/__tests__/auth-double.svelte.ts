import type { User } from '#lib/types/user.ts';

let current = $state<User | null>(null);

export const authDouble = {
	get user() {
		return current;
	},
	set user(next: User | null) {
		current = next;
	},
	setUser(next: User) {
		current = next;
	}
};
