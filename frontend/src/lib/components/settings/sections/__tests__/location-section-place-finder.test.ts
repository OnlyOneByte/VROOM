import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { chunk } = vi.hoisted(() => ({ chunk: { fail: true } }));

vi.mock('#lib/components/settings/cards/ModelProvidersCard.svelte', async () => {
	if (chunk.fail) throw new Error('chunk failed');
	return import('./PlaceFinderStub.svelte');
});
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'user-1' } } }));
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

test('a failed place finder load shows an error with retry, and retry brings the card in with focus', async () => {
	render(LocationSection);
	expect(await screen.findByText("Couldn't load the place finder")).toBeInTheDocument();
	chunk.fail = false;
	await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	const title = await screen.findByRole('heading', { name: 'Place finder stub' });
	expect(screen.getByTestId('place-finder-stub')).toHaveTextContent('geo');
	await waitFor(() => expect(title).toHaveFocus());
});
