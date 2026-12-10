import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { Component } from 'svelte';
import { CHART_PADDING, distinctYTicks, formatCurrencyAxis } from '#lib/utils/chart-formatters.ts';
import { real, SIZE } from './stubs/real-layerchart';

vi.mock('layerchart', async importOriginal => {
	const layerchart = await importOriginal<typeof import('layerchart')>();
	real.BarChart = layerchart.BarChart as unknown as Component<Record<string, unknown>>;
	return { ...layerchart, BarChart: (await import('./stubs/SizedBarChart.svelte')).default };
});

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
	{ month: 'Feb', a: 2350 },
	{ month: 'Mar', a: 1200 }
];
const CONFIG = { a: { label: 'Sedan', color: 'var(--chart-1)' } };
const HEIGHT = 300;

async function settle() {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
}

function gridLines(root: Element) {
	return [...root.querySelectorAll('.lc-grid-y-line')].map(line => ({
		x1: Number(line.getAttribute('x1')),
		x2: Number(line.getAttribute('x2')),
		y: Number(line.getAttribute('y1'))
	}));
}

function yLabels(root: Element) {
	return [...root.querySelectorAll('.placement-left .lc-axis-tick-label')].map(text => {
		const tspan = text.querySelector('tspan');
		const box = text.closest('svg.lc-text-svg');
		return {
			x: Number(box?.getAttribute('x') ?? 0) + Number(text.getAttribute('x')),
			y: Number(text.getAttribute('y')),
			dy: Number((tspan ?? text).getAttribute('dy')),
			anchor: text.getAttribute('text-anchor'),
			text: text.textContent
		};
	});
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

describe('a vertical bar chart draws its value grid and labels like layerchart', () => {
	test('same grid lines and y labels as layerchart Grid and Axis on the same chart', async () => {
		const ours = render(AppBarChart, {
			props: { title: 'Cost', data: DATA, x: 'month', y: 'a', series: SERIES, config: CONFIG }
		});
		const yTicks = distinctYTicks(
			formatCurrencyAxis,
			HEIGHT - CHART_PADDING.top - CHART_PADDING.bottom
		);
		const reference = render(real.BarChart!, {
			props: {
				data: DATA,
				x: 'month',
				y: 'a',
				series: SERIES,
				padding: CHART_PADDING,
				width: SIZE.width,
				height: SIZE.height,
				grid: true,
				axis: 'y',
				rule: false,
				props: { yAxis: { format: formatCurrencyAxis, ticks: yTicks }, grid: { yTicks } }
			}
		});
		await settle();

		const expectedLines = gridLines(reference.container);
		const expectedLabels = yLabels(reference.container);
		expect(expectedLines.length).toBeGreaterThan(2);
		expect(expectedLabels.map(l => l.text)).toContain('$0');
		expect(gridLines(ours.container)).toEqual(expectedLines);
		expect(yLabels(ours.container)).toEqual(expectedLabels);
	});
});
