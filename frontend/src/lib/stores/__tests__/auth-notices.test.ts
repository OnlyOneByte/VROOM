import { beforeEach, describe, expect, it } from 'vitest';
import type { User } from '#lib/types/index.ts';
import { authStore } from '../auth.svelte';
import { appStore } from '../app.svelte';

const person = (id: string) => ({ id, email: `${id}@example.com`, displayName: id }) as User;

beforeEach(() => {
	authStore.clearUser();
	appStore.clearToastDismissals();
});

describe('notices across accounts', () => {
	it('signing out takes down every notice', () => {
		authStore.setUser(person('a'));

		authStore.clearUser();

		expect(appStore.toastDismissals).toEqual([undefined]);
	});

	it('another account signing in takes down the notices', () => {
		authStore.setUser(person('a'));

		authStore.setUser(person('b'));

		expect(appStore.toastDismissals).toEqual([undefined]);
		expect(authStore.user?.id).toBe('b');
	});

	it('the same account signing in again keeps them', () => {
		authStore.setUser(person('a'));

		authStore.setUser(person('a'));

		expect(appStore.toastDismissals).toEqual([]);
	});
});
