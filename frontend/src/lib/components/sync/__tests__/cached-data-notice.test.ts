import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import CachedDataNotice from '../CachedDataNotice.svelte';

const HOUR_MS = 60 * 60 * 1000;
const LOCAL_MIDDAY = new Date(2026, 5, 15, 12, 0, 0);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(LOCAL_MIDDAY);
});

afterEach(() => {
	vi.useRealTimers();
	onlineStatus.current = true;
});

describe('CachedDataNotice', () => {
	it('says the data is from this device when offline, with no retry button', () => {
		onlineStatus.current = false;
		render(CachedDataNotice, { savedAt: Date.now() - HOUR_MS, onRetry: vi.fn() });

		expect(screen.getByText("You're offline")).toBeInTheDocument();
		expect(screen.getByText(/Showing what this device saved today at/)).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
	});

	it('at 08:00 says a save from 23:30 last night was yesterday, not today', () => {
		vi.setSystemTime(new Date(2026, 5, 16, 8, 0, 0));
		render(CachedDataNotice, {
			savedAt: new Date(2026, 5, 15, 23, 30, 0).getTime(),
			onRetry: vi.fn()
		});

		expect(screen.getByText(/Showing what this device saved yesterday at/)).toBeInTheDocument();
		expect(screen.queryByText(/saved today/)).not.toBeInTheDocument();
	});

	it('offers a retry when the server is unreachable but the device is online', async () => {
		const onRetry = vi.fn();
		render(CachedDataNotice, { savedAt: Date.now() - 10 * 24 * HOUR_MS, onRetry });

		expect(screen.getByText("Couldn't reach VROOM")).toBeInTheDocument();
		expect(screen.getByText(/Showing what this device saved 1 week ago\./)).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

		expect(onRetry).toHaveBeenCalledOnce();
	});

	it('reloads when the connection comes back', async () => {
		onlineStatus.current = false;
		const onRetry = vi.fn();
		render(CachedDataNotice, { savedAt: Date.now(), onRetry });

		onlineStatus.current = true;
		flushSync();

		expect(onRetry).toHaveBeenCalledOnce();
	});
});
