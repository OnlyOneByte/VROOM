import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import type { SyncConflict } from '#lib/utils/sync/sync-state.svelte.ts';

const resolveConflict = vi.fn<(conflict: SyncConflict, choice: string) => Promise<boolean>>();
vi.mock('#lib/utils/sync/sync-manager.ts', async () => {
	const state = await import('#lib/utils/sync/sync-state.svelte.ts');
	return {
		syncConflicts: state.syncConflicts,
		syncManager: {
			resolveConflict: (conflict: SyncConflict, choice: string) => resolveConflict(conflict, choice)
		}
	};
});

const { syncConflicts } = await import('#lib/utils/sync/sync-state.svelte.ts');
const SyncConflictResolver = (await import('../SyncConflictResolver.svelte')).default;

function conflict(id: string): SyncConflict {
	return {
		id,
		serverExpense: { id: `server-${id}`, tags: [], amount: 40, date: '2026-01-05' },
		localExpense: {
			id,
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
}

async function open(...conflicts: SyncConflict[]) {
	syncConflicts.current = conflicts;
	render(SyncConflictResolver);
	return screen.findByRole('dialog');
}

const keepMine = () => screen.getByRole('button', { name: /Keep my version/ });
const failure = () => screen.queryByText("Couldn't save your choice");

beforeEach(() => {
	resolveConflict.mockReset().mockResolvedValue(true);
	syncConflicts.current = [];
});

describe('when a choice could not be saved', () => {
	it.each([
		['the save is refused', () => resolveConflict.mockResolvedValueOnce(false)],
		['the save throws', () => resolveConflict.mockRejectedValueOnce(new Error('network down'))]
	])('if %s, the dialog says so and keeps the conflict', async (_case, arrange) => {
		arrange();
		const dialog = await open(conflict('a'));

		await fireEvent.click(keepMine());

		const title = await within(dialog).findByText("Couldn't save your choice");
		const message = title.closest('[role="alert"]');
		expect(message).toHaveTextContent('Nothing was changed');
		expect(keepMine()).toBeEnabled();
		expect(syncConflicts.current.map(c => c.id)).toEqual(['a']);
	});

	it('the message goes away once the next try works', async () => {
		resolveConflict.mockResolvedValueOnce(false);
		await open(conflict('a'), conflict('b'));
		await fireEvent.click(keepMine());
		expect(await screen.findByText("Couldn't save your choice")).toBeInTheDocument();

		await fireEvent.click(keepMine());

		await waitFor(() =>
			expect(screen.getByText('1 conflict needs resolution')).toBeInTheDocument()
		);
		expect(failure()).toBeNull();
	});

	it('the message is cleared while the next try is saving', async () => {
		resolveConflict
			.mockResolvedValueOnce(false)
			.mockImplementationOnce(() => new Promise(() => {}));
		await open(conflict('a'));
		await fireEvent.click(keepMine());
		expect(await screen.findByText("Couldn't save your choice")).toBeInTheDocument();

		await fireEvent.click(keepMine());

		expect(failure()).toBeNull();
		expect(screen.getByText('Resolving conflict...')).toBeInTheDocument();
	});

	it('a choice that was saved shows no message', async () => {
		await open(conflict('a'), conflict('b'));

		await fireEvent.click(keepMine());

		await waitFor(() =>
			expect(screen.getByText('1 conflict needs resolution')).toBeInTheDocument()
		);
		expect(failure()).toBeNull();
	});
});
