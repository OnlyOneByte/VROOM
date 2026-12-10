import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import type { User } from '#lib/types/index.ts';
import { onWideScreen } from './wide-screen.ts';

vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/expenses') }
}));

vi.mock('#lib/utils/sync/sync-manager.ts', () => {
	const store = <T>(value: T) => ({
		get current() {
			return value;
		}
	});
	return {
		syncManager: { setupAutoSync: vi.fn(), syncAll: vi.fn() },
		fetchLastSyncTime: vi.fn(),
		syncConflicts: store<unknown[]>([]),
		lastBackupTime: store<Date | null>(null),
		lastSheetsSync: store<Date | null>(null),
		lastDataChangeTime: store<Date | null>(null),
		backupEnabled: store(false),
		sheetsSyncEnabled: store(false),
		providerNeedsAttention: store(false)
	};
});

const Navigation = (await import('../Navigation.svelte')).default;
await import('../nav-overlays.ts');

const user: User = {
	id: 'u1',
	email: 'driver@example.com',
	displayName: 'Driver',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};

const originalFetch = global.fetch;

beforeEach(() => {
	authStore.setUser(user, 'token');
	appStore.reset();
});

afterEach(() => {
	global.fetch = originalFetch;
	authStore.clearUser();
	localStorage.removeItem('vroom_pending_sign_out');
});

async function signOutButton(): Promise<HTMLElement> {
	await fireEvent.click(screen.getByRole('button', { name: 'More' }));
	return screen.findByRole('button', { name: 'Sign out' });
}

function messages(): string[] {
	return appStore.notifications.map(n => n.message);
}

