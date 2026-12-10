import { expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';

const { previewChunk } = vi.hoisted(() => ({ previewChunk: { fails: true, loads: 0 } }));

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

vi.mock('#lib/components/expenses/form/PendingPhotoPreview.svelte', async importOriginal => {
	previewChunk.loads += 1;
	if (previewChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
	return importOriginal();
});

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

test('a failed photo preview load shows a card in the picker, and Retry loads it and focuses Add', async () => {
	render(ExpenseForm, { props: { preselectedCategory: 'misc' } });
	await screen.findByLabelText(/Amount/);
	await vi.waitFor(() => expect(previewChunk.loads).toBe(1));

	await fireEvent.click(screen.getByRole('button', { name: /More details/ }));
	const card = await screen.findByTestId('photo-preview-load-error');
	expect(card).toHaveTextContent("Couldn't load photos and receipts");
	expect(card).toHaveTextContent('Check your connection and try again.');
	expect(screen.getByRole('group', { name: 'Photos & receipts' })).toContainElement(card);

	previewChunk.fails = false;
	const retry = screen.getByRole('button', { name: 'Retry' });
	retry.focus();
	await fireEvent.click(retry);

	const add = await screen.findByRole('button', { name: 'Add' });
	await vi.waitFor(() => expect(document.activeElement).toBe(add));
	expect(screen.queryByTestId('photo-preview-load-error')).toBeNull();
});
