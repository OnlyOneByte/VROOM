import { afterEach, describe, expect, it, vi } from 'vitest';
import { authStore, onSignOut } from '#lib/stores/auth.svelte.ts';

const user = {
	id: 'u1',
	email: 'test@example.com',
	displayName: 'Test User',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe('sign-out hooks', () => {
	it('runs every hook even when an earlier one throws', () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failure = new Error('hook failed');
		const later = vi.fn();
		onSignOut(() => {
			throw failure;
		});
		onSignOut(later);
		authStore.setUser(user);

		expect(() => authStore.clearUser()).not.toThrow();

		expect(later).toHaveBeenCalledTimes(1);
		expect(authStore.user).toBeNull();
		expect(logged).toHaveBeenCalledWith(failure);
	});
});
