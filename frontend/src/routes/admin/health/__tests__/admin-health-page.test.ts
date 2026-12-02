import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';
import type { ServerHealth } from '#lib/services/admin-api.ts';

const health = vi.hoisted(() => vi.fn<() => Promise<ServerHealth>>());
const serverRules = vi.hoisted(() => vi.fn<() => Promise<PackedRules>>());
vi.mock('#lib/services/admin-api.ts', () => ({ adminApi: { health } }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/health') } }));

const HealthPage = (await import('../+page.svelte')).default;

const HEALTH: ServerHealth = {
	version: '1.4.0',
	uptimeSeconds: 7_500,
	database: 'postgres',
	signIn: [
		{ id: 'google', displayName: 'Google' },
		{ id: 'github', displayName: 'GitHub' }
	],
	providers: [{ domain: 'storage', type: 'webdav', label: 'WebDAV', status: 'error', n: 1 }],
	jobs: [
		{ name: 'reminders', running: true, lastRunAt: new Date().toISOString(), lastOk: true },
		{ name: 'photo_sync', running: true, lastRunAt: new Date().toISOString(), lastOk: false }
	]
};

beforeEach(() => {
	vi.clearAllMocks();
	serverRules.mockResolvedValue(
		packRules([{ action: 'server.health.read', subject: 'all' }]) as PackedRules
	);
	health.mockResolvedValue(HEALTH);
});
afterEach(cleanup);

describe('Health page', () => {
	test('shows the server, its jobs and provider counts', async () => {
		render(HealthPage);
		const server = await screen.findByRole('region', { name: 'Server' });
		expect(within(server).getByText('PostgreSQL')).toBeInTheDocument();
		expect(within(server).getByText('2 h 5 min')).toBeInTheDocument();
		expect(within(server).getByText('Google, GitHub')).toBeInTheDocument();
		const jobs = within(screen.getByTestId('health-jobs'));
		expect(jobs.getByText('Reminders')).toBeInTheDocument();
		expect(jobs.getByText(/^Failed .* Check the server log\.$/)).toBeInTheDocument();
		const providers = screen.getByTestId('health-providers');
		expect(providers).toHaveTextContent(/Storage · WebDAV/);
		expect(providers).toHaveTextContent(/0 working\s*·\s*1\s+needs attention/);
		expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('aria-current', 'page');
	});

	test('says when no sign-in app or provider is set up', async () => {
		health.mockResolvedValue({ ...HEALTH, signIn: [], providers: [] });
		render(HealthPage);
		expect(await screen.findByText('None set up')).toBeInTheDocument();
		expect(screen.getByTestId('health-no-providers')).toBeInTheDocument();
	});

	test('a health check that fails to load offers Retry', async () => {
		health.mockRejectedValueOnce(new Error('offline'));
		render(HealthPage);
		expect(await screen.findByText("Couldn't load server health")).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('health-jobs')).toBeInTheDocument();
	});

	test('someone without the health permission is told so and nothing loads', async () => {
		serverRules.mockResolvedValue(
			packRules([{ action: 'server.users.read', subject: 'all' }]) as PackedRules
		);
		render(HealthPage);
		expect(await screen.findByTestId('not-admin')).toBeInTheDocument();
		expect(health).not.toHaveBeenCalled();
	});
});
