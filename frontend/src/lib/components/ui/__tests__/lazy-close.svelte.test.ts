import { flushSync } from 'svelte';
import { describe, expect, test, vi } from 'vitest';
import { appStore } from '#lib/stores/app.svelte.ts';
import { closeWhenLoadFails, lazyModule, POPUP_LOAD_ERROR } from '../lazy-module.svelte.ts';

const showError = vi.spyOn(appStore, 'showError').mockImplementation(() => {});

describe('closeWhenLoadFails', () => {
	test('a failed popup load closes an open popup and says so', async () => {
		const lazy = lazyModule(() => Promise.reject(new Error('chunk gone')));
		let open = $state(true);
		const stop = $effect.root(() =>
			closeWhenLoadFails(
				lazy,
				() => open,
				() => (open = false)
			)
		);
		await lazy.load();
		flushSync();
		expect(open).toBe(false);
		expect(showError).toHaveBeenCalledWith(POPUP_LOAD_ERROR);
		stop();
	});

	test('a failed load leaves a closed popup alone', async () => {
		showError.mockClear();
		const lazy = lazyModule(() => Promise.reject(new Error('chunk gone')));
		let open = $state(false);
		const stop = $effect.root(() =>
			closeWhenLoadFails(
				lazy,
				() => open,
				() => (open = false)
			)
		);
		await lazy.load();
		flushSync();
		expect(open).toBe(false);
		expect(showError).not.toHaveBeenCalled();
		stop();
	});
});
