import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { PhotoRestoreStatus } from '#lib/types/settings.ts';

const getPhotoRestore = vi.fn<() => Promise<PhotoRestoreStatus | null>>();
vi.mock('#lib/services/settings-api.ts', () => ({ settingsApi: { getPhotoRestore } }));

const PhotoRestoreProgress = (await import('../PhotoRestoreProgress.svelte')).default;

const job = (over: Partial<PhotoRestoreStatus> = {}): PhotoRestoreStatus => ({
	total: 3,
	restored: 0,
	failed: 0,
	needStorage: 0,
	finished: false,
	...over
});

beforeEach(() => {
	vi.useFakeTimers();
	getPhotoRestore.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.useRealTimers());

describe('photo restore progress', () => {
	it('shows nothing when the user has no photo restore', async () => {
		render(PhotoRestoreProgress);
		await vi.runOnlyPendingTimersAsync();

		expect(getPhotoRestore).toHaveBeenCalledOnce();
		expect(screen.queryByTestId('photo-restore-progress')).toBeNull();
	});

	it('follows a running restore until it finishes, then says how it went', async () => {
		getPhotoRestore
			.mockResolvedValueOnce(job({ restored: 1 }))
			.mockResolvedValueOnce(job({ restored: 2, failed: 1, finished: true }));
		render(PhotoRestoreProgress, { started: job() });

		expect(screen.getByText('Putting your photos back: 0 of 3')).toBeInTheDocument();
		expect(screen.getByText(/restore it again afterwards/)).toBeInTheDocument();
		expect(getPhotoRestore).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(2000);
		expect(screen.getByText('Putting your photos back: 1 of 3')).toBeInTheDocument();

		await vi.advanceTimersByTimeAsync(2000);
		expect(screen.getByText('2 photos restored from the backup')).toBeInTheDocument();
		expect(screen.getByText("1 photo couldn't be read from the backup file.")).toBeInTheDocument();

		await vi.advanceTimersByTimeAsync(10_000);
		expect(getPhotoRestore).toHaveBeenCalledTimes(2);
	});

	it('tells the user to connect storage when photos had nowhere to go', async () => {
		getPhotoRestore.mockResolvedValue(job({ total: 2, needStorage: 2, finished: true }));
		render(PhotoRestoreProgress);
		await vi.runOnlyPendingTimersAsync();

		expect(screen.getByRole('status')).toHaveTextContent(
			'2 photos need somewhere to go: connect storage, then restore the backup again.'
		);
	});
});
