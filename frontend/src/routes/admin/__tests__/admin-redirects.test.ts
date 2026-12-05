import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';

const goto = vi.hoisted(() => vi.fn());
const serverRules = vi.hoisted(() => vi.fn<() => Promise<PackedRules>>());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));

afterEach(() => {
	cleanup();
	goto.mockClear();
});

const AdminIndex = (await import('../+page.svelte')).default;

describe('admin redirects', () => {
	test('the old server settings address opens Server settings', async () => {
		render((await import('../../settings/server/+page.svelte')).default);
		expect(goto).toHaveBeenCalledWith('/admin/settings', { replaceState: true });
	});

	test('/admin opens the first tab the role can see', async () => {
		serverRules.mockResolvedValue(
			packRules([{ action: 'server.signup.manage', subject: 'all' }]) as PackedRules
		);
		render(AdminIndex);
		await vi.waitFor(() =>
			expect(goto).toHaveBeenCalledWith('/admin/settings', { replaceState: true })
		);
	});

	test('/admin opens Users for an admin, and when permissions fail to load', async () => {
		serverRules.mockResolvedValue(
			packRules(
				['server.users.read', 'server.signup.manage'].map(action => ({ action, subject: 'all' }))
			) as PackedRules
		);
		render(AdminIndex);
		await vi.waitFor(() =>
			expect(goto).toHaveBeenCalledWith('/admin/users', { replaceState: true })
		);
		cleanup();
		goto.mockClear();

		serverRules.mockRejectedValue(new Error('offline'));
		render(AdminIndex);
		await vi.waitFor(() =>
			expect(goto).toHaveBeenCalledWith('/admin/users', { replaceState: true })
		);
	});
});
