import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { hasPendingSave } from '#lib/utils/pending-saves.ts';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { UserProviderInfo } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/env', () => ({ browser: true }));
vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/settings/providers/drive-1/edit') }
}));

interface ProviderPayload {
	displayName?: string;
	config?: Record<string, unknown>;
	credentials?: Record<string, unknown>;
}

const updateProvider = vi.fn((_id: string, _data: ProviderPayload) =>
	Promise.resolve({} as UserProviderInfo)
);
const createProvider = vi.fn((data: ProviderPayload) =>
	Promise.resolve({ id: 'drive-new', ...data } as unknown as UserProviderInfo)
);
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: {
		getCatalog: async () =>
			(await import('#lib/stores/__tests__/provider-catalog-fixtures.ts')).PROVIDER_CATALOG,
		updateProvider: (id: string, data: ProviderPayload) => updateProvider(id, data),
		createProvider: (data: ProviderPayload) => createProvider(data),
		deleteProvider: vi.fn()
	}
}));

const getSettings = vi.fn(() => Promise.resolve({} as Record<string, unknown>));
const updateSettings = vi.fn((_updates: Record<string, unknown>) =>
	Promise.resolve({} as Record<string, unknown>)
);
vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: {
		getSettings: () => getSettings(),
		updateSettings: (updates: Record<string, unknown>) => updateSettings(updates)
	}
}));

const { appStore } = await import('#lib/stores/app.svelte.ts');
const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
const ProviderForm = (await import('../ProviderForm.svelte')).default;

const STORED_PROVIDER: UserProviderInfo = {
	id: 'drive-1',
	domain: 'storage',
	providerType: 'google-drive',
	displayName: 'My Drive',
	status: 'active',
	config: {
		providerRootPath: 'VROOM',
		photoRootPath: 'Receipts',
		accountEmail: 'owner@example.com'
	},
	createdAt: '2026-01-01T00:00:00.000Z'
};

const STORED_FOLDER_SETTINGS = {
	vehicle_photos: { enabled: true, folderPath: 'Vehicle' },
	expense_receipts: { enabled: true, folderPath: 'Receipts' },
	insurance_docs: { enabled: true, folderPath: 'Insurance' },
	odometer_readings: { enabled: true, folderPath: 'Odometer' }
};

const SETTINGS_RESPONSE = {
	storageConfig: {
		defaults: {
			vehicle_photos: 'drive-1',
			expense_receipts: null,
			insurance_docs: null,
			odometer_readings: null
		},
		providerCategories: { 'drive-1': STORED_FOLDER_SETTINGS }
	},
	backupConfig: { providers: {} }
};

function renderEdit() {
	return render(ProviderForm, {
		props: {
			providerId: 'drive-1',
			existingProvider: STORED_PROVIDER,
			existingFolderSettings: STORED_FOLDER_SETTINGS
		}
	});
}

const rootPathInput = () => screen.getByLabelText('Photo folder') as HTMLInputElement;
const displayNameInput = () => screen.getByLabelText('Name') as HTMLInputElement;
const saveButton = () => screen.getByRole('button', { name: /^(save storage|save changes)$/i });

async function awaitLoaded() {
	await vi.waitFor(() => expect(displayNameInput().value).toBe('My Drive'));
	await vi.waitFor(() => expect(settingsStore.settings).not.toBeNull());
	await new Promise(r => setTimeout(r, 0));
}

function sentConfig(call = 0): Record<string, unknown> {
	return updateProvider.mock.calls[call]?.[1]?.config ?? {};
}

function toasts(): { type: string; message: string }[] {
	return appStore.notifications.map(n => ({ type: n.type, message: n.message }));
}

beforeAll(async () => {
	const { providerCatalog } = await import('#lib/stores/provider-catalog.svelte.ts');
	await providerCatalog.ensureLoaded();
});

