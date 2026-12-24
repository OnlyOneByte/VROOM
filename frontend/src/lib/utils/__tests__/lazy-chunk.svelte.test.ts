import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';

const { handleErrorWithNotification, logLoadFailure } = vi.hoisted(() => ({
	handleErrorWithNotification: vi.fn(),
	logLoadFailure: vi.fn()
}));
vi.mock('#lib/utils/error-handling.ts', () => ({ handleErrorWithNotification, logLoadFailure }));

const { CHUNK_RELOAD_HINT, lazyChunk } = await import('../lazy-chunk.svelte.ts');
const LoadErrorCard = (await import('#lib/components/common/LoadErrorCard.svelte')).default;

const missing = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'));

beforeEach(() => {
	handleErrorWithNotification.mockReset();
	logLoadFailure.mockReset();
});

afterEach(() => {
	vi.unstubAllGlobals();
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
		expect(chunk.message).toBe(CHUNK_RELOAD_HINT);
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
	test('once retries keep failing, the card offers Reload page, which reloads once confirmed', async () => {
		const reload = vi.fn();
		vi.stubGlobal('location', { ...window.location, reload });
		const load = vi.fn(missing);
		const chunk = lazyChunk(load, "Couldn't load the card");
		await expect(chunk.promise).rejects.toThrow();
		const view = render(LoadErrorCard, {
			title: "Couldn't load the card",
			message: chunk.message,
			onRetry: async () => {
				await chunk.retry();
				await view.rerender({ message: chunk.message });
			}
		});
		expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

		const reloadPage = await screen.findByRole('button', { name: 'Reload page' });
		expect(reloadPage).toHaveAccessibleDescription(
			'Still not loading. Reload the page to get the latest version.'
		);
		expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
		expect(load).toHaveBeenCalledTimes(3);
		expect(reload).not.toHaveBeenCalled();

		await fireEvent.click(reloadPage);
		const confirm = await screen.findByRole('alertdialog');
		expect(reload).not.toHaveBeenCalled();

		await fireEvent.click(within(confirm).getByRole('button', { name: 'Reload page' }));

		await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
	});
});
