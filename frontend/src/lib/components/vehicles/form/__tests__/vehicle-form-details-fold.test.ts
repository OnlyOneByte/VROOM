import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { DETAIL_FIELDS } from '../vehicle-form-validation';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

const { nav } = vi.hoisted(() => ({ nav: { snapshots: [] as Snapshot[] } }));

vi.mock('$app/navigation', () => ({
	snapshot: (options: Snapshot) => nav.snapshots.push(options),
	goto: vi.fn(() => Promise.resolve()),
	refreshAll: vi.fn(() => Promise.resolve()),
	beforeNavigate: vi.fn(),
	afterNavigate: vi.fn()
}));

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: {
		getVehicles: vi.fn(async () => []),
		getVehicle: vi.fn(),
		getFinancing: vi.fn(async () => null),
		getVehicleStats: vi.fn(async () => ({}))
	}
}));

const VehicleForm = (await import('../VehicleForm.svelte')).default;

const FOLD_CONTROLS_OUTSIDE_DETAIL_FIELDS = [
	'trackFuel',
	'trackCharging',
	'distanceUnit',
	'volumeUnit',
	'chargeUnit'
];

function moreDetails(): HTMLElement {
	return screen.getByRole('button', { name: /more details/i });
}

async function type(id: string, value: string): Promise<void> {
	await fireEvent.input(document.getElementById(id) as HTMLInputElement, { target: { value } });
}

async function renderCreate(): Promise<Snapshot> {
	nav.snapshots = [];
	render(VehicleForm, { props: {} });
	await screen.findByRole('heading', { name: 'Add a vehicle' });
	const found = nav.snapshots.find(s => s.id === 'vehicle-form');
	if (!found) throw new Error('no vehicle-form snapshot');
	return found;
}

async function leaveAndComeBack(edit: () => Promise<void>): Promise<void> {
	const first = await renderCreate();
	await type('make', 'Toyota');
	await type('model', 'Camry');
	await type('initialMileage', '12000');
	await edit();
	const key = first.capture();
	cleanup();
	const second = await renderCreate();
	second.restore(key);
	await vi.waitFor(() =>
		expect((document.getElementById('make') as HTMLInputElement).value).toBe('Toyota')
	);
}

beforeEach(() => {
	sessionStorage.clear();
	authStore.setUser({
		id: 'u1',
		email: 'ada@example.com',
		displayName: 'Ada',
		createdAt: '2024-01-01T00:00:00.000Z',
		updatedAt: '2024-01-01T00:00:00.000Z'
	});
});

describe('VehicleForm More details on a restored draft', () => {
	test('stays closed when nothing under it was changed', async () => {
		await leaveAndComeBack(async () => undefined);
		expect(moreDetails()).toHaveAttribute('aria-expanded', 'false');
	});

	test('opens when charging was turned on for a gas vehicle', async () => {
		await leaveAndComeBack(async () => {
			await fireEvent.click(moreDetails());
			await fireEvent.click(document.getElementById('trackCharging') as HTMLElement);
			await fireEvent.click(moreDetails());
		});
		expect(moreDetails()).toHaveAttribute('aria-expanded', 'true');
		expect(document.getElementById('trackCharging')).toHaveAttribute('data-state', 'checked');
	});

	test('opens when fuel fill-ups were turned off for a gas vehicle', async () => {
		await leaveAndComeBack(async () => {
			await fireEvent.click(moreDetails());
			await fireEvent.click(document.getElementById('trackFuel') as HTMLElement);
			await fireEvent.click(moreDetails());
		});
		expect(moreDetails()).toHaveAttribute('aria-expanded', 'true');
	});

	test('opens when the purchase price is 0', async () => {
		await leaveAndComeBack(async () => {
			await fireEvent.click(moreDetails());
			await type('purchasePrice', '0');
			await fireEvent.click(moreDetails());
		});
		expect(moreDetails()).toHaveAttribute('aria-expanded', 'true');
		expect((document.getElementById('purchasePrice') as HTMLInputElement).value).toBe('0');
	});
});

describe('VehicleForm More details field list', () => {
	test('every control in the fold is listed', async () => {
		await renderCreate();
		await fireEvent.click(moreDetails());
		await fireEvent.click(screen.getByRole('button', { name: /change units/i }));
		const fold = document.getElementById(moreDetails().getAttribute('aria-controls') ?? '');
		if (!fold) throw new Error('no fold content');
		const ids = [...fold.querySelectorAll('input, button, select, textarea, [role="combobox"]')]
			.map(el => el.id)
			.filter(id => id && !id.startsWith('bits-'));
		expect([...new Set(ids)].sort()).toEqual(
			[...DETAIL_FIELDS, ...FOLD_CONTROLS_OUTSIDE_DETAIL_FIELDS].sort()
		);
	});
});
