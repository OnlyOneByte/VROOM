import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import type { Expense, SplitExpenseGroup, Vehicle } from '#lib/types/index.ts';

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

async function renderFreshForm() {
	vi.resetModules();
	vi.doMock(
		'#lib/components/expenses/form/expense-form/SplitVehiclePicker.svelte',
		async importOriginal => {
			pickerChunk.loads += 1;
			if (pickerChunk.fails) throw new TypeError('Failed to fetch dynamically imported module');
			return importOriginal();
		}
	);
	const testingLibrary = await import('@testing-library/svelte');
	const { default: ExpenseForm } = await import('../ExpenseForm.svelte');
	onTestFinished(() => testingLibrary.cleanup());
	testingLibrary.render(ExpenseForm, { props: { expenseId: 'e1', returnTo: '/expenses' } });
	return testingLibrary;
}

beforeEach(() => {
	pickerChunk.fails = false;
	pickerChunk.loads = 0;
});

test('a split picker that fails to load shows a retry card, and Retry brings the picker back', async () => {
	pickerChunk.fails = true;
	const { fireEvent, screen, within } = await renderFreshForm();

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
	const { screen } = await renderFreshForm();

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
		const { screen } = await renderFreshForm();

		await vi.waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
		const names = screen.getAllByRole('checkbox').map(box => box.textContent);
		expect(names.join(' ')).not.toContain('Prius');
	} finally {
		vehicles.pop();
	}
});
