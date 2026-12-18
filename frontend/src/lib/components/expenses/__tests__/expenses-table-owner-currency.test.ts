import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { Expense, Vehicle } from '#lib/types/index.ts';

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { deleteExpense: vi.fn(), deleteSplitExpense: vi.fn(), updateExpense: vi.fn() }
}));

const ExpensesTable = (await import('../ExpensesTable.svelte')).default;

const SHARED: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	ownerCurrency: 'EUR',
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

function expense(overrides: Partial<Expense> & Pick<Expense, 'id'>): Expense {
	return {
		vehicleId: SHARED.id,
		userId: 'owner',
		tags: [],
		category: 'fuel',
		amount: 10,
		date: new Date(2024, 2, 1, 12).toISOString(),
		createdAt: '2024-03-01T00:00:00.000Z',
		updatedAt: '2024-03-01T00:00:00.000Z',
		...overrides
	};
}

afterEach(cleanup);

describe("a shared car's expense list", () => {
	test("shows rows, split parts and month totals in the owner's currency", async () => {
		render(ExpensesTable, {
			props: {
				expenses: [
					expense({ id: 'a', amount: 42.5 }),
					expense({ id: 's1', amount: 60, category: 'maintenance', groupId: 'g1' }),
					expense({ id: 's2', amount: 40, category: 'maintenance', groupId: 'g1' })
				],
				vehicles: [SHARED],
				showVehicleColumn: false,
				canWrite: false,
				monthTotals: new Map([['2024-03', 142.5]])
			}
		});

		const ledger = screen.getByTestId('expense-ledger');
		expect(ledger.textContent).toContain('€42.50');
		expect(ledger.textContent).toContain('€100.00');
		expect(ledger.textContent).toContain('€142.50');
		expect(ledger.textContent).not.toContain('$');

		const group = screen.getAllByRole('button', { expanded: false }).at(-1) as HTMLElement;
		await fireEvent.click(group);
		expect(ledger.textContent).toContain('€60.00');
		expect(ledger.textContent).not.toContain('$');
	});

	test('a list filtered to the shared car uses its currency for the month total, even with other cars known', () => {
		const mine: Vehicle = { ...SHARED, id: 'v2', ownerCurrency: 'USD' };
		render(ExpensesTable, {
			props: {
				expenses: [expense({ id: 'a', amount: 42.5 })],
				vehicles: [SHARED, mine],
				canWrite: false,
				monthTotals: new Map([['2024-03', 42.5]])
			}
		});

		const ledger = screen.getByTestId('expense-ledger');
		expect(ledger.textContent).toContain('total €42.50');
		expect(ledger.textContent).not.toContain('$');
	});
});
