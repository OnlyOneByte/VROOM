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
const { formatCurrency, formatDate } = await import('#lib/utils/formatters.ts');
const { getCategoryLabel } = await import('#lib/utils/chart-colors.ts');
const SyncConflictResolver = (await import('../SyncConflictResolver.svelte')).default;

function conflict(id: string, overrides: Partial<SyncConflict['localExpense']> = {}): SyncConflict {
	return {
		id,
		serverExpense: {
			id: `server-${id}`,
			tags: ['service'],
			amount: 40,
			date: '2026-01-09',
			description: 'Edited on the laptop',
			category: 'fuel',
			volume: 28,
			charge: 9
		},
		localExpense: {
			id,
			vehicleId: 'v1',
			tags: ['oil', 'filter'],
			category: 'maintenance',
			amount: 42,
			date: '2026-01-05',
			timestamp: 1_767_600_000_000,
			synced: false,
			version: '3.0',
			description: 'Saved offline at the garage',
			...overrides
		}
	};
}

async function open(...conflicts: SyncConflict[]) {
	syncConflicts.current = conflicts;
	render(SyncConflictResolver);
	return screen.findByRole('dialog');
}

const keepMine = () => screen.getByRole('button', { name: /Keep my version/ });
const keepServer = () => screen.getByRole('button', { name: /Keep server version/ });
const skip = () => screen.getByRole('button', { name: /Skip/ });

beforeEach(() => {
	resolveConflict.mockReset().mockResolvedValue(true);
	syncConflicts.current = [];
});

describe('choosing a version', () => {
	it('shows each version in its own column, field by field', async () => {
		const dialog = await open(conflict('a', { volume: 31.5, charge: 12 }));
		const [mine, theirs] = within(dialog)
			.getAllByRole('heading', { level: 4 })
			.map(heading => heading.parentElement?.parentElement as HTMLElement);
		const field = (column: HTMLElement | undefined, label: string) =>
			within(column as HTMLElement)
				.getByText(label)
				.nextElementSibling?.textContent?.trim();

		expect(field(mine, 'Category:')).toBe(getCategoryLabel('maintenance'));
		expect(field(mine, 'Tags:')).toBe('oil, filter');
		expect(field(mine, 'Amount:')).toBe(formatCurrency(42));
		expect(field(mine, 'Date:')).toBe(formatDate('2026-01-05'));
		expect(field(mine, 'Description:')).toBe('Saved offline at the garage');
		expect(field(mine, 'Volume:')).toBe('31.5');
		expect(field(mine, 'Charge:')).toBe('12');

		expect(field(theirs, 'Category:')).toBe(getCategoryLabel('fuel'));
		expect(field(theirs, 'Tags:')).toBe('service');
		expect(field(theirs, 'Amount:')).toBe(formatCurrency(40));
		expect(field(theirs, 'Date:')).toBe(formatDate('2026-01-09'));
		expect(field(theirs, 'Description:')).toBe('Edited on the laptop');
		expect(field(theirs, 'Volume:')).toBe('28');
		expect(field(theirs, 'Charge:')).toBe('9');
	});

	it('"Keep my version" resolves this conflict with the local copy', async () => {
		const first = conflict('a');
		await open(first);

		await fireEvent.click(keepMine());

		expect(resolveConflict).toHaveBeenCalledWith(first, 'keep_local');
	});

	it('"Keep server version" resolves this conflict with the server copy', async () => {
		const first = conflict('a');
		await open(first);

		await fireEvent.click(keepServer());

		expect(resolveConflict).toHaveBeenCalledWith(first, 'keep_server');
	});
});

describe('after a choice', () => {
	it('a resolved conflict leaves the queue and the next one is shown', async () => {
		const second = conflict('b', { description: 'Second offline entry' });
		await open(conflict('a'), second, conflict('c', { description: 'Third offline entry' }));
		expect(screen.getByText('3 conflicts need resolution')).toBeInTheDocument();

		await fireEvent.click(keepMine());

		await waitFor(() =>
			expect(screen.getByText('2 conflicts need resolution')).toBeInTheDocument()
		);
		expect(syncConflicts.current.map(c => c.id)).toEqual(['b', 'c']);
		expect(screen.getByText('Second offline entry')).toBeInTheDocument();
		expect(screen.queryByText('Third offline entry')).toBeNull();

		await fireEvent.click(keepServer());
		expect(resolveConflict).toHaveBeenLastCalledWith(second, 'keep_server');
	});

	it('resolving the last conflict closes the dialog with an empty queue', async () => {
		await open(conflict('a'));

		await fireEvent.click(keepServer());

		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(syncConflicts.current).toEqual([]);
	});

	it('a conflict that could not be resolved stays queued and can be tried again', async () => {
		resolveConflict.mockResolvedValueOnce(false);
		await open(conflict('a'));

		await fireEvent.click(keepMine());

		await waitFor(() => expect(keepMine()).toBeEnabled());
		expect(syncConflicts.current.map(c => c.id)).toEqual(['a']);
		expect(screen.getByRole('dialog')).toBeInTheDocument();

		await fireEvent.click(keepMine());
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(resolveConflict).toHaveBeenCalledTimes(2);
	});

	it('an error while resolving also keeps the conflict and re-enables the choices', async () => {
		resolveConflict.mockRejectedValueOnce(new Error('network down'));
		await open(conflict('a'));

		await fireEvent.click(keepServer());

		await waitFor(() => expect(keepServer()).toBeEnabled());
		expect(syncConflicts.current.map(c => c.id)).toEqual(['a']);
	});
});

describe('while a choice is being saved', () => {
	it('every choice is disabled and the dialog says it is resolving', async () => {
		let finish: (value: boolean) => void = () => {};
		resolveConflict.mockImplementationOnce(
			() =>
				new Promise(resolve => {
					finish = resolve;
				})
		);
		await open(conflict('a'), conflict('b'));

		await fireEvent.click(keepMine());

		expect(screen.getByText('Resolving conflict...')).toBeInTheDocument();
		expect(keepMine()).toBeDisabled();
		expect(keepServer()).toBeDisabled();
		expect(skip()).toBeDisabled();

		await fireEvent.click(keepServer());
		expect(resolveConflict).toHaveBeenCalledOnce();

		finish(true);
		await waitFor(() => expect(screen.queryByText('Resolving conflict...')).toBeNull());
		expect(keepMine()).toBeEnabled();
	});
});
