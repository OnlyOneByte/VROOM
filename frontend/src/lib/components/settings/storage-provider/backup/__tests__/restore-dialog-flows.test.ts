import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi
} from 'vitest';
import type { BackupFileInfo, RestoreProviderInfo, RestoreResult } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

const zipProvider: RestoreProviderInfo = {
	providerId: 'prov-zip',
	providerType: 'google-drive',
	displayName: 'Family Drive',
	accountEmail: 'owner@example.com',
	sourceTypes: ['zip']
};
const otherProvider: RestoreProviderInfo = {
	providerId: 'prov-other',
	providerType: 's3',
	displayName: 'Office S3',
	accountEmail: 'office@example.com',
	sourceTypes: ['zip']
};

function backup(overrides: Partial<BackupFileInfo> = {}): BackupFileInfo {
	return {
		providerId: 'prov-zip',
		providerName: 'Family Drive',
		providerType: 'google-drive',
		fileRef: 'file-new',
		fileName: 'vroom-backup-new.zip',
		size: 2048,
		createdTime: '2026-03-04T10:00:00.000Z',
		isLatest: true,
		...overrides
	};
}

const PREVIEW: RestoreResult = {
	success: true,
	preview: { vehicles: 2, expenses: 14, insurance: 1, financing: 1, insurancePolicyVehicles: 2 }
} as RestoreResult;
const RESTORED = { success: true } as RestoreResult;

const loadRestoreProviders = vi.fn<() => Promise<RestoreProviderInfo[]>>();
const listBackupsFromProvider = vi.fn<(providerId: string) => Promise<BackupFileInfo[]>>();
const restoreFromProvider = vi.fn<(request: Record<string, unknown>) => Promise<RestoreResult>>();
const uploadBackup = vi.fn<(file: File, mode: string) => Promise<RestoreResult>>();
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		loadRestoreProviders: () => loadRestoreProviders(),
		listBackupsFromProvider: (providerId: string) => listBackupsFromProvider(providerId),
		restoreFromProvider: (request: Record<string, unknown>) => restoreFromProvider(request),
		uploadBackup: (file: File, mode: string) => uploadBackup(file, mode),
		load: () => Promise.resolve()
	}
}));
vi.mock('#lib/stores/provider-catalog.svelte.ts', () => ({
	providerCatalog: { load: () => Promise.resolve(), storageEntry: () => undefined }
}));

const RestoreDialog = (await import('../RestoreDialog.svelte')).default;

const onRestore = vi.fn();
const onClose = vi.fn();

function mount() {
	render(RestoreDialog, {
		props: {
			open: true,
			backupProviders: [
				{ id: 'prov-zip', displayName: 'Family Drive', providerType: 'google-drive' }
			],
			sheetsSyncEnabled: false,
			onRestore,
			onClose
		}
	});
}

const dialog = () => screen.getByRole('dialog');
const title = () => within(dialog()).getByRole('heading', { level: 2 }).textContent?.trim();
const button = (name: string | RegExp) => within(dialog()).getByRole('button', { name });

async function chooseFile(name = 'vroom-backup.zip') {
	await fireEvent.click(await screen.findByText('Upload file'));
	const file = new File(['zip-bytes'], name, { type: 'application/zip' });
	const input = within(dialog()).getByLabelText('Backup file') as HTMLInputElement;
	input.files = [file] as unknown as FileList;
	await fireEvent.change(input);
	return file;
}

const nativeFiles = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');

beforeAll(() => {
	Object.defineProperty(HTMLInputElement.prototype, 'files', {
		...nativeFiles,
		set(this: HTMLInputElement, value: FileList | null | undefined) {
			if (value != null) nativeFiles?.set?.call(this, value);
		}
	});
});

afterAll(() => {
	if (nativeFiles) Object.defineProperty(HTMLInputElement.prototype, 'files', nativeFiles);
});

beforeEach(() => {
	loadRestoreProviders.mockReset().mockResolvedValue([zipProvider]);
	listBackupsFromProvider
		.mockReset()
		.mockResolvedValue([
			backup(),
			backup({ fileRef: 'file-old', isLatest: false, createdTime: '2026-02-01T10:00:00.000Z' })
		]);
	restoreFromProvider
		.mockReset()
		.mockImplementation(request =>
			Promise.resolve(request['mode'] === 'preview' ? PREVIEW : RESTORED)
		);
	uploadBackup
		.mockReset()
		.mockImplementation((_file, mode) => Promise.resolve(mode === 'preview' ? PREVIEW : RESTORED));
	onRestore.mockClear();
	onClose.mockClear();
});

describe('restoring from an uploaded file', () => {
	test('choosing a file previews it, and Replace everything restores that file in replace mode', async () => {
		mount();
		const file = await chooseFile();

		expect(uploadBackup).toHaveBeenCalledWith(file, 'preview');
		await waitFor(() => expect(title()).toBe('Preview import'));
		expect(within(dialog()).getByText('Expenses:').nextElementSibling).toHaveTextContent('14');

		await fireEvent.click(within(dialog()).getByLabelText(/Replace everything/));
		await fireEvent.click(button('Replace everything'));

		await waitFor(() => expect(onRestore).toHaveBeenCalledWith(RESTORED));
		expect(uploadBackup).toHaveBeenLastCalledWith(file, 'replace');
		expect(onClose).toHaveBeenCalledOnce();
	});

	test('a file that cannot be previewed says why and stays on the file step', async () => {
		uploadBackup.mockRejectedValue(new ApiError('This is not a VROOM backup', 400));
		mount();
		await chooseFile('photos.zip');

		expect(
			await screen.findByText("Couldn't preview the file. This is not a VROOM backup.")
		).toBeInTheDocument();
		expect(title()).toBe('Upload backup file');
		expect(within(dialog()).queryByRole('button', { name: 'Merge' })).toBeNull();
	});

	test('Back from the preview returns to the start and forgets the file', async () => {
		mount();
		await chooseFile();
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button(/Back/));

		expect(title()).toBe('Restore data');
		await fireEvent.click(screen.getByText('Upload file'));
		expect(title()).toBe('Upload backup file');
		expect(within(dialog()).queryByText('Expenses:')).toBeNull();
	});
});

