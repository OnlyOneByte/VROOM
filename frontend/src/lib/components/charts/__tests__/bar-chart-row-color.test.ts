import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import AppBarChart from '../AppBarChart.svelte';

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

const ROWS = [
	{ label: 'Fuel & charging', value: 900, color: 'var(--chart-1)' },
	{ label: 'Maintenance', value: 400, color: 'var(--chart-2)' },
	{ label: 'Insurance', value: 250, color: 'var(--chart-4)' }
];
const SERIES = [{ key: 'value', label: 'Spent', color: 'var(--chart-1)' }];
const CONFIG = { value: { label: 'Spent', color: 'var(--chart-1)' } };

async function settle() {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
}

const restore: Array<[string, PropertyDescriptor | undefined]> = [];

beforeEach(() => {
	vi.stubGlobal('IntersectionObserver', VisibleIntersectionObserver);
	for (const [name, value] of [
		['offsetParent', () => document.body],
		['clientWidth', () => 320],
		['clientHeight', () => 300]
	] as const) {
		restore.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: value });
	}
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	for (const [name, descriptor] of restore.splice(0))
		if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
});

const props = (colorKey?: string) => ({
	title: 'Spending by category',
	data: ROWS,
	x: 'value',
	y: 'label',
	orientation: 'horizontal' as const,
	series: SERIES,
	config: CONFIG,
	yAxisFormat: (v: unknown) => String(v),
	colorKey
});

describe('AppBarChart colorKey', () => {
	test('each bar takes the colour its own row names', async () => {
		const { container } = render(AppBarChart, { props: props('color') });
		await settle();

		const bars = [...container.querySelectorAll('[data-row-color]')];
		expect(bars.map(bar => bar.getAttribute('fill'))).toEqual(ROWS.map(row => row.color));
	});

	test('a row that names no colour falls back to the series colour', async () => {
		const data = [...ROWS.slice(0, 2), { label: 'Other', value: 100 }];
		const { container } = render(AppBarChart, { props: { ...props('color'), data } });
		await settle();

		const fills = [...container.querySelectorAll('[data-row-color]')].map(bar =>
			bar.getAttribute('fill')
		);
		expect(fills).toEqual([ROWS[0]!.color, ROWS[1]!.color, SERIES[0]!.color]);
	});

	test('without colorKey the bars keep the series colour', async () => {
		const { container } = render(AppBarChart, { props: props() });
		await settle();

		expect(container.querySelectorAll('[data-row-color]')).toHaveLength(0);
		expect(container.querySelectorAll('.lc-bars-bar').length).toBe(ROWS.length);
	});

	test.each([
		['the hovered row', 'color', ROWS[2]!.color],
		['the series', undefined, SERIES[0]!.color]
	])('the tooltip dot takes the colour of %s', async (_name, colorKey, expected) => {
		// happy-dom rejects a cancelled animation's promise when the tooltip unmounts mid-fade.
		vi.spyOn(Element.prototype, 'animate').mockImplementation(
			() => ({ cancel() {}, currentTime: 0 }) as unknown as Animation
		);
		const { container } = render(AppBarChart, { props: props(colorKey) });
		await settle();

		const plot = container.querySelector('[tabindex="0"]') as HTMLElement;
		await fireEvent.keyDown(plot, { key: 'End' });
		await settle();

		const dot = document.querySelector('[style*="--color-bg"]') as HTMLElement;
		expect(dot.getAttribute('style')).toContain(`--color-bg: ${expected};`);
	});
});
