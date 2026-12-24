import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import VehicleHeader from '../VehicleHeader.svelte';
import type { Vehicle } from '#lib/types/index.ts';
import { vehicleKindNote } from '#lib/utils/vehicle-kind.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const base = {
	id: 'v1',
	year: 2021,
	make: 'Ducati',
	model: 'Monster',
	nickname: 'Red'
} as Vehicle;

describe('the subtitle never repeats the title', () => {
	const plain: Vehicle = { ...base, nickname: undefined, make: 'Tesla', model: 'Model 3' };

	test('a car with no nickname shows its fuel instead of its name again', () => {
		render(VehicleHeader, {
			vehicle: { ...plain, vehicleType: 'electric' },
			displayName: '2021 Tesla Model 3'
		});
		expect(screen.getAllByText('2021 Tesla Model 3')).toHaveLength(1);
		expect(screen.getByText('Electric')).toBeInTheDocument();
	});

	test('a gas car with no nickname says Gas', () => {
		render(VehicleHeader, {
			vehicle: { ...plain, vehicleType: 'gas' },
			displayName: '2021 Tesla Model 3'
		});
		expect(screen.getByText('Gas')).toBeInTheDocument();
	});
});

describe('vehicle kind in the header', () => {
	test('a car says nothing extra', () => {
		render(VehicleHeader, { vehicle: { ...base, vehicleKind: 'car' }, displayName: 'Red' });
		expect(screen.getByText('2021 Ducati Monster')).toBeInTheDocument();
		expect(screen.queryByText(/Car ·/)).toBeNull();
	});

	test('a vehicle saved before kinds existed is treated as a car', () => {
		render(VehicleHeader, { vehicle: base, displayName: 'Red' });
		expect(screen.getByText('2021 Ducati Monster')).toBeInTheDocument();
	});

	test('another kind leads the description line', () => {
		render(VehicleHeader, {
			vehicle: { ...base, vehicleKind: 'motorcycle' },
			displayName: 'Red'
		});
		const line = screen.getByText(/Motorcycle ·/);
		expect(line.textContent?.replace(/\s+/g, ' ').trim()).toBe('Motorcycle · 2021 Ducati Monster');
	});
});

describe('vehicleKindNote', () => {
	test('only non-car kinds get a note', () => {
		expect(vehicleKindNote(undefined)).toBeNull();
		expect(vehicleKindNote('car')).toBeNull();
		expect(vehicleKindNote('rv')).toBe('RV');
		expect(vehicleKindNote('other')).toBe('Other');
	});
});

describe('the title row', () => {
	test('without a cover photo, nothing sits beside the title but the back button', () => {
		const { container } = render(VehicleHeader, { vehicle: base, displayName: 'Red' });
		expect(container.querySelector('svg.lucide-car, svg.lucide-motorbike')).toBeNull();
		expect(container.querySelector('img')).toBeNull();
	});

	test('a cover photo still shows beside the title', () => {
		render(VehicleHeader, { vehicle: base, displayName: 'Red', coverPhotoUrl: '/p.jpg' });
		expect(screen.getByRole('img', { name: '2021 Ducati Monster' })).toHaveAttribute(
			'src',
			'/p.jpg'
		);
	});
});
