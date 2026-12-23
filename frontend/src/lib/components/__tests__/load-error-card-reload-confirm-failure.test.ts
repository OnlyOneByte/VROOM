import { afterEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
import { appStore } from '#lib/stores/app.svelte.ts';
import { CHUNK_RELOAD_HINT } from '#lib/utils/lazy-chunk.svelte.ts';

vi.mock('#lib/components/common/ConfirmDialog.svelte', () => {
	throw new TypeError('Failed to fetch dynamically imported module');
});

afterEach(() => {
	vi.unstubAllGlobals();
});

test('when the reload confirmation cannot load, Reload page says so and never reloads', async () => {
	const reload = vi.fn();
	vi.stubGlobal('location', { ...window.location, reload });
	render(LoadErrorCard, {
		title: "Couldn't load the notes",
		message: CHUNK_RELOAD_HINT,
		onRetry: () => {}
	});

	await fireEvent.click(screen.getByRole('button', { name: 'Reload page' }));

	await waitFor(() =>
		expect(appStore.notifications.map(notification => notification.message)).toContainEqual(
			expect.stringContaining("Couldn't open the reload confirmation")
		)
	);
	expect(screen.queryByRole('alertdialog')).toBeNull();
	expect(reload).not.toHaveBeenCalled();
	expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
});
