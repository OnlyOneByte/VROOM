import { flushSync } from 'svelte';
import { describe, expect, test, vi } from 'vitest';
import { appStore } from '#lib/stores/app.svelte.ts';
import { closeWhenLoadFails, lazyModule } from '../lazy-module.svelte.ts';

const addNotification = vi.spyOn(appStore, 'addNotification').mockImplementation(() => '');

function watch(open: boolean) {
	const popup = $state({ open });
	const lazy = lazyModule(
		() => Promise.reject(new TypeError('Failed to fetch')),
		"Couldn't open the list"
	);
	const stop = $effect.root(() =>
		closeWhenLoadFails(
			lazy,
			() => popup.open,
			() => (popup.open = false)
		)
	);
	return { popup, lazy, stop };
}

describe('closeWhenLoadFails', () => {
	test('a failed popup load closes an open popup and says so the shared way', async () => {
		addNotification.mockClear();
		const { popup, lazy, stop } = watch(true);
		await lazy.load();
		flushSync();
		expect(popup.open).toBe(false);
		await vi.waitFor(() => expect(addNotification).toHaveBeenCalled());
		expect(addNotification).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				message: expect.stringMatching(/^Couldn't open the list\. /)
			})
		);
		stop();
	});

	test('a failed load leaves a closed popup alone', async () => {
		addNotification.mockClear();
		const { popup, lazy, stop } = watch(false);
		await lazy.load();
		flushSync();
		expect(popup.open).toBe(false);
		expect(addNotification).not.toHaveBeenCalled();
		stop();
	});
});
