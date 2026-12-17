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
let plotWidth = WIDTH;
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
		['clientWidth', () => plotWidth],
		['clientHeight', () => HEIGHT]
	] as const) {
		restore.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: value });
	}
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	plotWidth = WIDTH;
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
	const all = (selector: string) => [...(svg?.querySelectorAll(selector) ?? [])];
	return {
		bars: all('.lc-bars-bar').map(p => p.getAttribute('d')),
		partial: all('path[data-partial-period]:not(.lc-bars-bar)').map(p => p.getAttribute('d')),
		grid: all('.lc-grid-y-line').map(l => l.getAttribute('y1')),
		rules: all('[data-reference-line]').map(l => l.getAttribute('y1')),
		ruleLabels: all('text[data-reference-label], [data-reference-label] text').map(labelAt),
		values: all('text[data-value-label], [data-value-label] text').map(labelAt),
		left: all('.placement-left .lc-axis-tick-label').map(labelAt),
		bottom: all('.placement-bottom .lc-axis-tick-label').map(labelAt)
	};
}

const NEGATIVE = [
	{ label: 'Jan', a: 400, b: -120 },
	{ label: 'Feb', a: -350, b: 610 },
	{ label: 'Mar', a: 1200, b: -200 },
	{ label: 'Apr', a: -900, b: 300 }
];

interface Case {
	series: typeof TWO;
	seriesLayout?: 'group' | 'stack';
	data?: typeof DATA;
	width?: number;
	yDomain?: [number, number];
	partial?: string;
	hiddenKeys?: string[];
	valueLabels?: boolean;
	referenceLines?: { value: number; label: string }[];
}

describe('PlainBarChart draws what the layerchart bar chart drew', () => {
	test.each<[string, Case]>([
		['one series', { series: ONE }],
		['grouped series', { series: TWO, seriesLayout: 'group' as const }],
		['stacked series', { series: TWO, seriesLayout: 'stack' as const }],
		['an explicit y domain', { series: ONE, yDomain: [0, 5000] as [number, number] }],
		['a partial last bar', { series: ONE, partial: 'Apr' }],
		['a partial stacked bar', { series: TWO, seriesLayout: 'stack' as const, partial: 'Apr' }],
		['a hidden series', { series: TWO, seriesLayout: 'stack' as const, hiddenKeys: ['b'] }],
		['value labels off', { series: ONE, valueLabels: false }],
		['negative single values', { series: ONE, data: NEGATIVE }],
		['negative grouped values', { series: TWO, seriesLayout: 'group' as const, data: NEGATIVE }],
		['negative stacked values', { series: TWO, seriesLayout: 'stack' as const, data: NEGATIVE }],
		[
			'reference lines on a wide chart',
			{ series: ONE, width: 600, referenceLines: [{ value: 1500, label: 'Average' }] }
		],
		[
			'reference lines on a narrow chart',
			{ series: ONE, referenceLines: [{ value: 1500, label: 'Average' }] }
		]
	])('%s: same bars, lines and labels', async (_name, { width, data, ...rest }) => {
		plotWidth = width ?? WIDTH;
		const rows = data ?? DATA;
		const props = {
			title: 'Cost',
			data: rows,
			x: 'label',
			config: config(rest.series),
			fitTicks: true,
			xAxisProps: { ticks: rows.map(d => d.label) },
			tooltipLabelFormat: (v: unknown) => String(v),
			...rest
		};
		const before = render(AppBarChart, { props });
		const after = render(PlainBarChart, { props });
		await settle();

		const expected = marks(before.container);
		expect(expected.bars.length).toBeGreaterThan(3);
		expect(expected.bottom.length).toBeGreaterThan(1);
		expect(marks(after.container)).toEqual(expected);
	});

	test.each([undefined, 'The week of Apr'])(
		'the in-progress note reads as before with partialName %s',
		async partialName => {
			const props = {
				title: 'Cost',
				data: DATA,
				x: 'label',
				series: ONE,
				config: config(ONE),
				partial: 'Apr',
				partialName,
				tooltipLabelFormat: (v: unknown) => `Month ${String(v)}`
			};
			const before = render(AppBarChart, { props });
			const after = render(PlainBarChart, { props });
			await settle();

			const note = (root: Element) =>
				root.querySelector('[data-partial-note]')?.textContent?.replace(/\s+/g, ' ').trim();
			expect(note(after.container)).toBe(note(before.container));
			expect(note(after.container)).toMatch(new RegExp(`^${partialName ?? 'Month Apr'} is still`));
		}
	);

	test('the cases above draw the marks they are meant to compare', async () => {
		plotWidth = 600;
		const { container } = render(PlainBarChart, {
			props: {
				title: 'Cost',
				data: DATA,
				x: 'label',
				series: ONE,
				config: config(ONE),
				partial: 'Apr',
				referenceLines: [{ value: 1500, label: 'Average' }]
			}
		});
		await settle();
		const found = marks(container);
		expect(found.partial).toHaveLength(1);
		expect(found.rules).toHaveLength(1);
		expect(found.ruleLabels).toHaveLength(1);
		expect(found.values).toHaveLength(1);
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

	test('a tooltip as wide as the plot stays inside it', async () => {
		render(PlainBarChart, { props: props() });
		await settle();

		const plot = screen.getByRole('img', { name: /Cost/ });
		plot.focus();
		for (let i = 0; i < DATA.length; i++) await fireEvent.keyDown(plot, { key: 'ArrowRight' });
		await settle();
		const tip = document.querySelector<HTMLElement>('[data-chart-tooltip]');
		expect(tip?.textContent).toContain('Month Apr');
		expect(parseFloat(tip?.style.left ?? '') + WIDTH).toBeLessThanOrEqual(WIDTH);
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

	test('sliding a finger across the bars moves the tooltip with it', async () => {
		const { container } = render(PlainBarChart, { props: props() });
		await settle();

		const svg = container.querySelector('svg.plain-svg') as SVGSVGElement;
		expect(svg.style.touchAction).toBe('pan-y');
		const targets = [...container.querySelectorAll('.lc-tooltip-rect')];
		const released = vi.fn();
		Object.assign(targets[0]!, {
			hasPointerCapture: () => true,
			releasePointerCapture: released
		});

		await fireEvent.pointerDown(targets[0]!, { pointerId: 7, pointerType: 'touch' });
		expect(released).toHaveBeenCalledWith(7);
		expect(document.querySelector('[data-chart-tooltip]')?.textContent).toContain('Month Jan');

		await fireEvent.pointerEnter(targets[1]!, { pointerId: 7, pointerType: 'touch' });
		expect(document.querySelector('[data-chart-tooltip]')?.textContent).toContain('Month Feb');
	});
});
