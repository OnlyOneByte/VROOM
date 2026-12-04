import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import type { Expense, SplitExpenseGroup, Vehicle } from '#lib/types/index.ts';

const { legTags, missingChunk } = vi.hoisted(() => ({
	legTags: { current: ['parking'] },
	missingChunk: () => {
		throw new TypeError('Failed to fetch dynamically imported module');
	}
}));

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
		tags: legTags.current,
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

vi.mock('#lib/components/expenses/form/ExpensePhotoSection.svelte', missingChunk);
vi.mock('#lib/components/expenses/form/expense-form/InsuranceManagedView.svelte', missingChunk);
vi.mock('#lib/components/expenses/form/expense-form/ExpenseSplitBreakdown.svelte', missingChunk);
vi.mock('#lib/components/expenses/form/expense-form/ExpenseNotesFields.svelte', () => ({
	default: () => {}
}));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

beforeEach(() => {
	cleanup();
	legTags.current = ['parking'];
});

describe('expense form when a late-loading section cannot load', () => {
	test('a split edit shows messages in place of the split breakdown and the photos', async () => {
		render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

		expect(await screen.findByTestId('split-breakdown-load-error')).toHaveTextContent(
			"Couldn't load the split breakdown. Check your connection and reload."
		);
		expect(await screen.findByTestId('photo-section-load-error')).toHaveTextContent(
			"Couldn't load photos. Check your connection and reload."
		);
		const alerts = screen.getAllByRole('alert');
		expect(alerts).toContain(screen.getByTestId('split-breakdown-load-error'));
		expect(alerts).toContain(screen.getByTestId('photo-section-load-error'));
	});

	test('an insurance-managed expense shows a reloadable error instead of a blank page', async () => {
		legTags.current = ['insurance'];
		render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });

		const card = await screen.findByTestId('insurance-view-load-error');
		expect(card).toHaveTextContent("Couldn't open this insurance expense");
		expect(card).toHaveTextContent('Check your connection and try again.');
		expect(screen.getByRole('button', { name: /back/i })).toBeInTheDocument();
	});
});
