import { describe, expect, it } from 'vitest';
import type { AnalyticsQueryResponse } from '#lib/types/analytics-query.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { queryCache } from '../query-state';

const user = {
	id: 'u1',
	email: 'test@example.com',
	displayName: 'Test User',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

describe('Explore query cache and sign-out', () => {
	it('is emptied when the user signs out', () => {
		authStore.setUser(user);
		queryCache.set('fuel|month', {} as AnalyticsQueryResponse);

		authStore.clearUser();

		expect(queryCache.size).toBe(0);
	});

	it('is emptied when a different user signs in', () => {
		authStore.setUser(user);
		queryCache.set('fuel|month', {} as AnalyticsQueryResponse);

		authStore.setUser({ ...user, id: 'u2' });

		expect(queryCache.size).toBe(0);
	});
});
