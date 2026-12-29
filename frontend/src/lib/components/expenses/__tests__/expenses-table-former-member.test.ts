import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/svelte';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import { fromBackendExpense } from '#lib/services/api-transformer.ts';

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { deleteExpense: vi.fn(), deleteSplitExpense: vi.fn(), updateExpense: vi.fn() }
}));

const ExpensesTable = (await import('../ExpensesTable.svelte')).default;

const CAR: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};
const OTHER_CAR: Vehicle = { ...CAR, id: 'v2', model: 'Corolla' };

const PURGED_AT = '2024-04-01T00:00:00.000Z';

function expense(overrides: Partial<Expense> & Pick<Expense, 'id'>): Expense {
	return {
		vehicleId: CAR.id,
		userId: 'owner',
		tags: [],
		category: 'maintenance',
		amount: 10,
		date: new Date(2024, 2, 1, 12).toISOString(),
		createdAt: '2024-03-01T00:00:00.000Z',
		updatedAt: '2024-03-01T00:00:00.000Z',
		...overrides
	};
}

function rowOf(title: string): HTMLElement {
	const row = screen.getByText(title).closest('[data-testid="expense-row"]');
	if (!(row instanceof HTMLElement)) throw new Error(`no row for ${title}`);
	return row;
}

afterEach(cleanup);

describe('the former member label', () => {
	test('shows on the standalone and split entries a former member added, and on no other', () => {
		render(ExpensesTable, {
			props: {
				expenses: [
					expense({ id: 'marked', description: 'Oil change', createdByDeletedAt: PURGED_AT }),
					expense({ id: 'normal', description: 'Wiper blades', createdByDeletedAt: null }),
					expense({
						id: 'ms1',
						description: 'Shared tyres',
						groupId: 'g-marked',
						createdByDeletedAt: PURGED_AT
					}),
					expense({
						id: 'ms2',
						vehicleId: OTHER_CAR.id,
						description: 'Shared tyres',
						groupId: 'g-marked',
						createdByDeletedAt: PURGED_AT
					}),
					expense({ id: 'ns1', description: 'Shared wash', groupId: 'g-normal' }),
					expense({
						id: 'ns2',
						vehicleId: OTHER_CAR.id,
						description: 'Shared wash',
						groupId: 'g-normal'
					})
				],
				vehicles: [CAR, OTHER_CAR],
				canWrite: false
			}
		});

		expect(within(rowOf('Oil change')).getByText('Former member')).toBeInTheDocument();
		expect(within(rowOf('Wiper blades')).queryByText('Former member')).toBeNull();
		expect(within(rowOf('Shared tyres')).getByText('Former member')).toBeInTheDocument();
		expect(within(rowOf('Shared wash')).queryByText('Former member')).toBeNull();
		expect(screen.getAllByTestId('former-member-badge')).toHaveLength(2);
	});

	test('reads the attribution from the API, and leaves it unset when the API has none', () => {
		const base = {
			id: 'e1',
			vehicleId: CAR.id,
			userId: 'owner',
			tags: [],
			category: 'maintenance',
			expenseAmount: 10,
			date: '2024-03-01T12:00:00.000Z',
			createdAt: '2024-03-01T00:00:00.000Z',
			updatedAt: '2024-03-01T00:00:00.000Z'
		};

		expect(fromBackendExpense({ ...base, createdByDeletedAt: PURGED_AT }).createdByDeletedAt).toBe(
			PURGED_AT
		);
		expect(fromBackendExpense({ ...base, createdByDeletedAt: null })).not.toHaveProperty(
			'createdByDeletedAt'
		);
	});
});
