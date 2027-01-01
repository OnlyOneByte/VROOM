import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import { fetchLastSyncTime } from '#lib/utils/sync/sync-loader.ts';

vi.mock('$app/state', () => ({
	get page() {
		return { url: new URL('http://localhost/dashboard') };
	}
}));
vi.mock('#lib/utils/sync/sync-loader.ts', () => ({
	fetchLastSyncTime: vi.fn(),
	startAutoSync: () => () => {}
}));

const Navigation = (await import('../Navigation.svelte')).default;

const POLL_MS = 30_000;
const TEN_MINUTES = 10 * 60_000;
const fetchStatus = vi.mocked(fetchLastSyncTime);

let visibility: Document['visibilityState'] = 'visible';
Object.defineProperties(document, {
	visibilityState: { configurable: true, get: () => visibility },
	hidden: { configurable: true, get: () => visibility === 'hidden' }
});

function setVisibility(state: Document['visibilityState']) {
	visibility = state;
	document.dispatchEvent(new Event('visibilitychange'));
}

const livePolls = new Set<unknown>();

beforeEach(() => {
	vi.useFakeTimers();
	visibility = 'visible';
	fetchStatus.mockClear();
	livePolls.clear();
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, delay?: number) => {
		const id = realSetInterval(handler, delay);
		if (delay === POLL_MS) livePolls.add(id);
		return id;
	}) as typeof setInterval);
	vi.spyOn(globalThis, 'clearInterval').mockImplementation(id => {
		livePolls.delete(id);
		realClearInterval(id);
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

afterAll(() => {
	Reflect.deleteProperty(document, 'visibilityState');
	Reflect.deleteProperty(document, 'hidden');
});

describe('Navigation sync status poll', () => {
	it('makes no calls while the tab stays hidden for 10 minutes', () => {
		visibility = 'hidden';
		render(Navigation);
		vi.advanceTimersByTime(TEN_MINUTES);
		expect(fetchStatus).not.toHaveBeenCalled();
		expect(livePolls.size).toBe(0);
	});

	it('stops polling once the tab is hidden', () => {
		render(Navigation);
		vi.advanceTimersByTime(POLL_MS);
		expect(fetchStatus).toHaveBeenCalledTimes(1);
		setVisibility('hidden');
		vi.advanceTimersByTime(TEN_MINUTES);
		expect(fetchStatus).toHaveBeenCalledTimes(1);
		expect(livePolls.size).toBe(0);
	});

	it('polls every 30 s while visible', () => {
		render(Navigation);
		expect(fetchStatus).not.toHaveBeenCalled();
		vi.advanceTimersByTime(POLL_MS - 1);
		expect(fetchStatus).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(fetchStatus).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(TEN_MINUTES - POLL_MS);
		expect(fetchStatus).toHaveBeenCalledTimes(20);
	});

	it('fetches once right away when the tab becomes visible, then every 30 s', () => {
		visibility = 'hidden';
		render(Navigation);
		vi.advanceTimersByTime(TEN_MINUTES);
		setVisibility('visible');
		expect(fetchStatus).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(POLL_MS - 1);
		expect(fetchStatus).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(fetchStatus).toHaveBeenCalledTimes(2);
	});

	it('leaves a single interval after 5 hide/show cycles', () => {
		render(Navigation);
		for (let cycle = 0; cycle < 5; cycle++) {
			setVisibility('hidden');
			setVisibility('visible');
		}
		expect(livePolls.size).toBe(1);
		expect(fetchStatus).toHaveBeenCalledTimes(5);
		fetchStatus.mockClear();
		vi.advanceTimersByTime(POLL_MS);
		expect(fetchStatus).toHaveBeenCalledTimes(1);
	});

	it('keeps a single interval when a visible event repeats', () => {
		render(Navigation);
		setVisibility('visible');
		expect(livePolls.size).toBe(1);
	});

	it('removes the listener and the interval on unmount', () => {
		const { unmount } = render(Navigation);
		unmount();
		expect(livePolls.size).toBe(0);
		setVisibility('hidden');
		setVisibility('visible');
		vi.advanceTimersByTime(TEN_MINUTES);
		expect(fetchStatus).not.toHaveBeenCalled();
		expect(livePolls.size).toBe(0);
	});
});
