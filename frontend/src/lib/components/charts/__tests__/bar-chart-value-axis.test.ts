import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';

vi.mock('layerchart', async () => ({
	BarChart: (await import('./stubs/ValueAxesBarChart.svelte')).default,
	Axis: () => {},
	Bar: () => {},
	Rule: () => {},
	Text: () => {},
	Tooltip: { Root: () => {} },
	getChartContext: () => ({})
}));

const AppBarChart = (await import('../AppBarChart.svelte')).default;

class VisibleIntersectionObserver {
	constructor(private readonly callback: ConstructorParameters<typeof IntersectionObserver>[0]) {}
	observe(target: Element) {
		queueMicrotask(() =>
			this.callback(
				[{ isIntersecting: true, intersectionRatio: 1, target } as IntersectionObserverEntry],
				this as unknown as IntersectionObserver
			)
		);
	}
	unobserve() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
}

const SERIES = [{ key: 'a', label: 'Sedan', color: 'var(--chart-1)' }];
const DATA = [
	{ month: 'Jan', a: 400 },
	{ month: 'Feb', a: 900 }
];
const CONFIG = { a: { label: 'Sedan', color: 'var(--chart-1)' } };

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

let offsetParent: PropertyDescriptor | undefined;

beforeEach(() => {
	vi.stubGlobal('IntersectionObserver', VisibleIntersectionObserver);
	offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent');
	Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
		configurable: true,
		get: () => document.body
	});
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	if (offsetParent) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetParent);
});

describe('a vertical bar chart draws its value grid and labels', () => {
	test('one grid line per y label, at the same height', async () => {
		const { container } = render(AppBarChart, {
			props: { title: 'Cost', data: DATA, x: 'month', y: 'a', series: SERIES, config: CONFIG }
		});
		await settle();

		const lines = [...container.querySelectorAll('.lc-grid-y-line')].map(l => l.getAttribute('y1'));
		const labels = [...container.querySelectorAll('.lc-axis-tick-label')];
		expect(lines).toEqual(['200', '150', '100', '50', '0']);
		expect(labels.map(l => l.getAttribute('y'))).toEqual(lines);
		expect(labels.map(l => l.textContent)).toEqual(['$0', '$250', '$500', '$750', '$1,000']);
		expect(labels.every(l => l.getAttribute('text-anchor') === 'end')).toBe(true);
	});
});
