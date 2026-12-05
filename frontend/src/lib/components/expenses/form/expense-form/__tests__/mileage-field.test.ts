import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import MileageField from '../MileageField.svelte';

function mount(
	quick: boolean,
	previousFuelMileage: number | null = 45000,
	vehicleType?: 'gas' | 'electric' | 'hybrid',
	extra: { previousFuelDate?: string; formDate?: string; noEarlierFill?: boolean } = {}
) {
	return render(MileageField, {
		required: true,
		previousFuelMileage,
		distanceLabel: 'Miles',
		vehicleType,
		quick,
		onInput: vi.fn(),
		onBlur: vi.fn(),
		...extra
	});
}

describe('MileageField last reading', () => {
	test('quick add shows the previous reading under the field instead of inside it', () => {
		mount(true);
		expect(screen.getByText('Previous: 45,000')).toBeInTheDocument();
		expect(screen.queryByText('last 45,000')).toBeNull();
		expect(screen.getByLabelText('Odometer *')).toHaveAccessibleDescription(
			'Previous fill-up: 45,000 miles'
		);
	});

	test('the previous reading names its day, and only the month and year from another year', () => {
		const date = new Date(2024, 1, 1, 12).toISOString();
		const { unmount } = mount(true, 45000, 'gas', {
			previousFuelDate: date,
			formDate: '2024-02-15'
		});
		expect(screen.getByText('Previous: 45,000 · Feb 1')).toBeInTheDocument();
		expect(screen.getByLabelText('Odometer *')).toHaveAccessibleDescription(
			'Previous fill-up: 45,000 miles, Feb 1, 2024'
		);
		unmount();
		mount(true, 45000, 'gas', { previousFuelDate: date, formDate: '2026-12-04' });
		expect(screen.getByText('Previous: 45,000 · Feb 2024')).toBeInTheDocument();
	});

	test('quick add keeps the hint row while the previous reading loads', () => {
		mount(true, null);
		const label = screen.getByText('Odometer *');
		const row = label.parentElement?.querySelector('p.min-h-4');
		expect(row).not.toBeNull();
		expect(row?.textContent?.trim()).toBe('');
	});

	test('on an EV the earlier reading is the previous charge', () => {
		mount(true, 45000, 'electric');
		expect(screen.getByLabelText('Odometer *')).toHaveAccessibleDescription(
			'Previous charge: 45,000 miles'
		);
	});

	test('a hybrid reading could be either kind of entry', () => {
		mount(true, 45000, 'hybrid');
		expect(screen.getByLabelText('Odometer *')).toHaveAccessibleDescription(
			'Previous fill-up or charge: 45,000 miles'
		);
	});

	test('the full form keeps the reading inside the field', () => {
		mount(false);
		expect(screen.getByText('last 45,000')).toBeInTheDocument();
		expect(screen.queryByText(/Previous:/)).toBeNull();
	});

	test('with no earlier reading neither form shows one', () => {
		mount(true, null);
		expect(screen.queryByText(/Previous:/)).toBeNull();
		expect(screen.queryByTestId('no-earlier-fill')).toBeNull();
	});

	test('the full form also keeps a row for "No earlier", so nothing moves when it appears', () => {
		mount(false, null);
		const label = screen.getByText('Odometer *');
		expect(label.parentElement?.querySelector('p.min-h-4')?.textContent?.trim()).toBe('');
	});

	test('says so when there is no earlier fill-up', () => {
		mount(true, null, 'electric', { noEarlierFill: true });
		expect(screen.getByTestId('no-earlier-fill')).toHaveTextContent('No earlier charge');
		expect(screen.getByLabelText('Odometer *')).toHaveAccessibleDescription('No earlier charge');
	});
});
