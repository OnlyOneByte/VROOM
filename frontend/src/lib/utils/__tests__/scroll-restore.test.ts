import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RESTORE_WINDOW_MS, chaseScroll, loadBackTo } from '../scroll-restore';

let resize: () => void = () => {};
const disconnect = vi.fn();

beforeEach(() => {
	vi.useFakeTimers();
	disconnect.mockReset();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			private connected = true;
			constructor(callback: () => void) {
				resize = () => {
					if (this.connected) callback();
				};
			}
			observe() {}
			disconnect = () => {
				this.connected = false;
				disconnect();
			};
		}
	);
	Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true });
	vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y: number) => {
		(window as { scrollY: number }).scrollY = Math.min(y, 300);
	}) as typeof window.scrollTo);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('chaseScroll', () => {
	test('keeps scrolling to the target as late content makes the page taller', () => {
		chaseScroll({ x: 0, y: 900 });
		expect(window.scrollY).toBe(300);

		vi.mocked(window.scrollTo).mockImplementation(((_x: number, y: number) => {
			(window as { scrollY: number }).scrollY = y;
		}) as typeof window.scrollTo);
		resize();
		expect(window.scrollY).toBe(900);
	});

	test('stops as soon as the person scrolls or presses a key', () => {
		vi.mocked(window.addEventListener).mockClear();
		chaseScroll({ x: 0, y: 900 });
		const onWheel = vi
			.mocked(window.addEventListener)
			.mock.calls.find(([type]) => type === 'wheel')?.[1] as () => void;
		onWheel();
		expect(disconnect).toHaveBeenCalled();

		vi.mocked(window.scrollTo).mockClear();
		resize();
		vi.advanceTimersByTime(RESTORE_WINDOW_MS);
		expect(window.scrollTo).not.toHaveBeenCalled();
		expect(disconnect).toHaveBeenCalledTimes(1);
	});

	test('gives up after the restore window', () => {
		chaseScroll({ x: 0, y: 900 });
		vi.advanceTimersByTime(RESTORE_WINDOW_MS);
		expect(disconnect).toHaveBeenCalledTimes(1);
	});
});

describe('loadBackTo', () => {
	test('loads pages until the list is as long as it was, and no further than the total', async () => {
		const list = { loaded: 100, total: 250 };
		const more = vi.fn(async () => {
			list.loaded = Math.min(list.loaded + 100, list.total);
		});

		await loadBackTo(300, list, more);

		expect(more).toHaveBeenCalledTimes(2);
		expect(list.loaded).toBe(250);
	});

	test('stops when a page adds nothing, so a failed load cannot spin', async () => {
		const list = { loaded: 100, total: 250 };
		const more = vi.fn(async () => {});

		await loadBackTo(200, list, more);

		expect(more).toHaveBeenCalledTimes(1);
	});
});
