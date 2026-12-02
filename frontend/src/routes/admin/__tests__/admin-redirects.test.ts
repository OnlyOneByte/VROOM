import { describe, expect, test, vi } from 'vitest';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

async function redirectOf(module: Promise<{ load: (event: never) => unknown }>) {
	const { load } = await module;
	try {
		load({} as never);
	} catch (thrown) {
		return thrown as { status: number; location: string };
	}
	throw new Error('load did not redirect');
}

describe('admin redirects', () => {
	test('the old server settings link keeps working', async () => {
		expect(await redirectOf(import('../../settings/server/+page.ts'))).toMatchObject({
			status: 308,
			location: '/admin/settings'
		});
	});

	test('/admin opens the Users tab', async () => {
		expect(await redirectOf(import('../+page.ts'))).toMatchObject({
			status: 307,
			location: '/admin/users'
		});
	});
});
