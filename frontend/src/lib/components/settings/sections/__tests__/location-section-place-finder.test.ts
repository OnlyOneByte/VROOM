import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

const { chunk, user } = vi.hoisted(() => ({
	chunk: { fail: true, loads: 0 },
	user: { id: 'user-1', demo: false }
}));

vi.mock('#lib/components/settings/cards/ModelProvidersCard.svelte', async () => {
	chunk.loads += 1;
	if (chunk.fail) throw new Error('chunk failed');
	return import('./PlaceFinderStub.svelte');
});
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user } }));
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

afterEach(() => {
	cleanup();
	user.demo = false;
});

// Order matters: a successful import is cached, so the demo test runs before the card ever loads.
describe('LocationSection place finder', () => {
	test('demo accounts never load it', async () => {
		user.demo = true;
		render(LocationSection);
		await screen.findByText('How it works');
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(chunk.loads).toBe(0);
	});

	test('a failed load shows an error with retry, and retry brings the card in', async () => {
		render(LocationSection);
		expect(await screen.findByText("Couldn't load the place finder")).toBeInTheDocument();
		chunk.fail = false;
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('place-finder-stub')).toHaveTextContent('geo');
	});
});
