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
			description: `Expense ${id}`,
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

type Settle = { resolve: (saved: boolean) => void; reject: (error: Error) => void };

async function saveThenReopen(): Promise<Settle> {
	const settle: Settle = { resolve: () => {}, reject: () => {} };
	resolveConflict.mockImplementationOnce(
		() =>
			new Promise((resolve, reject) => {
				settle.resolve = resolve;
				settle.reject = reject;
			})
	);
	await open(conflict('a'));
	await fireEvent.click(keepMine());
	await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	syncConflicts.current = [conflict('b'), conflict('a')];
	expect(await screen.findByRole('dialog')).toBeInTheDocument();
	expect(resolveConflict).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'keep_local');
	return settle;
}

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
		expect(message).toHaveTextContent('It may not have reached the server');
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

	it.each([
		['the close button', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
		['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })]
	])('a message closed with %s does not come back with the next conflicts', async (_how, close) => {
		resolveConflict.mockResolvedValueOnce(false);
		await open(conflict('a'));
		await fireEvent.click(keepMine());
		expect(await screen.findByText("Couldn't save your choice")).toBeInTheDocument();

		await close();
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		syncConflicts.current = [conflict('a'), conflict('b')];

		expect(await screen.findByRole('dialog')).toBeInTheDocument();
		expect(failure()).toBeNull();
	});

	it('a save that fails after the dialog was closed does not show on the next opening', async () => {
		let fail: (value: boolean) => void = () => {};
		resolveConflict.mockImplementationOnce(() => new Promise(resolve => (fail = resolve)));
		await open(conflict('a'));
		await fireEvent.click(keepMine());

		await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		fail(false);
		syncConflicts.current = [conflict('a'), conflict('b')];

		expect(await screen.findByRole('dialog')).toBeInTheDocument();
		expect(failure()).toBeNull();
	});

	it.each([
		['refused', (settle: Settle) => settle.resolve(false)],
		['thrown', (settle: Settle) => settle.reject(new Error('network down'))]
	])(
		'a save %s after the dialog reopened does not show on the new conflict',
		async (_case, end) => {
			const settle = await saveThenReopen();

			end(settle);

			await waitFor(() => expect(keepMine()).toBeEnabled());
			expect(failure()).toBeNull();
			expect(screen.getByText('Expense b')).toBeInTheDocument();
			expect(syncConflicts.current.map(c => c.id)).toEqual(['b', 'a']);
		}
	);

	it('a choice that was saved shows no message', async () => {
		await open(conflict('a'), conflict('b'));

		await fireEvent.click(keepMine());

		await waitFor(() =>
			expect(screen.getByText('1 conflict needs resolution')).toBeInTheDocument()
		);
		expect(failure()).toBeNull();
	});
});

describe('when a slow save finishes after the dialog reopened', () => {
	it('removes the conflict it saved and keeps the new one on screen', async () => {
		const settle = await saveThenReopen();
		expect(screen.getByText('Expense b')).toBeInTheDocument();

		settle.resolve(true);

		await waitFor(() => expect(syncConflicts.current.map(c => c.id)).toEqual(['b']));
		expect(screen.getByText('Expense b')).toBeInTheDocument();
		expect(screen.getByText('1 conflict needs resolution')).toBeInTheDocument();
		expect(resolveConflict).toHaveBeenCalledTimes(1);
	});

	it('stays on the conflict on screen when the list changed meanwhile', async () => {
		const settle = await saveThenReopen();
		syncConflicts.current = [conflict('c'), conflict('b'), conflict('a')];
		expect(await screen.findByText('3 conflicts need resolution')).toBeInTheDocument();
		expect(screen.getByText('Expense b')).toBeInTheDocument();

		settle.resolve(true);

		await waitFor(() => expect(syncConflicts.current.map(c => c.id)).toEqual(['c', 'b']));
		expect(screen.getByText('Expense b')).toBeInTheDocument();
		expect(screen.queryByText('Expense c')).toBeNull();
	});
});