describe('restoring a ZIP backup from storage', () => {
	test('with one ZIP source the backups load at once, and picking one previews and merges that file', async () => {
		const now = vi.spyOn(Date, 'now').mockReturnValue(1_772_000_000_000);
		onTestFinished(() => now.mockRestore());
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));

		await waitFor(() => expect(title()).toBe('Select backup'));
		expect(listBackupsFromProvider).toHaveBeenCalledWith('prov-zip');
		const choices = within(dialog())
			.getAllByRole('button')
			.filter(element => /KB|B$/.test(element.textContent ?? ''));
		expect(choices).toHaveLength(2);
		expect(within(choices[0] as HTMLElement).getByText('Latest')).toBeInTheDocument();
		expect(within(choices[1] as HTMLElement).queryByText('Latest')).toBeNull();

		await fireEvent.click(choices[1] as HTMLElement);
		await waitFor(() => expect(title()).toBe('Preview import'));
		expect(restoreFromProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				providerId: 'prov-zip',
				sourceType: 'zip',
				mode: 'preview',
				fileRef: 'file-old'
			})
		);

		await fireEvent.click(button('Merge'));
		await waitFor(() => expect(onRestore).toHaveBeenCalledWith(RESTORED));
		expect(restoreFromProvider).toHaveBeenLastCalledWith(
			expect.objectContaining({
				providerId: 'prov-zip',
				sourceType: 'zip',
				mode: 'merge',
				fileRef: 'file-old'
			})
		);
		const [preview, restore] = restoreFromProvider.mock.calls.map(([request]) => request);
		expect(restore?.['idempotencyKey']).not.toBe(preview?.['idempotencyKey']);
	});

	test('storage with no backups says so instead of an empty list', async () => {
		listBackupsFromProvider.mockResolvedValue([]);
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));

		expect(await screen.findByText('No backups found. Create a backup first.')).toBeInTheDocument();
	});

	test('a failed backup list says why', async () => {
		listBackupsFromProvider.mockRejectedValue(new ApiError('Drive access was revoked', 403));
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));

		expect(
			await screen.findByText("Couldn't load the backups. Drive access was revoked.")
		).toBeInTheDocument();
	});

	test('a backup that cannot be previewed says why and keeps the list to pick another', async () => {
		restoreFromProvider.mockRejectedValue(new ApiError('The backup file is damaged', 422));
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));
		await waitFor(() => expect(title()).toBe('Select backup'));

		await fireEvent.click(
			within(dialog()).getAllByText('Latest')[0]?.closest('button') as HTMLElement
		);

		expect(
			await screen.findByText("Couldn't preview the backup. The backup file is damaged.")
		).toBeInTheDocument();
		expect(title()).toBe('Select backup');
		expect(within(dialog()).getByText('Latest')).toBeInTheDocument();
	});

	test('Back walks from the preview to the backup list, then to the storage list, then to the start', async () => {
		loadRestoreProviders.mockResolvedValue([zipProvider, otherProvider]);
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));
		await waitFor(() => expect(title()).toBe('Select storage'));
		await fireEvent.click(within(dialog()).getByText('Family Drive'));
		await waitFor(() => expect(title()).toBe('Select backup'));
		await fireEvent.click(within(dialog()).getByText('Latest').closest('button') as HTMLElement);
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button(/Back/));
		expect(title()).toBe('Select backup');
		expect(within(dialog()).getByText('Latest')).toBeInTheDocument();
		expect(listBackupsFromProvider).toHaveBeenCalledOnce();

		await fireEvent.click(button(/Back/));
		expect(title()).toBe('Select storage');
		expect(within(dialog()).getByText('Office S3')).toBeInTheDocument();

		await fireEvent.click(button(/Back/));
		expect(title()).toBe('Restore data');
	});
});

describe('while a restore is running', () => {
	test('the dialog cannot be dismissed, and closing afterwards tells the page', async () => {
		let finish: (result: RestoreResult) => void = () => {};
		uploadBackup.mockImplementation((_file, mode) =>
			mode === 'preview'
				? Promise.resolve(PREVIEW)
				: new Promise(resolve => {
						finish = resolve;
					})
		);
		mount();
		await chooseFile();
		await waitFor(() => expect(title()).toBe('Preview import'));
		await fireEvent.click(button('Merge'));

		expect(button('Cancel')).toBeDisabled();
		expect(within(dialog()).queryByRole('button', { name: 'Close' })).toBeNull();
		await fireEvent.keyDown(dialog(), { key: 'Escape' });
		expect(screen.getByRole('dialog')).toBeInTheDocument();
		expect(onClose).not.toHaveBeenCalled();

		finish(RESTORED);
		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
		expect(onRestore).toHaveBeenCalledWith(RESTORED);
	});

	test('Escape before a restore starts closes the dialog and tells the page', async () => {
		mount();
		await screen.findByText('Upload file');

		await fireEvent.keyDown(dialog(), { key: 'Escape' });

		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
		expect(onRestore).not.toHaveBeenCalled();
	});
});
