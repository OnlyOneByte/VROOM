import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const retryEntry = vi.hoisted(() => vi.fn());
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({
	withSyncManager: async (run: (manager: { retryEntry: typeof retryEntry }) => unknown) => {
		await run({ retryEntry });
	}
}));
const removeOfflineExpense = vi.hoisted(() => vi.fn());
vi.mock('#lib/utils/sync/expense-outbox.ts', () => ({ removeOfflineExpense }));

const PendingSyncNote = (await import('../PendingSyncNote.svelte')).default;

const props = { entryId: 'offline_1', returnTo: '/expenses?category=fuel', label: '$40.00 Arco' };

describe('PendingSyncNote', () => {
	test('a row that is still saving is marked Unsynced, with no actions', () => {
		render(PendingSyncNote, { props: { ...props, pending: { status: 'saving' } } });

		expect(screen.getByText('Unsynced')).toBeInTheDocument();
		expect(screen.queryByRole('button')).toBeNull();
	});

	test('a refused row says why, offers Retry, and Edit opens the saved entry and comes back', async () => {
		render(PendingSyncNote, {
			props: { ...props, pending: { status: 'failed', error: 'Mileage too low', editable: true } }
		});

		expect(screen.getByText('Not saved: Mileage too low')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Edit $40.00 Arco' })).toHaveAttribute(
			'href',
			'/expenses/new?queued=offline_1&returnTo=%2Fexpenses%3Fcategory%3Dfuel'
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Retry saving $40.00 Arco' }));
		expect(retryEntry).toHaveBeenCalledWith('offline_1');
	});

	test('a row that failed on a network error offers Retry and Discard, not Edit', () => {
		render(PendingSyncNote, {
			props: { ...props, pending: { status: 'failed', error: 'Server down', editable: false } }
		});

		expect(screen.getByRole('button', { name: 'Retry saving $40.00 Arco' })).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: /Edit/ })).toBeNull();
	});

	test('a row that reached the server but whose receipt failed says it was saved', async () => {
		render(PendingSyncNote, {
			props: {
				...props,
				pending: {
					status: 'failed',
					error: "A photo couldn't be uploaded: No storage provider configured",
					reachedServer: true
				}
			}
		});

		expect(
			screen.getByText(
				"Saved, but the receipt didn't upload: Receipts have no photo source yet. Choose one, then retry."
			)
		).toBeInTheDocument();
		expect(screen.queryByText(/Not saved/)).toBeNull();
		await fireEvent.click(
			screen.getByRole('button', { name: 'Retry uploading the receipt for $40.00 Arco' })
		);
		expect(retryEntry).toHaveBeenCalledWith('offline_1');
	});

	test('a failed edit or delete keeps its reason but offers no Retry or Edit without write access', () => {
		const edit = { status: 'failed', kind: 'edit', error: 'Server down' } as const;
		const writer = render(PendingSyncNote, { props: { ...props, pending: edit } });
		expect(
			screen.getByRole('button', { name: 'Retry saving changes to $40.00 Arco' })
		).toBeVisible();
		expect(screen.getByRole('link', { name: 'Edit $40.00 Arco' })).toBeVisible();
		writer.unmount();

		const reader = render(PendingSyncNote, { props: { ...props, pending: edit, canWrite: false } });
		expect(screen.getByText('Changes not saved: Server down')).toBeInTheDocument();
		expect(screen.queryByRole('button')).toBeNull();
		expect(screen.queryByRole('link')).toBeNull();
		reader.unmount();

		render(PendingSyncNote, {
			props: {
				...props,
				pending: { status: 'failed', kind: 'delete', error: 'Server down' },
				canWrite: false
			}
		});
		expect(screen.getByText('Not deleted: Server down')).toBeInTheDocument();
		expect(screen.queryByRole('button')).toBeNull();
	});

	test('a failed edit the server refused for lack of access offers no Retry or Edit', () => {
		render(PendingSyncNote, {
			props: {
				...props,
				pending: { status: 'failed', kind: 'edit', error: 'No access', editable: false }
			}
		});
		expect(screen.getByText('Changes not saved: No access')).toBeInTheDocument();
		expect(screen.queryByRole('button')).toBeNull();
		expect(screen.queryByRole('link')).toBeNull();
	});

	test('an edit conflict offers Apply my changes only with write access, and Reload either way', () => {
		const conflict = {
			status: 'failed',
			kind: 'edit',
			error: 'This expense changed elsewhere',
			conflict: true
		} as const;
		const writer = render(PendingSyncNote, { props: { ...props, pending: conflict } });
		expect(screen.getByRole('button', { name: 'Apply my changes to $40.00 Arco' })).toBeVisible();
		writer.unmount();

		const reader = render(PendingSyncNote, {
			props: { ...props, pending: conflict, canWrite: false }
		});
		expect(screen.getByText('This expense changed elsewhere')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Apply my changes/ })).toBeNull();
		expect(
			screen.getByRole('button', { name: 'Reload $40.00 Arco without my changes' })
		).toBeVisible();
		reader.unmount();

		render(PendingSyncNote, { props: { ...props, pending: { ...conflict, editable: false } } });
		expect(screen.queryByRole('button', { name: /Apply my changes/ })).toBeNull();
	});

	test('no row state announces itself, so the toast is the one status message', () => {
		const states = [
			{ status: 'saving' },
			{ status: 'failed', error: 'Mileage too low', editable: true },
			{ status: 'failed', kind: 'edit', error: 'Server down' },
			{ status: 'failed', kind: 'edit', error: 'Changed elsewhere', conflict: true },
			{ status: 'failed', kind: 'delete', error: 'Server down' }
		] as const;
		for (const pending of states) {
			const { container, unmount } = render(PendingSyncNote, { props: { ...props, pending } });
			expect(container.textContent).not.toBe('');
			expect(
				container.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]')
			).toHaveLength(0);
			unmount();
		}
	});

	test('Discard asks first, then removes the entry from this device', async () => {
		render(PendingSyncNote, {
			props: { ...props, pending: { status: 'failed', error: 'Mileage too low', editable: true } }
		});

		await fireEvent.click(screen.getByRole('button', { name: 'Discard $40.00 Arco' }));
		expect(removeOfflineExpense).not.toHaveBeenCalled();
		expect(await screen.findByText('Discard this unsynced expense?')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
		expect(removeOfflineExpense).toHaveBeenCalledWith('offline_1');
	});
});
