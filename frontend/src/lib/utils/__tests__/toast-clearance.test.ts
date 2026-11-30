import { afterEach, describe, expect, test } from 'vitest';
import { clearToasts, TOAST_CLEARANCE } from '../toast-clearance';

const HEIGHT = '--sticky-actions-height';

function bar(position: string, height: number): HTMLElement {
	const node = document.createElement('div');
	node.style.position = position;
	Object.defineProperty(node, 'offsetHeight', { value: height });
	document.body.append(node);
	return node;
}

afterEach(() => {
	document.body.innerHTML = '';
});

describe('clearToasts', () => {
	test('a sticky action bar lifts toasts above its height, and its removal drops them back', () => {
		const action = clearToasts(bar('sticky', 128));
		expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe('128px');
		action.destroy();
		expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe('');
	});

	test('a bar that is not sticky at this width adds no clearance', () => {
		const action = clearToasts(bar('static', 128));
		expect(document.documentElement.style.getPropertyValue(HEIGHT)).toBe('0px');
		action.destroy();
	});

	test('the toaster offset keeps the bottom-bar clearance as its floor', () => {
		expect(TOAST_CLEARANCE).toBe(`max(6.5rem, calc(var(${HEIGHT}, 0px) + 0.5rem))`);
	});
});
