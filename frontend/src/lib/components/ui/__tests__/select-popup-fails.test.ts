import { afterEach, expect, test, vi } from 'vitest';

afterEach(() => {
	vi.doUnmock('../select/select-content-popup.svelte');
	vi.resetModules();
});

test('a Select whose popup fails to load closes and says so', async () => {
	vi.resetModules();
	vi.doMock('../select/select-content-popup.svelte', () => {
		throw new TypeError('Failed to fetch dynamically imported module');
	});
	const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/svelte');
	const { appStore } = await import('#lib/stores/app.svelte.ts');
	const addNotification = vi.spyOn(appStore, 'addNotification').mockImplementation(() => '');
	const { default: SelectHarness } = await import('./SelectHarness.svelte');

	render(SelectHarness);
	const trigger = screen.getByRole('combobox', { name: 'Pick one' });
	await fireEvent.keyDown(trigger, { key: 'Enter' });

	await waitFor(() => expect(addNotification).toHaveBeenCalled());
	expect(addNotification).toHaveBeenCalledWith(
		expect.objectContaining({
			type: 'error',
			message: expect.stringMatching(/^Couldn't open the list\. /)
		})
	);
	expect(trigger).toHaveAttribute('aria-expanded', 'false');
	expect(screen.queryByRole('listbox')).toBeNull();
	cleanup();
});
