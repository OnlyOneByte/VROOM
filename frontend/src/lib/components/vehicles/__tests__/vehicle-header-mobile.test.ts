import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import VehicleHeader from '../VehicleHeader.svelte';
import type { Vehicle } from '#lib/types/index.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const vehicle = { id: 'v1', year: 2020, make: 'Toyota', model: 'Camry' } as Vehicle;

describe('VehicleHeader on phones', () => {
	test('with no cover photo there is no placeholder tile beside the title', () => {
		const { container } = render(VehicleHeader, { vehicle, displayName: 'Daily Driver' });

		expect(container.querySelector('.bg-muted')).toBeNull();
		expect(screen.getByRole('heading', { level: 1, name: 'Daily Driver' })).toBeInTheDocument();
	});

	test('the cover photo is hidden below sm and shown from sm up', () => {
		render(VehicleHeader, { vehicle, displayName: 'Daily Driver', coverPhotoUrl: '/c.jpg' });

		expect(screen.getByRole('img', { name: '2020 Toyota Camry' })).toHaveClass(
			'hidden',
			'sm:block'
		);
	});
});
