import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { UserSettings } from '#lib/types/index.ts';
import { fakeSettingsState } from './settings-store-fake.svelte.ts';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/settings.svelte.ts', async () => ({
	settingsStore: (await import('./settings-store-fake.svelte.ts')).settingsStoreFake
}));

const { stub } = vi.hoisted(() => ({
	stub: async () => ({ default: (await import('./SettingsChildStub.svelte')).default })
}));
vi.mock('#lib/components/settings/cards/PwaInstallCard.svelte', stub);
vi.mock('#lib/components/settings/cards/CalendarFeedCard.svelte', stub);
vi.mock('#lib/components/settings/cards/CommunityStatsCard.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});
vi.mock('#lib/components/settings/cards/PushNotificationsCard.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});

const ConnectionsPage = (
	await import('#lib/components/settings/sections/ConnectionsSection.svelte')
).default;
const CommunityPage = (await import('#lib/components/settings/sections/CommunitySection.svelte'))
	.default;

describe('Settings sections when their late-loading cards cannot load', () => {
	test('Connections shows a message in place of the app cards', async () => {
		render(ConnectionsPage);

		expect(await screen.findByTestId('app-cards-load-error')).toHaveTextContent(
			"Couldn't load these settings. Check your connection and reload."
		);
		expect(screen.getAllByRole('alert')).toContain(screen.getByTestId('app-cards-load-error'));
	});

	test('Community comparisons shows a message in place of the card', async () => {
		fakeSettingsState.settings = {
			unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' },
			currencyUnit: 'USD',
			syncInactivityMinutes: 5,
			communityStatsMode: 'local'
		} as UserSettings;
		render(CommunityPage);

		expect(await screen.findByTestId('community-load-error')).toHaveTextContent(
			"Couldn't load community stats. Check your connection and reload."
		);
		expect(screen.getAllByRole('alert')).toContain(screen.getByTestId('community-load-error'));
	});
});
