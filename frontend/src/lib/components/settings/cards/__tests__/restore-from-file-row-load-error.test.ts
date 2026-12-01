import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('#lib/components/settings/storage-provider/backup/RestoreDialog.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});

const { appStore } = await import('#lib/stores/app.svelte.ts');
const RestoreFromFileRow = (await import('../RestoreFromFileRow.svelte')).default;

describe('RestoreFromFileRow when the dialog cannot load', () => {
	test('says the dialog could not open instead of doing nothing', async () => {
		const showError = vi.spyOn(appStore, 'showError');
		render(RestoreFromFileRow, { props: { onRestored: vi.fn() } });

		await fireEvent.click(screen.getByRole('button', { name: 'Restore…' }));

		await vi.waitFor(() =>
			expect(showError).toHaveBeenCalledWith(expect.stringMatching(/^Couldn't open this dialog\./))
		);
		expect(screen.queryByRole('dialog')).toBeNull();
	});
});