describe('ProviderForm — an edit-save preserves config the form does not manage', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		appStore.clearNotifications();
		settingsStore.reset();
		getSettings.mockResolvedValue(SETTINGS_RESPONSE);
		updateSettings.mockResolvedValue({});
		updateProvider.mockResolvedValue({} as UserProviderInfo);
	});

	test('renaming a Google Drive provider keeps its accountEmail', async () => {
		renderEdit();
		await awaitLoaded();

		await fireEvent.input(displayNameInput(), { target: { value: 'My Drive 2' } });
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());

		expect(sentConfig()['accountEmail']).toBe('owner@example.com');
	});

	test('a provider save in flight counts as unsaved changes until the form closes', async () => {
		updateProvider.mockReturnValue(new Promise(() => {}));
		const { unmount } = renderEdit();
		await awaitLoaded();
		expect(hasPendingSave()).toBe(false);

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());

		expect(hasPendingSave()).toBe(true);
		unmount();
		expect(hasPendingSave()).toBe(false);
	});

	test('the stored photo root path is shown, and saved back unchanged', async () => {
		renderEdit();
		await awaitLoaded();

		expect(rootPathInput().value).toBe('Receipts');

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());

		expect(sentConfig()['photoRootPath']).toBe('Receipts');
	});

	test('an edited photo root path is saved by the form’s own Save', async () => {
		renderEdit();
		await awaitLoaded();

		await fireEvent.input(rootPathInput(), { target: { value: 'Scans' } });
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());

		expect(sentConfig()['photoRootPath']).toBe('Scans');
	});

	test('typing in a sibling field does not rewrite the photo root path', async () => {
		renderEdit();
		await awaitLoaded();

		await fireEvent.input(rootPathInput(), { target: { value: 'Scans' } });
		await fireEvent.input(displayNameInput(), { target: { value: 'My Drive 2' } });

		expect(rootPathInput().value).toBe('Scans');
	});

	test('the folder-settings save names this provider and invents no category defaults', async () => {
		renderEdit();
		await awaitLoaded();
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalled());

		const sent = updateSettings.mock.calls[0]?.[0] as {
			storageConfig?: { defaults: unknown; providerCategories: Record<string, unknown> };
		};
		expect(sent.storageConfig?.defaults).toEqual(SETTINGS_RESPONSE.storageConfig.defaults);
		expect(Object.keys(sent.storageConfig?.providerCategories ?? {})).toEqual(['drive-1']);
	});
});

describe('ProviderForm — folder defaults follow the provider type', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		appStore.clearNotifications();
		settingsStore.reset();
		getSettings.mockResolvedValue({ storageConfig: undefined, backupConfig: { providers: {} } });
		updateSettings.mockResolvedValue({});
	});

	const folderInput = (name: string) => screen.getByDisplayValue(name) as HTMLInputElement;

	test('switching from S3 to Google Drive swaps in the Drive folder names', async () => {
		render(ProviderForm, { props: {} });

		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i }));
		expect(folderInput('vehicles')).toBeTruthy();
		await fireEvent.click(screen.getByRole('button', { name: /Google Drive/i }));

		expect(folderInput('Vehicle')).toBeTruthy();
		expect(screen.queryByDisplayValue('vehicles')).toBeNull();
	});

	test('editing keeps stored folders that differ from the type defaults', async () => {
		getSettings.mockResolvedValue(SETTINGS_RESPONSE);
		const custom = {
			...STORED_FOLDER_SETTINGS,
			vehicle_photos: { enabled: true, folderPath: 'Cars' }
		};
		render(ProviderForm, {
			props: {
				providerId: 'drive-1',
				existingProvider: STORED_PROVIDER,
				existingFolderSettings: custom
			}
		});
		await vi.waitFor(() => expect(displayNameInput().value).toBe('My Drive'));
		await vi.waitFor(() => expect(settingsStore.settings).not.toBeNull());
		await new Promise(r => setTimeout(r, 0));

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalled());
		const sent = updateSettings.mock.calls[0]?.[0] as {
			storageConfig?: {
				providerCategories: Record<string, Record<string, { folderPath: string }>>;
			};
		};
		expect(sent.storageConfig?.providerCategories['drive-1']?.['vehicle_photos']?.folderPath).toBe(
			'Cars'
		);
	});
});

