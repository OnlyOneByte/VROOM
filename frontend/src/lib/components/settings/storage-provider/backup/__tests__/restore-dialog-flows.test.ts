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
const store = vi.hoisted(() => ({
	uploadProgress: null as { sentBytes: number; totalBytes: number } | null,
	restorePhase: null as string | null,
	discards: 0
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		get restorePhase() {
			return store.restorePhase;
		},
		get uploadProgress() {
			return store.uploadProgress;
		},
		discardUpload: () => {
			store.discards++;
		},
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

function mount(
	backupProviders = [{ id: 'prov-zip', displayName: 'Family Drive', providerType: 'google-drive' }]
) {
	return render(RestoreDialog, {
		props: {
			open: true,
			backupProviders,
			sheetsSyncEnabled: false,
			onRestore,
			onClose
		}
	});
}

const dialog = () => screen.getByRole('dialog');
const title = () => within(dialog()).getByRole('heading', { level: 2 }).textContent?.trim();
const button = (name: string | RegExp) => within(dialog()).getByRole('button', { name });
const count = (label: string) =>
	within(dialog()).getByText(label).nextElementSibling?.textContent?.trim();
const backupRows = () =>
	within(dialog())
		.getAllByRole('button')
		.filter(element => /2026/.test(element.textContent ?? ''));

async function chooseFile(name = 'vroom-backup.zip', fromChooser = true) {
	if (fromChooser) await fireEvent.click(await screen.findByText('Upload file'));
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
		expect(count('Vehicles:')).toBe('2');
		expect(count('Expenses:')).toBe('14');
		expect(count('Insurance:')).toBe('1');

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

	test('after a failed preview the same file can be chosen again', async () => {
		uploadBackup.mockRejectedValueOnce(new ApiError('Network error', 503));
		mount();
		await chooseFile();
		await screen.findByText(/Couldn't preview the file/);

		const input = within(dialog()).getByLabelText('Backup file') as HTMLInputElement;
		expect(input.value).toBe('');
		await chooseFile('vroom-backup.zip', false);
		await waitFor(() => expect(title()).toBe('Preview import'));
	});

	test('Back from the preview returns to the start', async () => {
		mount();
		await chooseFile();
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button(/Back/));

		expect(title()).toBe('Restore data');
	});

	test('a finished restore announces what came back', async () => {
		const { appStore } = await import('#lib/stores/app.svelte.ts');
		const showSuccess = vi.spyOn(appStore, 'showSuccess');
		onTestFinished(() => showSuccess.mockRestore());
		uploadBackup.mockImplementation((_file, mode) =>
			Promise.resolve(
				mode === 'preview'
					? PREVIEW
					: ({ success: true, imported: { vehicles: 2, expenses: 14 } } as RestoreResult)
			)
		);
		mount();
		await chooseFile();
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button('Merge'));

		await waitFor(() =>
			expect(showSuccess).toHaveBeenCalledWith('Successfully restored 16 records')
		);
	});
});

describe('restoring from a file with nothing else to restore from', () => {
	test('Back from the preview returns to the file picker and focuses it', async () => {
		mount([]);
		await chooseFile('vroom-backup.zip', false);
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button(/Back/));

		await waitFor(() => expect(title()).toBe('Upload backup file'));
		expect(within(dialog()).queryByRole('button', { name: /Back/ })).toBeNull();
		await waitFor(() => expect(within(dialog()).getByLabelText('Backup file')).toHaveFocus());
	});

	test('closing and reopening starts at the file picker again', async () => {
		const view = mount([]);
		await chooseFile('vroom-backup.zip', false);
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button('Cancel'));
		await view.rerender({ open: true });

		expect(await screen.findByLabelText('Backup file')).toBeInTheDocument();
		expect(title()).toBe('Upload backup file');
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
		const choices = backupRows();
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
		expect(preview?.['idempotencyKey']).toBe('preview-file-old-1772000000000');
		expect(restore?.['idempotencyKey']).toBe('restore-prov-zip-file-old-1772000000000');
	});

	test.each([
		['Family Drive', 'prov-zip'],
		['Office S3', 'prov-other']
	])('with two storages, picking %s lists and restores its backups', async (name, providerId) => {
		loadRestoreProviders.mockResolvedValue([zipProvider, otherProvider]);
		listBackupsFromProvider.mockImplementation(async id => [backup({ providerId: id })]);
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));
		await waitFor(() => expect(title()).toBe('Select storage'));

		await fireEvent.click(within(dialog()).getByText(name));

		await waitFor(() => expect(title()).toBe('Select backup'));
		expect(listBackupsFromProvider).toHaveBeenCalledExactlyOnceWith(providerId);
		await fireEvent.click(backupRows()[0] as HTMLElement);
		await waitFor(() => expect(title()).toBe('Preview import'));
		await fireEvent.click(button('Merge'));

		await waitFor(() => expect(onRestore).toHaveBeenCalled());
		expect(restoreFromProvider.mock.calls.map(([request]) => request['providerId'])).toEqual([
			providerId,
			providerId
		]);
	});

	test('a large file shows how much of it has been uploaded', async () => {
		const MB = 1024 * 1024;
		store.uploadProgress = { sentBytes: 120 * MB, totalBytes: 480 * MB };
		uploadBackup.mockImplementation(() => new Promise(() => {}));
		try {
			mount([]);
			await chooseFile('vroom-backup-photos.zip', false);

			expect(await within(dialog()).findByText('Uploading 120 of 480 MB…')).toBeInTheDocument();
			const bar = within(dialog()).getByRole('progressbar', { name: 'Backup upload' });
			expect(bar).toHaveAttribute('aria-valuenow', String(120 * MB));
			expect(within(dialog()).queryByText('Generating preview...')).toBeNull();
		} finally {
			store.uploadProgress = null;
		}
	});

	test('a file sent again from the preview step shows its upload progress there', async () => {
		const MB = 1024 * 1024;
		uploadBackup.mockImplementation((_file, mode) =>
			mode === 'preview' ? Promise.resolve(PREVIEW) : new Promise(() => {})
		);
		try {
			store.uploadProgress = { sentBytes: 50 * MB, totalBytes: 480 * MB };
			mount([]);
			await chooseFile('vroom-backup-photos.zip', false);
			await waitFor(() => expect(title()).toBe('Preview import'));

			await fireEvent.click(button('Merge'));

			expect(await within(dialog()).findByText('Uploading 50 of 480 MB…')).toBeInTheDocument();
			expect(within(dialog()).getByRole('progressbar', { name: 'Backup upload' })).toHaveAttribute(
				'aria-valuetext',
				'Uploading 50 of 480 MB…'
			);
		} finally {
			store.uploadProgress = null;
		}
	});

	test('pressing Escape while a file uploads lets go of the upload', async () => {
		uploadBackup.mockImplementation(() => new Promise(() => {}));
		mount([]);
		await chooseFile('vroom-backup-photos.zip', false);
		const before = store.discards;

		await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

		await waitFor(() => expect(store.discards).toBe(before + 1));
		expect(onClose).toHaveBeenCalled();
	});

	test('while the restore runs on the server, the dialog says what it is doing', async () => {
		uploadBackup.mockImplementation((_file, mode) =>
			mode === 'preview' ? Promise.resolve(PREVIEW) : new Promise(() => {})
		);
		try {
			store.restorePhase = 'restoring';
			mount([]);
			await chooseFile('vroom-backup.zip', false);
			await waitFor(() => expect(title()).toBe('Preview import'));

			await fireEvent.click(button('Merge'));

			const status = await within(dialog()).findByRole('status');
			expect(status).toHaveTextContent('Restoring your records…');
		} finally {
			store.restorePhase = null;
		}
	});

	test('reading a large backup for its preview says so', async () => {
		uploadBackup.mockImplementation(() => new Promise(() => {}));
		try {
			store.restorePhase = 'reading';
			mount([]);
			await chooseFile('vroom-backup.zip', false);

			expect(await within(dialog()).findByText('Reading the backup…')).toBeInTheDocument();
		} finally {
			store.restorePhase = null;
		}
	});

	test('closing the dialog, or going back from the preview, lets go of the upload', async () => {
		uploadBackup.mockResolvedValue(PREVIEW);
		mount([]);
		await chooseFile('vroom-backup-photos.zip', false);
		await waitFor(() => expect(title()).toBe('Preview import'));
		const before = store.discards;

		await fireEvent.click(button(/Back/));
		expect(store.discards).toBe(before + 1);

		await fireEvent.click(button('Cancel'));
		expect(store.discards).toBe(before + 2);
	});

	test('while a backup is being previewed, the other backups and Back cannot be pressed', async () => {
		restoreFromProvider.mockImplementation(() => new Promise(() => {}));
		mount();
		await fireEvent.click(await screen.findByText('Restore from storage'));
		await waitFor(() => expect(title()).toBe('Select backup'));

		await fireEvent.click(backupRows()[0] as HTMLElement);

		expect(await within(dialog()).findByText('Generating preview...')).toBeInTheDocument();
		for (const row of backupRows()) expect(row).toBeDisabled();
		expect(button(/Back/)).toBeDisabled();
		await fireEvent.click(backupRows()[1] as HTMLElement);
		expect(restoreFromProvider).toHaveBeenCalledOnce();
	});

	test('with no storage connected and Sheets off, it skips the chooser and asks for the file', async () => {
		mount([]);

		expect(await screen.findByLabelText('Backup file')).toBeInTheDocument();
		expect(within(dialog()).queryByText('Restore from storage')).toBeNull();
		expect(within(dialog()).queryByRole('button', { name: 'Back' })).toBeNull();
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

	test('Cancel before a restore starts closes the dialog and tells the page', async () => {
		mount();
		await chooseFile();
		await waitFor(() => expect(title()).toBe('Preview import'));

		await fireEvent.click(button('Cancel'));

		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(uploadBackup).toHaveBeenCalledTimes(1);
	});
});
