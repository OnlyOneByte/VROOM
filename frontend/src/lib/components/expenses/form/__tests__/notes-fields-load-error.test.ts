import { expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import type { Expense, Vehicle } from '#lib/types/index.ts';

const { notesChunk } = vi.hoisted(() => ({ notesChunk: { fails: true, loads: 0 } }));

vi.mock('$app/navigation', () => ({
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

const expense: Expense = {
	id: 'e1',
	vehicleId: 'v1',
	userId: 'u1',
	tags: ['parking'],
	category: 'misc',
	amount: 50,
	date: dateOnlyToISO('2026-05-10'),
	description: 'Garage pass',
	createdAt: '2026-05-10T12:00:00.000Z',
	updatedAt: '2026-05-10T12:00:00.000Z'
};

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() => Promise.resolve([vehicle])),
		getVehicle: vi.fn(() => Promise.resolve(vehicle))
	}
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpense: vi.fn(() => Promise.resolve(expense)),
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotos: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotoThumbnailUrl: vi.fn(() => '')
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

test('when the notes and tags fields fail to load, a card says so and Retry loads them in place', async () => {
	render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

	const card = await screen.findByTestId('notes-fields-load-error');
	expect(card).toHaveTextContent("Couldn't load notes and tags");
	expect(card).toHaveTextContent('Check your connection and try again.');

	notesChunk.fails = false;
	await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByLabelText(/Description/)).toBeInTheDocument();
	expect(screen.queryByTestId('notes-fields-load-error')).toBeNull();
	expect(notesChunk.loads).toBe(2);
});
