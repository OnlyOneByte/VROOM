import { beforeEach, describe, expect, test, vi } from 'vitest';

const { handleErrorWithNotification, logLoadFailure } = vi.hoisted(() => ({
	handleErrorWithNotification: vi.fn(),
	logLoadFailure: vi.fn()
}));
vi.mock('#lib/utils/error-handling.ts', () => ({ handleErrorWithNotification, logLoadFailure }));
const { importUrl } = vi.hoisted(() => ({ importUrl: vi.fn() }));
vi.mock('#lib/utils/import-url.ts', () => ({ importUrl }));

const { lazyChunk } = await import('../lazy-chunk.svelte.ts');

const missing = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

const CHUNK = '/_app/immutable/chunks/DriversCard.B4x9.js';
const failedFetch = (url: string) =>
	Promise.reject(new TypeError(`Failed to fetch dynamically imported module: ${url}`));

beforeEach(() => {
	importUrl.mockReset();
	handleErrorWithNotification.mockReset();
	logLoadFailure.mockReset();
});

describe('lazyChunk', () => {
	test('loads once and hands every reader the same module', async () => {
		const load = vi.fn(() => Promise.resolve({ default: 'card' }));
		const chunk = lazyChunk(load, "Couldn't load the card");

		expect(chunk.promise).toBe(chunk.promise);
		await expect(chunk.promise).resolves.toEqual({ default: 'card' });
		expect(load).toHaveBeenCalledTimes(1);
	});

	test('a failed load is logged, never left unhandled, and the next read loads again', async () => {
		const load = vi.fn(missing);
		const chunk = lazyChunk(load, "Couldn't load the card");

		await expect(chunk.promise).rejects.toThrow('Failed to fetch');
		expect(logLoadFailure).toHaveBeenCalledWith(expect.any(TypeError), "Couldn't load the card");
		await expect(chunk.promise).rejects.toThrow();
		expect(load).toHaveBeenCalledTimes(2);
	});

	test('retry loads again and settles without throwing, whatever the outcome', async () => {
		const load = vi
			.fn<() => Promise<{ default: string }>>()
			.mockImplementationOnce(missing)
			.mockImplementationOnce(missing)
			.mockResolvedValue({ default: 'card' });
		const chunk = lazyChunk(load, "Couldn't load the card");

		await expect(chunk.promise).rejects.toThrow();
		await expect(chunk.retry()).resolves.toBeUndefined();
		await expect(chunk.retry()).resolves.toBeUndefined();
		await expect(chunk.promise).resolves.toEqual({ default: 'card' });
		expect(load).toHaveBeenCalledTimes(3);
	});

	test('after two failed retries the message suggests a reload, and a load resets it', async () => {
		const load = vi
			.fn<() => Promise<{ default: string }>>()
			.mockImplementationOnce(missing)
			.mockImplementationOnce(missing)
			.mockImplementationOnce(missing)
			.mockResolvedValue({ default: 'card' });
		const chunk = lazyChunk(load, "Couldn't load the card");
		await expect(chunk.promise).rejects.toThrow();
		expect(chunk.message).toBe('Check your connection and try again.');

		await chunk.retry();
		expect(chunk.message).toBe('Check your connection and try again.');
		await chunk.retry();
		expect(chunk.message).toMatch(/Reload the page/);
		await chunk.retry();
		expect(chunk.message).toBe('Check your connection and try again.');
	});

	test('open runs the callback once loaded, or shows a toast and leaves it closed', async () => {
		const opened = vi.fn();
		const failing = lazyChunk(missing, "Couldn't open the dialog");
		failing.open(opened);
		await vi.waitFor(() =>
			expect(handleErrorWithNotification).toHaveBeenCalledWith(
				expect.any(TypeError),
				"Couldn't open the dialog"
			)
		);
		expect(opened).not.toHaveBeenCalled();

		const working = lazyChunk(() => Promise.resolve({ default: 'dialog' }), "Couldn't open it");
		working.open(opened);
		await vi.waitFor(() => expect(opened).toHaveBeenCalledWith({ default: 'dialog' }));
	});

	test('retry imports the failed chunk under a fresh URL, so a cached failure cannot repeat', async () => {
		const chunkUrl = new URL(CHUNK, location.origin).href;
		const load = vi.fn(() => failedFetch(chunkUrl));
		importUrl
			.mockImplementationOnce((href: string) => failedFetch(href))
			.mockResolvedValue({ default: 'card' });
		const chunk = lazyChunk(load, "Couldn't load drivers");

		await expect(chunk.promise).rejects.toThrow();
		await chunk.retry();
		await chunk.retry();

		await expect(chunk.promise).resolves.toEqual({ default: 'card' });
		expect(load).toHaveBeenCalledTimes(1);
		expect(importUrl.mock.calls.map(([href]) => href)).toEqual([
			`${chunkUrl}?retry=1`,
			`${chunkUrl}?retry=2`
		]);
		expect(chunk.message).toBe('Check your connection and try again.');
	});

	test('a dialog opened again after a failed load also imports a fresh URL', async () => {
		const chunkUrl = new URL(CHUNK, location.origin).href;
		importUrl.mockResolvedValue({ default: 'dialog' });
		const chunk = lazyChunk(() => failedFetch(chunkUrl), "Couldn't open the dialog");
		const opened = vi.fn();

		chunk.open(opened);
		await vi.waitFor(() => expect(handleErrorWithNotification).toHaveBeenCalledTimes(1));
		chunk.open(opened);

		await vi.waitFor(() => expect(opened).toHaveBeenCalledWith({ default: 'dialog' }));
		expect(importUrl).toHaveBeenCalledWith(`${chunkUrl}?retry=1`);
	});

	test('a failure that names no URL, or another origin, retries through the original loader', async () => {
		for (const message of [
			'Importing a module script failed.',
			`Failed to fetch dynamically imported module: https://cdn.example.net${CHUNK}`
		]) {
			const load = vi
				.fn<() => Promise<{ default: string }>>()
				.mockRejectedValueOnce(new TypeError(message))
				.mockResolvedValue({ default: 'card' });
			const chunk = lazyChunk(load, "Couldn't load drivers");

			await expect(chunk.promise).rejects.toThrow();
			await chunk.retry();

			await expect(chunk.promise).resolves.toEqual({ default: 'card' });
			expect(load).toHaveBeenCalledTimes(2);
		}
		expect(importUrl).not.toHaveBeenCalled();
	});

	test('once a fresh URL loads, later reads keep that module without importing again', async () => {
		const chunkUrl = new URL(CHUNK, location.origin).href;
		const load = vi.fn(() => failedFetch(chunkUrl));
		importUrl.mockResolvedValue({ default: 'card' });
		const chunk = lazyChunk(load, "Couldn't load drivers");

		await expect(chunk.promise).rejects.toThrow();
		await chunk.retry();

		expect(chunk.promise).toBe(chunk.promise);
		await expect(chunk.promise).resolves.toEqual({ default: 'card' });
		expect(importUrl).toHaveBeenCalledTimes(1);
		expect(load).toHaveBeenCalledTimes(1);
	});
});
