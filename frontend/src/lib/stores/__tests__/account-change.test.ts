import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RestoreProviderInfo, User, UserSettings } from '#lib/types/index.ts';
import type { SyncConflict } from '#lib/utils/sync/sync-state.svelte.ts';

const getSettings = vi.fn();
const getRestoreProviders = vi.fn();
const getCatalog = vi.fn();

vi.mock('#lib/services/settings-api.ts', () => ({
	RESTORE_PART_BYTES: 1024,
	settingsApi: {
		getSettings: () => getSettings(),
		getRestoreProviders: () => getRestoreProviders()
	}
}));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getCatalog: () => getCatalog() }
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const ls = (global as unknown as { localStorageMock: { clear: () => void } }).localStorageMock;

const { authStore } = await import('../auth.svelte');
const { settingsStore } = await import('../settings.svelte');
const { providerCatalog } = await import('../provider-catalog.svelte');
const { cachedReads } = await import('../offline.svelte');
const sync = await import('#lib/utils/sync/sync-state.svelte.ts');
const { BACK_DRAFTS_KEY } = await import('#lib/utils/offline-owner.ts');
const { PROVIDER_FORM_STATE_KEY } =
	await import('#lib/components/settings/storage-provider/provider-form-state.ts');

const alice: User = {
	id: 'alice',
	email: 'alice@example.com',
	displayName: 'Alice',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z'
};
const bob: User = { ...alice, id: 'bob', email: 'bob@example.com', displayName: 'Bob' };

function settingsFor(userId: string, currencyUnit: string): UserSettings {
	return {
		id: `s-${userId}`,
		userId,
		unitPreferences: { distanceUnit: 'kilometers', volumeUnit: 'liters', chargeUnit: 'kwh' },
		currencyUnit,
		autoBackupEnabled: true,
		backupFrequency: 'daily',
		createdAt: '2024-01-01T00:00:00Z',
		updatedAt: '2024-01-01T00:00:00Z'
	};
}

const aliceProvider: RestoreProviderInfo = {
	providerId: 'p-alice',
	providerType: 'google-drive',
	displayName: 'Alice Drive',
	accountEmail: 'alice@example.com',
	sourceTypes: ['zip']
};

function meOk(user: User): Response {
	return new Response(
		JSON.stringify({ success: true, data: { user, session: { expiresAt: '2099-01-01' } } }),
		{ status: 200, headers: { 'content-type': 'application/json' } }
	);
}

async function signInAliceWithEverything() {
	authStore.setUser(alice);
	getSettings.mockResolvedValueOnce(settingsFor('alice', 'EUR'));
	await settingsStore.load();
	getRestoreProviders.mockResolvedValueOnce([aliceProvider]);
	await settingsStore.loadRestoreProviders();
	getCatalog.mockResolvedValueOnce([{ id: 'alice-only', capability: 'storage' }]);
	await providerCatalog.ensureLoaded();
	sync.backupEnabled.current = true;
	sync.sheetsSyncEnabled.current = true;
	sync.providerNeedsAttention.current = true;
	sync.lastBackupTime.current = new Date('2024-05-01');
	sync.lastSheetsSync.current = new Date('2024-05-01');
	sync.lastSyncTime.current = new Date('2024-05-01');
	sync.lastDataChangeTime.current = new Date('2024-05-01');
	sync.syncConflicts.current = [{ id: 'c1', owner: 'alice' } as SyncConflict];
	cachedReads.note(1000);
	sessionStorage.setItem(BACK_DRAFTS_KEY, '{"draft":1}');
	sessionStorage.setItem(PROVIDER_FORM_STATE_KEY, '{"displayName":"Alice Drive"}');
}

function expectNothingFromAlice() {
	expect(settingsStore.settings).toBeNull();
	expect(settingsStore.unitPreferences.distanceUnit).toBe('miles');
	expect(settingsStore.restoreProviders).toEqual([]);
	expect(providerCatalog.loaded).toBe(false);
	expect(sync.backupEnabled.current).toBe(false);
	expect(sync.sheetsSyncEnabled.current).toBe(false);
	expect(sync.providerNeedsAttention.current).toBe(false);
	expect(sync.lastBackupTime.current).toBeNull();
	expect(sync.lastSheetsSync.current).toBeNull();
	expect(sync.lastSyncTime.current).toBeNull();
	expect(sync.lastDataChangeTime.current).toBeNull();
	expect(sync.syncConflicts.current).toEqual([]);
	expect(cachedReads.since).toBeNull();
	expect(sessionStorage.getItem(BACK_DRAFTS_KEY)).toBeNull();
	expect(sessionStorage.getItem(PROVIDER_FORM_STATE_KEY)).toBeNull();
}

describe('a different account signing in within the same tab', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		authStore.clearUser();
		ls.clear();
		sessionStorage.clear();
	});

	it('starts with none of the previous account settings, providers or sync status', async () => {
		await signInAliceWithEverything();

		authStore.setUser(bob);

		expect(authStore.user?.id).toBe('bob');
		expectNothingFromAlice();
	});

	it('does the same when a session recheck finds the other account', async () => {
		await signInAliceWithEverything();
		mockFetch.mockResolvedValueOnce(meOk(bob));

		await authStore.recheckSession();

		expect(authStore.user?.id).toBe('bob');
		expectNothingFromAlice();
	});

	it('loads the new account settings afterwards', async () => {
		await signInAliceWithEverything();
		authStore.setUser(bob);

		getSettings.mockResolvedValueOnce(settingsFor('bob', 'JPY'));
		await settingsStore.load();

		expect(settingsStore.settings?.currencyUnit).toBe('JPY');
	});

	it('ignores answers that were still on their way for the previous account', async () => {
		authStore.setUser(alice);
		let answerSettings: (value: UserSettings) => void = () => {};
		let answerProviders: (value: RestoreProviderInfo[]) => void = () => {};
		let answerCatalog: (value: unknown[]) => void = () => {};
		getSettings.mockReturnValueOnce(new Promise(resolve => (answerSettings = resolve)));
		getRestoreProviders.mockReturnValueOnce(new Promise(resolve => (answerProviders = resolve)));
		getCatalog.mockReturnValueOnce(new Promise(resolve => (answerCatalog = resolve)));
		const loading = settingsStore.load();
		const providers = settingsStore.loadRestoreProviders();
		const catalog = providerCatalog.ensureLoaded();

		authStore.setUser(bob);
		answerSettings(settingsFor('alice', 'EUR'));
		answerProviders([aliceProvider]);
		answerCatalog([{ id: 'alice-only', capability: 'storage' }]);
		await Promise.all([loading, providers, catalog]);

		expect(settingsStore.settings).toBeNull();
		expect(settingsStore.restoreProviders).toEqual([]);
		expect(providerCatalog.loaded).toBe(false);
	});

	it('the same account signing in again keeps what it already loaded', async () => {
		await signInAliceWithEverything();
		const key = authStore.accountKey;

		authStore.setUser({ ...alice, displayName: 'Alice B' });

		expect(settingsStore.settings?.currencyUnit).toBe('EUR');
		expect(authStore.accountKey).toBe(key);
	});

	it('changes the account key the app shell is drawn under', async () => {
		authStore.setUser(alice);
		const key = authStore.accountKey;

		authStore.setUser(bob);

		expect(authStore.accountKey).not.toBe(key);
	});
});
