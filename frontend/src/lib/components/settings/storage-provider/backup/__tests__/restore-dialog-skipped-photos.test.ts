import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { RestoreProviderInfo, RestoreResult } from '#lib/types/index.ts';

const restoreFromProvider = vi.fn((_request: unknown) =>
	Promise.resolve({ success: true } as RestoreResult)
);
const sheetsProvider: RestoreProviderInfo = {
	providerId: 'prov-1',
	providerType: 'google-drive',
	displayName: 'Drive',
	accountEmail: 'owner@example.com',
	sourceTypes: ['sheets']
};
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		discardUpload: () => {},
		loadRestoreProviders: () => Promise.resolve([sheetsProvider]),
		restoreFromProvider: (request: unknown) => restoreFromProvider(request)
	}
}));

const RestoreDialog = (await import('../RestoreDialog.svelte')).default;

async function previewFromSheets(result: RestoreResult): Promise<void> {
	restoreFromProvider.mockResolvedValue(result);
	render(RestoreDialog, {
		props: {
			open: true,
			backupProviders: [],
			sheetsSyncEnabled: true,
			onRestore: vi.fn(),
			onClose: vi.fn()
		}
	});
	await fireEvent.click(await screen.findByText('Restore from storage'));
	await screen.findByText('In this backup');
}

beforeEach(() => {
	restoreFromProvider.mockReset();
});

describe('RestoreDialog skipped photos', () => {
	test('the preview tells the user how many photos will be skipped', async () => {
		await previewFromSheets({
			success: true,
			preview: { vehicles: 1, expenses: 0, insurance: 0, photos: 1 },
			skipped: { photos: 2 }
		});

		expect(screen.getByTestId('restore-skipped-photos')).toHaveAttribute('role', 'status');
		expect(screen.getByTestId('restore-skipped-photos')).toHaveTextContent(
			"2 photos won't be restored because the trips, expenses or other items they belonged to were deleted before this backup was made. Everything else in the backup will still be restored."
		);
		expect(restoreFromProvider).toHaveBeenCalledWith(
			expect.objectContaining({ sourceType: 'sheets', mode: 'preview' })
		);
	});

	test('no notice when nothing is skipped', async () => {
		await previewFromSheets({ success: true, preview: { vehicles: 1 } });

		expect(screen.queryByTestId('restore-skipped-photos')).toBeNull();
		expect(screen.queryByTestId('restore-skipped-cars')).toBeNull();
	});

	test('the preview names the cars that now belong to someone else', async () => {
		await previewFromSheets({
			success: true,
			preview: { vehicles: 2 },
			skipped: { handedOverCars: [{ id: 'v1', name: 'Daily Driver' }] }
		});

		const note = screen.getByTestId('restore-skipped-cars');
		expect(note).toHaveAttribute('role', 'status');
		expect(note).toHaveTextContent(
			"This car has a new owner since the backup was made, so it and its records won't be restored:"
		);
		expect(within(note).getByRole('listitem')).toHaveTextContent('Daily Driver');
		expect(screen.queryByTestId('restore-skipped-photos')).toBeNull();
	});

	test('several handed-over cars are listed together', async () => {
		await previewFromSheets({
			success: true,
			preview: { vehicles: 3 },
			skipped: {
				photos: 1,
				handedOverCars: [
					{ id: 'v1', name: 'Daily Driver' },
					{ id: 'v2', name: 'Camper' }
				]
			}
		});

		const note = screen.getByTestId('restore-skipped-cars');
		expect(note).toHaveTextContent('These cars have a new owner since the backup was made');
		expect(
			within(note)
				.getAllByRole('listitem')
				.map(li => li.textContent?.trim())
		).toEqual(['Daily Driver', 'Camper']);
		expect(screen.getByTestId('restore-skipped-photos')).toHaveTextContent(
			"1 photo won't be restored"
		);
	});
});
