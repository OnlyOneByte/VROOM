import { describe, expect, test } from 'vitest';
import { edgeFade, fadeMask } from '../edge-fade.ts';

function scroller(scrollWidth: number, clientWidth: number) {
	const node = document.createElement('div');
	Object.defineProperty(node, 'scrollWidth', { configurable: true, value: scrollWidth });
	Object.defineProperty(node, 'clientWidth', { configurable: true, value: clientWidth });
	return node;
}

function scrollTo(node: HTMLElement, left: number) {
	Object.defineProperty(node, 'scrollLeft', { configurable: true, value: left });
	node.dispatchEvent(new Event('scroll'));
}

describe('edgeFade', () => {
	test('the mask fades only the edges that have more content past them', () => {
		expect(fadeMask(false, false)).toBe('none');
		expect(fadeMask(false, true)).toBe(
			'linear-gradient(to right, black, black calc(100% - 24px), transparent)'
		);
		expect(fadeMask(true, true)).toBe(
			'linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent)'
		);
	});

	test('a scroller that overflows fades its right edge, then both once scrolled, then the left at the end', () => {
		const node = scroller(600, 300);
		const action = edgeFade(node);
		scrollTo(node, 0);
		expect(node.style.getPropertyValue('--edge-fade')).toBe(fadeMask(false, true));
		scrollTo(node, 150);
		expect(node.style.getPropertyValue('--edge-fade')).toBe(fadeMask(true, true));
		scrollTo(node, 300);
		expect(node.style.getPropertyValue('--edge-fade')).toBe(fadeMask(true, false));
		action.destroy();
	});

	test('content that fits gets no mask, and destroy stops listening', () => {
		const node = scroller(300, 300);
		const action = edgeFade(node);
		scrollTo(node, 0);
		expect(node.style.getPropertyValue('--edge-fade')).toBe('none');
		action.destroy();
		Object.defineProperty(node, 'scrollWidth', { configurable: true, value: 900 });
		scrollTo(node, 0);
		expect(node.style.getPropertyValue('--edge-fade')).toBe('none');
	});

	test('with start off, a scroller with a pinned first column fades only its right edge', () => {
		const node = scroller(600, 300);
		const action = edgeFade(node, { start: false });
		scrollTo(node, 150);
		expect(node.style.getPropertyValue('--edge-fade')).toBe(fadeMask(false, true));
		scrollTo(node, 300);
		expect(node.style.getPropertyValue('--edge-fade')).toBe('none');
		action.destroy();
	});
});
