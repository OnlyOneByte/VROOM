import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/svelte';
import type { SyncConflict } from '#lib/utils/sync/sync-state.svelte.ts';

vi.mock('#lib/utils/sync/sync-manager.ts', async () => {
	const state = await import('#lib/utils/sync/sync-state.svelte.ts');
	return { syncConflicts: state.syncConflicts, syncManager: { resolveConflict: vi.fn() } };
});

const { syncConflicts } = await import('#lib/utils/sync/sync-state.svelte.ts');
const SyncConflictResolver = (await import('../SyncConflictResolver.svelte')).default;

const conflict: SyncConflict = {
	id: 'a',
	serverExpense: { id: 'server-a', tags: [], amount: 40, date: '2026-01-05' },
	localExpense: {
		id: 'a',
		vehicleId: 'v1',
		tags: [],
		category: 'maintenance',
		amount: 42,
		date: '2026-01-05',
		timestamp: 1_767_600_000_000,
		synced: false,
		version: '3.0'
	}
};

describe('the explanation at the top of the conflict dialog', () => {
	it('is a note, not an alert, so it is not announced on every opening', async () => {
		syncConflicts.current = [conflict];
		render(SyncConflictResolver);
		const dialog = await screen.findByRole('dialog');

		const note = within(dialog).getByText('Changed on the server').closest('[data-slot="alert"]');
		expect(note).toHaveAttribute('role', 'note');
		expect(within(dialog).queryAllByRole('alert')).toHaveLength(0);
	});

	it('sits in a scrollable region the keyboard can reach, apart from the choices', async () => {
		syncConflicts.current = [conflict];
		render(SyncConflictResolver);
		const dialog = await screen.findByRole('dialog');

		const region = within(dialog).getByRole('region', { name: 'Both versions' });
		expect(region).toHaveAttribute('tabindex', '0');
		expect(within(region).getByText('Changed on the server')).toBeInTheDocument();
		expect(within(region).queryByRole('button', { name: /Keep my version/ })).toBeNull();
	});
});
