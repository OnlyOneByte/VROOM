import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('#lib/components/settings/storage-provider/backup/RestoreDialog.svelte', async () => ({
	default: (await import('./RestoreDialogStub.svelte')).default
}));

const RestoreFromFileRow = (await import('../RestoreFromFileRow.svelte')).default;

describe('RestoreFromFileRow', () => {
	test('Restore… opens the dialog with no storage to choose, and a finished restore shows photo progress and reloads settings', async () => {
		const onRestored = vi.fn();
		render(RestoreFromFileRow, { props: { onRestored } });

		await fireEvent.click(screen.getByRole('button', { name: 'Restore…' }));
		const dialog = await screen.findByRole('dialog');
		expect(dialog.dataset['providers']).toBe('0');

		await fireEvent.click(screen.getByRole('button', { name: 'stub finish restore' }));

		expect(onRestored).toHaveBeenCalledOnce();
		expect(
			(await screen.findAllByText('2 photos put back from the backup')).length
		).toBeGreaterThan(0);
	});
});
