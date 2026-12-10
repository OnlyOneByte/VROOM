import { expect, test, vi } from 'vitest';

const { serverRules } = vi.hoisted(() => ({ serverRules: vi.fn() }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));

const { adminAccess } = await import('../nav-overlays.ts');

test('permissions that fail to load mean no Admin entry', async () => {
	serverRules.mockRejectedValue(new Error('offline'));
	expect(await adminAccess()).toBe(false);
});
