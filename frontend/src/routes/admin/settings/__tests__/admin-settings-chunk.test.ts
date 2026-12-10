import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';

vi.mock('#lib/services/signup-api.ts', () => ({
	signupApi: {
		serverRules: () =>
			Promise.resolve(
				packRules([{ action: 'server.settings.read', subject: 'all' }]) as PackedRules
			)
	}
}));
vi.mock('#lib/services/permission-api.ts', () => ({
	permissionApi: { roles: () => Promise.resolve([]), descriptors: () => Promise.resolve([]) }
}));
vi.mock('#lib/services/admin-api.ts', () => ({
	adminApi: {
		serverSettings: () =>
			Promise.resolve({
				environment: [],
				features: {
					communityStats: { mode: 'local', locked: false },
					communityCollector: { enabled: false, url: null },
					demoGarage: { enabled: false, locked: false }
				},
				privateNetwork: { locked: false, narrowed: false }
			})
	}
}));
vi.mock('#lib/components/admin/PrivateNetworkCard.svelte', () => {
	throw new Error('Failed to fetch dynamically imported module');
});
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin/settings') } }));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showSuccess: vi.fn(), showError: vi.fn(), addNotification: vi.fn() }
}));

const ServerPage = (await import('../+page.svelte')).default;

afterEach(cleanup);

test('a part of the page that fails to download says so and offers a reload', async () => {
	const reload = vi.fn();
	const original = window.location;
	Object.defineProperty(window, 'location', { value: { ...original, reload }, configurable: true });
	try {
		render(ServerPage);
		expect(await screen.findByText("Couldn't load these settings")).toBeInTheDocument();
		expect(screen.queryByTestId('features-loading')).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(reload).toHaveBeenCalled();
	} finally {
		Object.defineProperty(window, 'location', { value: original, configurable: true });
	}
});
