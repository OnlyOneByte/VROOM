import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import type { Expense, SplitExpenseGroup, Vehicle } from '#lib/types/index.ts';
import { chunkLoadOrder } from '../../../../../test-utils/chunk-load-order.ts';

const { pickerChunk } = vi.hoisted(() => ({ pickerChunk: { fails: false, loads: 0 } }));

vi.mock('$app/navigation', () => ({
	snapshot: vi.fn(),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

function makeVehicle(id: string, model: string): Vehicle {
	return {
		id,
		make: 'Toyota',
		model,
		year: 2020,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		createdAt: '2024-01-01T00:00:00.000Z',
		updatedAt: '2024-01-01T00:00:00.000Z'
	};
}

function makeLeg(id: string, vehicleId: string): Expense {
	return {
		id,
		vehicleId,
		userId: 'u1',
		tags: ['parking'],
		category: 'misc',
		amount: 50,
		date: dateOnlyToISO('2026-05-10'),
		description: 'Garage pass',
		groupId: 'g1',
		groupTotal: 100,
		splitMethod: 'even',
		createdAt: '2026-05-10T12:00:00.000Z',
		updatedAt: '2026-05-10T12:00:00.000Z'
	};
}

const vehicles = [makeVehicle('v1', 'Camry'), makeVehicle('v2', 'Corolla')];
const group = (): SplitExpenseGroup => ({
	groupId: 'g1',
	groupTotal: 100,
	splitMethod: 'even',
	siblings: [makeLeg('e1', 'v1'), makeLeg('e2', 'v2')]
});

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(() => Promise.resolve(vehicles)),
		getVehicle: vi.fn((id: string) => Promise.resolve(vehicles.find(v => v.id === id)))
	}
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpense: vi.fn(() => Promise.resolve(makeLeg('e1', 'v1'))),
		getSplitExpense: vi.fn(() => Promise.resolve(group())),
		getExpensesByVehicle: vi.fn(() => Promise.resolve({ data: [] })),
		updateSplitExpense: vi.fn(),
		getPhotos: vi.fn(() => Promise.resolve({ data: [] })),
		getPhotoThumbnailUrl: vi.fn(() => ''),
		uploadPhoto: vi.fn(),
		deletePhoto: vi.fn()
	}
}));

vi.mock(
	'#lib/components/expenses/form/expense-form/SplitVehiclePicker.svelte',
	async importOriginal => {
		pickerChunk.loads += 1;
		if (pickerChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
		return importOriginal();
	}
);

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

beforeEach(() => {
	cleanup();
});

describe('the split vehicle picker chunk', chunkLoadOrder, () => {
	test('a split picker that fails to load shows a retry card, and Retry brings the picker back', async () => {
		pickerChunk.fails = true;
		pickerChunk.loads = 0;
		render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

		const card = await screen.findByTestId('split-picker-load-error');
		expect(card).toHaveTextContent("Couldn't load the vehicle picker");
		expect(card).toHaveTextContent('Check your connection and try again.');
		expect(pickerChunk.loads).toBe(1);

		pickerChunk.fails = false;
		await fireEvent.click(within(card).getByRole('button', { name: 'Retry' }));

		await vi.waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
		expect(screen.queryByTestId('split-picker-load-error')).toBeNull();
		expect(pickerChunk.loads).toBe(2);
	});

	test('editing a split shows the vehicle picker with both of its vehicles ticked', async () => {
		render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

		await vi.waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
		for (const box of screen.getAllByRole('checkbox')) {
			expect(box).toHaveAttribute('aria-checked', 'true');
		}
		expect(screen.getByText('Vehicles *')).toBeInTheDocument();
		expect(screen.queryByTestId('split-picker-load-error')).toBeNull();
	});

	test('editing a split offers only your own cars, even with a shared car you may log on', async () => {
		vehicles.push({
			...makeVehicle('v3', 'Prius'),
			sharedAccess: { level: 'driver', sharedBy: 'Sam' },
			rules: [['vehicle.expense.read,vehicle.expense.write', 'vehicle']]
		} as unknown as Vehicle);
		try {
			render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

			await vi.waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
			const names = screen.getAllByRole('checkbox').map(box => box.textContent);
			expect(names.join(' ')).not.toContain('Prius');
		} finally {
			vehicles.pop();
		}
	});
});
