import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { appStore } from '#lib/stores/app.svelte.ts';
import { onWideScreen } from './wide-screen.ts';

const { menusRequested } = vi.hoisted(() => ({ menusRequested: vi.fn() }));

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL('http://localhost/dashboard') };
	}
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

vi.mock('../nav-overlays.ts', async importOriginal => {
	menusRequested();
	if (menusRequested.mock.calls.length === 1) throw new Error('chunk failed to load');
	return importOriginal();
});

const Navigation = (await import('../Navigation.svelte')).default;
await import('../NavPopover.svelte');
await import('../NavSheet.svelte');

const errors = () => appStore.notifications.filter(n => n.type === 'error').map(n => n.message);

beforeEach(() => {
	appStore.reset();
});

describe('the navigation menus loading on demand', () => {
	onWideScreen();

	it('a failed load leaves More closed and says so once; the next press opens it', async () => {
		render(Navigation);
		const more = screen.getByRole('button', { name: 'More' });
		expect(menusRequested).not.toHaveBeenCalled();

		await fireEvent.click(more);
		await waitFor(() => expect(errors()).toHaveLength(1));
		expect(errors()[0]).toMatch(/^Couldn't open this menu/);
		expect(more).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByRole('dialog')).toBeNull();

		await fireEvent.click(more);
		expect(await screen.findByRole('dialog', { name: 'More' }, { timeout: 5000 })).toBeVisible();
		expect(menusRequested).toHaveBeenCalledTimes(2);
		expect(errors()).toHaveLength(1);
	});
});