describe.each([
	['in the More menu at lg and up', true],
	['in the More sheet on a phone', false]
])('Sign out %s', (_where, isWide) => {
	if (isWide) onWideScreen();

	it('offline, signs out on this device with no error', async () => {
		global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
		render(Navigation);

		await fireEvent.click(await signOutButton());

		await vi.waitFor(() => expect(authStore.isAuthenticated).toBe(false));
		expect(appStore.notifications.filter(n => n.type === 'error')).toHaveLength(0);
	});

	it('signs out with no error when the request succeeds', async () => {
		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			headers: new Headers({ 'content-type': 'application/json' }),
			json: () => Promise.resolve({ success: true, data: null })
		});
		const assign = vi.fn();
		vi.stubGlobal('location', { ...window.location, assign });
		try {
			render(Navigation);

			await fireEvent.click(await signOutButton());

			await vi.waitFor(() => expect(authStore.isAuthenticated).toBe(false));
			expect(appStore.notifications.filter(n => n.type === 'error')).toHaveLength(0);
			expect(assign).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe.each([
	['in the More menu at lg and up', true],
	['in the More sheet on a phone', false]
])('in the demo garage, %s', (_where, isWide) => {
	if (isWide) onWideScreen();

	it('the way out is called Leave the demo, like the banner, and it goes back to the start page', async () => {
		authStore.setUser({ ...user, id: 'demo-garage', demo: true }, 'token');
		global.fetch = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			headers: new Headers({ 'content-type': 'application/json' }),
			json: () => Promise.resolve({ success: true, data: null })
		});
		const assign = vi.fn();
		vi.stubGlobal('location', { ...window.location, assign });
		try {
			render(Navigation);
			await fireEvent.click(screen.getByRole('button', { name: 'More' }));
			const leave = await screen.findByRole('button', { name: 'Leave the demo' });
			expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();

			await fireEvent.click(leave);

			await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
			expect(authStore.isAuthenticated).toBe(false);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('offline, still leaves the demo on this device and goes back to the start page', async () => {
		authStore.setUser({ ...user, id: 'demo-garage', demo: true }, 'token');
		global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
		const assign = vi.fn();
		vi.stubGlobal('location', { ...window.location, assign });
		try {
			render(Navigation);
			await fireEvent.click(screen.getByRole('button', { name: 'More' }));
			await fireEvent.click(await screen.findByRole('button', { name: 'Leave the demo' }));

			await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
			expect(authStore.isAuthenticated).toBe(false);
			expect(messages()).toEqual([]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe('Sign out with items that have not synced, while offline', () => {
	const queueKey = `vroom_offline_expenses:${user.id}`;
	const queued = {
		id: 'q1',
		clientId: 'c-q1',
		vehicleId: 'v1',
		tags: [],
		category: 'misc',
		amount: 5,
		date: '2024-01-01',
		timestamp: 1,
		synced: false,
		version: '3.0'
	};

	beforeEach(() => {
		localStorage.setItem(queueKey, JSON.stringify([queued]));
		onlineStatus.current = false;
		authStore.clearUser();
		authStore.setUser(user, 'token');
		global.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
	});

	afterEach(() => {
		onlineStatus.current = true;
		localStorage.clear();
	});

	async function dialog(): Promise<HTMLElement> {
		render(Navigation);
		await fireEvent.click(await signOutButton());
		return screen.findByRole('alertdialog');
	}

	it('asks first, and Keep unsynced items signs out but keeps them on this device', async () => {
		const asked = await dialog();
		expect(asked).toHaveTextContent("1 item on this device hasn't reached your account yet.");

		await fireEvent.click(screen.getByRole('button', { name: 'Keep unsynced items' }));

		await vi.waitFor(() => expect(authStore.isAuthenticated).toBe(false));
		expect(JSON.parse(localStorage.getItem(queueKey) ?? '[]')).toHaveLength(1);
	});

	it('Remove and sign out removes them too', async () => {
		await dialog();

		await fireEvent.click(screen.getByRole('button', { name: 'Remove and sign out' }));

		await vi.waitFor(() => expect(authStore.isAuthenticated).toBe(false));
		expect(localStorage.getItem(queueKey)).toBeNull();
	});

	it('Cancel keeps the user signed in and removes nothing', async () => {
		await dialog();

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
		expect(authStore.isAuthenticated).toBe(true);
		expect(JSON.parse(localStorage.getItem(queueKey) ?? '[]')).toHaveLength(1);
		const urls = vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
		expect(urls.filter(url => url.includes('/auth/logout'))).toEqual([]);
	});

	it('online, shows Signing out while it syncs first, then asks', async () => {
		onlineStatus.current = true;
		const { syncManager } = await import('#lib/utils/sync/sync-manager.ts');
		let finishSync = () => {};
		vi.mocked(syncManager.syncAll).mockReturnValueOnce(
			new Promise<void>(resolve => (finishSync = resolve)) as never
		);
		render(Navigation);

		const button = await signOutButton();
		button.focus();
		await fireEvent.click(button);

		const busy = await screen.findByRole('button', { name: 'Signing out…' });
		expect(busy).toHaveAttribute('aria-disabled', 'true');
		expect(busy).toHaveFocus();
		expect(screen.queryByRole('alertdialog')).toBeNull();
		finishSync();

		expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
		await vi.waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Signing out…' })).toBeNull()
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});

	it('stays busy when the menu is closed and opened again, and signs out only once', async () => {
		onlineStatus.current = true;
		const { syncManager } = await import('#lib/utils/sync/sync-manager.ts');
		let finishSync = () => {};
		vi.mocked(syncManager.syncAll).mockReturnValueOnce(
			new Promise<void>(resolve => (finishSync = resolve)) as never
		);
		render(Navigation);

		await fireEvent.click(await signOutButton());
		await screen.findByRole('button', { name: 'Signing out…' });
		const more = screen.getByRole('button', { name: 'More' });
		await fireEvent.click(more);
		await fireEvent.click(more);
		const again = await screen.findByRole('button', { name: 'Signing out…' });
		await fireEvent.click(again);
		finishSync();

		expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
		expect(syncManager.syncAll).toHaveBeenCalledTimes(1);
		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
	});
});
