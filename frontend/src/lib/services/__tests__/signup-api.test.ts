import { beforeEach, describe, expect, test, vi } from 'vitest';

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../api-client', () => ({ apiClient: client }));

const { signupApi } = await import('../signup-api');

beforeEach(() => {
	for (const fn of Object.values(client)) fn.mockReset();
});

describe('signupApi', () => {
	test('serverRules unwraps the rules from /auth/capabilities', async () => {
		const rules = { roles: [] };
		client.get.mockResolvedValue({ permissions: [], rules });

		await expect(signupApi.serverRules()).resolves.toBe(rules);
		expect(client.get).toHaveBeenCalledWith('/auth/capabilities');
	});

	test('reads and changes the sign-up settings', async () => {
		const settings = {
			mode: 'invite',
			modeLocked: false,
			allowedDomains: ['example.com'],
			domainsLocked: false
		};
		client.get.mockResolvedValue(settings);
		client.put.mockResolvedValue(settings);

		await expect(signupApi.getSettings()).resolves.toBe(settings);
		await expect(signupApi.updateSettings({ mode: 'invite' })).resolves.toBe(settings);

		expect(client.get).toHaveBeenCalledWith('/admin/signup');
		expect(client.put).toHaveBeenCalledWith('/admin/signup', { mode: 'invite' });
	});

	test('lists, creates and revokes invites', async () => {
		client.get.mockResolvedValue([]);
		client.post.mockResolvedValue({ id: 'i1' });
		client.delete.mockResolvedValue({ id: 'i1', status: 'revoked' });

		await signupApi.listInvites();
		await signupApi.createInvite('kim@example.com', 7);
		await expect(signupApi.revokeInvite('i1')).resolves.toEqual({ id: 'i1', status: 'revoked' });

		expect(client.get).toHaveBeenCalledWith('/admin/invites');
		expect(client.post).toHaveBeenCalledWith('/admin/invites', {
			email: 'kim@example.com',
			expiresInDays: 7
		});
		expect(client.delete).toHaveBeenCalledWith('/admin/invites/i1');
	});

	test('approves and rejects one pending account by id', async () => {
		client.get.mockResolvedValue([]);

		await signupApi.listPending();
		await signupApi.approve('p1');
		await signupApi.reject('p2');

		expect(client.get).toHaveBeenCalledWith('/admin/pending-accounts');
		expect(client.post).toHaveBeenCalledWith('/admin/pending-accounts/p1/approve');
		expect(client.delete).toHaveBeenCalledWith('/admin/pending-accounts/p2');
		expect(client.delete).not.toHaveBeenCalledWith('/admin/pending-accounts/p1');
	});
});
