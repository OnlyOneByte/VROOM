import { createRawSnippet, type ComponentProps } from 'svelte';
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

await import('../AnnotationLane.svelte');
const { default: AppBarChart } = await import('../AppBarChart.svelte');
const { default: ChartCard } = await import('../ChartCard.svelte');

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

describe('ChartCard hands focus to the right place', () => {
	test('with an annotation lane before the plot, focus on the skeleton still lands on the plot', async () => {
		const at = new Date(Date.UTC(2026, 0, 1));
		render(AppBarChart, {
			props: {
				title: 'Spending',
				data: [{ month: at, fuel: 120 }],
				x: 'month',
				series: [{ key: 'fuel', label: 'Fuel', color: 'var(--chart-1)' }],
				config: { fuel: { label: 'Fuel', color: 'var(--chart-1)' } },
				annotations: {
					label: 'Services',
					formatAt: () => 'Jan 2026',
					markers: [{ at, label: 'Oil change' }]
				}
			} as unknown as ComponentProps<typeof AppBarChart>
		});
		await settle();
		document.querySelector<HTMLElement>('[data-slot="skeleton"][role="img"]')?.focus();
		await settle();
		expect(screen.getByRole('group', { name: /^Services/ })).toHaveAttribute('tabindex', '0');
		expect(document.activeElement).toBe(plot());
		expect(document.activeElement?.getAttribute('role')).toBe('img');
	});

	test('a chart with nothing to focus sends focus to the card title, never to the page', async () => {
		render(ChartCard, {
			props: {
				title: 'Plain chart',
				textAlternative: 'Plain chart: nothing to step through',
				children: createRawSnippet(() => ({ render: () => '<div>drawn</div>' }))
			}
		});
		await settle();
		document.querySelector<HTMLElement>('[data-slot="skeleton"][role="img"]')?.focus();
		await settle();
		expect(screen.getByText('drawn')).toBeInTheDocument();
		expect(document.activeElement).toBe(screen.getByText('Plain chart'));
	});
});
