import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { UserProviderInfo } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

const getSettings = vi.fn();
const updateSettings = vi.fn();
const showError = vi.fn();
const providers = vi.fn(() => Promise.resolve<UserProviderInfo[]>([]));
const orphanCount = vi.fn(() => Promise.resolve(0));
const deleteProvider = vi.fn((_id: string) => Promise.resolve());
const DRIVE: UserProviderInfo = {
	id: 'prov-1',
	domain: 'storage',
	providerType: 'google-drive',
	displayName: 'Family Drive',
	status: 'active',
	config: { accountEmail: 'demo@example.com' },
	createdAt: '2026-01-01T00:00:00.000Z'
};

vi.mock('#lib/services/photo-api.ts', () => ({
	orphanedPhotosApi: { count: () => orphanCount(), remove: vi.fn() }
}));
vi.mock('#lib/services/provider-api.ts', async importOriginal => {
	const actual = await importOriginal<typeof import('#lib/services/provider-api.ts')>();
	return {
		...actual,
		providerApi: {
			getCatalog: async () =>
				(await import('#lib/stores/__tests__/provider-catalog-fixtures.ts')).PROVIDER_CATALOG,
			getProviders: () => providers(),
			deleteProvider: (id: string) => deleteProvider(id)
		}
	};
});
vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: {
		getSettings: () => getSettings(),
		updateSettings: (u: unknown) => updateSettings(u)
	}
}));
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({
	fetchLastSyncTime: () => Promise.resolve(null)
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showSuccess: vi.fn(), showError: (m: string) => showError(m), reset: vi.fn() }
}));

const StorageProvidersCard = (await import('../StorageProvidersCard.svelte')).default;
const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
const { authStore } = await import('#lib/stores/auth.svelte.ts');
const SETTINGS = { storageConfig: null, backupConfig: { providers: {} } };

beforeEach(() => {
	settingsStore.reset();
	getSettings.mockReset();
	updateSettings.mockReset();
	showError.mockReset();
	providers.mockReset();
	providers.mockResolvedValue([]);
	deleteProvider.mockReset();
	orphanCount.mockClear();
});

describe('Storage Providers card in the demo garage', () => {
	afterEach(() => authStore.clearUser());
	const user = {
		id: 'demo-garage',
		email: 'demo-garage@vroom.invalid',
		displayName: 'Demo',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z'
	};

	test('explains that storage is not part of the demo, with no error, no Retry and no request', async () => {
		authStore.setUser({ ...user, demo: true });
		providers.mockRejectedValue(new ApiError('This is a demo garage', 403));
		render(StorageProvidersCard, { props: {} });

		expect(
			await screen.findByRole('heading', { name: "Storage isn't part of the demo garage" })
		).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load your storage")).toBeNull();
		expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
		expect(providers).not.toHaveBeenCalled();
		expect(orphanCount).not.toHaveBeenCalled();
	});

	test('a real user still loads their storage', async () => {
		authStore.setUser(user);
		getSettings.mockResolvedValue(SETTINGS);
		render(StorageProvidersCard, { props: {} });

		expect(await screen.findByText(/No storage yet/)).toBeInTheDocument();
		expect(providers).toHaveBeenCalledTimes(1);
		expect(orphanCount).toHaveBeenCalledTimes(1);
	});
});

