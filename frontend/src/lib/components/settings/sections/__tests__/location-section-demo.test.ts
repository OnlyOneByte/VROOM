import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';

const { loads } = vi.hoisted(() => ({ loads: vi.fn() }));

vi.mock('#lib/components/settings/cards/ModelProvidersCard.svelte', async () => {
	loads();
	return import('./PlaceFinderStub.svelte');
});
vi.mock('#lib/stores/auth.svelte.ts', () => ({
	authStore: { user: { id: 'user-1', demo: true } }
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: vi.fn(), showSuccess: vi.fn() }
}));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings: {
			locationEnabled: true,
			locationPrecision: 'exact',
			locationAutoTag: false,
			unitPreferences: { distanceUnit: 'kilometers' }
		},
		error: null,
		load: vi.fn(() => Promise.resolve()),
		update: vi.fn(() => Promise.resolve())
	}
}));

const LocationSection = (await import('../LocationSection.svelte')).default;

afterEach(cleanup);

test('a demo account never loads the place finder card', async () => {
	render(LocationSection);
	await screen.findByText('How it works');
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(loads).not.toHaveBeenCalled();
	expect(screen.queryByTestId('place-finder-stub')).toBeNull();
});
