import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import type { ChartA11y } from '../chart-a11y.ts';

type Saved = { id: string; capture: () => unknown; restore: (value: unknown) => void };
const saved = vi.hoisted(() => [] as Saved[]);
vi.mock('$app/navigation', async original => ({
	...(await original<typeof import('$app/navigation')>()),
	snapshot: (options: Saved) => {
		saved.push(options);
	}
}));

const { default: ChartCard } = await import('../ChartCard.svelte');

const chart = createRawSnippet(() => ({ render: () => '<div>chart</div>' }));
const table: ChartA11y = {
	caption: 'Fuel by month',
	categoryLabel: 'Month',
	columns: [{ key: 'fuel', label: 'Fuel' }],
	rows: [{ label: 'Jan', values: [10], cells: ['$10'], datum: {} }],
	summary: 'Fuel by month'
};

function chartCards(title: string): Saved[] {
	return saved.filter(s => s.id.startsWith(`chart-card:${title}:`));
}

afterEach(() => {
	cleanup();
	saved.length = 0;
});

describe('ChartCard chart/table view on Back', () => {
	test('Back brings back the table view', async () => {
		render(ChartCard, { title: 'Fuel', table, children: chart });
		const [card] = chartCards('Fuel');
		expect(card?.capture()).toBe('chart');

		card?.restore('table');
		expect(await screen.findByRole('region', { name: 'Fuel table' })).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
		expect(card?.capture()).toBe('table');
	});

	test('an unknown saved value keeps the chart', () => {
		render(ChartCard, { title: 'Fuel', table, children: chart });
		const [card] = chartCards('Fuel');
		card?.restore('pie');
		expect(card?.capture()).toBe('chart');
	});

	test('cards with the same title get their own saved state', () => {
		render(ChartCard, { title: 'Cost', table, children: chart });
		render(ChartCard, { title: 'Cost', table, children: chart });
		const ids = chartCards('Cost').map(s => s.id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
	});

	test('a state key keeps the saved view when the title changes before leaving', async () => {
		const first = render(ChartCard, {
			title: 'Cost per month',
			stateKey: 'explore:bar',
			table,
			children: chart
		});
		await first.rerender({ title: 'Cost per month by category' });
		const id = saved.at(-1)?.id;
		first.unmount();
		render(ChartCard, {
			title: 'Cost per month by category',
			stateKey: 'explore:bar',
			table,
			children: chart
		});
		expect(id).toBe('chart-card:explore:bar:0');
		expect(saved.at(-1)?.id).toBe(id);
	});

	test('a card mounted after another left reuses its id', () => {
		const first = render(ChartCard, { title: 'Spend', table, children: chart });
		const id = chartCards('Spend')[0]?.id;
		first.unmount();
		render(ChartCard, { title: 'Spend', table, children: chart });
		expect(chartCards('Spend')[1]?.id).toBe(id);
	});
});
