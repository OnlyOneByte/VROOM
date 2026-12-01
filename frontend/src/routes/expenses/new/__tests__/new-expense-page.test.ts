import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';

const pageState = vi.hoisted(() => ({ url: new URL('http://localhost/expenses/new') }));
vi.mock('$app/state', () => ({ page: pageState }));
vi.mock('#lib/components/expenses/form/ExpenseForm.svelte', async () => ({
	default: (await import('./ExpenseFormProbe.svelte')).default
}));

const Page = (await import('../+page.svelte')).default;

afterEach(() => cleanup());

function formProps(search: string): Record<string, unknown> {
	pageState.url = new URL(`http://localhost/expenses/new${search}`);
	render(Page);
	return JSON.parse(screen.getByTestId('expense-form-props').textContent ?? '{}');
}

describe('/expenses/new', () => {
	test('opens an empty form that returns to the expenses list', () => {
		expect(formProps('')).toEqual({
			returnTo: '/expenses',
			preselectedVehicleId: null,
			preselectedCategory: null,
			preselectedFinancingId: null,
			preselectedAmount: null,
			preselectedDescription: null,
			preselectedTags: null,
			queuedExpenseId: null
		});
	});

	test('hands every prefill from the link to the form', () => {
		const search =
			'?returnTo=%2Fvehicles%2Fv1&vehicleId=v1&category=financial&financingId=f1' +
			'&amount=312.5&description=Loan%20payment&tags=loan%2Cmonthly&queued=q1';

		expect(formProps(search)).toEqual({
			returnTo: '/vehicles/v1',
			preselectedVehicleId: 'v1',
			preselectedCategory: 'financial',
			preselectedFinancingId: 'f1',
			preselectedAmount: '312.5',
			preselectedDescription: 'Loan payment',
			preselectedTags: 'loan,monthly',
			queuedExpenseId: 'q1'
		});
	});

	test('an empty returnTo still returns to the expenses list', () => {
		expect(formProps('?returnTo=&vehicleId=v2')).toMatchObject({
			returnTo: '/expenses',
			preselectedVehicleId: 'v2'
		});
	});

	test('titles the page for the browser tab', () => {
		formProps('');

		expect(document.title).toBe('Add expense - VROOM Car Tracker');
	});
});
