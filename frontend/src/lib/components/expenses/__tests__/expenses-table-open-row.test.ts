import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import type { Expense, Vehicle } from '#lib/types/index.ts';

type Snapshot = {
	id: string;
	capture: () => string | null;
	restore: (open: string | null) => void;
};

const { nav } = vi.hoisted(() => ({ nav: { snapshots: [] as Snapshot[] } }));

vi.mock('$app/navigation', () => ({
	beforeNavigate: () => {},
	afterNavigate: () => {},
	goto: vi.fn(),
	snapshot: (options: Snapshot) => nav.snapshots.push(options)
}));

const ExpensesTable = (await import('../ExpensesTable.svelte')).default;

const VEHICLE = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as Vehicle;

function expense(overrides: Partial<Expense> & Pick<Expense, 'id'>): Expense {
	return {
		vehicleId: 'v1',
		userId: 'u1',
		canEdit: true,
		canDelete: true,
		tags: [],
		category: 'maintenance',
		amount: 10,
		date: new Date(2024, 2, 1, 12).toISOString(),
		createdAt: '2024-03-01T00:00:00.000Z',
		updatedAt: '2024-03-01T00:00:00.000Z',
		...overrides
	};
}

const EXPENSES = [
	expense({ id: 'solo', category: 'fuel', amount: 15 }),
	expense({ id: 'split-a', amount: 60, groupId: 'g1' }),
	expense({ id: 'split-b', amount: 40, groupId: 'g1' })
];

function mount(openRowId?: string) {
	return render(ExpensesTable, { expenses: EXPENSES, vehicles: [VEHICLE], openRowId });
}

function splitToggle(container: HTMLElement): HTMLElement {
	const row = [...container.querySelectorAll<HTMLElement>('[data-testid="expense-row"]')].find(r =>
		r.textContent?.includes('Split')
	);
	const toggle = row?.querySelector<HTMLElement>('button[aria-expanded]');
	if (!toggle) throw new Error('no split group row');
	return toggle;
}

beforeEach(() => {
	nav.snapshots = [];
});

afterEach(cleanup);

describe('ExpensesTable open row on Back', () => {
	test('an open split group opens again on Back', async () => {
		const first = mount('expenses-open-row');
		await fireEvent.click(splitToggle(first.container));
		const open = nav.snapshots[0]?.capture() ?? null;
		expect(open).not.toBeNull();

		cleanup();
		nav.snapshots = [];
		const back = mount('expenses-open-row');
		nav.snapshots[0]?.restore(open);
		flushSync();
		expect(splitToggle(back.container)).toHaveAttribute('aria-expanded', 'true');
	});

	test('without an id the table keeps nothing', () => {
		mount();
		expect(nav.snapshots).toHaveLength(0);
	});
});
