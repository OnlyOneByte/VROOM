import { expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';

const { notesChunk } = vi.hoisted(() => ({ notesChunk: { fails: true, loads: 0 } }));

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const vehicle: Vehicle = {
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

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() => Promise.resolve([vehicle])),
		getVehicle: vi.fn(() => Promise.resolve(vehicle))
	}
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] }))
	}
}));

vi.mock(
	'#lib/components/expenses/form/expense-form/ExpenseNotesFields.svelte',
	async importOriginal => {
		notesChunk.loads += 1;
		if (notesChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
		return importOriginal();
	}
);

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

test('a failed notes and tags load stays quiet while collapsed, tries once more on open, then Retry loads them and focuses Description', async () => {
	render(ExpenseForm, { props: { preselectedCategory: 'misc' } });
	const amount = await screen.findByLabelText(/Amount/);
	await vi.waitFor(() => expect(notesChunk.loads).toBe(1));
	await new Promise(resolve => setTimeout(resolve, 50));
	await fireEvent.input(amount, { target: { value: '12' } });

	await fireEvent.click(screen.getByRole('button', { name: /More details/ }));
	const card = await screen.findByTestId('notes-fields-load-error');
	expect(card).toHaveTextContent("Couldn't load notes and tags");
	expect(card).toHaveTextContent('Check your connection and try again.');

	notesChunk.fails = false;
	await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	const description = await screen.findByLabelText(/Description/);
	await vi.waitFor(() => expect(document.activeElement).toBe(description));
	expect(screen.queryByTestId('notes-fields-load-error')).toBeNull();
	expect(notesChunk.loads).toBe(3);
	expect(amount).toHaveValue(12);
});