describe('ProviderForm — a new provider stores the photo root path the user typed', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		appStore.clearNotifications();
		getSettings.mockResolvedValue({ storageConfig: undefined, backupConfig: { providers: {} } });
		updateSettings.mockResolvedValue({});
	});

	test('offers only the storage types that have a form, with no "Soon" placeholders', () => {
		render(ProviderForm, { props: {} });

		expect(screen.getByRole('button', { name: /Google Drive/i })).toBeTruthy();
		expect(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i })).toBeTruthy();
		expect(screen.getByRole('button', { name: /Google Photos/i })).toBeTruthy();
		expect(screen.queryByRole('button', { name: /OneDrive|Dropbox/i })).toBeNull();
		expect(screen.queryByText('Soon')).toBeNull();
	});

	test('with several types and none picked, a hint says to choose one, and goes once one is', async () => {
		render(ProviderForm, { props: {} });

		const group = screen.getByRole('group', { name: 'Type' });
		expect(group).toHaveTextContent('Choose a type to continue.');
		expect(screen.queryByLabelText('Name')).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i }));

		expect(screen.queryByText('Choose a type to continue.')).toBeNull();
		expect(screen.getByLabelText('Name')).toBeInTheDocument();
	});

	test('the type chips form a labelled group and say which one is picked', async () => {
		render(ProviderForm, { props: {} });

		const s3 = screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i });
		const drive = screen.getByRole('button', { name: /Google Drive/i });
		expect(screen.getByRole('group', { name: 'Type' })).toContainElement(s3);
		expect(s3).toHaveAttribute('aria-pressed', 'false');

		await fireEvent.click(s3);

		expect(s3).toHaveAttribute('aria-pressed', 'true');
		expect(drive).toHaveAttribute('aria-pressed', 'false');
	});

	test('clicking the type that is already picked keeps what was typed', async () => {
		render(ProviderForm, { props: {} });
		const s3 = screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i });
		await fireEvent.click(s3);
		await fireEvent.input(screen.getByLabelText('Endpoint'), {
			target: { value: 'https://s3.example.com' }
		});
		await fireEvent.input(rootPathInput(), { target: { value: 'vroom/scans' } });

		await fireEvent.click(s3);

		expect(screen.getByLabelText('Endpoint')).toHaveValue('https://s3.example.com');
		expect(rootPathInput().value).toBe('vroom/scans');
	});

	test('a backup folder path with ".." is marked invalid and names the problem', async () => {
		render(ProviderForm, { props: {} });
		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i }));
		const path = screen.getByLabelText('Backup folder path');

		await fireEvent.input(path, { target: { value: '../escape' } });

		expect(path).toHaveAttribute('aria-invalid', 'true');
		expect(path).toHaveAccessibleDescription('Folder path must not contain ".."');
	});

	test('picking a type seeds its default path, and an edit of that path is what gets saved', async () => {
		render(ProviderForm, { props: {} });

		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/i }));
		expect(rootPathInput().value).toBe('vroom/photos');

		await fireEvent.input(rootPathInput(), { target: { value: 'vroom/scans' } });
		await fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'My Bucket' } });
		await fireEvent.input(screen.getByLabelText('Endpoint'), {
			target: { value: 'https://s3.example.com' }
		});
		await fireEvent.input(screen.getByLabelText('Bucket'), { target: { value: 'vroom' } });
		await fireEvent.input(screen.getByLabelText('Region'), { target: { value: 'us-east-1' } });
		await fireEvent.input(screen.getByLabelText('Access Key ID'), { target: { value: 'AKIA' } });
		await fireEvent.input(screen.getByLabelText('Secret Access Key'), {
			target: { value: 'secret' }
		});

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(createProvider).toHaveBeenCalled());

		const config = createProvider.mock.calls[0]?.[0]?.config ?? {};
		expect(config['photoRootPath']).toBe('vroom/scans');
		expect(rootPathInput().value).toBe('vroom/scans');

		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalled());
		const sent = updateSettings.mock.calls[0]?.[0] as {
			storageConfig?: {
				defaults: Record<string, string | null>;
				providerCategories: Record<string, Record<string, { folderPath: string }>>;
			};
		};
		const folders = sent.storageConfig?.providerCategories['drive-new'] ?? {};
		expect(folders['vehicle_photos']?.folderPath).toBe('vehicles');
		expect(folders['expense_receipts']?.folderPath).toBe('receipts');
		expect(sent.storageConfig?.defaults, 'leaves the defaults the server filled').toEqual({});
	});
});

