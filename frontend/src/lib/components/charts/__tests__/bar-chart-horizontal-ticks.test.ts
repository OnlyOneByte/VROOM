import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import AppBarChart from '../AppBarChart.svelte';
import { formatCurrencyAxis } from '#lib/utils/chart-formatters.ts';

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
	{ label: 'Commuter', value: 10_089 },
	{ label: 'Truck', value: 6_420 },
	{ label: 'Scooter', value: 830 }
];
const SERIES = [{ key: 'value', label: 'Spent', color: 'var(--chart-1)' }];
const CONFIG = { value: { label: 'Spent', color: 'var(--chart-1)' } };

async function settle() {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
}

const restore: Array<[string, PropertyDescriptor | undefined]> = [];

function mount(width: number, extra: Record<string, unknown> = {}) {
	vi.stubGlobal('IntersectionObserver', VisibleIntersectionObserver);
	for (const [name, value] of [
		['offsetParent', () => document.body],
		['clientWidth', () => width],
		['clientHeight', () => 300]
	] as const) {
		restore.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
		Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: value });
	}
	return render(AppBarChart, {
		props: {
			title: 'Spending by vehicle',
			data: ROWS,
			x: 'value',
			y: 'label',
			orientation: 'horizontal',
			series: SERIES,
			config: CONFIG,
			xAxisProps: { ticks: 4, format: formatCurrencyAxis },
			yAxisFormat: formatCurrencyAxis,
			...extra
		}
	});
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	for (const [name, descriptor] of restore.splice(0))
		if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
});

function valueLabels(container: HTMLElement) {
	return [...container.querySelectorAll('.placement-bottom .lc-axis-tick-label')].map(
		label => label.textContent
	);
}

describe('a horizontal bar chart value axis', () => {
	test('a narrow plot shows only as many value labels as fit side by side', async () => {
		const { container } = mount(240);
		await settle();

		const labels = valueLabels(container);
		expect(labels.length).toBeGreaterThanOrEqual(2);
		expect(labels.length).toBeLessThanOrEqual(3);
	});

	test('a wide plot keeps the tick count it asked for', async () => {
		const { container } = mount(1000);
		await settle();

		expect(valueLabels(container).length).toBeGreaterThan(3);
	});

	test.each([1, 2])('a whole-number axis up to %i never repeats a label', async max => {
		const { container } = mount(1000, {
			data: [{ label: '8-14 days', value: max }],
			xAxisProps: { format: (v: number) => String(Math.round(v)) }
		});
		await settle();

		const labels = valueLabels(container);
		expect(labels.length).toBeGreaterThanOrEqual(2);
		expect(new Set(labels).size).toBe(labels.length);
	});

	test('the value gridlines sit on the labelled ticks, with none between them', async () => {
		const { container } = mount(1000, {
			data: [{ label: '8-14 days', value: 1 }],
			xAxisProps: { format: (v: number) => String(Math.round(v)) }
		});
		await settle();

		const gridlines = container.querySelectorAll('.lc-grid-x line, .lc-grid-x-line');
		expect(gridlines.length).toBeGreaterThan(0);
		expect(gridlines.length).toBe(valueLabels(container).length);
	});
});
