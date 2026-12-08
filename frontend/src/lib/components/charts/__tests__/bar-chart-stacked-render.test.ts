import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { Component } from 'svelte';
import { real } from './stubs/real-layerchart';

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

const SERIES = [
	{ key: 'principal', label: 'Principal', color: 'var(--chart-1)' },
	{ key: 'interest', label: 'Interest', color: 'var(--chart-2)' }
];
const CONFIG = {
	principal: { label: 'Principal', color: 'var(--chart-1)' },
	interest: { label: 'Interest', color: 'var(--chart-2)' }
};
const DATA = [
	{ month: 'Jan', principal: 300, interest: 100 },
	{ month: 'Feb', principal: 320, interest: 0 },
	{ month: 'Mar', principal: 340, interest: 60 }
];

async function settle() {
	for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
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

describe('a stacked column chart, drawn for real', () => {
	async function drawn(extra: Record<string, unknown> = {}) {
		const { container } = render(AppBarChart, {
			props: {
				title: 'Loan payments',
				data: DATA,
				x: 'month',
				y: ['principal', 'interest'],
				seriesLayout: 'stack',
				series: SERIES,
				config: CONFIG,
				...extra
			}
		});
		await settle();
		return container;
	}

	test('its columns sit in the bars groups the grow-in animation targets', async () => {
		const container = await drawn();
		const groups = [...container.querySelectorAll('.lc-bars')];

		expect(groups).toHaveLength(SERIES.length);
		for (const group of groups) {
			expect(group.closest('.chart-bar-animate-ready.chart-bar-animated')).not.toBeNull();
		}
		expect(container.querySelectorAll('.lc-bars .lc-bar')).toHaveLength(5);
	});

	test('each column has exactly one rounded top, on its highest segment', async () => {
		const container = await drawn();
		const [principal, interest] = [...container.querySelectorAll('.lc-bars')];

		expect(principal?.querySelectorAll('path.lc-bar')).toHaveLength(1);
		expect(principal?.querySelectorAll('rect.lc-bar')).toHaveLength(2);
		expect(interest?.querySelectorAll('path.lc-bar')).toHaveLength(2);
		expect(interest?.querySelectorAll('rect.lc-bar')).toHaveLength(0);
	});

	test('a column still in progress is lighter in every segment, and says so under the chart', async () => {
		const container = await drawn({ partial: 'Mar' });
		const washed = [...container.querySelectorAll<SVGElement>('[data-partial-period]')];
		expect(washed).toHaveLength(2);
		const full = container.querySelector<SVGElement>('.lc-bar:not([data-partial-period])');
		for (const seg of washed) {
			expect(Number(seg.getAttribute('opacity'))).toBeLessThan(
				Number(full?.getAttribute('opacity'))
			);
		}
		expect(container.textContent?.replace(/\s+/g, ' ')).toContain(
			'Mar is still in progress, so its bar is lighter'
		);
	});

	test('projected columns are lighter, split from the paid ones by a labelled divider and a note', async () => {
		const container = await drawn({ projectedFrom: 1 });
		const projected = [...container.querySelectorAll<SVGElement>('[data-projected]')];
		expect(projected).toHaveLength(3);
		const paid = container.querySelector<SVGElement>('.lc-bar:not([data-projected])');
		for (const seg of projected) {
			expect(Number(seg.getAttribute('opacity'))).toBeLessThan(
				Number(paid?.getAttribute('opacity'))
			);
		}
		expect(container.querySelectorAll('[data-projected-start]')).toHaveLength(1);
		const text = container.textContent?.replace(/\s+/g, ' ');
		expect(text).toContain('Paid');
		expect(text).toContain('Projected');
		expect(text).toContain('Bars after the dashed line are projected, so they are lighter.');
	});

	test('with no column in progress no segment is washed and there is no note', async () => {
		const container = await drawn();
		expect(container.querySelectorAll('[data-partial-period]')).toHaveLength(0);
		expect(container.querySelectorAll('[data-projected], [data-projected-start]')).toHaveLength(0);
		expect(container.textContent).not.toContain('still in progress');
		expect(container.textContent).not.toContain('projected');
	});
});