describe('ProviderForm — a photo-only provider has no ZIP backup', () => {
	const PHOTOS_PROVIDER: UserProviderInfo = {
		...STORED_PROVIDER,
		id: 'photos-1',
		providerType: 'google-photos',
		displayName: 'My Photos'
	};
	const staleZip = { enabled: true, folderPath: 'Backups', retentionCount: 10 };

	beforeEach(() => {
		vi.clearAllMocks();
		appStore.clearNotifications();
		settingsStore.reset();
		getSettings.mockResolvedValue({
			...SETTINGS_RESPONSE,
			backupConfig: { providers: { 'photos-1': staleZip } }
		});
		updateSettings.mockResolvedValue({});
		updateProvider.mockResolvedValue({} as UserProviderInfo);
	});

	test('the edit form has no Backups section and saves a stale ZIP setting as off', async () => {
		render(ProviderForm, {
			props: {
				providerId: 'photos-1',
				existingProvider: PHOTOS_PROVIDER,
				existingFolderSettings: STORED_FOLDER_SETTINGS
			}
		});
		await vi.waitFor(() => expect(displayNameInput().value).toBe('My Photos'));
		await vi.waitFor(() => expect(settingsStore.settings).not.toBeNull());
		await new Promise(r => setTimeout(r, 0));

		expect(screen.getByRole('region', { name: 'Photos' })).toBeInTheDocument();
		expect(screen.queryByRole('region', { name: 'Backups' })).toBeNull();
		expect(screen.queryByLabelText(/zip backup/i)).toBeNull();

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));

		const sent = updateSettings.mock.calls[1]?.[0] as {
			backupConfig?: { providers: Record<string, { enabled: boolean }> };
		};
		expect(sent.backupConfig?.providers['photos-1']?.enabled).toBe(false);
	});
});

describe('ProviderForm — a settings save that fails is reported, not announced as success', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		appStore.clearNotifications();
		settingsStore.reset();
		getSettings.mockResolvedValue(SETTINGS_RESPONSE);
		updateProvider.mockResolvedValue({} as UserProviderInfo);
	});

	test('a rejected folder-settings save warns instead of claiming success', async () => {
		updateSettings.mockRejectedValue(new Error('400'));

		renderEdit();
		await awaitLoaded();
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalled());

		await vi.waitFor(() => {
			const warning = toasts().find(t => t.type === 'warning');
			expect(warning?.message).toMatch(/folder settings/i);
		});
		expect(toasts().some(t => t.type === 'success')).toBe(false);
	});

	test('a rejected backup-settings save warns instead of claiming success', async () => {
		updateSettings
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(new Error('503'))
			.mockResolvedValue({});

		renderEdit();
		await awaitLoaded();
		await fireEvent.click(screen.getByLabelText(/zip backup/i));
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));

		await vi.waitFor(() => {
			const warning = toasts().find(t => t.type === 'warning');
			expect(warning?.message).toMatch(/backup settings/i);
		});
		expect(toasts().some(t => t.type === 'success')).toBe(false);
	});

	test('Include photos is off by default, and turning it on is saved with the backup', async () => {
		renderEdit();
		await awaitLoaded();
		await fireEvent.click(screen.getByLabelText(/zip backup/i));
		const photos = screen.getByRole('checkbox', { name: 'Include photos' });
		expect(photos).toHaveAttribute('aria-checked', 'false');

		await fireEvent.click(photos);
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));

		const sent = updateSettings.mock.calls[1]?.[0] as {
			backupConfig?: { providers: Record<string, { enabled: boolean; includePhotos?: boolean }> };
		};
		expect(sent.backupConfig?.providers['drive-1']).toMatchObject({
			enabled: true,
			includePhotos: true
		});
	});

	test('a saved Include photos setting is shown when the form opens', async () => {
		getSettings.mockResolvedValue({
			...SETTINGS_RESPONSE,
			backupConfig: {
				providers: {
					'drive-1': {
						enabled: true,
						folderPath: 'Backups',
						retentionCount: 10,
						includePhotos: true
					}
				}
			}
		});
		renderEdit();
		await awaitLoaded();

		await vi.waitFor(() =>
			expect(screen.getByRole('checkbox', { name: 'Include photos' })).toHaveAttribute(
				'aria-checked',
				'true'
			)
		);
	});

	test('Include photos is not offered when the server keeps photos out of backups', async () => {
		getSettings.mockResolvedValue({ ...SETTINGS_RESPONSE, backupPhotosAvailable: false });
		renderEdit();
		await awaitLoaded();
		await fireEvent.click(screen.getByLabelText(/zip backup/i));

		expect(screen.getByLabelText(/backups to keep/i)).toBeInTheDocument();
		expect(screen.queryByRole('checkbox', { name: 'Include photos' })).toBeNull();
	});
});
