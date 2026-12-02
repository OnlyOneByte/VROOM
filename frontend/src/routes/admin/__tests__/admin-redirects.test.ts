import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';

const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

afterEach(() => {
	cleanup();
	goto.mockClear();
});

describe('admin redirects', () => {
	test('the old server settings address opens Server settings', async () => {
		render((await import('../../settings/server/+page.svelte')).default);
		expect(goto).toHaveBeenCalledWith('/admin/settings', { replaceState: true });
	});

	test('/admin opens the Users tab', async () => {
		render((await import('../+page.svelte')).default);
		expect(goto).toHaveBeenCalledWith('/admin/users', { replaceState: true });
	});
});
