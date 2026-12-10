import { describe, expect, test, vi } from 'vitest';
import { lazyModule, loadOnIntent } from '../lazy-module.svelte.ts';

describe('lazyModule', () => {
	test('loads once, however often it is asked', async () => {
		const load = vi.fn(async () => ({ value: 1 }));
		const lazy = lazyModule(load, "Couldn't open this");
		expect(lazy.current).toBeNull();
		lazy.load();
		lazy.load();
		await vi.waitFor(() => expect(lazy.current).toEqual({ value: 1 }));
		lazy.load();
		expect(load).toHaveBeenCalledTimes(1);
	});

	test('tries again after a failed load', async () => {
		const load = vi
			.fn<() => Promise<{ value: number }>>()
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce({ value: 2 });
		const lazy = lazyModule(load, "Couldn't open this");
		lazy.load();
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
		await Promise.resolve();
		expect(lazy.current).toBeNull();
		lazy.load();
		await vi.waitFor(() => expect(lazy.current).toEqual({ value: 2 }));
	});

	test('a later successful load clears the stored error', async () => {
		const offline = new Error('offline');
		const load = vi
			.fn<() => Promise<{ value: number }>>()
			.mockRejectedValueOnce(offline)
			.mockResolvedValueOnce({ value: 3 });
		const lazy = lazyModule(load, "Couldn't open this");
		await lazy.load();
		expect(lazy.lastError).toBe(offline);
		await lazy.load();
		expect(lazy.current).toEqual({ value: 3 });
		expect(lazy.lastError).toBeNull();
	});
});

describe('loadOnIntent', () => {
	test.each(['onfocus', 'onpointerenter', 'onpointerdown', 'onclick', 'onkeydown'] as const)(
		'%s starts the load and still calls the caller’s own handler',
		name => {
			const load = vi.fn();
			const own = vi.fn();
			const props = loadOnIntent({ [name]: own, id: 'x' }, load) as Record<string, unknown>;
			const event = new Event('test');
			(props[name] as (event: Event) => void)(event);
			expect(load).toHaveBeenCalledTimes(1);
			expect(own).toHaveBeenCalledWith(event);
			expect(props['id']).toBe('x');
		}
	);
});