describe('Storage Providers card errors read as plain sentences', () => {
	test('a failed load names what failed, never shows the raw server text, and can be retried', async () => {
		getSettings.mockRejectedValueOnce(new ApiError('boom', 500)).mockResolvedValueOnce(SETTINGS);
		render(StorageProvidersCard, { props: {} });

		expect(await screen.findByText("Couldn't load your storage")).toBeInTheDocument();
		expect(
			screen.getByText('Something went wrong on our side. Try again in a moment.')
		).toBeInTheDocument();
		expect(screen.queryByText(/boom/)).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText(/No storage yet/)).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load your storage")).toBeNull();
		await waitFor(() => expect(screen.getAllByRole('button')[0]).toHaveFocus());
	});

	test('a failed load still offers Restore, so an exported ZIP can come back', async () => {
		getSettings.mockRejectedValue(new ApiError('boom', 500));
		const onRestore = vi.fn();
		render(StorageProvidersCard, { props: { onRestore } });

		expect(await screen.findByText("Couldn't load your storage")).toBeInTheDocument();
		const restoreCard = screen.getByRole('region', { name: 'Restore' });
		await fireEvent.click(within(restoreCard).getByRole('button', { name: 'Restore…' }));
		expect(onRestore).toHaveBeenCalledOnce();
	});

	test('a failed Retry keeps focus on the new Retry', async () => {
		getSettings.mockRejectedValue(new ApiError('boom', 500));
		render(StorageProvidersCard, { props: {} });

		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

		await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
		expect(getSettings).toHaveBeenCalledTimes(2);
	});

	test('a failed provider removal says what could not be done, with the reason', async () => {
		getSettings.mockResolvedValue(SETTINGS);
		providers.mockResolvedValue([DRIVE]);
		deleteProvider.mockRejectedValue(new ApiError('boom', 500));
		render(StorageProvidersCard, { props: {} });

		await fireEvent.click(await screen.findByRole('button', { name: 'Delete Family Drive' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

		await waitFor(() => expect(showError).toHaveBeenCalled());
		const message = showError.mock.calls[0]?.[0] as string;
		expect(message).toMatch(/^Couldn't remove the storage\. /);
		expect(message).not.toContain('boom');
	});

	test('a successful removal reloads the card in place, without the loading spinner', async () => {
		getSettings.mockResolvedValue(SETTINGS);
		providers.mockResolvedValueOnce([DRIVE]).mockReturnValueOnce(new Promise(() => {}));
		deleteProvider.mockResolvedValue(undefined);
		render(StorageProvidersCard, { props: {} });

		await fireEvent.click(await screen.findByRole('button', { name: 'Delete Family Drive' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

		await waitFor(() => expect(providers).toHaveBeenCalledTimes(2));
		expect(screen.getByRole('heading', { name: 'Your storage' })).toBeInTheDocument();
		expect(screen.queryByRole('status', { name: /Loading your storage/ })).toBeNull();
		expect(screen.getByText('Family Drive')).toBeInTheDocument();
	});
});

describe('Storage Providers card reads and writes settings through the store', () => {
	test('it reuses the loaded settings and a backup toggle updates the store', async () => {
		const enabled = {
			providers: { 'prov-1': { enabled: true, folderPath: 'Backups', retentionCount: 10 } }
		};
		getSettings.mockResolvedValue(SETTINGS);
		updateSettings.mockResolvedValue({ ...SETTINGS, backupConfig: enabled });
		providers.mockResolvedValue([DRIVE]);
		await settingsStore.load();
		render(StorageProvidersCard, { props: {} });

		await fireEvent.click(
			await screen.findByRole('switch', { name: 'ZIP backup for Family Drive' })
		);

		await waitFor(() => expect(settingsStore.settings?.backupConfig).toEqual(enabled));
		expect(updateSettings).toHaveBeenCalledWith({ backupConfig: enabled });
		expect(screen.getByRole('switch', { name: 'ZIP backup for Family Drive' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
		expect(getSettings).toHaveBeenCalledTimes(1);
	});

	test('a backup toggle sends only its own storage, so it cannot undo another one', async () => {
		const other = { enabled: true, folderPath: 'Old', retentionCount: 3 };
		const start = { ...SETTINGS, backupConfig: { providers: { 'prov-2': other } } };
		getSettings.mockResolvedValue(start);
		updateSettings.mockResolvedValue(start);
		providers.mockResolvedValue([DRIVE]);
		await settingsStore.load();
		render(StorageProvidersCard, { props: {} });

		await fireEvent.click(
			await screen.findByRole('switch', { name: 'ZIP backup for Family Drive' })
		);

		await waitFor(() => expect(updateSettings).toHaveBeenCalledOnce());
		expect(updateSettings).toHaveBeenCalledWith({
			backupConfig: {
				providers: { 'prov-1': { enabled: true, folderPath: 'Backups', retentionCount: 10 } }
			}
		});
	});

	test('while a backup change saves, both switches wait, and the next one builds on it', async () => {
		let finish: (value: unknown) => void = () => {};
		const zipOn = {
			providers: { 'prov-1': { enabled: true, folderPath: 'Backups', retentionCount: 10 } }
		};
		getSettings.mockResolvedValue(SETTINGS);
		updateSettings.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
		updateSettings.mockResolvedValue(SETTINGS);
		providers.mockResolvedValue([DRIVE]);
		await settingsStore.load();
		render(StorageProvidersCard, { props: {} });

		const zip = await screen.findByRole('switch', { name: 'ZIP backup for Family Drive' });
		const sheets = screen.getByRole('switch', { name: 'Sheets sync for Family Drive' });
		await fireEvent.click(zip);
		expect(zip).toBeDisabled();
		expect(sheets).toBeDisabled();
		await fireEvent.click(sheets);
		expect(updateSettings).toHaveBeenCalledOnce();

		finish({ ...SETTINGS, backupConfig: zipOn });
		await waitFor(() => expect(sheets).toBeEnabled());
		await fireEvent.click(sheets);
		await waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(2));
		expect(updateSettings).toHaveBeenLastCalledWith({
			backupConfig: {
				providers: {
					'prov-1': {
						enabled: true,
						folderPath: 'Backups',
						retentionCount: 10,
						sheetsSyncEnabled: true
					}
				}
			}
		});
	});

	test('a failed backup save puts the switch back', async () => {
		getSettings.mockResolvedValue(SETTINGS);
		updateSettings.mockRejectedValue(new ApiError('boom', 500));
		providers.mockResolvedValue([DRIVE]);
		await settingsStore.load();
		render(StorageProvidersCard, { props: {} });

		const zip = await screen.findByRole('switch', { name: 'ZIP backup for Family Drive' });
		await fireEvent.click(zip);

		await waitFor(() => expect(showError).toHaveBeenCalled());
		await waitFor(() => expect(zip).toHaveAttribute('aria-checked', 'false'));
		expect(zip).toBeEnabled();
	});
});
