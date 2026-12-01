import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { UserSettings } from '#lib/types/index.ts';
import { fakeSettingsState, settingsStoreFake } from './settings-store-fake.svelte.ts';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/settings.svelte.ts', async () => ({
	settingsStore: (await import('./settings-store-fake.svelte.ts')).settingsStoreFake
}));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: () => Promise.resolve([]) }
}));
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({ fetchLastSyncTime: () => Promise.resolve() }));

const { stub } = vi.hoisted(() => ({
	stub: async () => ({ default: (await import('./SettingsChildStub.svelte')).default })
}));
vi.mock('#lib/components/settings/cards/UnitPreferencesCard.svelte', stub);
vi.mock('#lib/components/settings/cards/ThemeCard.svelte', stub);
vi.mock('#lib/components/settings/cards/ThemePickerCard.svelte', stub);
vi.mock('#lib/components/settings/cards/PwaInstallCard.svelte', stub);
vi.mock('#lib/components/settings/cards/CalendarFeedCard.svelte', stub);
vi.mock('#lib/components/settings/cards/StorageProvidersCard.svelte', stub);
vi.mock('#lib/components/settings/cards/ModelProvidersCard.svelte', stub);
vi.mock('#lib/components/settings/cards/MigrateFromTrackerCard.svelte', stub);
vi.mock('#lib/components/settings/cards/CommunityStatsCard.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});
vi.mock('#lib/components/settings/cards/PushNotificationsCard.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});

const SettingsPage = (await import('../+page.svelte')).default;

describe('Settings page when its late-loading cards cannot load', () => {
	test('shows a message in place of the app cards and of community stats', async () => {
		settingsStoreFake.load.mockImplementation(async () => {
			fakeSettingsState.settings = {
				unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
				currencyUnit: 'USD',
				syncInactivityMinutes: 5,
				communityStatsMode: 'local'
			} as UserSettings;
		});
		render(SettingsPage);

		expect(await screen.findByTestId('app-cards-load-error')).toHaveTextContent(
			"Couldn't load these settings. Check your connection and reload."
		);
		expect(await screen.findByTestId('community-load-error')).toHaveTextContent(
			"Couldn't load community stats. Check your connection and reload."
		);
		const alerts = screen.getAllByRole('alert');
		expect(alerts).toContain(screen.getByTestId('app-cards-load-error'));
		expect(alerts).toContain(screen.getByTestId('community-load-error'));
	});
});
