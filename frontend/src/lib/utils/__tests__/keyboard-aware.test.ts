import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { keyboardAware } from '../keyboard-aware';

const SCREEN = 800;
const KEYBOARD = 320;

class FakeViewport extends EventTarget {
	height = SCREEN;
	offsetTop = 0;
	scale = 1;
}

let viewport: FakeViewport;
let scrollBy: ReturnType<typeof vi.fn>;
let bar: HTMLElement;
let field: HTMLInputElement;
let action: { destroy: () => void };
const originalScrollBy = window.scrollBy;

const rect = (top: number, height: number) =>
	({ top, bottom: top + height, left: 0, right: 375, width: 375, height, x: 0, y: top }) as DOMRect;

const frames = () => new Promise(resolve => setTimeout(resolve, 40));

beforeEach(() => {
	viewport = new FakeViewport();
	Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
	setWindow(1024, SCREEN);
	vi.stubGlobal('requestAnimationFrame', (cb: (time: number) => void) =>
		setTimeout(() => cb(0), 0)
	);
	vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
	scrollBy = vi.fn();
	window.scrollBy = scrollBy as unknown as typeof window.scrollBy;

	field = document.createElement('input');
	bar = document.createElement('div');
	document.body.append(field, bar);
	vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(rect(600, 44));
	vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(rect(SCREEN - KEYBOARD - 70, 70));
	action = keyboardAware(bar);
});

afterEach(() => {
	action.destroy();
	field.remove();
	bar.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	window.scrollBy = originalScrollBy;
});

function setWindow(width: number, height: number) {
	Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
	Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
}

function openKeyboard() {
	viewport.height = SCREEN - KEYBOARD;
	viewport.dispatchEvent(new Event('resize'));
}

describe('keyboardAware', () => {
	test('while the keyboard is up for a field, the bar is marked and the field is scrolled above it', async () => {
		field.focus();
		openKeyboard();
		await frames();

		expect(bar).toHaveAttribute('data-keyboard-open');
		const visibleBottom = SCREEN - KEYBOARD - 70;
		expect(scrollBy).toHaveBeenCalledWith({ top: 644 - visibleBottom + 12, behavior: 'instant' });
	});

	test('the mark clears when the keyboard closes', async () => {
		field.focus();
		openKeyboard();
		await frames();
		viewport.height = SCREEN;
		viewport.dispatchEvent(new Event('resize'));
		await frames();

		expect(bar).not.toHaveAttribute('data-keyboard-open');
	});

	test('a shorter viewport with no field focused is not taken for a keyboard', async () => {
		openKeyboard();
		await frames();

		expect(bar).not.toHaveAttribute('data-keyboard-open');
		expect(scrollBy).not.toHaveBeenCalled();
	});

	test('a browser that shrinks the whole page for the keyboard is caught too', async () => {
		field.focus();
		Object.defineProperty(window, 'innerHeight', { value: SCREEN - KEYBOARD, configurable: true });
		openKeyboard();
		await frames();

		expect(bar).toHaveAttribute('data-keyboard-open');
	});

	test('pinch zoom on a focused field is not taken for a keyboard', async () => {
		field.focus();
		viewport.scale = 2;
		viewport.height = SCREEN / 2;
		viewport.dispatchEvent(new Event('resize'));
		await frames();

		expect(bar).not.toHaveAttribute('data-keyboard-open');
		expect(scrollBy).not.toHaveBeenCalled();
	});

	test('a page that shrinks with nothing focused lowers the baseline', async () => {
		setWindow(1024, 500);
		viewport.height = 500;
		viewport.dispatchEvent(new Event('resize'));
		await frames();
		field.focus();
		await frames();

		expect(bar).not.toHaveAttribute('data-keyboard-open');
	});

	test('a resize with nothing focused never changes the footer by itself', async () => {
		const marks: boolean[] = [];
		const observer = new MutationObserver(() => marks.push(bar.hasAttribute('data-keyboard-open')));
		observer.observe(bar, { attributes: true, attributeFilter: ['data-keyboard-open'] });
		const unfocusedResizes: [number, number][] = [
			[300, 300],
			[SCREEN, SCREEN],
			[SCREEN, SCREEN - KEYBOARD],
			[500, 200]
		];
		for (const [h, visible] of unfocusedResizes) {
			setWindow(1024, h);
			viewport.height = visible;
			viewport.dispatchEvent(new Event('resize'));
			await frames();
		}
		observer.disconnect();

		expect(marks).not.toContain(true);
		expect(bar).not.toHaveAttribute('data-keyboard-open');
		expect(scrollBy).not.toHaveBeenCalled();
	});

	test('a blur while the keyboard is still closing keeps the baseline', async () => {
		field.focus();
		setWindow(1024, SCREEN - KEYBOARD);
		openKeyboard();
		await frames();
		field.blur();
		await frames();
		field.focus();
		await frames();

		expect(bar).toHaveAttribute('data-keyboard-open');
	});

	describe('rotating a phone with a field focused', () => {
		const PHONE_WIDTH = 375;
		const PHONE_SCREEN_HEIGHT = 860;
		const BROWSER_BARS = PHONE_SCREEN_HEIGHT - SCREEN;
		const LANDSCAPE = PHONE_WIDTH - BROWSER_BARS;
		const restart = (coarse: boolean) => {
			action.destroy();
			vi.stubGlobal('matchMedia', (q: string) => ({
				matches: coarse && q === '(pointer: coarse)'
			}));
			setWindow(PHONE_WIDTH, SCREEN);
			action = keyboardAware(bar);
		};
		const resizeTo = (w: number, h: number, visible = h) => {
			setWindow(w, h);
			viewport.height = visible;
			viewport.dispatchEvent(new Event('resize'));
		};

		test('the keyboard is still caught in the new orientation, and on rotating back', async () => {
			restart(true);
			field.focus();
			resizeTo(PHONE_WIDTH, SCREEN - KEYBOARD);
			await frames();
			expect(bar).toHaveAttribute('data-keyboard-open');

			resizeTo(PHONE_SCREEN_HEIGHT, LANDSCAPE - 200);
			await frames();
			expect(bar).toHaveAttribute('data-keyboard-open');

			resizeTo(PHONE_SCREEN_HEIGHT, LANDSCAPE);
			await frames();
			expect(bar).not.toHaveAttribute('data-keyboard-open');

			resizeTo(PHONE_WIDTH, SCREEN - KEYBOARD);
			await frames();
			expect(bar).toHaveAttribute('data-keyboard-open');
		});

		test('narrowing a tablet split view is not taken for a rotation', async () => {
			restart(true);
			setWindow(1024, 1310);
			viewport.height = 1310;
			viewport.dispatchEvent(new Event('resize'));
			await frames();
			field.focus();
			resizeTo(507, 1310);
			await frames();

			expect(bar).not.toHaveAttribute('data-keyboard-open');
		});

		test('with a mouse, a window resize is not taken for a rotation', async () => {
			restart(false);
			field.focus();
			resizeTo(PHONE_SCREEN_HEIGHT, LANDSCAPE - 200);
			await frames();

			expect(bar).not.toHaveAttribute('data-keyboard-open');
		});
	});

	test('nothing scrolls once the action is destroyed or the bar is gone', async () => {
		field.focus();
		openKeyboard();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(bar).toHaveAttribute('data-keyboard-open');
		action.destroy();
		await frames();
		expect(scrollBy).not.toHaveBeenCalled();

		action = keyboardAware(bar);
		openKeyboard();
		bar.remove();
		await frames();
		expect(scrollBy).not.toHaveBeenCalled();
	});
});
