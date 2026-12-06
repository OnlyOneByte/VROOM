import { describe, expect, test, vi } from 'vitest';
import { tick } from 'svelte';
import { render, screen } from '@testing-library/svelte';
import type { Expense, Vehicle } from '#lib/types/index.ts';

vi.mock('../expenses-table/ExpensesDesktopTable.svelte', () => {
	throw new Error('chunk failed to load');
});

const ExpensesTable = (await import('../ExpensesTable.svelte')).default;

const VEHICLE = { id: 'v1', make: 'Toyota', model: 'Camry', year: 2020 } as Vehicle;
const EXPENSE = {
	id: 'e1',
	vehicleId: 'v1',
	userId: 'u1',
	canEdit: true,
	canDelete: true,
	tags: [],
	category: 'fuel',
	amount: 10,
	date: '2024-03-01T12:00:00.000Z',
	createdAt: '2024-03-01T00:00:00.000Z',
	updatedAt: '2024-03-01T00:00:00.000Z'
} as Expense;

describe('wide expenses table', () => {
	test('a table that fails to load shows a retry card instead of breaking the page', async () => {
		vi.mocked(window.matchMedia).mockReturnValue({
			matches: false,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn()
		} as unknown as MediaQueryList);

		render(ExpensesTable, { expenses: [EXPENSE], vehicles: [VEHICLE] });
		await vi.dynamicImportSettled();
		await tick();

		expect(await screen.findByText("Couldn't load the expenses table")).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
	});
});
