import type { UserSettings } from '../types/index.js';

let current = $state<UserSettings | null>(null);

export const settingsState = {
	get current() {
		return current;
	},
	set current(value: UserSettings | null) {
		current = value;
	}
};
