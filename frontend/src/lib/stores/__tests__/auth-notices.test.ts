import { beforeEach, describe, expect, it } from 'vitest';
import type { User, Vehicle } from '#lib/types/index.ts';
import { authStore } from '../auth.svelte';
import { appStore } from '../app.svelte';

const person = (id: string) => ({ id, email: `${id}@example.com`, displayName: id }) as User;
const car = { id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 } as Vehicle;

beforeEach(() => {
	authStore.clearUser();
	appStore.clearToastDismissals();
});

describe('notices across accounts', () => {
	it('signing out takes down every notice and the account’s cars', () => {
		authStore.setUser(person('a'));
		appStore.setVehicles([car]);

		authStore.clearUser();

		expect(appStore.toastDismissals).toEqual([undefined]);
		expect(appStore.vehicles).toEqual([]);
	});

	it('another account signing in starts with no notices or cars from the last one', () => {
		authStore.setUser(person('a'));
		appStore.setVehicles([car]);
		appStore.addNotification({ type: 'error', message: 'Not saved' });

		authStore.setUser(person('b'));

		expect(appStore.toastDismissals).toEqual([undefined]);
		expect(appStore.vehicles).toEqual([]);
		expect(appStore.notifications).toEqual([]);
		expect(authStore.user?.id).toBe('b');
	});

	it('the same account signing in again keeps them', () => {
		authStore.setUser(person('a'));
		appStore.setVehicles([car]);

		authStore.setUser(person('a'));

		expect(appStore.toastDismissals).toEqual([]);
		expect(appStore.vehicles).toEqual([car]);
	});

	it('a notice posted after signing out stays when the sign-out is repeated', () => {
		authStore.setUser(person('a'));
		authStore.clearUser();
		appStore.clearToastDismissals();
		appStore.addNotification({ type: 'warning', message: 'Your session has ended.' });

		authStore.clearUser();

		expect(appStore.toastDismissals).toEqual([]);
		expect(appStore.notifications).toHaveLength(1);
	});
});
