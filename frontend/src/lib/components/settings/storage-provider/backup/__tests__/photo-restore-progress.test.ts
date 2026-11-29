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
		expect(screen.getByText('2 photos put back from the backup')).toBeInTheDocument();
		expect(screen.getByText(/1 photo couldn't be put back/)).toBeInTheDocument();
		expect(screen.getByRole('status')).toBeInTheDocument();

		await vi.advanceTimersByTimeAsync(10_000);
		expect(getPhotoRestore).toHaveBeenCalledTimes(2);
	});

	it('says when no photo could be put back, and why', async () => {
		getPhotoRestore.mockResolvedValue(job({ total: 2, needStorage: 2, finished: true }));
		render(PhotoRestoreProgress);
		await vi.runOnlyPendingTimersAsync();

		const status = screen.getByRole('status');
		expect(status).toHaveTextContent('No photos were put back from the backup');
		expect(status).toHaveTextContent('2 photos had no storage that takes them.');
	});

	it('is not a live region while it counts, so it is not read out on every update', () => {
		render(PhotoRestoreProgress, { started: job() });

		expect(screen.queryByRole('status')).toBeNull();
		expect(screen.getByTestId('photo-restore-progress')).toHaveAttribute('role', 'note');
	});

	it('keeps following a running restore after a failed check', async () => {
		getPhotoRestore
			.mockRejectedValueOnce(new Error('offline'))
			.mockResolvedValueOnce(job({ restored: 3, finished: true }));
		render(PhotoRestoreProgress, { started: job() });

		await vi.advanceTimersByTimeAsync(2000);
		await vi.advanceTimersByTimeAsync(2000);

		expect(screen.getByText('3 photos put back from the backup')).toBeInTheDocument();
	});

	it('stops checking once the page is left, even mid-check', async () => {
		let answer: (value: PhotoRestoreStatus) => void = () => {};
		getPhotoRestore.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
		const { unmount } = render(PhotoRestoreProgress, { started: job() });
		await vi.advanceTimersByTimeAsync(2000);
		unmount();
		answer(job({ restored: 1 }));

		await vi.advanceTimersByTimeAsync(20_000);
		expect(getPhotoRestore).toHaveBeenCalledOnce();
	});
});
