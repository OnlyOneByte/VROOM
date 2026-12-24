import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import CachedDataNotice from '../CachedDataNotice.svelte';

const NOW = new Date(2024, 5, 15, 8, 0);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
	onlineStatus.current = true;
});

describe('CachedDataNotice', () => {
	it('says the data is from this device when offline, with no retry button', () => {
		onlineStatus.current = false;
		render(CachedDataNotice, { savedAt: new Date(2024, 5, 15, 7, 0).getTime(), onRetry: vi.fn() });

		expect(screen.getByText("You're offline")).toBeInTheDocument();
		expect(
			screen.getByText(/Showing what this device saved today at 7:00\sAM\./)
		).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
	});

	it('says yesterday for a save from late last night, not today', () => {
		onlineStatus.current = false;
		render(CachedDataNotice, {
			savedAt: new Date(2024, 5, 14, 23, 30).getTime(),
			onRetry: vi.fn()
		});

		expect(
			screen.getByText(/Showing what this device saved yesterday at 11:30\sPM\./)
		).toBeInTheDocument();
	});

	it('says yesterday just after midnight for a save an hour earlier', () => {
		vi.setSystemTime(new Date(2024, 5, 15, 0, 30));
		onlineStatus.current = false;
		render(CachedDataNotice, {
			savedAt: new Date(2024, 5, 14, 23, 30).getTime(),
			onRetry: vi.fn()
		});

		expect(
			screen.getByText(/Showing what this device saved yesterday at 11:30\sPM\./)
		).toBeInTheDocument();
	});

	it('offers a retry when the server is unreachable but the device is online', async () => {
		const onRetry = vi.fn();
		render(CachedDataNotice, { savedAt: new Date(2024, 5, 5, 8, 0).getTime(), onRetry });

		expect(screen.getByText("Couldn't reach VROOM")).toBeInTheDocument();
		expect(screen.getByText(/Showing what this device saved 1 week ago\./)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

		expect(onRetry).toHaveBeenCalledOnce();
	});

	it('reloads when the connection comes back', async () => {
		onlineStatus.current = false;
		const onRetry = vi.fn();
		render(CachedDataNotice, { savedAt: NOW.getTime(), onRetry });

		onlineStatus.current = true;
		flushSync();

		expect(onRetry).toHaveBeenCalledOnce();
	});
});
