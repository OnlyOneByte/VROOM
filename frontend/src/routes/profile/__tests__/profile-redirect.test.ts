import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';

const { goto } = vi.hoisted(() => ({ goto: vi.fn(async () => {}) }));

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/navigation', () => ({ goto }));

const ProfileRedirect = (await import('../+page.svelte')).default;

afterEach(() => {
	cleanup();
	history.replaceState(null, '', '/');
});

describe('/profile', () => {
	test('moves to Settings › Account and keeps the sign-in link result the server sent', () => {
		history.replaceState(null, '', '/profile?linked=github#sign-in');
		render(ProfileRedirect);
		expect(goto).toHaveBeenCalledWith('/settings/account?linked=github#sign-in', {
			replaceState: true
		});
	});
});
