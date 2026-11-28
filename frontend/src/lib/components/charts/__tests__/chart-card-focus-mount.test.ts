import type { ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';

vi.mock('layerchart', () => ({
	LineChart: () => {},
	BarChart: () => {},
	AreaChart: () => {},
	Points: () => {},
	Tooltip: { Root: () => {} },
	getChartContext: () => ({})
}));

const { default: AppBarChart } = await import('../AppBarChart.svelte');

class OffscreenIntersectionObserver {
	observe() {}
	unobserve() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
}

const DATA = [
	{ month: 'Jan', fuel: 120 },
	{ month: 'Feb', fuel: 98 }
];

async function settle() {
	for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
}

function mount() {
	render(AppBarChart, {
		props: {
			title: 'Spending',
			data: DATA,
			x: 'month',
			series: [{ key: 'fuel', label: 'Fuel', color: 'var(--chart-1)' }],
			config: { fuel: { label: 'Fuel', color: 'var(--chart-1)' } }
		} as unknown as ComponentProps<typeof AppBarChart>
	});
}

const plot = () =>
	[...document.querySelectorAll<HTMLElement>('[role="img"]')].find(
		el => el.getAttribute('data-slot') !== 'skeleton'
	);

beforeEach(() => vi.stubGlobal('IntersectionObserver', OffscreenIntersectionObserver));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('ChartCard mounts its chart for keyboard users before it scrolls into view', () => {
	test('a card that has not been seen yet shows a skeleton that is a tab stop', async () => {
		mount();
		await settle();
		const skeleton = document.querySelector<HTMLElement>('[data-slot="skeleton"][role="img"]');
		expect(skeleton).toHaveAttribute('tabindex', '0');
		expect(plot()).toBeUndefined();
	});

	test('focus reaching the card header mounts the chart, so the next Tab lands on it', async () => {
		mount();
		await settle();
		screen.getByRole('button', { name: 'Table' }).focus();
		await settle();
		expect(plot()).toHaveAttribute('tabindex', '0');
	});

	test('focus landing on the skeleton mounts the chart and moves to it', async () => {
		mount();
		await settle();
		document.querySelector<HTMLElement>('[data-slot="skeleton"][role="img"]')?.focus();
		await settle();
		const chart = plot();
		expect(chart).toBeDefined();
		expect(document.activeElement).toBe(chart);
	});
});
