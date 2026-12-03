import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import AppBarChart from '../AppBarChart.svelte';
import PlainBarChart from '../PlainBarChart.svelte';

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

const WIDTH = 320;
const HEIGHT = 300;
const DATA = [
	{ label: 'Jan', a: 400, b: 120 },
	{ label: 'Feb', a: 2350, b: 610 },
	{ label: 'Mar', a: 1200, b: 0 },
	{ label: 'Apr', a: 900, b: 300 }
];
const ONE = [{ key: 'a', label: 'Fuel', color: 'var(--chart-1)' }];
const TWO = [...ONE, { key: 'b', label: 'Service', color: 'var(--chart-2)' }];
const config = (series: typeof TWO) =>
	Object.fromEntries(series.map(s => [s.key, { label: s.label, color: s.color }]));

async function settle() {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
}

const restore: Array<[string, PropertyDescriptor | undefined]> = [];

beforeEach(() => {
	vi.stubGlobal('IntersectionObserver', VisibleIntersectionObserver);
	for (const [name, value] of [
		['offsetParent', () => document.body],
		['clientWidth', () => WIDTH],
		['clientHeight', () => HEIGHT]
	] as const) {
		restore.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: value });
	}
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	for (const [name, descriptor] of restore.splice(0))
		if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
});

function marks(root: Element) {
	const svg = [...root.querySelectorAll('svg')].find(s => s.querySelector('.lc-bars-bar'));
	const labelAt = (text: Element) => {
		const box = text.closest('svg.lc-text-svg');
		const tspan = text.querySelector('tspan');
		return {
			text: text.textContent,
			x: Math.round((Number(box?.getAttribute('x') ?? 0) + Number(text.getAttribute('x'))) * 100),
			y: Math.round(
				(Number(box?.getAttribute('y') ?? 0) +
					Number(text.getAttribute('y')) +
					Number((tspan ?? text).getAttribute('dy') ?? 0)) *
					100
			)
		};
	};
	return {
		bars: [...(svg?.querySelectorAll('.lc-bars-bar') ?? [])].map(p => p.getAttribute('d')),
		grid: [...(svg?.querySelectorAll('.lc-grid-y-line') ?? [])].map(l => l.getAttribute('y1')),
		left: [...(svg?.querySelectorAll('.placement-left .lc-axis-tick-label') ?? [])].map(labelAt),
		bottom: [...(svg?.querySelectorAll('.placement-bottom .lc-axis-tick-label') ?? [])].map(labelAt)
	};
}

describe('PlainBarChart draws what the layerchart bar chart drew', () => {
	test.each([
		['one series', ONE, undefined],
		['grouped series', TWO, 'group' as const],
		['stacked series', TWO, 'stack' as const]
	])('%s: same bars, grid and axis labels', async (_name, series, seriesLayout) => {
		const props = {
			title: 'Cost',
			data: DATA,
			x: 'label',
			series,
			config: config(series),
			seriesLayout,
			fitTicks: true,
			xAxisProps: { ticks: DATA.map(d => d.label) },
			tooltipLabelFormat: (v: unknown) => String(v)
		};
		const before = render(AppBarChart, { props });
		const after = render(PlainBarChart, { props });
		await settle();

		const expected = marks(before.container);
		expect(expected.bars.length).toBeGreaterThan(3);
		expect(expected.bottom.length).toBeGreaterThan(1);
		expect(marks(after.container)).toEqual(expected);
	});
});

describe('PlainBarChart data points', () => {
	const props = (onSelect = vi.fn()) => ({
		title: 'Cost',
		data: DATA,
		x: 'label',
		series: TWO,
		config: config(TWO),
		seriesLayout: 'stack' as const,
		tooltipLabelFormat: (v: unknown) => `Month ${String(v)}`,
		onSelect
	});

	test('arrow keys show each bar in the tooltip and Enter selects it', async () => {
		const onSelect = vi.fn();
		render(PlainBarChart, { props: props(onSelect) });
		await settle();

		const plot = screen.getByRole('img', { name: /Cost/ });
		plot.focus();
		await fireEvent.keyDown(plot, { key: 'ArrowRight' });
		expect(document.querySelector('[data-chart-tooltip]')?.textContent).toContain('Month Jan');
		await fireEvent.keyDown(plot, { key: 'ArrowRight' });
		expect(document.querySelector('[data-chart-tooltip]')?.textContent).toContain('Month Feb');
		await fireEvent.keyDown(plot, { key: 'Enter' });
		expect(onSelect).toHaveBeenCalledWith(DATA[1], null);
		await fireEvent.blur(plot);
		expect(document.querySelector('[data-chart-tooltip]')).toBeNull();
	});

	test('pointing at a bar shows its values and clicking selects it', async () => {
		const onSelect = vi.fn();
		const { container } = render(PlainBarChart, { props: props(onSelect) });
		await settle();

		const targets = container.querySelectorAll('.lc-tooltip-rect');
		expect(targets).toHaveLength(DATA.length);
		await fireEvent.pointerMove(targets[2]!, { clientX: 40, clientY: 40 });
		const tip = document.querySelector('[data-chart-tooltip]');
		expect(tip?.textContent).toContain('Month Mar');
		expect(tip?.textContent).toContain('Fuel');
		expect(tip?.textContent).toContain('Service');
		expect(container.querySelector('[data-highlight-area]')).not.toBeNull();
		await fireEvent.click(targets[2]!);
		expect(onSelect).toHaveBeenCalledWith(DATA[2], null);
	});
});
